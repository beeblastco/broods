"""Request building, response decoding and retry policy shared by the sync and async clients."""

import base64
import json
import random
import uuid
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from email.utils import parsedate_to_datetime
from datetime import datetime, timezone
from typing import Any, Generic, TypeVar
from urllib.parse import quote, urlencode

import httpx

from broods._errors import BroodsApiError
from broods.types import (
    AccountAgent,
    AccountKey,
    AccountSandbox,
    AccountWorkspace,
    BroodsAccount,
    ConfigInput,
    CreateAgentResult,
    CreatedKey,
    JsonObject,
    RunAccepted,
    RunMode,
    RunResult,
    RunStatus,
    SandboxExecResult,
    SandboxInstance,
    SandboxLifecycleResult,
    SandboxRefreshResult,
    SandboxSnapshotResult,
    StageUsage,
    StreamPart,
    UpdateAgentInput,
    UpdateSandboxInput,
    UpdateWorkspaceInput,
    WorkspaceChanges,
    WorkspaceCheckpoint,
    WorkspaceCheckpoints,
    WorkspaceDeleteResult,
    WorkspaceFileEntry,
    WorkspaceFilesPage,
    WorkspaceFileStat,
    WorkspaceFork,
    WorkspaceLink,
    WorkspaceRestore,
    WorkspaceUsage,
)

DEFAULT_BASE_URL = "https://gateway.broods.app"
DEFAULT_RETRIES = 2
DEFAULT_TIMEOUT = 60.0
RUN_SETTLED = frozenset(
    {"awaiting_approval", "awaiting_input", "completed", "failed", "expired", "not_found"}
)

_BASE_DELAY = 0.25
_MAX_DELAY = 8.0
_MAX_RETRY_AFTER = 30.0
# The server refused before doing anything, so any method may go again.
_UNPROCESSED = frozenset({429, 503})
# A proxy lost the answer; only a method that repeats safely goes again.
_LOST = frozenset({502, 504})
_IDEMPOTENT = frozenset({"GET", "HEAD", "PUT", "DELETE", "OPTIONS"})

T_co = TypeVar("T_co", covariant=True)


# One API call: what to send, and how to turn the read response into the method's result.
@dataclass(frozen=True)
class Call(Generic[T_co]):
    """A request description both clients send the same way."""

    method: str
    path: str
    decode: Callable[[httpx.Response], T_co]
    json: Mapping[str, object] | None = None
    content: bytes | None = None
    headers: Mapping[str, str] = field(default_factory=lambda: {})


# Both clients call this after each try to decide whether to send again.
def retry_delay(*, method: str, attempt: int, retries: int, response: httpx.Response | None) -> float | None:
    """Seconds to wait before the next try, or None when this result stands.

    `response` is None when the request failed on the network or timed out.
    """
    if attempt >= retries:
        return None
    if response is None:
        return _backoff(attempt=attempt) if method in _IDEMPOTENT else None
    status = response.status_code
    if status not in _UNPROCESSED and not (status in _LOST and method in _IDEMPOTENT):
        return None
    waited = _retry_after(value=response.headers.get("retry-after"))

    return waited if waited is not None else _backoff(attempt=attempt)


def account() -> Call[BroodsAccount]:
    return Call(method="GET", path="/v1/account", decode=lambda r: _expect(r)["account"])


def list_workspaces() -> Call[list[AccountWorkspace]]:
    return Call(method="GET", path="/v1/workspaces", decode=lambda r: _key_or(r, key="workspaces", default=[]))


def create_workspace(*, name: str, description: str | None, config: ConfigInput | None) -> Call[AccountWorkspace]:
    body = _compact(values={"name": name, "description": description, "config": config})

    return Call(method="POST", path="/v1/workspaces", json=body, decode=_expect)


def get_workspace(*, workspace_id: str) -> Call[AccountWorkspace | None]:
    return Call(method="GET", path=_workspace(workspace_id=workspace_id), decode=_maybe)


def relist_workspace(*, workspace_id: str) -> Call[AccountWorkspace]:
    return Call(method="POST", path=_workspace(workspace_id=workspace_id, leaf="relist"), decode=_expect)


def update_workspace(*, workspace_id: str, patch: UpdateWorkspaceInput) -> Call[AccountWorkspace | None]:
    return Call(method="PATCH", path=_workspace(workspace_id=workspace_id), json=patch, decode=_maybe)


