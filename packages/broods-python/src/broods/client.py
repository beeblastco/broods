"""The sync `Broods` client and the async `AsyncBroods` client. Both send the same requests."""

import asyncio
import os
import time
from collections.abc import AsyncIterator, Iterator, Mapping, Sequence
from types import TracebackType
from typing import Literal, TypeVar
from urllib.parse import quote

import httpx

from broods import _observability as obs
from broods import _operations as ops
from broods._errors import BroodsTimeoutError
from broods.agent_tools import AgentTools, build_agent_tools
from broods.types import (
    WorkspaceSearchResult,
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
    AuditSummary,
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
    HistoryRange,
    JsonObject,
    LogLevel,
    LogLine,
    LogPage,
    McpBundleUpload,
    ObservabilitySession,
    PolicyDocument,
    Repo,
    RepoCommitResult,
    RepoComparison,
    RepoDeleted,
    RepoFileChange,
    RepoLog,
    RepoPerson,
    RepoRefs,
    RepoToken,
    RepoTree,
    RotateSecretResult,
    RunAccepted,
    RunList,
    RunMode,
    RunResult,
    RunStatus,
    SandboxExecResult,
    SandboxInstance,
    SandboxFileWritten,
    SandboxForkResult,
    SandboxLifecycleResult,
    SandboxNetworkResult,
    SandboxTimeoutResult,
    SandboxRefreshResult,
    SandboxSnapshotResult,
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
    TraceStep,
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
    WorkspaceExecMount,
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

    def search_workspace(
        self,
        workspace_id: str,
        query: str,
        *,
        mode: Literal["text", "vector"] | None = None,
        folder: str | None = None,
        limit: int | None = None,
    ) -> WorkspaceSearchResult:
        """Search the folders `config.search` indexes; `vector` matches meaning. 409 when search is off."""
        return self._call(
            ops.search_workspace(workspace_id=workspace_id, query=query, mode=mode, folder=folder, limit=limit)
        )

    def grep_workspace(
        self,
        workspace_id: str,
        pattern: str,
        *,
        directory: str | None = None,
        recursive: bool | None = None,
        ignore_case: bool | None = None,
        multiline: bool | None = None,
        globs: Sequence[str] | None = None,
        types: Sequence[str] | None = None,
        types_not: Sequence[str] | None = None,
        context_before: int | None = None,
        context_after: int | None = None,
        max_results: int | None = None,
        max_duration_seconds: int | None = None,
    ) -> WorkspaceGrepResult:
        """Search files on the workspace's file server with a ripgrep regex; `globs` follow `rg -g`."""
        return self._call(
            ops.grep_workspace(
                workspace_id=workspace_id,
                pattern=pattern,
                directory=directory,
                recursive=recursive,
                ignore_case=ignore_case,
                multiline=multiline,
                globs=globs,
                types=types,
                types_not=types_not,
                context_before=context_before,
                context_after=context_after,
                max_results=max_results,
                max_duration_seconds=max_duration_seconds,
            )
        )

    def set_workspace_immutable(self, workspace_id: str, immutable: bool) -> bool:
        """Make the workspace read-only for every writer (mounts, the file API, S3), or writable again."""
        return self._call(ops.set_workspace_immutable(workspace_id=workspace_id, immutable=immutable))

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

    def stop_sandbox(self, sandbox_id: str, reservation_key: str) -> SandboxLifecycleResult:
        """Drop memory and processes, keep the disk. Providers `daytona` and `vercel`."""
        return self._call(ops.lifecycle_sandbox(sandbox_id=sandbox_id, reservation_key=reservation_key, action="stop"))

    def start_sandbox(self, sandbox_id: str, reservation_key: str) -> SandboxLifecycleResult:
        """Boot a stopped reservation again from its kept disk."""
        return self._call(ops.lifecycle_sandbox(sandbox_id=sandbox_id, reservation_key=reservation_key, action="start"))

    def fork_sandbox(self, sandbox_id: str, reservation_key: str, *, fork_key: str | None = None) -> SandboxForkResult:
        """Copy the reservation into a new one, under `fork_key` or a generated key. `sandbox`, `daytona`."""
        return self._call(ops.fork_sandbox(sandbox_id=sandbox_id, reservation_key=reservation_key, fork_key=fork_key))

    def reset_sandbox_timeout(self, sandbox_id: str, reservation_key: str) -> SandboxTimeoutResult:
        """Restart the reservation's idle countdown from now."""
        return self._call(ops.reset_sandbox_timeout(sandbox_id=sandbox_id, reservation_key=reservation_key))

    def apply_sandbox_network(self, sandbox_id: str, reservation_key: str) -> SandboxNetworkResult:
        """Put the config's current `network` on the running reservation (`daytona`, `vercel`)."""
        return self._call(ops.apply_sandbox_network(sandbox_id=sandbox_id, reservation_key=reservation_key))

    def upload_sandbox_file(
        self, sandbox_id: str, reservation_key: str, path: str, content: bytes | str
    ) -> SandboxFileWritten:
        """Write a whole file at an absolute path, parent folders made, up to 32 MiB."""
        return self._call(
            ops.upload_sandbox_file(sandbox_id=sandbox_id, reservation_key=reservation_key, path=path, content=content)
        )

    def download_sandbox_file(self, sandbox_id: str, reservation_key: str, path: str) -> bytes | None:
        """A file's bytes, or None when there is none at that path."""
        return self._call(ops.download_sandbox_file(sandbox_id=sandbox_id, reservation_key=reservation_key, path=path))

    def list_deleted_workspaces(self) -> list[AccountWorkspace]:
        """Workspaces in the trash, which `undelete_workspace` brings back within 7 days."""
        return self._call(ops.list_deleted_workspaces())

    def undelete_workspace(self, workspace_id: str) -> AccountWorkspace:
        """Bring a workspace back from the trash with its files. 409 when its name is taken."""
        return self._call(ops.undelete_workspace(workspace_id=workspace_id))

    def exec_workspace(
        self,
        workspace_id: str,
        command: str,
        *,
        read_only: bool = False,
        sandbox: str | None = None,
        timeout_seconds: int | None = None,
        output_limit_bytes: int | None = None,
        network: ConfigInput | None = None,
        list_changes: bool = False,
    ) -> WorkspaceExecResult:
        """Run one command on a fresh sandbox with the workspace as its working directory; its writes are saved."""
        mounts = {"workspace": workspace_id, "readOnly": read_only or None}

        return self._call(
            ops.exec_workspaces(
                command=command,
                mounts=mounts,
                sandbox=sandbox,
                timeout_seconds=timeout_seconds,
                output_limit_bytes=output_limit_bytes,
                network=network,
                list_changes=list_changes,
            )
        )

    def exec_workspaces(
        self,
        command: str,
        workspaces: Mapping[str, str | WorkspaceExecMount],
        *,
        sandbox: str | None = None,
        timeout_seconds: int | None = None,
        output_limit_bytes: int | None = None,
        network: ConfigInput | None = None,
        list_changes: bool = False,
    ) -> WorkspaceExecResult:
        """`exec_workspace` with several workspaces, each mounted at its key. Every one mounts or none do."""
        return self._call(
            ops.exec_workspaces(
                command=command,
                mounts={"workspaces": dict(workspaces)},
                sandbox=sandbox,
                timeout_seconds=timeout_seconds,
                output_limit_bytes=output_limit_bytes,
                network=network,
                list_changes=list_changes,
            )
        )

    def create_workspace_mount_token(
        self,
        workspace_id: str,
        *,
        name: str | None = None,
        read_only: bool = False,
        ttl_seconds: int | None = None,
        once: bool = False,
        allowed_ips: Sequence[str] | None = None,
    ) -> CreatedWorkspaceMountToken:
        """A token that mounts the workspace with `byeol mount`, for up to 24 hours. Shown once.

        `once` lets only the first mount in. `allowed_ips` sets the workspace's outside-mount address list.
        """
        return self._call(
            ops.create_workspace_mount_token(
                workspace_id=workspace_id,
                name=name,
                read_only=read_only,
                ttl_seconds=ttl_seconds,
                once=once,
                allowed_ips=allowed_ips,
            )
        )

    def list_workspace_mount_tokens(self, workspace_id: str) -> list[WorkspaceMountToken]:
        """The workspace's mount tokens, without their secrets."""
        return self._call(ops.list_workspace_mount_tokens(workspace_id=workspace_id))

    def revoke_workspace_mount_token(self, workspace_id: str, token_id: str) -> WorkspaceMountToken | None:
        """End the token's mounts within seconds. None when unknown."""
        return self._call(ops.revoke_workspace_mount_token(workspace_id=workspace_id, token_id=token_id))

    def update_account(self, patch: Mapping[str, object]) -> BroodsAccount | None:
        """Change `username`, `description` or `auditRetentionDays` (1 to 3650, None for 90)."""
        return self._call(ops.update_account(patch=patch))

    def get_billing(self) -> JsonObject:
        """The owner's seat pool and subscription, or the plan's status for anyone else."""
        return self._call(ops.get_billing())

    def get_storage_trust(self) -> StorageTrust:
        """What an own bucket's role must trust: the external id, principal and trust policy."""
        return self._call(ops.get_storage_trust())

    def assume_role(self, role_id: str, *, ttl_seconds: int | None = None) -> AssumeRoleResult:
        """A session token acting as the role. A runtime key may assume only roles of its own stage."""
        return self._call(ops.assume_role(role_id=role_id, ttl_seconds=ttl_seconds))

    def create_stage_key(
        self, *, project: str, stage: str, expires_in_seconds: int, name: str | None = None
    ) -> StageKey:
        """A key that starts and reads its own runs on one stage, expiring within a year."""
        return self._call(
            ops.create_stage_key(project=project, stage=stage, expires_in_seconds=expires_in_seconds, name=name)
        )

    def rotate_secret(self) -> RotateSecretResult:
        """A new account key, shown once. The old one stops at once."""
        return self._call(ops.rotate_secret())

    def delete_account(self) -> DeleteAccountResult:
        """Delete the account and everything on it."""
        return self._call(ops.delete_account())

    def claim_agent_signup(self, code: str) -> JsonObject:
        """Make an account an agent signed up for this login's own, without the signup caps."""
        return self._call(ops.claim_agent_signup(code=code))

    def webhook_url(self, account_id: str, channel_type: str) -> str:
        """The URL a channel platform posts to for this account."""
        return f"{self._base_url}/v1/webhooks/{quote(account_id, safe='')}/{quote(channel_type, safe='')}"

    def get_sso(self) -> SsoSettings:
        """Who joins the org through SSO. Needs a member's own login with members:write."""
        return self._call(ops.get_sso())

    def update_sso(self, patch: SsoSettingsPatch) -> SsoSettings:
        """Change the default role or replace the group rules."""
        return self._call(ops.update_sso(patch=patch))

    def add_sso_connection(self, connection: SsoConnectionInput) -> SsoConnection:
        """Add an OIDC or SAML connection. Self-hosted only."""
        return self._call(ops.add_sso_connection(connection=connection))

    def remove_sso_connection(self, domain: str) -> bool:
        """Remove the connection for `domain`. False when there was none."""
        return self._call(ops.remove_sso_connection(domain=domain))

    def sso_portal_link(self, intent: Literal["sso", "dsync", "domain_verification"]) -> str:
        """A WorkOS Admin Portal link for the org, on the managed service only."""
        return self._call(ops.sso_portal_link(intent=intent))

    def list_env_vars(self) -> list[AccountEnvVar]:
        """The account's env var names. Values are never returned."""
        return self._call(ops.list_env_vars())

    def set_env_var(self, name: str, value: str) -> None:
        """Set an account env var that configs reference as `${NAME}`."""
        self._call(ops.set_env_var(name=name, value=value))

    def delete_env_var(self, name: str) -> bool:
        """Delete an account env var."""
        return self._call(ops.delete_env_var(name=name))

    def list_connections(self) -> list[Connection]:
        """Model plans connected to the account."""
        return self._call(ops.list_connections())

    def get_connection(self, type: str) -> Connection | None:
        """One connection, such as `chatgpt`, or None."""
        return self._call(ops.get_connection(type=type))

    def start_connection(self, type: str, start: ConnectionStart) -> ConnectionStartResult:
        """Start a connection's sign-in with PKCE values; send the person to `authorizeUrl`."""
        return self._call(ops.start_connection(type=type, start=start))

    def connect(self, type: str, code: ConnectionCode) -> Connection:
        """Finish a connection with the code the sign-in redirect returned."""
        return self._call(ops.connect(type=type, code=code))

    def disconnect(self, type: str) -> bool:
        """Remove a connection."""
        return self._call(ops.disconnect(type=type))

    def list_crons(self) -> list[Cron]:
        """Every cron on the account."""
        return self._call(ops.list_crons())

    def create_cron(
        self,
        *,
        name: str,
        agent_id: str,
        schedule_expression: str,
        input: str | None = None,
        events: Sequence[Mapping[str, object]] | None = None,
        description: str | None = None,
        conversation_key: str | None = None,
        timezone: str | None = None,
        status: Literal["active", "paused"] | None = None,
    ) -> Cron:
        """Run an agent on a schedule with `input` or `events`."""
        body = {
            "name": name,
            "agentId": agent_id,
            "scheduleExpression": schedule_expression,
            "input": input,
            "events": None if events is None else list(events),
            "description": description,
            "conversationKey": conversation_key,
            "timezone": timezone,
            "status": status,
        }

        return self._call(ops.create_cron(body=body))

    def get_cron(self, cron_id: str) -> Cron | None:
        """One cron, or None."""
        return self._call(ops.get_cron(cron_id=cron_id))

    def update_cron(self, cron_id: str, patch: UpdateCronInput) -> Cron | None:
        """Change a cron."""
        return self._call(ops.update_cron(cron_id=cron_id, patch=patch))

    def delete_cron(self, cron_id: str) -> bool:
        """Delete a cron."""
        return self._call(ops.delete_cron(cron_id=cron_id))

    def list_cron_runs(self, cron_id: str, *, limit: int | None = None) -> list[CronRun]:
        """The runs a cron started, newest first."""
        return self._call(ops.list_cron_runs(cron_id=cron_id, limit=limit))

    def list_repos(self) -> list[Repo]:
        """Every git repo on the account."""
        return self._call(ops.list_repos())

    def create_repo(self, *, name: str, default_branch: str | None = None) -> Repo:
        """A new empty repo with HEAD on `default_branch` (default `main`)."""
        return self._call(ops.create_repo(name=name, default_branch=default_branch))

    def get_repo(self, repo: str) -> Repo | None:
        """A repo by id or name, or None."""
        return self._call(ops.get_repo(repo=repo))

    def delete_repo(self, repo: str, *, cascade: bool = False) -> RepoDeleted | None:
        """Delete the repo, its disk and its LFS objects now. `cascade` deletes its forks first."""
        return self._call(ops.delete_repo(repo=repo, cascade=cascade))

    def fork_repo(self, repo: str, *, name: str, ref: str | None = None) -> Repo:
        """A copy-on-write copy of every branch, tag and LFS object; `ref` starts its default branch there."""
        return self._call(ops.fork_repo(repo=repo, name=name, ref=ref))

    def create_repo_token(
        self, repo: str, *, name: str | None = None, write: bool = False, ttl_seconds: int | None = None
    ) -> CreatedRepoToken:
        """A git and Git LFS token for this repo: read unless `write`, for 1 hour unless `ttl_seconds` (up to 24 h)."""
        return self._call(ops.create_repo_token(repo=repo, name=name, write=write, ttl_seconds=ttl_seconds))

    def list_repo_tokens(self, repo: str) -> list[RepoToken]:
        """The repo's tokens, without their secrets."""
        return self._call(ops.list_repo_tokens(repo=repo))

    def revoke_repo_token(self, repo: str, token_id: str) -> RepoToken | None:
        """git refuses the token within seconds. None when unknown."""
        return self._call(ops.revoke_repo_token(repo=repo, token_id=token_id))

    def repo_refs(self, repo: str) -> RepoRefs:
        """Every branch and tag, and where HEAD points."""
        return self._call(ops.repo_refs(repo=repo))

    def repo_tree(self, repo: str, *, ref: str | None = None, path: str | None = None) -> RepoTree:
        """One folder at a ref (default: the default branch), without a clone."""
        return self._call(ops.repo_tree(repo=repo, ref=ref, path=path))

    def read_repo_file(self, repo: str, path: str, *, ref: str | None = None, lfs: bool = False) -> bytes | None:
        """One file's bytes at a ref, or None. `lfs` answers an LFS file's content, not its pointer."""
        return self._call(ops.read_repo_file(repo=repo, path=path, ref=ref, lfs=lfs))

    def repo_log(
        self,
        repo: str,
        *,
        ref: str | None = None,
        path: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> RepoLog:
        """Commits newest first. Pass `nextCursor` back as `cursor` for the next page."""
        return self._call(ops.repo_log(repo=repo, ref=ref, path=path, limit=limit, cursor=cursor))

    def compare_repo(self, repo: str, base: str, head: str, *, patch: bool = False) -> RepoComparison:
        """How `head` differs from `base` since they parted: counts, files, and the diff with `patch`."""
        return self._call(ops.compare_repo(repo=repo, base=base, head=head, patch=patch))

    def commit_repo(
        self,
        repo: str,
        *,
        branch: str,
        message: str,
        author: RepoPerson,
        files: Sequence[RepoFileChange],
        committer: RepoPerson | None = None,
        base_ref: str | None = None,
        expected_head: str | None = None,
    ) -> RepoCommitResult:
        """One commit from file changes, without git. It moves the branch and sends a push event."""
        body = {
            "branch": branch,
            "message": message,
            "author": author,
            "files": list(files),
            "committer": committer,
            "baseRef": base_ref,
            "expectedHead": expected_head,
        }

        return self._call(ops.commit_repo(repo=repo, body=body))

    def list_git_webhooks(self) -> list[GitWebhook]:
        """The account's git push webhooks."""
        return self._call(ops.list_git_webhooks())

    def create_git_webhook(self, *, url: str, repos: Sequence[str] | None = None) -> CreatedGitWebhook:
        """POST a signed `git.push` event per push to `url`, for `repos` (ids or names) or all. The secret is shown once."""
        return self._call(ops.create_git_webhook(url=url, repos=repos))

    def delete_git_webhook(self, webhook_id: str) -> bool:
        """Delete a git webhook."""
        return self._call(ops.delete_git_webhook(webhook_id=webhook_id))

    def github_runners(self) -> GitHubRunners:
        """The org's GitHub Actions runner labels and latest jobs. Needs a `broods login` session token."""
        return self._call(ops.github_runners())

    def add_github_runner(self, label: str, *, sandbox_id: str) -> GitHubRunner:
        """Run jobs with `runs-on: label` on a fresh sandbox of `sandbox_id`. Needs an org admin's login."""
        return self._call(ops.add_github_runner(label=label, sandbox_id=sandbox_id))

    def remove_github_runner(self, label: str) -> bool:
        """Stop running jobs for `label`. Needs an org admin's login."""
        return self._call(ops.remove_github_runner(label=label))

    def list_mcp(self, *, project: str, stage: str) -> list[AccountMcp]:
        """The MCP servers of one stage."""
        return self._call(ops.list_mcp(project=project, stage=stage))

    def create_mcp(self, *, project: str, stage: str, server: CreateMcpInput) -> AccountMcp:
        """Add an MCP server to one stage."""
        return self._call(ops.create_mcp(project=project, stage=stage, server=server))

    def upload_mcp_bundle(self, bundle: bytes | str) -> McpBundleUpload:
        """Upload a hosted MCP bundle larger than an inline one may be; pass the result to `create_mcp`."""
        upload_url = self._call(ops.mint_mcp_upload())

        return self._call(ops.store_mcp_bundle(upload_url=upload_url, bundle=bundle))

    def get_mcp(self, server_id: str) -> AccountMcp | None:
        """One MCP server, or None."""
        return self._call(ops.get_mcp(server_id=server_id))

    def update_mcp(self, server_id: str, patch: UpdateMcpInput) -> AccountMcp | None:
        """Change an MCP server."""
        return self._call(ops.update_mcp(server_id=server_id, patch=patch))

    def delete_mcp(self, server_id: str) -> bool:
        """Delete an MCP server."""
        return self._call(ops.delete_mcp(server_id=server_id))

    def list_policies(self) -> list[AccountPolicy]:
        """Every policy on the account."""
        return self._call(ops.list_policies())

    def create_policy(self, *, name: str, document: PolicyDocument, description: str | None = None) -> AccountPolicy:
        """Create a policy agents and channels attach."""
        return self._call(ops.create_policy(name=name, document=document, description=description))

    def get_policy(self, policy_id: str) -> AccountPolicy | None:
        """One policy, or None."""
        return self._call(ops.get_policy(policy_id=policy_id))

    def update_policy(self, policy_id: str, patch: UpdatePolicyInput) -> AccountPolicy | None:
        """Change a policy."""
        return self._call(ops.update_policy(policy_id=policy_id, patch=patch))

    def delete_policy(self, policy_id: str) -> bool:
        """Delete a policy."""
        return self._call(ops.delete_policy(policy_id=policy_id))

    def list_roles(self) -> list[AccountRole]:
        """Every role. Roles need the account key: a session cannot list, mint or edit them."""
        return self._call(ops.list_roles())

    def create_role(
        self, *, name: str, policy: PolicyDocument, project_id: str | None = None, stage_id: str | None = None
    ) -> AccountRole:
        """Create a role; `project_id` and `stage_id` bound who may assume it."""
        return self._call(ops.create_role(name=name, policy=policy, project_id=project_id, stage_id=stage_id))

    def get_role(self, role_id: str) -> AccountRole | None:
        """One role, or None."""
        return self._call(ops.get_role(role_id=role_id))

    def update_role(self, role_id: str, patch: UpdateRoleInput) -> AccountRole | None:
        """Change a role. `status: "disabled"` ends every live session of it."""
        return self._call(ops.update_role(role_id=role_id, patch=patch))

    def delete_role(self, role_id: str) -> bool:
        """Delete a role."""
        return self._call(ops.delete_role(role_id=role_id))

    def list_audit(self, *, since: int | None = None, limit: int | None = None) -> AuditPage:
        """Ledger rows with `seq > since`, oldest first; `limit` defaults to 100, at most 500."""
        return self._call(ops.list_audit(since=since, limit=limit))

    def verify_audit(self, *, from_seq: int | None = None, to_seq: int | None = None) -> AuditVerification:
        """Check the hash chain, at most 1000 rows a call; go on from `checkedTo + 1`."""
        return self._call(ops.verify_audit(from_seq=from_seq, to_seq=to_seq))

    def get_audit_sink(self) -> AuditSink | None:
        """The webhook the ledger is exported to, or None."""
        return self._call(ops.get_audit_sink())

    def set_audit_sink(self, *, url: str, secret: str) -> AuditSink:
        """Export the ledger to a public https `url`; `secret` signs each batch."""
        return self._call(ops.set_audit_sink(url=url, secret=secret))

    def delete_audit_sink(self) -> bool:
        """Stop exporting the ledger."""
        return self._call(ops.delete_audit_sink())

    def read_audit(
        self, *, action: str | None = None, agent_id: str | None = None, limit: int = 30
    ) -> AuditSummary:
        """The newest matching ledger rows, newest first and without the hash chain."""
        newest = self._call(ops.list_audit(since=None, limit=1))
        head = newest["head"]
        since = max(0, (head["seq"] if head else 0) - obs.AUDIT_SCAN)
        page = self._call(ops.list_audit(since=since, limit=obs.AUDIT_SCAN))

        return obs.audit_summary(page=page, newest=head, since=since, action=action, agent_id=agent_id, limit=limit)

    def list_channels(self) -> list[AccountChannel]:
        """Every channel record on the account."""
        return self._call(ops.list_channels())

    def create_channel(
        self,
        *,
        platform: str,
        external_id: str,
        name: str,
        config: ConfigInput,
        workspace_ref: str | None = None,
        description: str | None = None,
    ) -> AccountChannel:
        """Bind agents to one chat and narrow what they may do there."""
        body = {
            "platform": platform,
            "externalId": external_id,
            "name": name,
            "config": config,
            "workspaceRef": workspace_ref,
            "description": description,
        }

        return self._call(ops.create_channel(body=body))

    def get_channel(self, channel_id: str) -> AccountChannel | None:
        """One channel record, or None."""
        return self._call(ops.get_channel(channel_id=channel_id))

    def update_channel(self, channel_id: str, patch: UpdateChannelInput) -> AccountChannel | None:
        """Change a channel record."""
        return self._call(ops.update_channel(channel_id=channel_id, patch=patch))

    def delete_channel(self, channel_id: str) -> bool:
        """Delete a channel record."""
        return self._call(ops.delete_channel(channel_id=channel_id))

    def list_skills(self) -> list[Skill]:
        """Every skill on the account."""
        return self._call(ops.list_skills())

    def create_skill(self, skill: SkillUploadInput) -> Skill:
        """Add a skill from JSON, files or a GitHub tree."""
        return self._call(ops.create_skill(skill=skill))

    def get_skill(self, name: str) -> Skill | None:
        """One skill, or None."""
        return self._call(ops.get_skill(name=name))

    def upload_skill(self, name: str, skill: SkillUploadInput) -> Skill:
        """Replace a skill's files."""
        return self._call(ops.upload_skill(name=name, skill=skill))

    def delete_skill(self, name: str) -> bool:
        """Delete a skill."""
        return self._call(ops.delete_skill(name=name))

    def list_machines(self) -> list[AccountMachine]:
        """Computers registered on machine sandboxes."""
        return self._call(ops.list_machines())

    def register_machine(self, sandbox_id: str, public_key: str, *, rotate: bool = False) -> AccountMachine:
        """Register a computer with the public key it made. `rotate` replaces a registered one's key."""
        return self._call(ops.register_machine(sandbox_id=sandbox_id, public_key=public_key, rotate=rotate))

    def set_machine_agents(self, sandbox_id: str, allowed_agents: Sequence[str]) -> AccountMachine | None:
        """Replace the agent ids a registered computer serves."""
        return self._call(ops.set_machine_agents(sandbox_id=sandbox_id, allowed_agents=allowed_agents))

    def revoke_machine(self, sandbox_id: str) -> bool:
        """Remove the registration and disconnect the computer. The sandbox record stays."""
        return self._call(ops.revoke_machine(sandbox_id=sandbox_id))

    def open_observability_session(self, *, project: str, stage: str) -> ObservabilitySession:
        """A read-only ticket for one stage's logs and traces. Needs a `broods login` session token."""
        return self._call(ops.open_observability_session(project=project, stage=stage))

    def read_logs(
        self,
        *,
        project: str,
        stage: str,
        level: LogLevel = "INFO",
        limit: int = 50,
        sandbox_id: str | None = None,
        range: HistoryRange | None = None,
    ) -> list[LogLine]:
        """A stage's newest log lines. Needs a `broods login` session token."""
        if limit <= 0:
            return []
        message = obs.logs_message(limit=limit, level=level, sandbox_id=sandbox_id, range=range)
        read = self._history(project=project, stage=stage, message=message, stream="logs")

        return obs.log_lines(read=read)

    def read_log_page(
        self,
        *,
        project: str,
        stage: str,
        range: HistoryRange,
        level: LogLevel = "INFO",
        limit: int = 50,
        sandbox_id: str | None = None,
    ) -> LogPage:
        """One page of a stage's logs in `range`. Pass `nextTo` as the next range's `to`."""
        if limit <= 0:
            return {"logs": []}
        message = obs.logs_message(limit=limit, level=level, sandbox_id=sandbox_id, range=range)

        return obs.log_page(read=self._history(project=project, stage=stage, message=message, stream="logs"))

    def read_trace(self, *, project: str, stage: str, trace_id: str) -> list[TraceStep]:
        """Every model step and tool call of one run. Needs a `broods login` session token."""
        message = obs.trace_message(trace_id=trace_id)

        return obs.trace_steps(read=self._history(project=project, stage=stage, message=message, stream="traces"))

    def list_runs(
        self,
        *,
        project: str,
        stage: str,
        agent_id: str | None = None,
        limit: int = 20,
        status: str | None = None,
        range: HistoryRange | None = None,
    ) -> RunList:
        """A stage's runs, newest first. Needs a `broods login` session token."""
        session = self.open_observability_session(project=project, stage=stage)
        backfill = obs.runs_backfill(limit=limit, status=status, range=range)
        message = obs.spans_message(limit=backfill, agent_id=agent_id, range=range)
        read = self._read(session=session, message=message, stream="traces")
        # No echo: a gateway that predates the agent filter sent every agent's newest traces.
        if agent_id and read.agent_id != agent_id and backfill < obs.MAX_BACKFILL:
            message = obs.spans_message(limit=obs.MAX_BACKFILL, agent_id=agent_id, range=range)
            read = self._read(session=session, message=message, stream="traces")

        return obs.run_list(read=read, agent_id=agent_id, status=status, limit=limit)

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

    def _history(self, *, project: str, stage: str, message: JsonObject, stream: str) -> obs.Backfill:
        session = self.open_observability_session(project=project, stage=stage)

        return self._read(session=session, message=message, stream=stream)

    def _read(self, *, session: ObservabilitySession, message: JsonObject, stream: str) -> obs.Backfill:
        url = obs.socket_url(base_url=self._base_url, project=session["projectSlug"], stage=session["stageSlug"])

        return obs.read_sync(url=url, token=session["token"], message=message, stream=stream)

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
            headers={**(self._headers if call.authorized else {}), **call.headers},
            timeout=self._timeout if call.timeout is None else call.timeout,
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

    async def search_workspace(
        self,
        workspace_id: str,
        query: str,
        *,
        mode: Literal["text", "vector"] | None = None,
        folder: str | None = None,
        limit: int | None = None,
    ) -> WorkspaceSearchResult:
        """Search the folders `config.search` indexes; `vector` matches meaning. 409 when search is off."""
        return await self._call(
            ops.search_workspace(workspace_id=workspace_id, query=query, mode=mode, folder=folder, limit=limit)
        )

    async def grep_workspace(
        self,
        workspace_id: str,
        pattern: str,
        *,
        directory: str | None = None,
        recursive: bool | None = None,
        ignore_case: bool | None = None,
        multiline: bool | None = None,
        globs: Sequence[str] | None = None,
        types: Sequence[str] | None = None,
        types_not: Sequence[str] | None = None,
        context_before: int | None = None,
        context_after: int | None = None,
        max_results: int | None = None,
        max_duration_seconds: int | None = None,
    ) -> WorkspaceGrepResult:
        """Search files on the workspace's file server with a ripgrep regex; `globs` follow `rg -g`."""
        return await self._call(
            ops.grep_workspace(
                workspace_id=workspace_id,
                pattern=pattern,
                directory=directory,
                recursive=recursive,
                ignore_case=ignore_case,
                multiline=multiline,
                globs=globs,
                types=types,
                types_not=types_not,
                context_before=context_before,
                context_after=context_after,
                max_results=max_results,
                max_duration_seconds=max_duration_seconds,
            )
        )

    async def set_workspace_immutable(self, workspace_id: str, immutable: bool) -> bool:
        """Make the workspace read-only for every writer (mounts, the file API, S3), or writable again."""
        return await self._call(ops.set_workspace_immutable(workspace_id=workspace_id, immutable=immutable))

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

    async def stop_sandbox(self, sandbox_id: str, reservation_key: str) -> SandboxLifecycleResult:
        """Drop memory and processes, keep the disk. Providers `daytona` and `vercel`."""
        return await self._call(ops.lifecycle_sandbox(sandbox_id=sandbox_id, reservation_key=reservation_key, action="stop"))

    async def start_sandbox(self, sandbox_id: str, reservation_key: str) -> SandboxLifecycleResult:
        """Boot a stopped reservation again from its kept disk."""
        return await self._call(ops.lifecycle_sandbox(sandbox_id=sandbox_id, reservation_key=reservation_key, action="start"))

    async def fork_sandbox(self, sandbox_id: str, reservation_key: str, *, fork_key: str | None = None) -> SandboxForkResult:
        """Copy the reservation into a new one, under `fork_key` or a generated key. `sandbox`, `daytona`."""
        return await self._call(ops.fork_sandbox(sandbox_id=sandbox_id, reservation_key=reservation_key, fork_key=fork_key))

    async def reset_sandbox_timeout(self, sandbox_id: str, reservation_key: str) -> SandboxTimeoutResult:
        """Restart the reservation's idle countdown from now."""
        return await self._call(ops.reset_sandbox_timeout(sandbox_id=sandbox_id, reservation_key=reservation_key))

    async def apply_sandbox_network(self, sandbox_id: str, reservation_key: str) -> SandboxNetworkResult:
        """Put the config's current `network` on the running reservation (`daytona`, `vercel`)."""
        return await self._call(ops.apply_sandbox_network(sandbox_id=sandbox_id, reservation_key=reservation_key))

    async def upload_sandbox_file(
        self, sandbox_id: str, reservation_key: str, path: str, content: bytes | str
    ) -> SandboxFileWritten:
        """Write a whole file at an absolute path, parent folders made, up to 32 MiB."""
        return await self._call(
            ops.upload_sandbox_file(sandbox_id=sandbox_id, reservation_key=reservation_key, path=path, content=content)
        )

    async def download_sandbox_file(self, sandbox_id: str, reservation_key: str, path: str) -> bytes | None:
        """A file's bytes, or None when there is none at that path."""
        return await self._call(ops.download_sandbox_file(sandbox_id=sandbox_id, reservation_key=reservation_key, path=path))

    async def list_deleted_workspaces(self) -> list[AccountWorkspace]:
        """Workspaces in the trash, which `undelete_workspace` brings back within 7 days."""
        return await self._call(ops.list_deleted_workspaces())

    async def undelete_workspace(self, workspace_id: str) -> AccountWorkspace:
        """Bring a workspace back from the trash with its files. 409 when its name is taken."""
        return await self._call(ops.undelete_workspace(workspace_id=workspace_id))

    async def exec_workspace(
        self,
        workspace_id: str,
        command: str,
        *,
        read_only: bool = False,
        sandbox: str | None = None,
        timeout_seconds: int | None = None,
        output_limit_bytes: int | None = None,
        network: ConfigInput | None = None,
        list_changes: bool = False,
    ) -> WorkspaceExecResult:
        """Run one command on a fresh sandbox with the workspace as its working directory; its writes are saved."""
        mounts = {"workspace": workspace_id, "readOnly": read_only or None}

        return await self._call(
            ops.exec_workspaces(
                command=command,
                mounts=mounts,
                sandbox=sandbox,
                timeout_seconds=timeout_seconds,
                output_limit_bytes=output_limit_bytes,
                network=network,
                list_changes=list_changes,
            )
        )

    async def exec_workspaces(
        self,
        command: str,
        workspaces: Mapping[str, str | WorkspaceExecMount],
        *,
        sandbox: str | None = None,
        timeout_seconds: int | None = None,
        output_limit_bytes: int | None = None,
        network: ConfigInput | None = None,
        list_changes: bool = False,
    ) -> WorkspaceExecResult:
        """`exec_workspace` with several workspaces, each mounted at its key. Every one mounts or none do."""
        return await self._call(
            ops.exec_workspaces(
                command=command,
                mounts={"workspaces": dict(workspaces)},
                sandbox=sandbox,
                timeout_seconds=timeout_seconds,
                output_limit_bytes=output_limit_bytes,
                network=network,
                list_changes=list_changes,
            )
        )

    async def create_workspace_mount_token(
        self,
        workspace_id: str,
        *,
        name: str | None = None,
        read_only: bool = False,
        ttl_seconds: int | None = None,
        once: bool = False,
        allowed_ips: Sequence[str] | None = None,
    ) -> CreatedWorkspaceMountToken:
        """A token that mounts the workspace with `byeol mount`, for up to 24 hours. Shown once.

        `once` lets only the first mount in. `allowed_ips` sets the workspace's outside-mount address list.
        """
        return await self._call(
            ops.create_workspace_mount_token(
                workspace_id=workspace_id,
                name=name,
                read_only=read_only,
                ttl_seconds=ttl_seconds,
                once=once,
                allowed_ips=allowed_ips,
            )
        )

    async def list_workspace_mount_tokens(self, workspace_id: str) -> list[WorkspaceMountToken]:
        """The workspace's mount tokens, without their secrets."""
        return await self._call(ops.list_workspace_mount_tokens(workspace_id=workspace_id))

    async def revoke_workspace_mount_token(self, workspace_id: str, token_id: str) -> WorkspaceMountToken | None:
        """End the token's mounts within seconds. None when unknown."""
        return await self._call(ops.revoke_workspace_mount_token(workspace_id=workspace_id, token_id=token_id))

    async def update_account(self, patch: Mapping[str, object]) -> BroodsAccount | None:
        """Change `username`, `description` or `auditRetentionDays` (1 to 3650, None for 90)."""
        return await self._call(ops.update_account(patch=patch))

    async def get_billing(self) -> JsonObject:
        """The owner's seat pool and subscription, or the plan's status for anyone else."""
        return await self._call(ops.get_billing())

    async def get_storage_trust(self) -> StorageTrust:
        """What an own bucket's role must trust: the external id, principal and trust policy."""
        return await self._call(ops.get_storage_trust())

    async def assume_role(self, role_id: str, *, ttl_seconds: int | None = None) -> AssumeRoleResult:
        """A session token acting as the role. A runtime key may assume only roles of its own stage."""
        return await self._call(ops.assume_role(role_id=role_id, ttl_seconds=ttl_seconds))

    async def create_stage_key(
        self, *, project: str, stage: str, expires_in_seconds: int, name: str | None = None
    ) -> StageKey:
        """A key that starts and reads its own runs on one stage, expiring within a year."""
        return await self._call(
            ops.create_stage_key(project=project, stage=stage, expires_in_seconds=expires_in_seconds, name=name)
        )

    async def rotate_secret(self) -> RotateSecretResult:
        """A new account key, shown once. The old one stops at once."""
        return await self._call(ops.rotate_secret())

    async def delete_account(self) -> DeleteAccountResult:
        """Delete the account and everything on it."""
        return await self._call(ops.delete_account())

    async def claim_agent_signup(self, code: str) -> JsonObject:
        """Make an account an agent signed up for this login's own, without the signup caps."""
        return await self._call(ops.claim_agent_signup(code=code))

    def webhook_url(self, account_id: str, channel_type: str) -> str:
        """The URL a channel platform posts to for this account."""
        return f"{self._base_url}/v1/webhooks/{quote(account_id, safe='')}/{quote(channel_type, safe='')}"

    async def get_sso(self) -> SsoSettings:
        """Who joins the org through SSO. Needs a member's own login with members:write."""
        return await self._call(ops.get_sso())

    async def update_sso(self, patch: SsoSettingsPatch) -> SsoSettings:
        """Change the default role or replace the group rules."""
        return await self._call(ops.update_sso(patch=patch))

    async def add_sso_connection(self, connection: SsoConnectionInput) -> SsoConnection:
        """Add an OIDC or SAML connection. Self-hosted only."""
        return await self._call(ops.add_sso_connection(connection=connection))

    async def remove_sso_connection(self, domain: str) -> bool:
        """Remove the connection for `domain`. False when there was none."""
        return await self._call(ops.remove_sso_connection(domain=domain))

    async def sso_portal_link(self, intent: Literal["sso", "dsync", "domain_verification"]) -> str:
        """A WorkOS Admin Portal link for the org, on the managed service only."""
        return await self._call(ops.sso_portal_link(intent=intent))

    async def list_env_vars(self) -> list[AccountEnvVar]:
        """The account's env var names. Values are never returned."""
        return await self._call(ops.list_env_vars())

    async def set_env_var(self, name: str, value: str) -> None:
        """Set an account env var that configs reference as `${NAME}`."""
        await self._call(ops.set_env_var(name=name, value=value))

    async def delete_env_var(self, name: str) -> bool:
        """Delete an account env var."""
        return await self._call(ops.delete_env_var(name=name))

    async def list_connections(self) -> list[Connection]:
        """Model plans connected to the account."""
        return await self._call(ops.list_connections())

    async def get_connection(self, type: str) -> Connection | None:
        """One connection, such as `chatgpt`, or None."""
        return await self._call(ops.get_connection(type=type))

    async def start_connection(self, type: str, start: ConnectionStart) -> ConnectionStartResult:
        """Start a connection's sign-in with PKCE values; send the person to `authorizeUrl`."""
        return await self._call(ops.start_connection(type=type, start=start))

    async def connect(self, type: str, code: ConnectionCode) -> Connection:
        """Finish a connection with the code the sign-in redirect returned."""
        return await self._call(ops.connect(type=type, code=code))

    async def disconnect(self, type: str) -> bool:
        """Remove a connection."""
        return await self._call(ops.disconnect(type=type))

    async def list_crons(self) -> list[Cron]:
        """Every cron on the account."""
        return await self._call(ops.list_crons())

    async def create_cron(
        self,
        *,
        name: str,
        agent_id: str,
        schedule_expression: str,
        input: str | None = None,
        events: Sequence[Mapping[str, object]] | None = None,
        description: str | None = None,
        conversation_key: str | None = None,
        timezone: str | None = None,
        status: Literal["active", "paused"] | None = None,
    ) -> Cron:
        """Run an agent on a schedule with `input` or `events`."""
        body = {
            "name": name,
            "agentId": agent_id,
            "scheduleExpression": schedule_expression,
            "input": input,
            "events": None if events is None else list(events),
            "description": description,
            "conversationKey": conversation_key,
            "timezone": timezone,
            "status": status,
        }

        return await self._call(ops.create_cron(body=body))

    async def get_cron(self, cron_id: str) -> Cron | None:
        """One cron, or None."""
        return await self._call(ops.get_cron(cron_id=cron_id))

    async def update_cron(self, cron_id: str, patch: UpdateCronInput) -> Cron | None:
        """Change a cron."""
        return await self._call(ops.update_cron(cron_id=cron_id, patch=patch))

    async def delete_cron(self, cron_id: str) -> bool:
        """Delete a cron."""
        return await self._call(ops.delete_cron(cron_id=cron_id))

    async def list_cron_runs(self, cron_id: str, *, limit: int | None = None) -> list[CronRun]:
        """The runs a cron started, newest first."""
        return await self._call(ops.list_cron_runs(cron_id=cron_id, limit=limit))

    async def list_repos(self) -> list[Repo]:
        """Every git repo on the account."""
        return await self._call(ops.list_repos())

    async def create_repo(self, *, name: str, default_branch: str | None = None) -> Repo:
        """A new empty repo with HEAD on `default_branch` (default `main`)."""
        return await self._call(ops.create_repo(name=name, default_branch=default_branch))

    async def get_repo(self, repo: str) -> Repo | None:
        """A repo by id or name, or None."""
        return await self._call(ops.get_repo(repo=repo))

    async def delete_repo(self, repo: str, *, cascade: bool = False) -> RepoDeleted | None:
        """Delete the repo, its disk and its LFS objects now. `cascade` deletes its forks first."""
        return await self._call(ops.delete_repo(repo=repo, cascade=cascade))

    async def fork_repo(self, repo: str, *, name: str, ref: str | None = None) -> Repo:
        """A copy-on-write copy of every branch, tag and LFS object; `ref` starts its default branch there."""
        return await self._call(ops.fork_repo(repo=repo, name=name, ref=ref))

    async def create_repo_token(
        self, repo: str, *, name: str | None = None, write: bool = False, ttl_seconds: int | None = None
    ) -> CreatedRepoToken:
        """A git and Git LFS token for this repo: read unless `write`, for 1 hour unless `ttl_seconds` (up to 24 h)."""
        return await self._call(ops.create_repo_token(repo=repo, name=name, write=write, ttl_seconds=ttl_seconds))

    async def list_repo_tokens(self, repo: str) -> list[RepoToken]:
        """The repo's tokens, without their secrets."""
        return await self._call(ops.list_repo_tokens(repo=repo))

    async def revoke_repo_token(self, repo: str, token_id: str) -> RepoToken | None:
        """git refuses the token within seconds. None when unknown."""
        return await self._call(ops.revoke_repo_token(repo=repo, token_id=token_id))

    async def repo_refs(self, repo: str) -> RepoRefs:
        """Every branch and tag, and where HEAD points."""
        return await self._call(ops.repo_refs(repo=repo))

    async def repo_tree(self, repo: str, *, ref: str | None = None, path: str | None = None) -> RepoTree:
        """One folder at a ref (default: the default branch), without a clone."""
        return await self._call(ops.repo_tree(repo=repo, ref=ref, path=path))

    async def read_repo_file(self, repo: str, path: str, *, ref: str | None = None, lfs: bool = False) -> bytes | None:
        """One file's bytes at a ref, or None. `lfs` answers an LFS file's content, not its pointer."""
        return await self._call(ops.read_repo_file(repo=repo, path=path, ref=ref, lfs=lfs))

    async def repo_log(
        self,
        repo: str,
        *,
        ref: str | None = None,
        path: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> RepoLog:
        """Commits newest first. Pass `nextCursor` back as `cursor` for the next page."""
        return await self._call(ops.repo_log(repo=repo, ref=ref, path=path, limit=limit, cursor=cursor))

    async def compare_repo(self, repo: str, base: str, head: str, *, patch: bool = False) -> RepoComparison:
        """How `head` differs from `base` since they parted: counts, files, and the diff with `patch`."""
        return await self._call(ops.compare_repo(repo=repo, base=base, head=head, patch=patch))

    async def commit_repo(
        self,
        repo: str,
        *,
        branch: str,
        message: str,
        author: RepoPerson,
        files: Sequence[RepoFileChange],
        committer: RepoPerson | None = None,
        base_ref: str | None = None,
        expected_head: str | None = None,
    ) -> RepoCommitResult:
        """One commit from file changes, without git. It moves the branch and sends a push event."""
        body = {
            "branch": branch,
            "message": message,
            "author": author,
            "files": list(files),
            "committer": committer,
            "baseRef": base_ref,
            "expectedHead": expected_head,
        }

        return await self._call(ops.commit_repo(repo=repo, body=body))

    async def list_git_webhooks(self) -> list[GitWebhook]:
        """The account's git push webhooks."""
        return await self._call(ops.list_git_webhooks())

    async def create_git_webhook(self, *, url: str, repos: Sequence[str] | None = None) -> CreatedGitWebhook:
        """POST a signed `git.push` event per push to `url`, for `repos` (ids or names) or all. The secret is shown once."""
        return await self._call(ops.create_git_webhook(url=url, repos=repos))

    async def delete_git_webhook(self, webhook_id: str) -> bool:
        """Delete a git webhook."""
        return await self._call(ops.delete_git_webhook(webhook_id=webhook_id))

    async def github_runners(self) -> GitHubRunners:
        """The org's GitHub Actions runner labels and latest jobs. Needs a `broods login` session token."""
        return await self._call(ops.github_runners())

    async def add_github_runner(self, label: str, *, sandbox_id: str) -> GitHubRunner:
        """Run jobs with `runs-on: label` on a fresh sandbox of `sandbox_id`. Needs an org admin's login."""
        return await self._call(ops.add_github_runner(label=label, sandbox_id=sandbox_id))

    async def remove_github_runner(self, label: str) -> bool:
        """Stop running jobs for `label`. Needs an org admin's login."""
        return await self._call(ops.remove_github_runner(label=label))

    async def list_mcp(self, *, project: str, stage: str) -> list[AccountMcp]:
        """The MCP servers of one stage."""
        return await self._call(ops.list_mcp(project=project, stage=stage))

    async def create_mcp(self, *, project: str, stage: str, server: CreateMcpInput) -> AccountMcp:
        """Add an MCP server to one stage."""
        return await self._call(ops.create_mcp(project=project, stage=stage, server=server))

    async def upload_mcp_bundle(self, bundle: bytes | str) -> McpBundleUpload:
        """Upload a hosted MCP bundle larger than an inline one may be; pass the result to `create_mcp`."""
        upload_url = await self._call(ops.mint_mcp_upload())

        return await self._call(ops.store_mcp_bundle(upload_url=upload_url, bundle=bundle))

    async def get_mcp(self, server_id: str) -> AccountMcp | None:
        """One MCP server, or None."""
        return await self._call(ops.get_mcp(server_id=server_id))

    async def update_mcp(self, server_id: str, patch: UpdateMcpInput) -> AccountMcp | None:
        """Change an MCP server."""
        return await self._call(ops.update_mcp(server_id=server_id, patch=patch))

    async def delete_mcp(self, server_id: str) -> bool:
        """Delete an MCP server."""
        return await self._call(ops.delete_mcp(server_id=server_id))

    async def list_policies(self) -> list[AccountPolicy]:
        """Every policy on the account."""
        return await self._call(ops.list_policies())

    async def create_policy(self, *, name: str, document: PolicyDocument, description: str | None = None) -> AccountPolicy:
        """Create a policy agents and channels attach."""
        return await self._call(ops.create_policy(name=name, document=document, description=description))

    async def get_policy(self, policy_id: str) -> AccountPolicy | None:
        """One policy, or None."""
        return await self._call(ops.get_policy(policy_id=policy_id))

    async def update_policy(self, policy_id: str, patch: UpdatePolicyInput) -> AccountPolicy | None:
        """Change a policy."""
        return await self._call(ops.update_policy(policy_id=policy_id, patch=patch))

    async def delete_policy(self, policy_id: str) -> bool:
        """Delete a policy."""
        return await self._call(ops.delete_policy(policy_id=policy_id))

    async def list_roles(self) -> list[AccountRole]:
        """Every role. Roles need the account key: a session cannot list, mint or edit them."""
        return await self._call(ops.list_roles())

    async def create_role(
        self, *, name: str, policy: PolicyDocument, project_id: str | None = None, stage_id: str | None = None
    ) -> AccountRole:
        """Create a role; `project_id` and `stage_id` bound who may assume it."""
        return await self._call(ops.create_role(name=name, policy=policy, project_id=project_id, stage_id=stage_id))

    async def get_role(self, role_id: str) -> AccountRole | None:
        """One role, or None."""
        return await self._call(ops.get_role(role_id=role_id))

    async def update_role(self, role_id: str, patch: UpdateRoleInput) -> AccountRole | None:
        """Change a role. `status: "disabled"` ends every live session of it."""
        return await self._call(ops.update_role(role_id=role_id, patch=patch))

    async def delete_role(self, role_id: str) -> bool:
        """Delete a role."""
        return await self._call(ops.delete_role(role_id=role_id))

    async def list_audit(self, *, since: int | None = None, limit: int | None = None) -> AuditPage:
        """Ledger rows with `seq > since`, oldest first; `limit` defaults to 100, at most 500."""
        return await self._call(ops.list_audit(since=since, limit=limit))

    async def verify_audit(self, *, from_seq: int | None = None, to_seq: int | None = None) -> AuditVerification:
        """Check the hash chain, at most 1000 rows a call; go on from `checkedTo + 1`."""
        return await self._call(ops.verify_audit(from_seq=from_seq, to_seq=to_seq))

    async def get_audit_sink(self) -> AuditSink | None:
        """The webhook the ledger is exported to, or None."""
        return await self._call(ops.get_audit_sink())

    async def set_audit_sink(self, *, url: str, secret: str) -> AuditSink:
        """Export the ledger to a public https `url`; `secret` signs each batch."""
        return await self._call(ops.set_audit_sink(url=url, secret=secret))

    async def delete_audit_sink(self) -> bool:
        """Stop exporting the ledger."""
        return await self._call(ops.delete_audit_sink())

    async def read_audit(
        self, *, action: str | None = None, agent_id: str | None = None, limit: int = 30
    ) -> AuditSummary:
        """The newest matching ledger rows, newest first and without the hash chain."""
        newest = await self._call(ops.list_audit(since=None, limit=1))
        head = newest["head"]
        since = max(0, (head["seq"] if head else 0) - obs.AUDIT_SCAN)
        page = await self._call(ops.list_audit(since=since, limit=obs.AUDIT_SCAN))

        return obs.audit_summary(page=page, newest=head, since=since, action=action, agent_id=agent_id, limit=limit)

    async def list_channels(self) -> list[AccountChannel]:
        """Every channel record on the account."""
        return await self._call(ops.list_channels())

    async def create_channel(
        self,
        *,
        platform: str,
        external_id: str,
        name: str,
        config: ConfigInput,
        workspace_ref: str | None = None,
        description: str | None = None,
    ) -> AccountChannel:
        """Bind agents to one chat and narrow what they may do there."""
        body = {
            "platform": platform,
            "externalId": external_id,
            "name": name,
            "config": config,
            "workspaceRef": workspace_ref,
            "description": description,
        }

        return await self._call(ops.create_channel(body=body))

    async def get_channel(self, channel_id: str) -> AccountChannel | None:
        """One channel record, or None."""
        return await self._call(ops.get_channel(channel_id=channel_id))

    async def update_channel(self, channel_id: str, patch: UpdateChannelInput) -> AccountChannel | None:
        """Change a channel record."""
        return await self._call(ops.update_channel(channel_id=channel_id, patch=patch))

    async def delete_channel(self, channel_id: str) -> bool:
        """Delete a channel record."""
        return await self._call(ops.delete_channel(channel_id=channel_id))

    async def list_skills(self) -> list[Skill]:
        """Every skill on the account."""
        return await self._call(ops.list_skills())

    async def create_skill(self, skill: SkillUploadInput) -> Skill:
        """Add a skill from JSON, files or a GitHub tree."""
        return await self._call(ops.create_skill(skill=skill))

    async def get_skill(self, name: str) -> Skill | None:
        """One skill, or None."""
        return await self._call(ops.get_skill(name=name))

    async def upload_skill(self, name: str, skill: SkillUploadInput) -> Skill:
        """Replace a skill's files."""
        return await self._call(ops.upload_skill(name=name, skill=skill))

    async def delete_skill(self, name: str) -> bool:
        """Delete a skill."""
        return await self._call(ops.delete_skill(name=name))

    async def list_machines(self) -> list[AccountMachine]:
        """Computers registered on machine sandboxes."""
        return await self._call(ops.list_machines())

    async def register_machine(self, sandbox_id: str, public_key: str, *, rotate: bool = False) -> AccountMachine:
        """Register a computer with the public key it made. `rotate` replaces a registered one's key."""
        return await self._call(ops.register_machine(sandbox_id=sandbox_id, public_key=public_key, rotate=rotate))

    async def set_machine_agents(self, sandbox_id: str, allowed_agents: Sequence[str]) -> AccountMachine | None:
        """Replace the agent ids a registered computer serves."""
        return await self._call(ops.set_machine_agents(sandbox_id=sandbox_id, allowed_agents=allowed_agents))

    async def revoke_machine(self, sandbox_id: str) -> bool:
        """Remove the registration and disconnect the computer. The sandbox record stays."""
        return await self._call(ops.revoke_machine(sandbox_id=sandbox_id))

    async def open_observability_session(self, *, project: str, stage: str) -> ObservabilitySession:
        """A read-only ticket for one stage's logs and traces. Needs a `broods login` session token."""
        return await self._call(ops.open_observability_session(project=project, stage=stage))

    async def read_logs(
        self,
        *,
        project: str,
        stage: str,
        level: LogLevel = "INFO",
        limit: int = 50,
        sandbox_id: str | None = None,
        range: HistoryRange | None = None,
    ) -> list[LogLine]:
        """A stage's newest log lines. Needs a `broods login` session token."""
        if limit <= 0:
            return []
        message = obs.logs_message(limit=limit, level=level, sandbox_id=sandbox_id, range=range)
        read = await self._history(project=project, stage=stage, message=message, stream="logs")

        return obs.log_lines(read=read)

    async def read_log_page(
        self,
        *,
        project: str,
        stage: str,
        range: HistoryRange,
        level: LogLevel = "INFO",
        limit: int = 50,
        sandbox_id: str | None = None,
    ) -> LogPage:
        """One page of a stage's logs in `range`. Pass `nextTo` as the next range's `to`."""
        if limit <= 0:
            return {"logs": []}
        message = obs.logs_message(limit=limit, level=level, sandbox_id=sandbox_id, range=range)

        return obs.log_page(read=await self._history(project=project, stage=stage, message=message, stream="logs"))

    async def read_trace(self, *, project: str, stage: str, trace_id: str) -> list[TraceStep]:
        """Every model step and tool call of one run. Needs a `broods login` session token."""
        message = obs.trace_message(trace_id=trace_id)

        return obs.trace_steps(read=await self._history(project=project, stage=stage, message=message, stream="traces"))

    async def list_runs(
        self,
        *,
        project: str,
        stage: str,
        agent_id: str | None = None,
        limit: int = 20,
        status: str | None = None,
        range: HistoryRange | None = None,
    ) -> RunList:
        """A stage's runs, newest first. Needs a `broods login` session token."""
        session = await self.open_observability_session(project=project, stage=stage)
        backfill = obs.runs_backfill(limit=limit, status=status, range=range)
        message = obs.spans_message(limit=backfill, agent_id=agent_id, range=range)
        read = await self._read(session=session, message=message, stream="traces")
        # No echo: a gateway that predates the agent filter sent every agent's newest traces.
        if agent_id and read.agent_id != agent_id and backfill < obs.MAX_BACKFILL:
            message = obs.spans_message(limit=obs.MAX_BACKFILL, agent_id=agent_id, range=range)
            read = await self._read(session=session, message=message, stream="traces")

        return obs.run_list(read=read, agent_id=agent_id, status=status, limit=limit)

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

    async def _history(self, *, project: str, stage: str, message: JsonObject, stream: str) -> obs.Backfill:
        session = await self.open_observability_session(project=project, stage=stage)

        return await self._read(session=session, message=message, stream=stream)

    async def _read(self, *, session: ObservabilitySession, message: JsonObject, stream: str) -> obs.Backfill:
        url = obs.socket_url(base_url=self._base_url, project=session["projectSlug"], stage=session["stageSlug"])

        return await obs.read_async(url=url, token=session["token"], message=message, stream=stream)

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
            headers={**(self._headers if call.authorized else {}), **call.headers},
            timeout=self._timeout if call.timeout is None else call.timeout,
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
