"""Request building, response decoding and retry policy shared by the sync and async clients."""

import base64
import hashlib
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
    AccountChannel,
    AccountEnvVar,
    AccountKey,
    AccountMachine,
    AccountMcp,
    AccountPolicy,
    AccountRole,
    AccountSandbox,
    AccountWorkspace,
    AssumeRoleResult,
    AuditPage,
    AuditSink,
    AuditVerification,
    BroodsAccount,
    ConfigInput,
    Connection,
    ConnectionCode,
    ConnectionStart,
    ConnectionStartResult,
    CreateAgentResult,
    CreateMcpInput,
    CreatedGitWebhook,
    CreatedKey,
    CreatedRepoToken,
    CreatedWorkspaceMountToken,
    Cron,
    CronRun,
    DeleteAccountResult,
    GitHubRunner,
    GitHubRunners,
    GitWebhook,
    JsonObject,
    WorkspaceSearchResult,
    McpBundleUpload,
    ObservabilitySession,
    PolicyDocument,
    Repo,
    RepoCommitResult,
    RepoComparison,
    RepoDeleted,
    RepoLog,
    RepoRefs,
    RepoToken,
    RepoTree,
    RotateSecretResult,
    RunAccepted,
    RunMode,
    RunResult,
    RunStatus,
    SandboxExecResult,
    SandboxFileWritten,
    SandboxForkResult,
    SandboxInstance,
    SandboxLifecycleResult,
    SandboxNetworkResult,
    SandboxRefreshResult,
    SandboxSnapshotResult,
    SandboxTimeoutResult,
    Skill,
    SkillUploadInput,
    SsoConnection,
    SsoConnectionInput,
    SsoSettings,
    SsoSettingsPatch,
    StageKey,
    StageUsage,
    StorageTrust,
    StreamPart,
    UpdateAgentInput,
    UpdateChannelInput,
    UpdateCronInput,
    UpdateMcpInput,
    UpdatePolicyInput,
    UpdateRoleInput,
    UpdateSandboxInput,
    UpdateWorkspaceInput,
    WorkspaceChanges,
    WorkspaceCheckpoint,
    WorkspaceCheckpoints,
    WorkspaceDeleteResult,
    WorkspaceExecResult,
    WorkspaceFileEntry,
    WorkspaceFileStat,
    WorkspaceFilesPage,
    WorkspaceFork,
    WorkspaceGrepResult,
    WorkspaceLink,
    WorkspaceMountToken,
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
_EXEC_DEFAULT_SECONDS = 300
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
    # False for a URL outside Broods, such as an upload URL, so the key never goes there.
    authorized: bool = True
    # Seconds; None is the client's own timeout.
    timeout: float | None = None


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


def search_workspace(
    *, workspace_id: str, query: str, mode: str | None, folder: str | None, limit: int | None
) -> Call[WorkspaceSearchResult]:
    values = {"query": query, "mode": mode, "folder": folder, "limit": limit}
    path = _workspace(workspace_id=workspace_id, leaf="search") + _query(values=values)

    return Call(method="GET", path=path, decode=_expect)


def grep_workspace(
    *,
    workspace_id: str,
    pattern: str,
    directory: str | None,
    recursive: bool | None,
    ignore_case: bool | None,
    multiline: bool | None,
    globs: Sequence[str] | None,
    types: Sequence[str] | None,
    types_not: Sequence[str] | None,
    context_before: int | None,
    context_after: int | None,
    max_results: int | None,
    max_duration_seconds: int | None,
) -> Call[WorkspaceGrepResult]:
    body = _compact(
        values={
            "pattern": pattern,
            "directory": directory,
            "recursive": recursive,
            "ignoreCase": ignore_case,
            "multiline": multiline,
            "globs": None if globs is None else list(globs),
            "types": None if types is None else list(types),
            "typesNot": None if types_not is None else list(types_not),
            "contextBefore": context_before,
            "contextAfter": context_after,
            "maxResults": max_results,
            "maxDurationSeconds": max_duration_seconds,
        }
    )

    return Call(method="POST", path=_workspace(workspace_id=workspace_id, leaf="grep"), json=body, decode=_expect)


def set_workspace_immutable(*, workspace_id: str, immutable: bool) -> Call[bool]:
    path = _workspace(workspace_id=workspace_id, leaf="immutable")

    return Call(method="PUT", path=path, json={"immutable": immutable}, decode=lambda r: _expect(r)["immutable"])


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


