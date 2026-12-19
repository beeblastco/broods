"""Shapes the Broods API returns. Keys keep the API's camelCase spelling."""

from collections.abc import Mapping
from typing import Literal, TypeAlias, Union

from typing_extensions import NotRequired, TypedDict

JsonValue: TypeAlias = Union[str, int, float, bool, None, list["JsonValue"], dict[str, "JsonValue"]]
JsonObject: TypeAlias = dict[str, JsonValue]
# Config you send: any JSON object, as a plain dict or another mapping.
ConfigInput: TypeAlias = Mapping[str, object]

RunMode: TypeAlias = Literal["reject", "followup", "collect", "steer"]
LogLevel: TypeAlias = Literal["DEBUG", "INFO", "WARN", "ERROR"]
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


class WorkspaceSourceStatus(TypedDict):
    """A `config.sources` entry's last sync; `error` is why the last one failed."""

    name: str
    syncedAt: NotRequired[str]
    files: NotRequired[int]
    error: NotRequired[str]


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
    sources: NotRequired[list[WorkspaceSourceStatus]]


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


class SandboxForkResult(TypedDict):
    """A new instance of the same sandbox config, under its own reservation key."""

    status: Literal["running"]
    reservationKey: str
    externalId: str


class SandboxTimeoutResult(TypedDict):
    """The idle window that runs from now."""

    idleTimeoutSeconds: int


class SandboxNetworkResult(TypedDict):
    """The network now on the reservation, None when the config has none."""

    network: JsonObject | None


class SandboxFileWritten(TypedDict):
    """A file written into a sandbox."""

    path: str
    bytes: int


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


class AccountEnvVar(TypedDict):
    """An account env var. Its value is never returned."""

    name: str
    updatedAt: str


class WorkspaceExecResult(TypedDict):
    """One command's output on a fresh sandbox with workspaces mounted."""

    ok: bool
    exitCode: int | None
    stdout: str
    stderr: str
    timedOut: bool
    truncated: bool
    provider: str
    changedPaths: NotRequired[list[str]]
    timing: JsonObject


class WorkspaceExecMount(TypedDict):
    """A workspace `exec_workspaces` mounts, read-only when `readOnly` is set."""

    workspace: str
    readOnly: NotRequired[bool]


class WorkspaceMountToken(TypedDict):
    """A token that mounts a workspace with `byeol mount`."""

    tokenId: str
    name: str
    readOnly: bool
    status: Literal["active", "expired", "revoked"]
    expiresAt: int
    createdAt: int
    revokedAt: NotRequired[int]


class CreatedWorkspaceMountToken(WorkspaceMountToken):
    """A new mount token, shown once. `server` and `tls` are what `byeol mount` dials."""

    token: str
    server: str
    tls: bool
    once: NotRequired[bool]
    allowedIps: NotRequired[list[str]]


class Repo(TypedDict):
    """A git repo on its own disk, served at `remoteUrl` to repo tokens only."""

    repoId: str
    name: str
    defaultBranch: str
    diskId: str
    createdAt: int
    forkOf: NotRequired[str]
    remoteUrl: str


class RepoDeleted(TypedDict):
    """The repos a delete removed: the repo, and its forks with `cascade`."""

    deleted: list[str]


class RepoToken(TypedDict):
    """A git and Git LFS token for one repo. `write: False` clones and fetches only."""

    tokenId: str
    name: str
    write: bool
    status: Literal["active", "expired", "revoked"]
    expiresAt: int
    createdAt: int
    revokedAt: NotRequired[int]


class CreatedRepoToken(RepoToken):
    """A new repo token, shown once. git takes it as the password, any username."""

    token: str
    username: str
    remoteUrl: str


class RepoRef(TypedDict):
    """One branch or tag and the commit it points at."""

    name: str
    sha: str


class RepoRefs(TypedDict):
    """Every ref, and the one HEAD points at, like `refs/heads/main`."""

    head: str | None
    refs: list[RepoRef]


class RepoTreeEntry(TypedDict):
    """One file or folder of a tree."""

    name: str
    path: str
    type: Literal["blob", "tree", "commit"]
    mode: str
    sha: str
    size: NotRequired[int]


class RepoTree(TypedDict):
    """One folder at a commit."""

    commit: str
    path: str
    entries: list[RepoTreeEntry]