def delete_workspace(*, workspace_id: str, purge: bool) -> Call[bool]:
    path = _workspace(workspace_id=workspace_id) + ("?purge=1" if purge else "")

    return Call(method="DELETE", path=path, decode=lambda r: _key_or(r, key="deleted", default=False))


def list_workspace_files(*, workspace_id: str) -> Call[list[WorkspaceFileEntry]]:
    path = _workspace(workspace_id=workspace_id, leaf="files")

    return Call(method="GET", path=path, decode=lambda r: _key_or(r, key="files", default=[]))


def list_workspace_files_page(
    *, workspace_id: str, prefix: str | None, delimiter: str | None, limit: int, cursor: str | None
) -> Call[WorkspaceFilesPage]:
    query = _query(values={"limit": limit, "prefix": prefix or None, "delimiter": delimiter, "cursor": cursor})

    return Call(method="GET", path=_workspace(workspace_id=workspace_id, leaf="files") + query, decode=_expect)


def read_workspace_file(*, workspace_id: str, path: str, start: int | None, end: int | None) -> Call[bytes | None]:
    headers = {} if start is None else {"Range": f"bytes={start}-{'' if end is None else end}"}

    return Call(
        method="GET",
        path=_file(workspace_id=workspace_id, path=path),
        headers=headers,
        decode=lambda r: None if r.status_code == 404 else _ok(r).content,
    )


def stat_workspace_file(*, workspace_id: str, path: str) -> Call[WorkspaceFileStat | None]:
    def decode(response: httpx.Response) -> WorkspaceFileStat | None:
        if response.status_code == 404:
            return None
        _ok(response)

        return {"size": int(response.headers.get("content-length", "0")), "etag": response.headers.get("etag")}

    return Call(method="HEAD", path=_file(workspace_id=workspace_id, path=path), decode=decode)


def write_workspace_file(
    *,
    workspace_id: str,
    path: str,
    content: bytes | str,
    mode: int | None,
    uid: int | None,
    gid: int | None,
    if_match: str | None,
) -> Call[None]:
    owner = {"mode": mode, "uid": uid, "gid": gid}

    return Call(
        method="PUT",
        path=_file(workspace_id=workspace_id, path=path, extra=owner),
        content=_bytes(content=content),
        headers={} if if_match is None else {"If-Match": if_match},
        decode=_done,
    )


def append_workspace_file(*, workspace_id: str, path: str, content: bytes | str) -> Call[None]:
    return Call(
        method="POST",
        path=_file(workspace_id=workspace_id, path=path),
        content=_bytes(content=content),
        decode=_done,
    )


def upload_workspace_file(
    *, workspace_id: str, path: str, content: bytes | str, content_type: str | None
) -> Call[WorkspaceFileEntry]:
    body = _compact(
        values={
            "path": path,
            "contentBase64": base64.b64encode(_bytes(content=content)).decode(),
            "contentType": content_type,
        }
    )

    return Call(
        method="POST",
        path=_workspace(workspace_id=workspace_id, leaf="files"),
        json=body,
        decode=lambda r: _expect(r)["file"],
    )


def delete_workspace_files(*, workspace_id: str, paths: Sequence[str]) -> Call[list[WorkspaceDeleteResult]]:
    return Call(
        method="DELETE",
        path=_workspace(workspace_id=workspace_id, leaf="files"),
        json={"paths": list(paths)},
        decode=lambda r: _expect(r)["results"],
    )


def delete_workspace_file(*, workspace_id: str, path: str) -> Call[int]:
    return Call(
        method="DELETE",
        path=_workspace(workspace_id=workspace_id, leaf="files"),
        json={"path": path},
        decode=lambda r: _key_or(r, key="deleted", default=0),
    )


def rename_workspace_file(*, workspace_id: str, path: str, new_path: str) -> Call[int]:
    return Call(
        method="PATCH",
        path=_workspace(workspace_id=workspace_id, leaf="files"),
        json={"path": path, "newPath": new_path},
        decode=lambda r: _expect(r)["renamed"],
    )


def get_workspace_file_url(*, workspace_id: str, path: str) -> Call[str | None]:
    return Call(
        method="GET",
        path=_workspace(workspace_id=workspace_id, leaf="files") + _query(values={"path": path}),
        decode=lambda r: _key_or(r, key="url", default=None),
    )