def fork_sandbox(*, sandbox_id: str, reservation_key: str, fork_key: str | None) -> Call[SandboxForkResult]:
    body = _compact(values={"reservationKey": reservation_key, "forkKey": fork_key})

    return Call(method="POST", path=_sandbox(sandbox_id=sandbox_id, action="fork"), json=body, decode=_expect)


def reset_sandbox_timeout(*, sandbox_id: str, reservation_key: str) -> Call[SandboxTimeoutResult]:
    body = {"reservationKey": reservation_key}

    return Call(method="POST", path=_sandbox(sandbox_id=sandbox_id, action="timeout"), json=body, decode=_expect)


def apply_sandbox_network(*, sandbox_id: str, reservation_key: str) -> Call[SandboxNetworkResult]:
    body = {"reservationKey": reservation_key}

    return Call(method="POST", path=_sandbox(sandbox_id=sandbox_id, action="network"), json=body, decode=_expect)


def upload_sandbox_file(
    *, sandbox_id: str, reservation_key: str, path: str, content: bytes | str
) -> Call[SandboxFileWritten]:
    return Call(
        method="PUT",
        path=_sandbox_file(sandbox_id=sandbox_id, reservation_key=reservation_key, path=path),
        content=_bytes(content=content),
        decode=_expect,
    )


def download_sandbox_file(*, sandbox_id: str, reservation_key: str, path: str) -> Call[bytes | None]:
    return Call(
        method="GET",
        path=_sandbox_file(sandbox_id=sandbox_id, reservation_key=reservation_key, path=path),
        decode=lambda r: None if r.status_code == 404 else _ok(r).content,
    )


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


def list_deleted_workspaces() -> Call[list[AccountWorkspace]]:
    return _list(path="/v1/workspaces?deleted=1", key="workspaces")


def undelete_workspace(*, workspace_id: str) -> Call[AccountWorkspace]:
    return Call(method="POST", path=_workspace(workspace_id=workspace_id, leaf="undelete"), decode=_expect)


def exec_workspaces(
    *,
    command: str,
    mounts: Mapping[str, object],
    sandbox: str | None,
    timeout_seconds: int | None,
    output_limit_bytes: int | None,
    network: ConfigInput | None,
    list_changes: bool,
) -> Call[WorkspaceExecResult]:
    body = _compact(
        values={
            "command": command,
            **mounts,
            "sandbox": sandbox,
            "timeoutSeconds": timeout_seconds,
            "outputLimitBytes": output_limit_bytes,
            "network": network,
            "listChanges": list_changes or None,
        }
    )
    # Waits past the command's own timeout, which the client's default would cut.
    wait = (timeout_seconds or _EXEC_DEFAULT_SECONDS) + 120

    return Call(method="POST", path="/v1/exec", json=body, timeout=wait, decode=_expect)


def create_workspace_mount_token(
    *,
    workspace_id: str,
    name: str | None,
    read_only: bool,
    ttl_seconds: int | None,
    once: bool,
    allowed_ips: Sequence[str] | None,
) -> Call[CreatedWorkspaceMountToken]:
    body = _compact(
        values={
            "name": name,
            "readOnly": read_only or None,
            "ttlSeconds": ttl_seconds,
            "once": once or None,
            "allowedIps": None if allowed_ips is None else list(allowed_ips),
        }
    )

    return Call(method="POST", path=_workspace(workspace_id=workspace_id, leaf="mount-tokens"), json=body, decode=_expect)


def list_workspace_mount_tokens(*, workspace_id: str) -> Call[list[WorkspaceMountToken]]:
    return _list(path=_workspace(workspace_id=workspace_id, leaf="mount-tokens"), key="tokens")


def revoke_workspace_mount_token(*, workspace_id: str, token_id: str) -> Call[WorkspaceMountToken | None]:
    path = _workspace(workspace_id=workspace_id, leaf=f"mount-tokens/{_id(token_id)}")

    return Call(method="DELETE", path=path, decode=_maybe)


def update_account(*, patch: Mapping[str, object]) -> Call[BroodsAccount | None]:
    return Call(method="PATCH", path="/v1/account", json=patch, decode=lambda r: _key_or(r, key="account", default=None))


def get_billing() -> Call[JsonObject]:
    return Call(method="GET", path="/v1/account/billing", decode=lambda r: _expect(r)["billing"])


def get_storage_trust() -> Call[StorageTrust]:
    return Call(method="GET", path="/v1/account/storage-trust", decode=lambda r: _expect(r)["storageTrust"])