class RepoPerson(TypedDict):
    """A commit's author or committer."""

    name: str
    email: str


class RepoSignature(RepoPerson):
    """An author or committer with the time they signed."""

    date: str


class RepoCommit(TypedDict):
    """One commit of a log."""

    sha: str
    parents: list[str]
    author: RepoSignature
    committer: RepoSignature
    message: str


class RepoLog(TypedDict):
    """Commits newest first. Pass `nextCursor` back as `cursor` for the next page."""

    commits: list[RepoCommit]
    nextCursor: str | None


class RepoChangedFile(TypedDict):
    """A path and its status letter as `git diff --name-status` prints it."""

    path: str
    status: str


class RepoComparison(TypedDict):
    """How `head` differs from `base` since they parted. `mergeBase` is None with no shared history."""

    base: str
    head: str
    mergeBase: str | None
    ahead: int
    behind: int
    files: list[RepoChangedFile]
    patch: NotRequired[str]
    patchTruncated: NotRequired[bool]


class RepoFileWrite(TypedDict):
    """A file to write in a commit: UTF-8 text, or base64 with `encoding`."""

    path: str
    content: str
    encoding: NotRequired[Literal["utf-8", "base64"]]
    mode: NotRequired[Literal["100644", "100755", "120000"]]


class RepoFileDelete(TypedDict):
    """A file to delete in a commit."""

    path: str
    delete: Literal[True]


RepoFileChange: TypeAlias = Union[RepoFileWrite, RepoFileDelete]


class RepoCommitResult(TypedDict):
    """The commit `commit_repo` made and the branch it moved."""

    commit: str
    parent: str | None
    branch: str


class GitWebhook(TypedDict):
    """A webhook that gets a signed `git.push` event per push. No `repoIds`: every repo."""

    webhookId: str
    url: str
    repoIds: NotRequired[list[str]]
    createdAt: int
    lastError: NotRequired[str]
    lastDeliveredAt: NotRequired[int]


class CreatedGitWebhook(GitWebhook):
    """A new git webhook. `secret` signs its events and is shown once."""

    secret: str


class WorkspaceSearchHit(TypedDict):
    """One indexed chunk that matched: `line` is where it starts; `score` is a vector search's."""

    path: str
    line: int
    text: str
    score: NotRequired[float]


class WorkspaceSearchIndex(TypedDict):
    """How far a workspace's search index has come: `upToDate` once it reached every change."""

    folders: list[str]
    vectors: bool
    files: int
    upToDate: bool
    indexedAt: NotRequired[str]
    error: NotRequired[str]


class WorkspaceSearchResult(TypedDict):
    """Matches, best first, and the index state."""

    results: list[WorkspaceSearchHit]
    index: WorkspaceSearchIndex


class WorkspaceGrepMatch(TypedDict):
    """One matching line, or lines with `endLine` on a multiline match."""

    path: str
    line: int
    endLine: NotRequired[int]
    text: str


class WorkspaceGrepLine(TypedDict):
    """A line of a context group; `match` is false on a context line."""

    line: int
    text: str
    match: bool


class WorkspaceGrepGroup(TypedDict):
    """A file's matches with their context lines, when context was asked for."""

    path: str
    lines: list[WorkspaceGrepLine]


class WorkspaceGrepResult(TypedDict):
    """Grep matches; `stoppedReason` says why a search ended before the last file."""

    matches: list[WorkspaceGrepMatch]
    groups: NotRequired[list[WorkspaceGrepGroup]]
    stoppedReason: Literal["completed", "max_results", "deadline", "incomplete"]
    filesScanned: int
    filesSkipped: int
    durationMs: int


class GitHubRunner(TypedDict):
    """A `runs-on` label that runs GitHub Actions jobs on a Broods sandbox config."""

    label: str
    sandboxId: str
    accountId: str
    createdAt: int


class GitHubRunnerJob(TypedDict):
    """One GitHub Actions job a runner label took."""

    owner: str
    repo: str
    jobId: int
    runId: int
    name: str
    label: str
    status: Literal["queued", "starting", "running", "completed", "failed"]
    conclusion: NotRequired[str]
    error: NotRequired[str]
    createdAt: int
    updatedAt: int