def create_workspace_link(
    *,
    base_url: str,
    workspace_id: str,
    path: str,
    kind: str,
    expires_in_seconds: int | None,
    inline: bool | None,
) -> Call[WorkspaceLink | None]:
    def decode(response: httpx.Response) -> WorkspaceLink | None:
        found = _maybe(response)
        if found is None:
            return None

        return {
            "url": base_url + found[f"{kind}Path"],
            "path": found["path"],
            "expiresInSeconds": found["expiresInSeconds"],
        }

    body = _compact(values={"path": path, "expiresInSeconds": expires_in_seconds, "inline": inline})

    return Call(
        method="POST",
        path=_workspace(workspace_id=workspace_id, leaf=f"{kind}-links"),
        json=body,
        decode=decode,
    )


def list_workspace_checkpoints(*, workspace_id: str) -> Call[WorkspaceCheckpoints]:
    return Call(method="GET", path=_checkpoints(workspace_id=workspace_id), decode=_expect)


def create_workspace_checkpoint(*, workspace_id: str, name: str | None) -> Call[WorkspaceCheckpoint]:
    return Call(
        method="POST",
        path=_checkpoints(workspace_id=workspace_id),
        json=_compact(values={"name": name}),
        decode=lambda r: _expect(r)["checkpoint"],
    )


def delete_workspace_checkpoint(*, workspace_id: str, name: str) -> Call[bool]:
    return Call(
        method="DELETE",
        path=_checkpoints(workspace_id=workspace_id, name=name),
        decode=lambda r: _key_or(r, key="deleted", default=False),
    )


def fork_workspace_checkpoint(*, workspace_id: str, checkpoint: str, name: str | None) -> Call[WorkspaceFork]:
    return Call(
        method="POST",
        path=_checkpoints(workspace_id=workspace_id, name=checkpoint, leaf="fork"),
        json=_compact(values={"name": name}),
        decode=_expect,
    )


def restore_workspace_checkpoint(*, workspace_id: str, name: str) -> Call[WorkspaceRestore]:
    return Call(
        method="POST",
        path=_checkpoints(workspace_id=workspace_id, name=name, leaf="restore"),
        decode=_expect,
    )


def list_workspace_changes(*, workspace_id: str, name: str, to: str | None) -> Call[WorkspaceChanges]:
    path = _checkpoints(workspace_id=workspace_id, name=name, leaf="changes") + _query(values={"to": to})

    return Call(method="GET", path=path, decode=_expect)


def read_workspace_usage(*, workspace_id: str, range: str) -> Call[WorkspaceUsage | None]:
    return Call(method="GET", path="/v1/usage" + _query(values={"workspaceId": workspace_id, "range": range}), decode=_maybe)


def read_usage(*, project: str, stage: str, range: str) -> Call[StageUsage | None]:
    query = _query(values={"project": project, "stage": stage, "range": range})

    return Call(method="GET", path="/v1/usage" + query, decode=_maybe)


def list_agents() -> Call[list[AccountAgent]]:
    return Call(method="GET", path="/v1/agents", decode=lambda r: _key_or(r, key="agents", default=[]))


def create_agent(*, name: str, config: ConfigInput, description: str | None) -> Call[CreateAgentResult]:
    body = _compact(values={"name": name, "description": description, "config": config})

    return Call(method="POST", path="/v1/agents", json=body, decode=_expect)


def get_agent(*, agent_id: str) -> Call[AccountAgent | None]:
    return Call(method="GET", path=f"/v1/agents/{_id(agent_id)}", decode=_maybe)


def update_agent(*, agent_id: str, patch: UpdateAgentInput) -> Call[AccountAgent | None]:
    return Call(method="PATCH", path=f"/v1/agents/{_id(agent_id)}", json=patch, decode=_maybe)


def delete_agent(*, agent_id: str) -> Call[bool]:
    return Call(method="DELETE", path=f"/v1/agents/{_id(agent_id)}", decode=lambda r: _key_or(r, key="deleted", default=False))


def list_keys() -> Call[list[AccountKey]]:
    return Call(method="GET", path="/v1/account/keys", decode=lambda r: _key_or(r, key="keys", default=[]))


def create_key(
    *,
    actions: Sequence[str],
    expires_in_seconds: int,
    name: str | None,
    description: str | None,
    project: str | None,
    stage: str | None,
) -> Call[CreatedKey]:
    body = _compact(
        values={
            "actions": list(actions),
            "expiresInSeconds": expires_in_seconds,
            "name": name,
            "description": description,
            "project": project,
            "stage": stage,
        }
    )

    return Call(method="POST", path="/v1/account/keys", json=body, decode=_expect)