def assume_role(*, role_id: str, ttl_seconds: int | None) -> Call[AssumeRoleResult]:
    body = _compact(values={"roleId": role_id, "ttlSeconds": ttl_seconds})

    return Call(method="POST", path="/v1/account/assume-role", json=body, decode=_expect)


def create_stage_key(*, project: str, stage: str, expires_in_seconds: int, name: str | None) -> Call[StageKey]:
    body = _compact(values={"project": project, "stage": stage, "expiresInSeconds": expires_in_seconds, "name": name})

    return Call(method="POST", path="/v1/account/keys", json=body, decode=_expect)


def rotate_secret() -> Call[RotateSecretResult]:
    return Call(method="POST", path="/v1/account/rotate-secret", decode=_expect)


def delete_account() -> Call[DeleteAccountResult]:
    return Call(method="DELETE", path="/v1/account", decode=lambda r: _maybe(r) or {"deleted": False})


def claim_agent_signup(*, code: str) -> Call[JsonObject]:
    return Call(method="POST", path="/v1/account/claim", json={"code": code}, decode=_expect)


def get_sso() -> Call[SsoSettings]:
    return Call(method="GET", path="/v1/account/sso", decode=lambda r: _expect(r)["sso"])


def update_sso(*, patch: SsoSettingsPatch) -> Call[SsoSettings]:
    return Call(method="PATCH", path="/v1/account/sso", json=patch, decode=lambda r: _expect(r)["sso"])


def add_sso_connection(*, connection: SsoConnectionInput) -> Call[SsoConnection]:
    path = "/v1/account/sso/connections"

    return Call(method="POST", path=path, json=connection, decode=lambda r: _expect(r)["connection"])


def remove_sso_connection(*, domain: str) -> Call[bool]:
    path = f"/v1/account/sso/connections/{_id(domain)}"

    return Call(method="DELETE", path=path, decode=lambda r: r.status_code != 404 and _ok(r).is_success)


def sso_portal_link(*, intent: str) -> Call[str]:
    return Call(method="POST", path="/v1/account/sso/portal", json={"intent": intent}, decode=lambda r: _expect(r)["url"])


def list_env_vars() -> Call[list[AccountEnvVar]]:
    return _list(path="/v1/env", key="env")


def set_env_var(*, name: str, value: str) -> Call[None]:
    return Call(method="PUT", path=f"/v1/env/{_id(name)}", json={"value": value}, decode=_done)


def delete_env_var(*, name: str) -> Call[bool]:
    return _delete(path=f"/v1/env/{_id(name)}")


def list_connections() -> Call[list[Connection]]:
    return _list(path="/v1/account/connections", key="connections")


def get_connection(*, type: str) -> Call[Connection | None]:
    return Call(method="GET", path=f"/v1/account/connections/{_id(type)}", decode=_maybe)


def start_connection(*, type: str, start: ConnectionStart) -> Call[ConnectionStartResult]:
    return Call(method="POST", path=f"/v1/account/connections/{_id(type)}/start", json=start, decode=_expect)


def connect(*, type: str, code: ConnectionCode) -> Call[Connection]:
    return Call(method="PUT", path=f"/v1/account/connections/{_id(type)}", json=code, decode=_expect)


def disconnect(*, type: str) -> Call[bool]:
    return _delete(path=f"/v1/account/connections/{_id(type)}")


def list_crons() -> Call[list[Cron]]:
    return _list(path="/v1/crons", key="crons")


def create_cron(*, body: Mapping[str, object]) -> Call[Cron]:
    return Call(method="POST", path="/v1/crons", json=_compact(values=body), decode=_expect)


def get_cron(*, cron_id: str) -> Call[Cron | None]:
    return Call(method="GET", path=f"/v1/crons/{_id(cron_id)}", decode=_maybe)


def update_cron(*, cron_id: str, patch: UpdateCronInput) -> Call[Cron | None]:
    return Call(method="PATCH", path=f"/v1/crons/{_id(cron_id)}", json=patch, decode=_maybe)


def delete_cron(*, cron_id: str) -> Call[bool]:
    return _delete(path=f"/v1/crons/{_id(cron_id)}")


def list_cron_runs(*, cron_id: str, limit: int | None) -> Call[list[CronRun]]:
    return _list(path=f"/v1/crons/{_id(cron_id)}/runs" + _query(values={"limit": limit}), key="runs")


def list_repos() -> Call[list[Repo]]:
    return _list(path="/v1/repos", key="repos")