class GitHubRunners(TypedDict):
    """The org's runner labels and latest jobs. `enabled` is False until the operator turns runners on."""

    enabled: bool
    runners: list[GitHubRunner]
    jobs: list[GitHubRunnerJob]


class Cron(TypedDict):
    """A schedule that runs an agent."""

    accountId: str
    cronId: str
    name: str
    description: NotRequired[str]
    agentId: str
    events: list[JsonObject]
    conversationKey: NotRequired[str]
    scheduleExpression: str
    timezone: NotRequired[str]
    status: Literal["active", "paused"]
    createdAt: str
    updatedAt: str
    lastInvokedAt: NotRequired[str]
    lastStatus: NotRequired[Literal["started", "completed", "failed"]]
    lastError: NotRequired[str]


class UpdateCronInput(TypedDict, total=False):
    """Fields to change. `None` clears an optional one; send `input` or `events`, not both."""

    name: str
    description: str | None
    agentId: str
    conversationKey: str | None
    scheduleExpression: str
    timezone: str | None
    status: Literal["active", "paused"]
    input: str
    events: list[ConfigInput]


class CronRun(TypedDict):
    """One run a cron started."""

    accountId: str
    cronId: str
    runId: str
    eventId: str
    conversationKey: str
    status: Literal["started", "completed", "failed"]
    result: NotRequired[JsonValue]
    error: NotRequired[str]
    startedAt: str
    completedAt: NotRequired[str]


class AccountMcp(TypedDict):
    """An MCP server on one stage. `transport` says which of url, hosted bundle or machine command it runs."""

    accountId: str
    connected: NotRequired[bool]
    serverId: str
    projectId: str
    stageId: str
    name: str
    description: NotRequired[str]
    transport: Literal["http", "hosted", "machine"]
    url: NotRequired[str]
    sandbox: NotRequired[str]
    command: NotRequired[list[str]]
    sha256: NotRequired[str]
    runtime: NotRequired[Literal["auto", "lambda"]]
    headers: NotRequired[dict[str, str]]
    oauth: NotRequired[JsonObject]
    allowedTools: NotRequired[list[str]]
    sensitive: NotRequired[bool | list[str]]
    disabled: bool
    status: str
    createdAt: str
    updatedAt: str
    deletedAt: NotRequired[str]


class McpOauthInput(TypedDict):
    """A refresh-token grant. `clientSecret` and `refreshToken` must be `${NAME}` env refs."""

    clientId: str
    clientSecret: str
    refreshToken: str
    tokenUrl: NotRequired[str]


class McpServerFields(TypedDict, total=False):
    """Fields of an MCP server. An inline `bundle` is at most 10 MB; a larger one goes through `upload_mcp_bundle`."""

    description: str
    url: str
    sandbox: str
    command: list[str]
    bundle: str
    bundleStorageId: str
    sha256: str
    headers: dict[str, str]
    oauth: McpOauthInput
    allowedTools: list[str]
    sensitive: bool | list[str]
    runtime: Literal["auto", "lambda"]


class CreateMcpInput(McpServerFields):
    """A new MCP server: `url` for http, `bundle` for hosted, `sandbox` and `command` for a machine."""

    name: str


class UpdateMcpInput(McpServerFields, total=False):
    """Fields to change."""

    name: str
    disabled: bool


class McpBundleUpload(TypedDict):
    """An uploaded hosted MCP bundle: pass both keys to `create_mcp` or `update_mcp`."""

    bundleStorageId: str
    sha256: str


class PolicyRule(TypedDict):
    """One allow or deny rule. `resources` narrows it by kind, such as `toolNames` or `workspaceIds`."""

    id: str
    effect: Literal["allow", "deny"]
    actions: list[str]
    resources: NotRequired[dict[str, list[str]]]
    conditions: NotRequired[list[JsonObject]]


class PolicyDocument(TypedDict):
    """Rules over agent and API actions; `mode: "audit"` records denials without enforcing them."""

    version: Literal[1]
    mode: NotRequired[Literal["enforce", "audit"]]
    rules: list[PolicyRule]


class AccountPolicy(TypedDict):
    """A policy document agents and channels attach."""

    accountId: str
    policyId: str
    name: str
    description: NotRequired[str]
    document: PolicyDocument
    status: str
    createdAt: str
    updatedAt: str