def revoke_key(*, key_id: str) -> Call[bool]:
    return Call(
        method="DELETE",
        path=f"/v1/account/keys/{_id(key_id)}",
        decode=lambda r: _key_or(r, key="deleted", default=False),
    )


def list_sandboxes() -> Call[list[AccountSandbox]]:
    return Call(method="GET", path="/v1/sandboxes", decode=lambda r: _key_or(r, key="sandboxes", default=[]))


def create_sandbox(*, name: str, description: str | None, config: ConfigInput | None) -> Call[AccountSandbox]:
    body = _compact(values={"name": name, "description": description, "config": config})

    return Call(method="POST", path="/v1/sandboxes", json=body, decode=_expect)


def get_sandbox(*, sandbox_id: str) -> Call[AccountSandbox | None]:
    return Call(method="GET", path=f"/v1/sandboxes/{_id(sandbox_id)}", decode=_maybe)


def update_sandbox(*, sandbox_id: str, patch: UpdateSandboxInput) -> Call[AccountSandbox | None]:
    return Call(method="PATCH", path=f"/v1/sandboxes/{_id(sandbox_id)}", json=patch, decode=_maybe)


def delete_sandbox(*, sandbox_id: str) -> Call[bool]:
    return Call(
        method="DELETE",
        path=f"/v1/sandboxes/{_id(sandbox_id)}",
        decode=lambda r: _key_or(r, key="deleted", default=False),
    )


def list_sandbox_instances(
    *, sandbox_id: str | None, project: str | None, stage: str | None
) -> Call[list[SandboxInstance]]:
    query = _query(values={"sandboxId": sandbox_id, "project": project, "stage": stage})

    return Call(method="GET", path="/v1/sandbox-instances" + query, decode=lambda r: _key_or(r, key="instances", default=[]))


def exec_sandbox(
    *,
    sandbox_id: str,
    reservation_key: str,
    code: str,
    timeout_seconds: int | None,
    output_limit_bytes: int | None,
) -> Call[SandboxExecResult]:
    body = _compact(
        values={
            "reservationKey": reservation_key,
            "code": code,
            "timeoutSeconds": timeout_seconds,
            "outputLimitBytes": output_limit_bytes,
        }
    )

    return Call(method="POST", path=_sandbox(sandbox_id=sandbox_id, action="exec"), json=body, decode=_expect)


def refresh_sandbox(*, sandbox_id: str, reservation_key: str) -> Call[SandboxRefreshResult]:
    body = {"reservationKey": reservation_key}

    return Call(method="POST", path=_sandbox(sandbox_id=sandbox_id, action="refresh"), json=body, decode=_expect)


def lifecycle_sandbox(*, sandbox_id: str, reservation_key: str, action: str) -> Call[SandboxLifecycleResult]:
    body = {"reservationKey": reservation_key}

    return Call(method="POST", path=_sandbox(sandbox_id=sandbox_id, action=action), json=body, decode=_expect)


def snapshot_sandbox(*, sandbox_id: str, reservation_key: str, name: str) -> Call[SandboxSnapshotResult]:
    body = {"reservationKey": reservation_key, "name": name}

    return Call(method="POST", path=_sandbox(sandbox_id=sandbox_id, action="snapshot"), json=body, decode=_expect)


def run_async(*, body: JsonObject) -> Call[RunAccepted]:
    def decode(response: httpx.Response) -> RunAccepted:
        if response.status_code != 202:
            raise BroodsApiError.from_response(response)
        accepted: RunAccepted = response.json()
        accepted.setdefault("eventId", accepted["runId"])
        accepted["agentId"] = str(body["agentId"])
        accepted["conversationKey"] = str(body["conversationKey"])

        return accepted

    return Call(method="POST", path="/v1/runs", json={**body, "background": True}, decode=decode)


def get_async_status(*, base_url: str, run: str | RunAccepted) -> Call[RunStatus]:
    def decode(response: httpx.Response) -> RunStatus:
        if response.status_code == 404:
            return {"status": "not_found"}

        return _expect(response)

    return Call(method="GET", path=_status_url(base_url=base_url, run=run), decode=decode)


def stream_run(*, body: JsonObject) -> Call[None]:
    return Call(method="POST", path="/v1/runs", json=body, headers={"Accept": "text/event-stream"}, decode=_done)


