"""Shapes the Broods API returns. Keys keep the API's camelCase spelling."""

from collections.abc import Mapping
from typing import Literal, TypeAlias, Union

from typing_extensions import NotRequired, TypedDict

JsonValue: TypeAlias = Union[str, int, float, bool, None, list["JsonValue"], dict[str, "JsonValue"]]
JsonObject: TypeAlias = dict[str, JsonValue]
# Config you send: any JSON object, as a plain dict or another mapping.
ConfigInput: TypeAlias = Mapping[str, object]

RunMode: TypeAlias = Literal["reject", "followup", "collect", "steer"]
RunState: TypeAlias = Literal[
    "accepted",
    "queued",
    "applied",
    "processing",
    "awaiting_approval",
    "awaiting_input",
    "completed",
    "failed",
    "expired",
    "not_found",
]
# One frame of a streamed run, such as `{"type": "text-delta", "text": "Hi"}`.
StreamPart: TypeAlias = JsonObject


class BroodsAccount(TypedDict):
    """The account the key belongs to."""

    accountId: str
    username: str
    status: str
    auditRetentionDays: NotRequired[int]


class AccountWorkspace(TypedDict):
    """A workspace: a disk of files agents and sandboxes share."""

    accountId: str
    workspaceId: str
    name: str
    description: NotRequired[str]
    config: JsonObject
    createdAt: str
    updatedAt: str
    status: NotRequired[JsonObject | None]


class UpdateWorkspaceInput(TypedDict, total=False):
    """Fields to change. `description: None` clears it; `config` merges key by key."""

    name: str
    description: str | None
    config: ConfigInput


class WorkspaceFileEntry(TypedDict):
    """One file or folder in a workspace."""

    path: str
    name: str
    isFolder: bool
    sizeBytes: NotRequired[int]
    updatedAt: NotRequired[str]


class WorkspaceFilesPage(TypedDict):
    """One page of files. Pass `nextCursor` back as `cursor` for the next page."""

    files: list[WorkspaceFileEntry]
    nextCursor: NotRequired[str]


class WorkspaceFileStat(TypedDict):
    """A file's size and version. Send `etag` as `if_match` to write only over that version."""

    size: int
    etag: str | None


class WorkspaceDeleteResult(TypedDict):
    """One path of a batch delete."""

    path: str
    deleted: bool
    error: NotRequired[str]


class WorkspaceLink(TypedDict):
    """A link anyone holding it can use until it expires."""

    url: str
    path: str
    expiresInSeconds: int


class WorkspaceCheckpoint(TypedDict):
    """A named, read-only copy of a workspace at one moment."""

    name: str
    createdAt: str


class WorkspaceCheckpoints(TypedDict):
    """Checkpoints newest first, and how many sandbox mounts write the workspace now."""

    checkpoints: list[WorkspaceCheckpoint]
    writers: int


class WorkspaceChange(TypedDict):
    """One path that changed between a checkpoint and live, or two checkpoints."""

    path: str
    change: Literal["added", "changed", "removed"]
    kind: Literal["file", "dir", "symlink"]


class WorkspaceChanges(TypedDict):
    """Changed paths. `truncated` is true when the list stopped at 100,000 paths."""

    changes: list[WorkspaceChange]
    truncated: bool


class ForkedFrom(TypedDict):
    """The workspace and checkpoint a fork started from."""

    workspaceId: str
    checkpoint: str


class WorkspaceFork(TypedDict):
    """The new workspace a fork made."""

    workspace: AccountWorkspace
    forkedFrom: ForkedFrom


class WorkspaceRestore(TypedDict):
    """`savedAs` is the checkpoint of live taken just before the restore, so it can be undone."""

    restored: str
    savedAs: str


class StoragePoint(TypedDict):
    """Bytes held at one daily storage snapshot."""

    at: str
    bytes: int


class WorkspaceUsage(TypedDict):
    """Bytes the workspace held at each daily snapshot in the range, oldest first."""

    workspaceId: str
    range: str
    storage: list[StoragePoint]


class UsageTotals(TypedDict):
    """Token, call and compute totals for a stage over a range."""

    inputTokens: int
    outputTokens: int
    reasoningTokens: int
    cachedInputTokens: int
    cacheWriteTokens: int
    totalTokens: int
    invocations: int
    modelCalls: int
    runtimeWallMs: int
    agentSandboxCpuUsec: int
    toolSandboxCpuUsec: int