def create_repo(*, name: str, default_branch: str | None) -> Call[Repo]:
    body = _compact(values={"name": name, "defaultBranch": default_branch})

    return Call(method="POST", path="/v1/repos", json=body, decode=_expect)


def get_repo(*, repo: str) -> Call[Repo | None]:
    return Call(method="GET", path=_repo(repo=repo), decode=_maybe)


def delete_repo(*, repo: str, cascade: bool) -> Call[RepoDeleted | None]:
    return Call(method="DELETE", path=_repo(repo=repo) + ("?cascade=1" if cascade else ""), decode=_maybe)


def fork_repo(*, repo: str, name: str, ref: str | None) -> Call[Repo]:
    body = _compact(values={"name": name, "ref": ref})

    return Call(method="POST", path=_repo(repo=repo, leaf="fork"), json=body, decode=_expect)


def create_repo_token(*, repo: str, name: str | None, write: bool, ttl_seconds: int | None) -> Call[CreatedRepoToken]:
    body = _compact(values={"name": name, "write": write or None, "ttlSeconds": ttl_seconds})

    return Call(method="POST", path=_repo(repo=repo, leaf="tokens"), json=body, decode=_expect)


def list_repo_tokens(*, repo: str) -> Call[list[RepoToken]]:
    return _list(path=_repo(repo=repo, leaf="tokens"), key="tokens")


def revoke_repo_token(*, repo: str, token_id: str) -> Call[RepoToken | None]:
    return Call(method="DELETE", path=_repo(repo=repo, leaf=f"tokens/{_id(token_id)}"), decode=_maybe)


def repo_refs(*, repo: str) -> Call[RepoRefs]:
    return Call(method="GET", path=_repo(repo=repo, leaf="refs"), decode=_expect)


def repo_tree(*, repo: str, ref: str | None, path: str | None) -> Call[RepoTree]:
    query = _query(values={"ref": ref, "path": path})

    return Call(method="GET", path=_repo(repo=repo, leaf="tree") + query, decode=_expect)


def read_repo_file(*, repo: str, path: str, ref: str | None, lfs: bool) -> Call[bytes | None]:
    query = _query(values={"ref": ref, "lfs": "resolve" if lfs else None, "path": path})

    return Call(
        method="GET",
        path=_repo(repo=repo, leaf="blob") + query,
        decode=lambda r: None if r.status_code == 404 else _ok(r).content,
    )


def repo_log(*, repo: str, ref: str | None, path: str | None, limit: int | None, cursor: str | None) -> Call[RepoLog]:
    query = _query(values={"ref": ref, "path": path, "limit": limit, "cursor": cursor})

    return Call(method="GET", path=_repo(repo=repo, leaf="log") + query, decode=_expect)


def compare_repo(*, repo: str, base: str, head: str, patch: bool) -> Call[RepoComparison]:
    query = _query(values={"base": base, "head": head, "patch": "1" if patch else None})

    return Call(method="GET", path=_repo(repo=repo, leaf="compare") + query, decode=_expect)


def commit_repo(*, repo: str, body: Mapping[str, object]) -> Call[RepoCommitResult]:
    return Call(method="POST", path=_repo(repo=repo, leaf="commits"), json=_compact(values=body), decode=_expect)


def list_git_webhooks() -> Call[list[GitWebhook]]:
    return _list(path="/v1/git/webhooks", key="webhooks")


def create_git_webhook(*, url: str, repos: Sequence[str] | None) -> Call[CreatedGitWebhook]:
    body = _compact(values={"url": url, "repos": None if repos is None else list(repos)})

    return Call(method="POST", path="/v1/git/webhooks", json=body, decode=_expect)


def delete_git_webhook(*, webhook_id: str) -> Call[bool]:
    path = f"/v1/git/webhooks/{_id(webhook_id)}"

    return Call(method="DELETE", path=path, decode=lambda r: _maybe(r) is not None)


def github_runners() -> Call[GitHubRunners]:
    return Call(method="GET", path="/v1/account/github/runners", decode=_expect)


def add_github_runner(*, label: str, sandbox_id: str) -> Call[GitHubRunner]:
    body = {"label": label, "sandbox": sandbox_id}

    return Call(method="POST", path="/v1/account/github/runners", json=body, decode=_expect)


def remove_github_runner(*, label: str) -> Call[bool]:
    path = "/v1/account/github/runners"

    return Call(method="DELETE", path=path, json={"label": label}, decode=lambda r: _expect(r)["removed"])