def run_body(
    *,
    agent_id: str,
    input: str | None,
    events: Sequence[Mapping[str, object]] | None,
    conversation_key: str | None,
    event_id: str | None,
    mode: RunMode | None,
    idempotency_key: str | None,
    prefix: str,
) -> JsonObject:
    """The body of `POST /v1/runs`, with an event id and conversation key filled in."""
    if (input is None) == (events is None):
        raise ValueError("Pass exactly one of `input` or `events`.")
    messages = list(events) if events is not None else [{"role": "user", "content": [{"type": "text", "text": input}]}]
    resolved_event = event_id or f"{prefix}-{uuid.uuid4()}"

    return _compact(
        values={
            "agentId": agent_id,
            "eventId": resolved_event,
            "conversationKey": conversation_key or resolved_event,
            "events": messages,
            "mode": mode,
            "idempotencyKey": idempotency_key,
        }
    )


def check_stream(response: httpx.Response) -> None:
    """Raise unless the response is a 200 event stream. Read the body first."""
    if response.status_code == 202:
        raise BroodsApiError(
            prefix="Run was accepted to run in the background, poll it with get_async_status:",
            status=202,
            body=response.text,
        )
    _ok(response)


def stream_part(line: str) -> StreamPart | None:
    """The frame in one SSE line, or None for a line that holds none. An error frame raises."""
    if not line.startswith("data: "):
        return None
    try:
        frame: StreamPart = json.loads(line[6:])
    except ValueError:
        return None
    if frame.get("type") == "error":
        raise BroodsApiError(prefix="Agent run failed:", status=200, body=line)

    return frame


def add_part(*, result: RunResult, part: StreamPart) -> None:
    """Fold one frame into the run's result."""
    result["events"].append(part)
    text = part.get("text")
    if part.get("type") == "text-delta" and isinstance(text, str):
        result["text"] += text
    if part.get("type") == "structured-output":
        result["output"] = part.get("output")


def _backoff(*, attempt: int) -> float:
    ceiling = min(_MAX_DELAY, _BASE_DELAY * 2**attempt)

    return ceiling / 2 + random.random() * (ceiling / 2)


def _bytes(*, content: bytes | str) -> bytes:
    return content.encode() if isinstance(content, str) else content


def _checkpoints(*, workspace_id: str, name: str | None = None, leaf: str | None = None) -> str:
    base = _workspace(workspace_id=workspace_id, leaf="checkpoints")
    if name is None:
        return base

    return f"{base}/{_id(name)}" + (f"/{leaf}" if leaf else "")


def _compact(*, values: Mapping[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in values.items() if value is not None}


def _done(response: httpx.Response) -> None:
    _ok(response)


def _expect(response: httpx.Response) -> Any:
    return _ok(response).json()


def _file(*, workspace_id: str, path: str, extra: Mapping[str, int | None] | None = None) -> str:
    return _workspace(workspace_id=workspace_id, leaf="file") + _query(values={**(extra or {}), "path": path})


def _id(value: str) -> str:
    return quote(value, safe="")


def _key_or(response: httpx.Response, *, key: str, default: Any) -> Any:
    found = _maybe(response)

    return default if found is None else found.get(key, default)


def _maybe(response: httpx.Response) -> Any:
    return None if response.status_code == 404 else _expect(response)


def _ok(response: httpx.Response) -> httpx.Response:
    if not response.is_success:
        raise BroodsApiError.from_response(response)

    return response


def _query(*, values: Mapping[str, str | int | None]) -> str:
    present = {key: str(value) for key, value in values.items() if value is not None}

    return f"?{urlencode(present)}" if present else ""


def _retry_after(*, value: str | None) -> float | None:
    if not value:
        return None
    try:
        seconds = float(value)
    except ValueError:
        try:
            seconds = (parsedate_to_datetime(value) - datetime.now(timezone.utc)).total_seconds()
        except (TypeError, ValueError):
            return None

    return min(max(seconds, 0.0), _MAX_RETRY_AFTER)


def _sandbox(*, sandbox_id: str, action: str) -> str:
    return f"/v1/sandboxes/{_id(sandbox_id)}/{action}"


def _status_url(*, base_url: str, run: str | RunAccepted) -> str:
    if not isinstance(run, str):
        return run["statusUrl"]
    if run.startswith(("http://", "https://")):
        return run

    return f"{base_url}/v1/runs/{_id(run)}"


def _workspace(*, workspace_id: str, leaf: str | None = None) -> str:
    return f"/v1/workspaces/{_id(workspace_id)}" + (f"/{leaf}" if leaf else "")