class StageUsage(TypedDict):
    """Usage of one project stage over a range."""

    range: str
    startTimeMs: int
    endTimeMs: int
    totals: UsageTotals


class AccountAgent(TypedDict):
    """An agent. Secrets in `config` come back redacted as `********`."""

    accountId: str
    agentId: str
    name: str
    description: NotRequired[str]
    status: str
    config: JsonObject
    createdAt: str
    updatedAt: str


class CreateAgentResult(TypedDict):
    """The agent `create_agent` made."""

    accountId: str
    agentId: str
    name: str
    description: NotRequired[str]


class UpdateAgentInput(TypedDict, total=False):
    """Fields to change. `description: None` clears it; `config` merges key by key."""

    name: str
    description: str | None
    config: ConfigInput


class AccountSandbox(TypedDict):
    """A sandbox config. Secrets such as `envVars` come back redacted."""

    accountId: str
    sandboxId: str
    name: str
    description: NotRequired[str]
    config: JsonObject
    createdAt: str
    updatedAt: str


class UpdateSandboxInput(TypedDict, total=False):
    """Fields to change. `description: None` clears it; `config` merges key by key."""

    name: str
    description: str | None
    config: ConfigInput


class SandboxSpecs(TypedDict):
    """The machine size of a sandbox reservation."""

    vcpu: float
    memoryMb: int
    storageGb: NotRequired[int]


class SandboxInstance(TypedDict):
    """A live reservation of a sandbox config. Feed `reservationKey` to `exec_sandbox`."""

    sandboxId: NotRequired[str]
    reservationKey: str
    name: str
    provider: str
    status: Literal["running", "suspending", "suspended", "terminating", "error"]
    errorMessage: NotRequired[str]
    externalId: str
    snapshotId: NotRequired[str]
    specs: SandboxSpecs
    project: NotRequired[str]
    stage: NotRequired[str]
    agentId: NotRequired[str]
    workspaceId: NotRequired[str]
    ephemeral: bool
    createdAt: str
    lastUsedAt: str


class SandboxExecResult(TypedDict):
    """A command's output. A non-zero exit is `ok: False`, not an error."""

    ok: bool
    runtime: str
    exitCode: int | None
    stdout: str
    stderr: str
    durationMs: float
    truncated: bool
    provider: str


class SandboxRefreshResult(TypedDict):
    """The reservation's state as the provider reports it."""

    status: str
    externalId: NotRequired[str]


class SandboxLifecycleResult(TypedDict):
    """The reservation's state after suspend, resume or terminate."""

    status: str


class SandboxSnapshotResult(TypedDict):
    """A snapshot, `building` until its image lands on some providers."""

    status: str
    snapshotId: NotRequired[str]
    externalImageId: NotRequired[str]


class AccountKey(TypedDict):
    """A scoped `bask_` key as listed. `keyHint` is its last characters, never the secret."""

    keyId: str
    name: str
    description: NotRequired[str]
    keyHint: str
    actions: list[str]
    project: NotRequired[str]
    stage: NotRequired[str]
    expiresAt: str | None
    lastUsedAt: str | None
    createdAt: str


class CreatedKey(AccountKey):
    """A new key. `token` is shown only once."""

    token: str


class RunAccepted(TypedDict):
    """A run the server accepted to run in the background."""

    statusUrl: str
    runId: str
    eventId: str
    agentId: str
    conversationKey: str
    status: NotRequired[Literal["accepted", "queued", "applied", "processing"]]
    requestedMode: NotRequired[RunMode]


class RunStatus(TypedDict):
    """A run's state. `not_found` is what the SDK returns for a 404."""

    status: RunState
    runId: NotRequired[str]
    eventId: NotRequired[str]
    agentId: NotRequired[str]
    conversationKey: NotRequired[str]
    requestedMode: NotRequired[RunMode]
    appliedMode: NotRequired[RunMode]
    appliedToEventId: NotRequired[str]
    result: NotRequired[JsonValue]
    response: NotRequired[JsonValue]
    error: NotRequired[str]
    stoppedByUser: NotRequired[bool]
    approvals: NotRequired[list[JsonObject]]
    questions: NotRequired[list[JsonObject]]


class RunResult(TypedDict):
    """A finished streamed run: its text, every frame, and the structured output if any."""

    text: str
    events: list[StreamPart]
    output: JsonValue