def list_mcp(*, project: str, stage: str) -> Call[list[AccountMcp]]:
    return Call(method="GET", path=_mcp(project=project, stage=stage), decode=lambda r: _expect(r).get("servers", []))


def create_mcp(*, project: str, stage: str, server: CreateMcpInput) -> Call[AccountMcp]:
    return Call(method="POST", path=_mcp(project=project, stage=stage), json=server, decode=_expect)


def mint_mcp_upload() -> Call[str]:
    return Call(method="POST", path="/v1/mcp/uploads", decode=lambda r: _expect(r)["uploadUrl"])


def store_mcp_bundle(*, upload_url: str, bundle: bytes | str) -> Call[McpBundleUpload]:
    content = _bytes(content=bundle)

    def decode(response: httpx.Response) -> McpBundleUpload:
        return {"bundleStorageId": _expect(response)["storageId"], "sha256": hashlib.sha256(content).hexdigest()}

    return Call(
        method="POST",
        path=upload_url,
        content=content,
        headers={"Content-Type": "application/javascript"},
        authorized=False,
        decode=decode,
    )


def get_mcp(*, server_id: str) -> Call[AccountMcp | None]:
    return Call(method="GET", path=f"/v1/mcp/{_id(server_id)}", decode=_maybe)


def update_mcp(*, server_id: str, patch: UpdateMcpInput) -> Call[AccountMcp | None]:
    return Call(method="PATCH", path=f"/v1/mcp/{_id(server_id)}", json=patch, decode=_maybe)


def delete_mcp(*, server_id: str) -> Call[bool]:
    return _delete(path=f"/v1/mcp/{_id(server_id)}")


def list_policies() -> Call[list[AccountPolicy]]:
    return _list(path="/v1/policies", key="policies")


def create_policy(*, name: str, document: PolicyDocument, description: str | None) -> Call[AccountPolicy]:
    body = _compact(values={"name": name, "description": description, "document": document})

    return Call(method="POST", path="/v1/policies", json=body, decode=_expect)


def get_policy(*, policy_id: str) -> Call[AccountPolicy | None]:
    return Call(method="GET", path=f"/v1/policies/{_id(policy_id)}", decode=_maybe)


def update_policy(*, policy_id: str, patch: UpdatePolicyInput) -> Call[AccountPolicy | None]:
    return Call(method="PATCH", path=f"/v1/policies/{_id(policy_id)}", json=patch, decode=_maybe)


def delete_policy(*, policy_id: str) -> Call[bool]:
    return _delete(path=f"/v1/policies/{_id(policy_id)}")


def list_roles() -> Call[list[AccountRole]]:
    return _list(path="/v1/roles", key="roles")


def create_role(
    *, name: str, policy: PolicyDocument, project_id: str | None, stage_id: str | None
) -> Call[AccountRole]:
    body = _compact(values={"name": name, "policy": policy, "projectId": project_id, "stageId": stage_id})

    return Call(method="POST", path="/v1/roles", json=body, decode=_expect)


def get_role(*, role_id: str) -> Call[AccountRole | None]:
    return Call(method="GET", path=f"/v1/roles/{_id(role_id)}", decode=_maybe)


def update_role(*, role_id: str, patch: UpdateRoleInput) -> Call[AccountRole | None]:
    return Call(method="PATCH", path=f"/v1/roles/{_id(role_id)}", json=patch, decode=_maybe)


def delete_role(*, role_id: str) -> Call[bool]:
    return _delete(path=f"/v1/roles/{_id(role_id)}")


def list_audit(*, since: int | None, limit: int | None) -> Call[AuditPage]:
    return Call(method="GET", path="/v1/audit" + _query(values={"since": since, "limit": limit}), decode=_expect)


def verify_audit(*, from_seq: int | None, to_seq: int | None) -> Call[AuditVerification]:
    query = _query(values={"fromSeq": from_seq, "toSeq": to_seq})

    return Call(method="GET", path="/v1/audit/verify" + query, decode=_expect)


def get_audit_sink() -> Call[AuditSink | None]:
    return Call(method="GET", path="/v1/audit/sink", decode=_maybe)


def set_audit_sink(*, url: str, secret: str) -> Call[AuditSink]:
    return Call(method="PUT", path="/v1/audit/sink", json={"url": url, "secret": secret}, decode=_expect)


def delete_audit_sink() -> Call[bool]:
    return _delete(path="/v1/audit/sink")


