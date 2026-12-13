"""The sync `Broods` client and the async `AsyncBroods` client. Both send the same requests."""

import asyncio
import os
import time
from collections.abc import AsyncIterator, Iterator, Mapping, Sequence
from types import TracebackType
from typing import TypeVar

import httpx

from broods import _operations as ops
from broods._errors import BroodsTimeoutError
from broods.agent_tools import AgentTools, build_agent_tools
from broods.types import (
    AccountAgent,
    AccountKey,
    AccountSandbox,
    AccountWorkspace,
    BroodsAccount,
    ConfigInput,
    CreateAgentResult,
    CreatedKey,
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

T = TypeVar("T")
_CREDENTIAL_ENV = ("BROODS_SESSION_TOKEN", "BROODS_ACCOUNT_SECRET", "BROODS_API_KEY")


# Holds one HTTP connection pool; use it as a context manager or call `close()`.
class Broods:
    """Sync client for the Broods account API and agent runs.

    Lookups, updates and deletes return None or False on a 404. Any other refusal raises
    `BroodsApiError`; no answer in time raises `BroodsTimeoutError`.
    """

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        timeout: float = ops.DEFAULT_TIMEOUT,
        retries: int = ops.DEFAULT_RETRIES,
        http_client: httpx.Client | None = None,
    ) -> None:
        """Read `api_key` and `base_url` from the environment when not given."""
        self._base_url, self._headers = _settings(api_key=api_key, base_url=base_url)
        self._timeout = timeout
        self._retries = retries
        self._http = http_client or httpx.Client()

    def __enter__(self) -> "Broods":
        """Return the client; leaving the block closes it."""
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        """Close the connection pool."""
        self.close()

    def close(self) -> None:
        """Close the connection pool."""
        self._http.close()

    def agent_tools(
        self,
        workspace_id: str,
        *,
        sandbox_id: str | None = None,
        reservation_key: str | None = None,
    ) -> AgentTools:
        """File tools on one workspace, plus `run_bash` when given a sandbox reservation."""
        return build_agent_tools(
            client=self,
            workspace_id=workspace_id,
            sandbox_id=sandbox_id,
            reservation_key=reservation_key,
        )

    def get_account(self) -> BroodsAccount:
        """The account the key belongs to."""
        return self._call(ops.account())

    def list_workspaces(self) -> list[AccountWorkspace]:
        """Every workspace on the account."""
        return self._call(ops.list_workspaces())

    def create_workspace(
        self, *, name: str, description: str | None = None, config: ConfigInput | None = None
    ) -> AccountWorkspace:
        """Create a workspace."""
        return self._call(ops.create_workspace(name=name, description=description, config=config))

    def get_workspace(self, workspace_id: str) -> AccountWorkspace | None:
        """One workspace with its disk status, or None."""
        return self._call(ops.get_workspace(workspace_id=workspace_id))

    def relist_workspace(self, workspace_id: str) -> AccountWorkspace:
        """List an own-bucket workspace's bucket now and answer it with its disk status."""
        return self._call(ops.relist_workspace(workspace_id=workspace_id))

    def update_workspace(self, workspace_id: str, patch: UpdateWorkspaceInput) -> AccountWorkspace | None:
        """Change a workspace's name, description or config."""
        return self._call(ops.update_workspace(workspace_id=workspace_id, patch=patch))

    def delete_workspace(self, workspace_id: str, *, purge: bool = False) -> bool:
        """Delete a workspace. Its files stay in the trash for 7 days unless `purge` is set."""
        return self._call(ops.delete_workspace(workspace_id=workspace_id, purge=purge))

    def list_workspace_files(self, workspace_id: str) -> list[WorkspaceFileEntry]:
        """Every file and folder in a workspace."""
        return self._call(ops.list_workspace_files(workspace_id=workspace_id))

    def list_workspace_files_page(
        self,
        workspace_id: str,
        *,
        prefix: str | None = None,
        delimiter: str | None = None,
        limit: int = 1000,
        cursor: str | None = None,
    ) -> WorkspaceFilesPage:
        """One page of files under `prefix`, sorted by path. `delimiter="/"` lists one level."""
        return self._call(
            ops.list_workspace_files_page(
                workspace_id=workspace_id, prefix=prefix, delimiter=delimiter, limit=limit, cursor=cursor
            )
        )

    def read_workspace_file(
        self, workspace_id: str, path: str, *, start: int | None = None, end: int | None = None
    ) -> bytes | None:
        """A file's bytes, or the range `start` to `end` inclusive. None when missing."""
        return self._call(ops.read_workspace_file(workspace_id=workspace_id, path=path, start=start, end=end))

    def stat_workspace_file(self, workspace_id: str, path: str) -> WorkspaceFileStat | None:
        """A file's size and etag, or None when missing."""
        return self._call(ops.stat_workspace_file(workspace_id=workspace_id, path=path))

    def write_workspace_file(
        self,
        workspace_id: str,
        path: str,
        content: bytes | str,
        *,
        mode: int | None = None,
        uid: int | None = None,
        gid: int | None = None,
        if_match: str | None = None,
    ) -> None:
        """Write a whole file, up to 64 MiB. `if_match` refuses the write if the file changed."""
        self._call(
            ops.write_workspace_file(
                workspace_id=workspace_id,
                path=path,
                content=content,
                mode=mode,
                uid=uid,
                gid=gid,
                if_match=if_match,
            )
        )

    def append_workspace_file(self, workspace_id: str, path: str, content: bytes | str) -> None:
        """Append to a file, creating it. Concurrent appends never overwrite each other."""
        self._call(ops.append_workspace_file(workspace_id=workspace_id, path=path, content=content))

    def upload_workspace_file(
        self, workspace_id: str, path: str, content: bytes | str, *, content_type: str | None = None
    ) -> WorkspaceFileEntry:
        """Upload a small file in one JSON call and return its entry."""
        return self._call(
            ops.upload_workspace_file(
                workspace_id=workspace_id, path=path, content=content, content_type=content_type
            )
        )

    def delete_workspace_files(self, workspace_id: str, paths: Sequence[str]) -> list[WorkspaceDeleteResult]:
        """Delete up to 2000 paths. A missing path is its own row, not an error."""
        return self._call(ops.delete_workspace_files(workspace_id=workspace_id, paths=paths))

    def delete_workspace_file(self, workspace_id: str, path: str) -> int:
        """Delete a file or folder and return how many entries went."""
        return self._call(ops.delete_workspace_file(workspace_id=workspace_id, path=path))

    def rename_workspace_file(self, workspace_id: str, path: str, new_path: str) -> int:
        """Move a file or folder and return how many entries moved."""
        return self._call(ops.rename_workspace_file(workspace_id=workspace_id, path=path, new_path=new_path))

    def get_workspace_file_url(self, workspace_id: str, path: str) -> str | None:
        """A short-lived download URL for one file, or None."""
        return self._call(ops.get_workspace_file_url(workspace_id=workspace_id, path=path))

    def create_workspace_download_link(
        self,
        workspace_id: str,
        path: str,
        *,
        expires_in_seconds: int | None = None,
        inline: bool | None = None,
    ) -> WorkspaceLink | None:
        """A link anyone holding it can download one file from, until it expires."""
        return self._call(
            ops.create_workspace_link(
                base_url=self._base_url,
                workspace_id=workspace_id,
                path=path,
                kind="download",
                expires_in_seconds=expires_in_seconds,
                inline=inline,
            )
        )

    def create_workspace_upload_link(
        self, workspace_id: str, path: str, *, expires_in_seconds: int | None = None
    ) -> WorkspaceLink | None:
        """A link anyone holding it can PUT one file to, up to 64 MiB, until it expires."""
        return self._call(
            ops.create_workspace_link(
                base_url=self._base_url,
                workspace_id=workspace_id,
                path=path,
                kind="upload",
                expires_in_seconds=expires_in_seconds,
                inline=None,
            )
        )

    def list_workspace_checkpoints(self, workspace_id: str) -> WorkspaceCheckpoints:
        """A workspace's checkpoints, newest first."""
        return self._call(ops.list_workspace_checkpoints(workspace_id=workspace_id))

    def create_workspace_checkpoint(self, workspace_id: str, name: str | None = None) -> WorkspaceCheckpoint:
        """Checkpoint the workspace. Without a name it is called `checkpoint-<UTC time>`."""
        return self._call(ops.create_workspace_checkpoint(workspace_id=workspace_id, name=name))

    def delete_workspace_checkpoint(self, workspace_id: str, name: str) -> bool:
        """Delete one checkpoint."""
        return self._call(ops.delete_workspace_checkpoint(workspace_id=workspace_id, name=name))

    def fork_workspace_checkpoint(
        self, workspace_id: str, checkpoint: str, *, name: str | None = None
    ) -> WorkspaceFork:
        """A new workspace whose files start as the checkpoint holds them."""
        return self._call(
            ops.fork_workspace_checkpoint(workspace_id=workspace_id, checkpoint=checkpoint, name=name)
        )

    def restore_workspace_checkpoint(self, workspace_id: str, name: str) -> WorkspaceRestore:
        """Checkpoint live, then put the workspace back as checkpoint `name` holds it."""
        return self._call(ops.restore_workspace_checkpoint(workspace_id=workspace_id, name=name))

    def list_workspace_changes(self, workspace_id: str, name: str, *, to: str | None = None) -> WorkspaceChanges:
        """Paths changed since checkpoint `name`, up to live or to checkpoint `to`."""
        return self._call(ops.list_workspace_changes(workspace_id=workspace_id, name=name, to=to))

    def read_workspace_usage(self, workspace_id: str, range: str = "30d") -> WorkspaceUsage | None:
        """Bytes the workspace held at each daily snapshot in `range`."""
        return self._call(ops.read_workspace_usage(workspace_id=workspace_id, range=range))

    def read_usage(self, *, project: str, stage: str, range: str = "7d") -> StageUsage | None:
        """Token, call and compute totals for one project stage."""
        return self._call(ops.read_usage(project=project, stage=stage, range=range))

    def list_agents(self) -> list[AccountAgent]:
        """Every agent on the account."""
        return self._call(ops.list_agents())

    def create_agent(
        self, *, name: str, config: ConfigInput, description: str | None = None
    ) -> CreateAgentResult:
        """Create an agent from its config."""
        return self._call(ops.create_agent(name=name, config=config, description=description))

    def get_agent(self, agent_id: str) -> AccountAgent | None:
        """One agent, or None."""
        return self._call(ops.get_agent(agent_id=agent_id))

    def update_agent(self, agent_id: str, patch: UpdateAgentInput) -> AccountAgent | None:
        """Change an agent's name, description or config."""
        return self._call(ops.update_agent(agent_id=agent_id, patch=patch))

    def delete_agent(self, agent_id: str) -> bool:
        """Delete an agent."""
        return self._call(ops.delete_agent(agent_id=agent_id))

    def list_keys(self) -> list[AccountKey]:
        """Scoped keys. The account key itself is not listed."""
        return self._call(ops.list_keys())

    def create_key(
        self,
        *,
        actions: Sequence[str],
        expires_in_seconds: int,
        name: str | None = None,
        description: str | None = None,
        project: str | None = None,
        stage: str | None = None,
    ) -> CreatedKey:
        """Mint a key allowed only `actions`, optionally pinned to one stage. `token` shows once."""
        return self._call(
            ops.create_key(
                actions=actions,
                expires_in_seconds=expires_in_seconds,
                name=name,
                description=description,
                project=project,
                stage=stage,
            )
        )

    def revoke_key(self, key_id: str) -> bool:
        """Revoke a key. It stops authenticating at once."""
        return self._call(ops.revoke_key(key_id=key_id))

    def list_sandboxes(self) -> list[AccountSandbox]:
        """Every sandbox config on the account."""
        return self._call(ops.list_sandboxes())

    def create_sandbox(
        self, *, name: str, description: str | None = None, config: ConfigInput | None = None
    ) -> AccountSandbox:
        """Create a sandbox config."""
        return self._call(ops.create_sandbox(name=name, description=description, config=config))

    def get_sandbox(self, sandbox_id: str) -> AccountSandbox | None:
        """One sandbox config, or None."""
        return self._call(ops.get_sandbox(sandbox_id=sandbox_id))

    def update_sandbox(self, sandbox_id: str, patch: UpdateSandboxInput) -> AccountSandbox | None:
        """Change a sandbox config's name, description or config."""
        return self._call(ops.update_sandbox(sandbox_id=sandbox_id, patch=patch))

    def delete_sandbox(self, sandbox_id: str) -> bool:
        """Delete a sandbox config."""
        return self._call(ops.delete_sandbox(sandbox_id=sandbox_id))

    def list_sandbox_instances(
        self, *, sandbox_id: str | None = None, project: str | None = None, stage: str | None = None
    ) -> list[SandboxInstance]:
        """Live reservations, narrowed by sandbox or stage."""
        return self._call(ops.list_sandbox_instances(sandbox_id=sandbox_id, project=project, stage=stage))

    def exec_sandbox(
        self,
        sandbox_id: str,
        reservation_key: str,
        code: str,
        *,
        timeout_seconds: int | None = None,
        output_limit_bytes: int | None = None,
    ) -> SandboxExecResult:
        """Run bash on a live reservation. A non-zero exit is `ok: False`, not an error."""
        return self._call(
            ops.exec_sandbox(
                sandbox_id=sandbox_id,
                reservation_key=reservation_key,
                code=code,
                timeout_seconds=timeout_seconds,
                output_limit_bytes=output_limit_bytes,
            )
        )

    def refresh_sandbox(self, sandbox_id: str, reservation_key: str) -> SandboxRefreshResult:
        """Ask the provider for the reservation's state and record it."""
        return self._call(ops.refresh_sandbox(sandbox_id=sandbox_id, reservation_key=reservation_key))

    def suspend_sandbox(self, sandbox_id: str, reservation_key: str) -> SandboxLifecycleResult:
        """Suspend a reservation."""
        return self._call(ops.lifecycle_sandbox(sandbox_id=sandbox_id, reservation_key=reservation_key, action="suspend"))

    def resume_sandbox(self, sandbox_id: str, reservation_key: str) -> SandboxLifecycleResult:
        """Resume a suspended reservation."""
        return self._call(ops.lifecycle_sandbox(sandbox_id=sandbox_id, reservation_key=reservation_key, action="resume"))

    def terminate_sandbox(self, sandbox_id: str, reservation_key: str) -> SandboxLifecycleResult:
        """Terminate a reservation."""
        return self._call(
            ops.lifecycle_sandbox(sandbox_id=sandbox_id, reservation_key=reservation_key, action="terminate")
        )

    def snapshot_sandbox(self, sandbox_id: str, reservation_key: str, name: str) -> SandboxSnapshotResult:
        """Snapshot a reservation's machine under `name`."""
        return self._call(ops.snapshot_sandbox(sandbox_id=sandbox_id, reservation_key=reservation_key, name=name))

    def run(
        self,
        agent_id: str,
        *,
        input: str | None = None,
        events: Sequence[Mapping[str, object]] | None = None,
        conversation_key: str | None = None,
        event_id: str | None = None,
        mode: RunMode | None = None,
        idempotency_key: str | None = None,
    ) -> RunResult:
        """Run an agent, wait for it to finish and return its text. A failed run raises."""
        result: RunResult = {"text": "", "events": [], "output": None}
        for part in self.stream(
            agent_id,
            input=input,
            events=events,
            conversation_key=conversation_key,
            event_id=event_id,
            mode=mode,
            idempotency_key=idempotency_key,
        ):
            ops.add_part(result=result, part=part)

        return result

    def stream(
        self,
        agent_id: str,
        *,
        input: str | None = None,
        events: Sequence[Mapping[str, object]] | None = None,
        conversation_key: str | None = None,
        event_id: str | None = None,
        mode: RunMode | None = None,
        idempotency_key: str | None = None,
    ) -> Iterator[StreamPart]:
        """Run an agent and yield each frame as it streams. An error frame raises."""
        body = ops.run_body(
            agent_id=agent_id,
            input=input,
            events=events,
            conversation_key=conversation_key,
            event_id=event_id,
            mode=mode,
            idempotency_key=idempotency_key,
            prefix="py",
        )
        response = self._send(self._request(ops.stream_run(body=body)))
        try:
            if response.status_code != 200:
                response.read()
                ops.check_stream(response)
            for line in response.iter_lines():
                part = ops.stream_part(line)
                if part is not None:
                    yield part
        finally:
            response.close()

    def run_async(
        self,
        agent_id: str,
        *,
        input: str | None = None,
        events: Sequence[Mapping[str, object]] | None = None,
        conversation_key: str | None = None,
        event_id: str | None = None,
        mode: RunMode | None = None,
        idempotency_key: str | None = None,
    ) -> RunAccepted:
        """Start a run in the background. Poll it with `get_async_status` or `wait_for_async_status`."""
        body = ops.run_body(
            agent_id=agent_id,
            input=input,
            events=events,
            conversation_key=conversation_key,
            event_id=event_id,
            mode=mode,
            idempotency_key=idempotency_key,
            prefix="async",
        )

        return self._call(ops.run_async(body=body))

    def get_async_status(self, run: str | RunAccepted) -> RunStatus:
        """A run's state, by run id, status URL or the `run_async` result."""
        return self._call(ops.get_async_status(base_url=self._base_url, run=run))

    def wait_for_async_status(
        self, run: str | RunAccepted, *, interval: float = 2.0, timeout: float = 180.0
    ) -> RunStatus:
        """Poll until the run completes, fails, expires or waits on a person."""
        deadline = time.monotonic() + timeout
        while True:
            status = self.get_async_status(run)
            if status["status"] in ops.RUN_SETTLED:
                return status
            if time.monotonic() + interval > deadline:
                raise BroodsTimeoutError(f"Run did not settle within {timeout} s")
            time.sleep(interval)

    def _call(self, call: ops.Call[T]) -> T:
        response = self._send(self._request(call))
        try:
            response.read()

            return call.decode(response)
        finally:
            response.close()

    def _request(self, call: ops.Call[object]) -> httpx.Request:
        return self._http.build_request(
            method=call.method,
            url=_url(base_url=self._base_url, path=call.path),
            json=call.json,
            content=call.content,
            headers={**self._headers, **call.headers},
            timeout=self._timeout,
        )

    def _send(self, request: httpx.Request) -> httpx.Response:
        attempt = 0
        while True:
            try:
                response = self._http.send(request, stream=True)
            except httpx.TransportError as error:
                delay = ops.retry_delay(method=request.method, attempt=attempt, retries=self._retries, response=None)
                if delay is None and isinstance(error, httpx.TimeoutException):
                    raise BroodsTimeoutError(_late(request=request, timeout=self._timeout)) from error
                if delay is None:
                    raise
            else:
                delay = ops.retry_delay(
                    method=request.method, attempt=attempt, retries=self._retries, response=response
                )
                if delay is None:
                    return response
                response.close()
            time.sleep(delay)
            attempt += 1