class UpdatePolicyInput(TypedDict, total=False):
    """Fields to change. `description: None` clears it."""

    name: str
    description: str | None
    document: PolicyDocument
    status: str


class AccountRole(TypedDict):
    """A role: a policy of API actions a session takes on. `projectId` and `stageId` bound who may assume it."""

    accountId: str
    roleId: str
    name: str
    projectId: NotRequired[str]
    stageId: NotRequired[str]
    status: Literal["active", "disabled"]
    policy: PolicyDocument
    createdAt: str
    updatedAt: str


class UpdateRoleInput(TypedDict, total=False):
    """Fields to change. `status: "disabled"` ends every live session of the role."""

    name: str
    policy: PolicyDocument
    status: Literal["active", "disabled"]


class AssumeRoleResult(TypedDict):
    """A session token acting as the role. Pass it as `api_key` to a new client."""

    token: str
    expiresAt: str


class AuditHead(TypedDict):
    """The newest row of the audit ledger."""

    seq: int
    hash: str


class AuditPage(TypedDict):
    """Ledger rows oldest first. Pass `nextSince` back as `since` for the next page."""

    events: list[JsonObject]
    nextSince: int
    head: AuditHead | None


class AuditVerification(TypedDict):
    """Whether the hash chain holds from `checkedFrom` to `checkedTo`."""

    ok: bool
    brokenAtSeq: NotRequired[int]
    checkedFrom: NotRequired[int]
    checkedTo: NotRequired[int]


class AuditSink(TypedDict):
    """The webhook the ledger is exported to."""

    kind: Literal["webhook"]
    url: str
    exportedSeq: int
    lastError: NotRequired[str]
    updatedAt: str


class AuditEventSummary(TypedDict):
    """One ledger row without its hash chain."""

    at: str
    actor: str | None
    action: str
    resource: str | None
    summary: str | None
    traceId: str | None


class AuditSummary(TypedDict):
    """The newest matching ledger rows and how much of the ledger was looked at."""

    scanned: str
    matched: int
    events: list[AuditEventSummary]


class AccountChannel(TypedDict):
    """A channel record: which agents answer one chat, and what they may do there."""

    accountId: str
    channelId: str
    platform: str
    externalId: str
    workspaceRef: NotRequired[str]
    name: str
    description: NotRequired[str]
    config: JsonObject
    status: Literal["active", "deleted"]
    createdAt: str
    updatedAt: str


class UpdateChannelInput(TypedDict, total=False):
    """Fields to change. `None` clears an optional one; `config` replaces the whole config."""

    name: str
    description: str | None
    workspaceRef: str | None
    config: ConfigInput
    status: Literal["active", "deleted"]


class SkillFile(TypedDict):
    """One file of a skill."""

    path: str
    size: NotRequired[int]


class Skill(TypedDict):
    """A skill agents load by name."""

    path: str
    name: str
    description: str
    files: NotRequired[list[SkillFile]]


class SkillUploadFile(TypedDict):
    """One file of a skill upload, base64 encoded."""

    path: str
    contentBase64: str
    contentType: NotRequired[str]


class SkillUploadInput(TypedDict, total=False):
    """A skill's source: `json` needs name, description, content; `files` a root `SKILL.md`; `github` a tree `url`."""

    source: Literal["json", "files", "github"]
    name: str
    description: str
    content: str
    files: list[SkillUploadFile]
    url: str


class AccountMachine(TypedDict):
    """A registered computer on a machine sandbox. `allowedAgents` starts empty: no agent may use it."""

    sandboxId: str
    name: str
    keyId: str
    allowedAgents: list[str]
    createdAt: str
    updatedAt: str


class Connection(TypedDict):
    """A model plan connected to the account, such as ChatGPT."""

    type: str
    clientId: str
    hostId: str
    email: NotRequired[str]
    scopes: list[str]
    expiresAt: str
    updatedAt: str
    models: NotRequired[list[str]]


class ConnectionStart(TypedDict):
    """The PKCE values that start a connection's sign-in."""

    redirectUri: str
    codeChallenge: str
    state: str
    nonce: str


class ConnectionStartResult(TypedDict):
    """Where to send the person to sign in."""

    authorizeUrl: str
    clientId: str
    hostId: str