def list_channels() -> Call[list[AccountChannel]]:
    return _list(path="/v1/channels", key="channels")


def create_channel(*, body: Mapping[str, object]) -> Call[AccountChannel]:
    return Call(method="POST", path="/v1/channels", json=_compact(values=body), decode=_expect)


def get_channel(*, channel_id: str) -> Call[AccountChannel | None]:
    return Call(method="GET", path=f"/v1/channels/{_id(channel_id)}", decode=_maybe)


def update_channel(*, channel_id: str, patch: UpdateChannelInput) -> Call[AccountChannel | None]:
    return Call(method="PATCH", path=f"/v1/channels/{_id(channel_id)}", json=patch, decode=_maybe)


def delete_channel(*, channel_id: str) -> Call[bool]:
    return _delete(path=f"/v1/channels/{_id(channel_id)}")


def list_skills() -> Call[list[Skill]]:
    return _list(path="/v1/skills", key="skills")


def create_skill(*, skill: SkillUploadInput) -> Call[Skill]:
    return Call(method="POST", path="/v1/skills", json=skill, decode=_expect)


def get_skill(*, name: str) -> Call[Skill | None]:
    return Call(method="GET", path=f"/v1/skills/{_id(name)}", decode=_maybe)


def upload_skill(*, name: str, skill: SkillUploadInput) -> Call[Skill]:
    return Call(method="PUT", path=f"/v1/skills/{_id(name)}", json=skill, decode=_expect)


def delete_skill(*, name: str) -> Call[bool]:
    return _delete(path=f"/v1/skills/{_id(name)}")


def list_machines() -> Call[list[AccountMachine]]:
    return _list(path="/v1/machines", key="machines")


def register_machine(*, sandbox_id: str, public_key: str, rotate: bool) -> Call[AccountMachine]:
    body = _compact(values={"publicKey": public_key, "rotate": rotate or None})

    return Call(method="PUT", path=f"/v1/machines/{_id(sandbox_id)}", json=body, decode=_expect)


def set_machine_agents(*, sandbox_id: str, allowed_agents: Sequence[str]) -> Call[AccountMachine | None]:
    body = {"allowedAgents": list(allowed_agents)}

    return Call(method="PATCH", path=f"/v1/machines/{_id(sandbox_id)}", json=body, decode=_maybe)


def revoke_machine(*, sandbox_id: str) -> Call[bool]:
    return _delete(path=f"/v1/machines/{_id(sandbox_id)}", key="revoked")


def open_observability_session(*, project: str, stage: str) -> Call[ObservabilitySession]:
    body = {"project": project, "stage": stage}

    return Call(method="POST", path="/v1/account/observability-session", json=body, decode=_expect)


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


def _delete(*, path: str, key: str = "deleted") -> Call[Any]:
    return Call(method="DELETE", path=path, decode=lambda r: _key_or(r, key=key, default=False))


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


def _list(*, path: str, key: str) -> Call[Any]:
    return Call(method="GET", path=path, decode=lambda r: _key_or(r, key=key, default=[]))


def _maybe(response: httpx.Response) -> Any:
    return None if response.status_code == 404 else _expect(response)


def _mcp(*, project: str, stage: str) -> str:
    return "/v1/mcp" + _query(values={"project": project, "stage": stage})


def _ok(response: httpx.Response) -> httpx.Response:
    if not response.is_success:
        raise BroodsApiError.from_response(response)

    return response


def _query(*, values: Mapping[str, str | int | None]) -> str:
    present = {key: str(value) for key, value in values.items() if value is not None}

    return f"?{urlencode(present)}" if present else ""


def _repo(*, repo: str, leaf: str | None = None) -> str:
    return f"/v1/repos/{_id(repo)}" + (f"/{leaf}" if leaf else "")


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


def _sandbox_file(*, sandbox_id: str, reservation_key: str, path: str) -> str:
    return _sandbox(sandbox_id=sandbox_id, action="files") + _query(
        values={"reservationKey": reservation_key, "path": path}
    )


def _status_url(*, base_url: str, run: str | RunAccepted) -> str:
    if not isinstance(run, str):
        return run["statusUrl"]
    if run.startswith(("http://", "https://")):
        return run

    return f"{base_url}/v1/runs/{_id(run)}"


def _workspace(*, workspace_id: str, leaf: str | None = None) -> str:
    return f"/v1/workspaces/{_id(workspace_id)}" + (f"/{leaf}" if leaf else "")