# Same methods as `Broods`, each awaited; use `async with` or call `aclose()`.
class AsyncBroods:
    """Async client for the Broods account API and agent runs. See `Broods` for each method."""

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        timeout: float = ops.DEFAULT_TIMEOUT,
        retries: int = ops.DEFAULT_RETRIES,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        """Read `api_key` and `base_url` from the environment when not given."""
        self._base_url, self._headers = _settings(api_key=api_key, base_url=base_url)
        self._timeout = timeout
        self._retries = retries
        self._http = http_client or httpx.AsyncClient()

    async def __aenter__(self) -> "AsyncBroods":
        """Return the client; leaving the block closes it."""
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        """Close the connection pool."""
        await self.aclose()

    async def aclose(self) -> None:
        """Close the connection pool."""
        await self._http.aclose()

    async def get_account(self) -> BroodsAccount:
        """The account the key belongs to."""
        return await self._call(ops.account())

    async def list_workspaces(self) -> list[AccountWorkspace]:
        """Every workspace on the account."""
        return await self._call(ops.list_workspaces())

    async def create_workspace(
        self, *, name: str, description: str | None = None, config: ConfigInput | None = None
    ) -> AccountWorkspace:
        """Create a workspace."""
        return await self._call(ops.create_workspace(name=name, description=description, config=config))

    async def get_workspace(self, workspace_id: str) -> AccountWorkspace | None:
        """One workspace with its disk status, or None."""
        return await self._call(ops.get_workspace(workspace_id=workspace_id))

    async def relist_workspace(self, workspace_id: str) -> AccountWorkspace:
        """List an own-bucket workspace's bucket now and answer it with its disk status."""
        return await self._call(ops.relist_workspace(workspace_id=workspace_id))

    async def update_workspace(self, workspace_id: str, patch: UpdateWorkspaceInput) -> AccountWorkspace | None:
        """Change a workspace's name, description or config."""
        return await self._call(ops.update_workspace(workspace_id=workspace_id, patch=patch))

    async def delete_workspace(self, workspace_id: str, *, purge: bool = False) -> bool:
        """Delete a workspace. Its files stay in the trash for 7 days unless `purge` is set."""
        return await self._call(ops.delete_workspace(workspace_id=workspace_id, purge=purge))

    async def list_workspace_files(self, workspace_id: str) -> list[WorkspaceFileEntry]:
        """Every file and folder in a workspace."""
        return await self._call(ops.list_workspace_files(workspace_id=workspace_id))

    async def list_workspace_files_page(
        self,
        workspace_id: str,
        *,
        prefix: str | None = None,
        delimiter: str | None = None,
        limit: int = 1000,
        cursor: str | None = None,
    ) -> WorkspaceFilesPage:
        """One page of files under `prefix`, sorted by path. `delimiter="/"` lists one level."""
        return await self._call(
            ops.list_workspace_files_page(
                workspace_id=workspace_id, prefix=prefix, delimiter=delimiter, limit=limit, cursor=cursor
            )
        )

    async def read_workspace_file(
        self, workspace_id: str, path: str, *, start: int | None = None, end: int | None = None
    ) -> bytes | None:
        """A file's bytes, or the range `start` to `end` inclusive. None when missing."""
        return await self._call(ops.read_workspace_file(workspace_id=workspace_id, path=path, start=start, end=end))

    async def stat_workspace_file(self, workspace_id: str, path: str) -> WorkspaceFileStat | None:
        """A file's size and etag, or None when missing."""
        return await self._call(ops.stat_workspace_file(workspace_id=workspace_id, path=path))

    async def write_workspace_file(
        self,
        workspace_id: str,
        path: str,
        content: bytes | str,
        *,
        mode: int | None = None,
        uid: int | None = None,
        gid: int | None = None,
        if_match: str | None = None,
    ) -> None:
        """Write a whole file, up to 64 MiB. `if_match` refuses the write if the file changed."""
        await self._call(
            ops.write_workspace_file(
                workspace_id=workspace_id,
                path=path,
                content=content,
                mode=mode,
                uid=uid,
                gid=gid,
                if_match=if_match,
            )
        )

    async def append_workspace_file(self, workspace_id: str, path: str, content: bytes | str) -> None:
        """Append to a file, creating it. Concurrent appends never overwrite each other."""
        await self._call(ops.append_workspace_file(workspace_id=workspace_id, path=path, content=content))

    async def upload_workspace_file(
        self, workspace_id: str, path: str, content: bytes | str, *, content_type: str | None = None
    ) -> WorkspaceFileEntry:
        """Upload a small file in one JSON call and return its entry."""
        return await self._call(
            ops.upload_workspace_file(
                workspace_id=workspace_id, path=path, content=content, content_type=content_type
            )
        )

    async def delete_workspace_files(self, workspace_id: str, paths: Sequence[str]) -> list[WorkspaceDeleteResult]:
        """Delete up to 2000 paths. A missing path is its own row, not an error."""
        return await self._call(ops.delete_workspace_files(workspace_id=workspace_id, paths=paths))

    async def delete_workspace_file(self, workspace_id: str, path: str) -> int:
        """Delete a file or folder and return how many entries went."""
        return await self._call(ops.delete_workspace_file(workspace_id=workspace_id, path=path))

    async def rename_workspace_file(self, workspace_id: str, path: str, new_path: str) -> int:
        """Move a file or folder and return how many entries moved."""
        return await self._call(ops.rename_workspace_file(workspace_id=workspace_id, path=path, new_path=new_path))

    async def get_workspace_file_url(self, workspace_id: str, path: str) -> str | None:
        """A short-lived download URL for one file, or None."""
        return await self._call(ops.get_workspace_file_url(workspace_id=workspace_id, path=path))

    async def create_workspace_download_link(
        self,
        workspace_id: str,
        path: str,
        *,
        expires_in_seconds: int | None = None,
        inline: bool | None = None,
    ) -> WorkspaceLink | None:
        """A link anyone holding it can download one file from, until it expires."""
        return await self._call(
            ops.create_workspace_link(
                base_url=self._base_url,
                workspace_id=workspace_id,
                path=path,
                kind="download",
                expires_in_seconds=expires_in_seconds,
                inline=inline,
            )
        )

    async def create_workspace_upload_link(
        self, workspace_id: str, path: str, *, expires_in_seconds: int | None = None
    ) -> WorkspaceLink | None:
        """A link anyone holding it can PUT one file to, up to 64 MiB, until it expires."""
        return await self._call(
            ops.create_workspace_link(
                base_url=self._base_url,
                workspace_id=workspace_id,
                path=path,
                kind="upload",
                expires_in_seconds=expires_in_seconds,
                inline=None,
            )
        )

    async def list_workspace_checkpoints(self, workspace_id: str) -> WorkspaceCheckpoints:
        """A workspace's checkpoints, newest first."""
        return await self._call(ops.list_workspace_checkpoints(workspace_id=workspace_id))

    async def create_workspace_checkpoint(self, workspace_id: str, name: str | None = None) -> WorkspaceCheckpoint:
        """Checkpoint the workspace. Without a name it is called `checkpoint-<UTC time>`."""
        return await self._call(ops.create_workspace_checkpoint(workspace_id=workspace_id, name=name))

    async def delete_workspace_checkpoint(self, workspace_id: str, name: str) -> bool:
        """Delete one checkpoint."""
        return await self._call(ops.delete_workspace_checkpoint(workspace_id=workspace_id, name=name))

    async def fork_workspace_checkpoint(
        self, workspace_id: str, checkpoint: str, *, name: str | None = None
    ) -> WorkspaceFork:
        """A new workspace whose files start as the checkpoint holds them."""
        return await self._call(
            ops.fork_workspace_checkpoint(workspace_id=workspace_id, checkpoint=checkpoint, name=name)
        )

    async def restore_workspace_checkpoint(self, workspace_id: str, name: str) -> WorkspaceRestore:
        """Checkpoint live, then put the workspace back as checkpoint `name` holds it."""
        return await self._call(ops.restore_workspace_checkpoint(workspace_id=workspace_id, name=name))

    async def list_workspace_changes(
        self, workspace_id: str, name: str, *, to: str | None = None
    ) -> WorkspaceChanges:
        """Paths changed since checkpoint `name`, up to live or to checkpoint `to`."""
        return await self._call(ops.list_workspace_changes(workspace_id=workspace_id, name=name, to=to))

    async def read_workspace_usage(self, workspace_id: str, range: str = "30d") -> WorkspaceUsage | None:
        """Bytes the workspace held at each daily snapshot in `range`."""
        return await self._call(ops.read_workspace_usage(workspace_id=workspace_id, range=range))

    async def read_usage(self, *, project: str, stage: str, range: str = "7d") -> StageUsage | None:
        """Token, call and compute totals for one project stage."""
        return await self._call(ops.read_usage(project=project, stage=stage, range=range))

    async def list_agents(self) -> list[AccountAgent]:
        """Every agent on the account."""
        return await self._call(ops.list_agents())

    async def create_agent(
        self, *, name: str, config: ConfigInput, description: str | None = None
    ) -> CreateAgentResult:
        """Create an agent from its config."""
        return await self._call(ops.create_agent(name=name, config=config, description=description))

    async def get_agent(self, agent_id: str) -> AccountAgent | None:
        """One agent, or None."""
        return await self._call(ops.get_agent(agent_id=agent_id))

    async def update_agent(self, agent_id: str, patch: UpdateAgentInput) -> AccountAgent | None:
        """Change an agent's name, description or config."""
        return await self._call(ops.update_agent(agent_id=agent_id, patch=patch))

    async def delete_agent(self, agent_id: str) -> bool:
        """Delete an agent."""
        return await self._call(ops.delete_agent(agent_id=agent_id))

    async def list_keys(self) -> list[AccountKey]:
        """Scoped keys. The account key itself is not listed."""
        return await self._call(ops.list_keys())

    async def create_key(
        self,
        *,
        actions: Sequence[str],
        expires_in_seconds: int,
        name: str | None = None,
        description: str | None = None,
        project: str | None = None,
        stage: str | None = None,
    ) -> CreatedKey:
        """Mint a key allowed only `actions`, optionally pinned to one stage. `token` shows once."""
        return await self._call(
            ops.create_key(
                actions=actions,
                expires_in_seconds=expires_in_seconds,
                name=name,
                description=description,
                project=project,
                stage=stage,
            )
        )

    async def revoke_key(self, key_id: str) -> bool:
        """Revoke a key. It stops authenticating at once."""
        return await self._call(ops.revoke_key(key_id=key_id))

    async def list_sandboxes(self) -> list[AccountSandbox]:
        """Every sandbox config on the account."""
        return await self._call(ops.list_sandboxes())

    async def create_sandbox(
        self, *, name: str, description: str | None = None, config: ConfigInput | None = None
    ) -> AccountSandbox:
        """Create a sandbox config."""
        return await self._call(ops.create_sandbox(name=name, description=description, config=config))

    async def get_sandbox(self, sandbox_id: str) -> AccountSandbox | None:
        """One sandbox config, or None."""
        return await self._call(ops.get_sandbox(sandbox_id=sandbox_id))

    async def update_sandbox(self, sandbox_id: str, patch: UpdateSandboxInput) -> AccountSandbox | None:
        """Change a sandbox config's name, description or config."""
        return await self._call(ops.update_sandbox(sandbox_id=sandbox_id, patch=patch))

    async def delete_sandbox(self, sandbox_id: str) -> bool:
        """Delete a sandbox config."""
        return await self._call(ops.delete_sandbox(sandbox_id=sandbox_id))

    async def list_sandbox_instances(
        self, *, sandbox_id: str | None = None, project: str | None = None, stage: str | None = None
    ) -> list[SandboxInstance]:
        """Live reservations, narrowed by sandbox or stage."""
        return await self._call(ops.list_sandbox_instances(sandbox_id=sandbox_id, project=project, stage=stage))

    async def exec_sandbox(
        self,
        sandbox_id: str,
        reservation_key: str,
        code: str,
        *,
        timeout_seconds: int | None = None,
        output_limit_bytes: int | None = None,
    ) -> SandboxExecResult:
        """Run bash on a live reservation. A non-zero exit is `ok: False`, not an error."""
        return await self._call(
            ops.exec_sandbox(
                sandbox_id=sandbox_id,
                reservation_key=reservation_key,
                code=code,
                timeout_seconds=timeout_seconds,
                output_limit_bytes=output_limit_bytes,
            )
        )

    async def refresh_sandbox(self, sandbox_id: str, reservation_key: str) -> SandboxRefreshResult:
        """Ask the provider for the reservation's state and record it."""
        return await self._call(ops.refresh_sandbox(sandbox_id=sandbox_id, reservation_key=reservation_key))

    async def suspend_sandbox(self, sandbox_id: str, reservation_key: str) -> SandboxLifecycleResult:
        """Suspend a reservation."""
        return await self._call(
            ops.lifecycle_sandbox(sandbox_id=sandbox_id, reservation_key=reservation_key, action="suspend")
        )

    async def resume_sandbox(self, sandbox_id: str, reservation_key: str) -> SandboxLifecycleResult:
        """Resume a suspended reservation."""
        return await self._call(
            ops.lifecycle_sandbox(sandbox_id=sandbox_id, reservation_key=reservation_key, action="resume")
        )

    async def terminate_sandbox(self, sandbox_id: str, reservation_key: str) -> SandboxLifecycleResult:
        """Terminate a reservation."""
        return await self._call(
            ops.lifecycle_sandbox(sandbox_id=sandbox_id, reservation_key=reservation_key, action="terminate")
        )

    async def snapshot_sandbox(self, sandbox_id: str, reservation_key: str, name: str) -> SandboxSnapshotResult:
        """Snapshot a reservation's machine under `name`."""
        return await self._call(
            ops.snapshot_sandbox(sandbox_id=sandbox_id, reservation_key=reservation_key, name=name)
        )

    async def run(
        self,
        agent_id: str,
        *,
        input: str | None = None,
        events: Sequence[Mapping[str, object]] | None = None,
        conversation_key: str | None = None,
        event_id: str | None = None,
        mode: RunMode | None = None,
        idempotency_key: str | None = None,
    ) -> RunResult:
        """Run an agent, wait for it to finish and return its text. A failed run raises."""
        result: RunResult = {"text": "", "events": [], "output": None}
        async for part in self.stream(
            agent_id,
            input=input,
            events=events,
            conversation_key=conversation_key,
            event_id=event_id,
            mode=mode,
            idempotency_key=idempotency_key,
        ):
            ops.add_part(result=result, part=part)

        return result

    async def stream(
        self,
        agent_id: str,
        *,
        input: str | None = None,
        events: Sequence[Mapping[str, object]] | None = None,
        conversation_key: str | None = None,
        event_id: str | None = None,
        mode: RunMode | None = None,
        idempotency_key: str | None = None,
    ) -> AsyncIterator[StreamPart]:
        """Run an agent and yield each frame as it streams. An error frame raises."""
        body = ops.run_body(
            agent_id=agent_id,
            input=input,
            events=events,
            conversation_key=conversation_key,
            event_id=event_id,
            mode=mode,
            idempotency_key=idempotency_key,
            prefix="py",
        )
        response = await self._send(self._request(ops.stream_run(body=body)))
        try:
            if response.status_code != 200:
                await response.aread()
                ops.check_stream(response)
            async for line in response.aiter_lines():
                part = ops.stream_part(line)
                if part is not None:
                    yield part
        finally:
            await response.aclose()

    async def run_async(
        self,
        agent_id: str,
        *,
        input: str | None = None,
        events: Sequence[Mapping[str, object]] | None = None,
        conversation_key: str | None = None,
        event_id: str | None = None,
        mode: RunMode | None = None,
        idempotency_key: str | None = None,
    ) -> RunAccepted:
        """Start a run in the background. Poll it with `get_async_status` or `wait_for_async_status`."""
        body = ops.run_body(
            agent_id=agent_id,
            input=input,
            events=events,
            conversation_key=conversation_key,
            event_id=event_id,
            mode=mode,
            idempotency_key=idempotency_key,
            prefix="async",
        )

        return await self._call(ops.run_async(body=body))

    async def get_async_status(self, run: str | RunAccepted) -> RunStatus:
        """A run's state, by run id, status URL or the `run_async` result."""
        return await self._call(ops.get_async_status(base_url=self._base_url, run=run))

    async def wait_for_async_status(
        self, run: str | RunAccepted, *, interval: float = 2.0, timeout: float = 180.0
    ) -> RunStatus:
        """Poll until the run completes, fails, expires or waits on a person."""
        deadline = time.monotonic() + timeout
        while True:
            status = await self.get_async_status(run)
            if status["status"] in ops.RUN_SETTLED:
                return status
            if time.monotonic() + interval > deadline:
                raise BroodsTimeoutError(f"Run did not settle within {timeout} s")
            await asyncio.sleep(interval)

    async def _call(self, call: ops.Call[T]) -> T:
        response = await self._send(self._request(call))
        try:
            await response.aread()

            return call.decode(response)
        finally:
            await response.aclose()

    def _request(self, call: ops.Call[object]) -> httpx.Request:
        return self._http.build_request(
            method=call.method,
            url=_url(base_url=self._base_url, path=call.path),
            json=call.json,
            content=call.content,
            headers={**self._headers, **call.headers},
            timeout=self._timeout,
        )

    async def _send(self, request: httpx.Request) -> httpx.Response:
        attempt = 0
        while True:
            try:
                response = await self._http.send(request, stream=True)
            except httpx.TransportError as error:
                delay = ops.retry_delay(method=request.method, attempt=attempt, retries=self._retries, response=None)
                if delay is None and isinstance(error, httpx.TimeoutException):
                    raise BroodsTimeoutError(_late(request=request, timeout=self._timeout)) from error
                if delay is None:
                    raise
            else:
                delay = ops.retry_delay(
                    method=request.method, attempt=attempt, retries=self._retries, response=response
                )
                if delay is None:
                    return response
                await response.aclose()
            await asyncio.sleep(delay)
            attempt += 1


def _settings(*, api_key: str | None, base_url: str | None) -> tuple[str, dict[str, str]]:
    key = api_key or next((os.environ[name] for name in _CREDENTIAL_ENV if os.environ.get(name)), None)
    if not key:
        raise ValueError("Broods needs api_key, or BROODS_ACCOUNT_SECRET, BROODS_SESSION_TOKEN or BROODS_API_KEY.")
    url = (base_url or os.environ.get("BROODS_BASE_URL") or ops.DEFAULT_BASE_URL).rstrip("/")

    return url, {"Authorization": f"Bearer {key}"}


def _late(*, request: httpx.Request, timeout: float) -> str:
    return f"{request.method} {request.url} sent no answer within {timeout} s"


def _url(*, base_url: str, path: str) -> str:
    return path if path.startswith(("http://", "https://")) else base_url + path