class ConnectionCode(TypedDict):
    """The code the sign-in redirect returned, to finish a connection."""

    code: str
    codeVerifier: str
    redirectUri: str
    nonce: str
    clientId: str
    hostId: str


class StageKey(TypedDict):
    """A key that starts and reads its own runs on one stage. `token` is shown once."""

    keyId: str
    token: str
    keyHint: str
    name: str
    project: str
    stage: str
    expiresAt: str


class RotateSecretResult(TypedDict):
    """The account's new key, shown once. The old one stops at once."""

    account: BroodsAccount
    secret: str


class DeleteAccountResult(TypedDict):
    """Whether the account is gone, and how many rows of each kind went with it."""

    deleted: bool
    cleanup: NotRequired[dict[str, int]]


class StorageTrust(TypedDict):
    """What an own bucket's role trusts. The ARN and policy are absent on a deployment with no AWS."""

    externalId: str
    principalArn: NotRequired[str]
    trustPolicy: NotRequired[str]


class SsoConnection(TypedDict):
    """One identity provider for one email domain. Register `callbackUrl` at the provider."""

    id: str
    type: Literal["oidc", "saml"]
    domain: str
    issuer: str
    callbackUrl: str
    metadataUrl: NotRequired[str]


class SsoGroupRule(TypedDict):
    """A person in `group` at their first SSO sign-in also joins `orgId` with `role`."""

    group: str
    orgId: str
    role: Literal["admin", "member"]


class SsoGroupRuleView(SsoGroupRule):
    """A group rule with its org's name."""

    orgName: str


class OidcConnectionInput(TypedDict):
    """A self-hosted OIDC connection. `groupsClaim` defaults to `groups`."""

    type: Literal["oidc"]
    domain: str
    issuer: str
    clientId: str
    clientSecret: str
    discoveryUrl: NotRequired[str]
    groupsClaim: NotRequired[str]


class SamlConnectionInput(TypedDict):
    """A self-hosted SAML connection. `certificate` is PEM; `groupsAttribute` defaults to `groups`."""

    type: Literal["saml"]
    domain: str
    entityId: str
    ssoUrl: str
    certificate: str
    groupsAttribute: NotRequired[str]


SsoConnectionInput: TypeAlias = Union[OidcConnectionInput, SamlConnectionInput]


class SsoSettings(TypedDict):
    """Who joins the org through SSO."""

    provider: Literal["self-host", "workos"]
    defaultRole: Literal["admin", "member"]
    groupRules: list[SsoGroupRuleView]
    connections: list[SsoConnection]
    workosOrganizationId: str | None


class SsoSettingsPatch(TypedDict, total=False):
    """Fields to change. `groupRules` replaces the whole list."""

    defaultRole: Literal["admin", "member"]
    groupRules: list[SsoGroupRule]


class ObservabilitySession(TypedDict):
    """A read-only ticket for one stage's logs and traces."""

    token: str
    projectSlug: str
    stageSlug: str


# A time range in Unix milliseconds; `from` is a Python keyword, hence the call form.
HistoryRange = TypedDict("HistoryRange", {"from": int, "to": int})


class LogLine(TypedDict):
    """One log line."""

    at: str
    level: str
    message: str
    event: str
    traceId: str | None
    agentId: str | None


class LogPage(TypedDict):
    """One page of logs. Pass `nextTo` as the next range's `to`; `incomplete` says why rows may be missing."""

    logs: list[LogLine]
    nextTo: NotRequired[int]
    incomplete: NotRequired[str]


class RunSummary(TypedDict):
    """One run: its root span's facts."""

    traceId: str
    at: str
    status: str
    durationMs: float
    agentId: str | None
    conversation: str | None
    schedule: str | None
    input: str | None
    error: str | None
    steps: float | None
    toolCalls: float | None
    inputTokens: float | None
    outputTokens: float | None


class RunList(TypedDict):
    """Runs newest first. `incomplete` says why some may be missing."""

    runs: list[RunSummary]
    nextTo: NotRequired[int]
    incomplete: NotRequired[str]


class TraceStep(TypedDict):
    """One model step or tool call of a run, payloads cut to what a reader can use."""

    at: str
    kind: str
    status: str
    durationMs: float
    name: str
    error: str | None
    input: str | None
    output: str | None
    inputTokens: float | None
    outputTokens: float | None
    finish: str | None
