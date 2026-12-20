// Edge-safe (`broods/account`): fetch only, no Node built-ins or .env loading, so it runs in
// Convex actions and Cloudflare Workers as well as Node and Bun.

import { BroodsApiError } from "./api-error.ts";
import type {
  ChannelPartition,
  AgentConfig,
  ChannelReplyIn,
  PolicyDocument,
  CreateCronInput,
  SandboxConfig,
  SandboxProvider,
  UpdateCronInput,
  WorkspaceConfig,
} from "./contracts.ts";
import type { ObservabilityClientOptions } from "./observability-client.ts";
import {
  type LogLevel,
  type ObservabilityHistoryRange,
  MAX_OBSERVABILITY_BACKFILL,
} from "./observability-contracts.ts";
import {
  auditSummaries,
  type AuditEventSummary,
  type AuditLedgerRow,
  logLine,
  type LogLine,
  runSummaries,
  type RunSummary,
  TRACE_STEP_FIELDS,
  traceSteps,
  type TraceStep,
} from "./observability-read.ts";
import { readSseStream } from "./stream.ts";
import { sendWithRetry, type TransportOptions } from "./transport.ts";
import type { Cron, CronRun, Skill } from "./types.ts";
import type {
  Connection,
  ConnectionCode,
  ConnectionStart,
  ConnectionStartResult,
  ConnectionType,
} from "../../convex/model/connections.ts";
import type {
  ByeolDiskSummary,
  WorkspaceGrepInput,
} from "../../convex/model/byeol.ts";
import type { ApiPolicyAction } from "../../convex/model/policyDocument.ts";

export { BroodsApiError };
export { BroodsTimeoutError } from "./transport.ts";
export type { TransportOptions } from "./transport.ts";
export type { ApiPolicyAction };
export { forwardSandboxPort, type SandboxPortForward } from "./port-forward.ts";

// Copy of `DEFAULT_CORE_BASE_URL`: importing client.ts would pull in Node-only code.
const DEFAULT_ACCOUNT_BASE_URL = "https://gateway.broods.app";
const ACCOUNT_ENV_VAR_NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/;
// The longest default command timeout of any provider; the server answers for a shorter one.
const EXEC_DEFAULT_SECONDS = 300;

type FileBody = NonNullable<RequestInit["body"]>;

type PortAnswer = Omit<SandboxPort, "url"> & { path: string };

/** Objects merge key by key, `null` deletes a key, arrays and scalars replace. */
export type ConfigPatch<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: ConfigPatch<T[K]> | null }
    : T;

export interface BroodsAccountClientOptions extends TransportOptions {
  baseUrl?: string;
  accountSecret?: string;
  /** From {@link BroodsAccountClient.assumeRole}; wins over `accountSecret`. */
  sessionToken?: string;
  fetch?: typeof fetch;
}

export interface BroodsAccount {
  accountId: string;
  username: string;
  status: string;
  /** Absent means the 90 day default. */
  auditRetentionDays?: number;
  [key: string]: unknown;
}

/** `config` secrets come back redacted as `********`. */
export interface AccountAgent {
  accountId: string;
  agentId: string;
  name: string;
  description?: string;
  status: string;
  config: AgentConfig;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAgentResult {
  accountId: string;
  agentId: string;
  name: string;
  description?: string;
}

export interface AccountEnvVar {
  name: string;
  updatedAt: string;
}

export type {
  Connection,
  ConnectionCode,
  ConnectionStart,
  ConnectionStartResult,
  ConnectionType,
};

export interface UpdateAgentInput {
  name?: string;
  description?: string | null;
  config?: ConfigPatch<AgentConfig>;
}

export interface AccountWorkspace {
  accountId: string;
  workspaceId: string;
  name: string;
  description?: string;
  config: WorkspaceConfig;
  createdAt: string;
  updatedAt: string;
  /** Set on a workspace in the trash. */
  deletedAt?: string;
  /** On `getWorkspace` only: the disk now, or null before anything wrote it. */
  status?: WorkspaceStatus | null;
  /** On `getWorkspace` only, when `config.sources` names any: each one's last sync. */
  sources?: WorkspaceSourceStatus[];
}

export type WorkspaceStatus = ByeolDiskSummary;

/** `error` is why the last sync failed; the folder keeps what the last good sync left. */
export interface WorkspaceSourceStatus {
  name: string;
  syncedAt?: string;
  files?: number;
  error?: string;
}

/** The bytes the workspace held at each daily storage snapshot in the range, oldest first. */
export interface WorkspaceUsage {
  workspaceId: string;
  range: string;
  storage: { at: string; bytes: number }[];
}

export interface WorkspaceFileEntry {
  path: string;
  name: string;
  isFolder: boolean;
  sizeBytes?: number;
  updatedAt?: string;
}

export interface WorkspaceDownloadLink {
  url: string;
  path: string;
  expiresInSeconds: number;
}

export interface WorkspaceFilesPage {
  files: WorkspaceFileEntry[];
  /** Pass back as `cursor` for the next page; unset on the last one. */
  nextCursor?: string;
}

/** A file's size and version; send `etag` as `ifMatch` to write only over that version. */
export interface WorkspaceFileStat {
  size: number;
  etag: string | null;
}

export interface WorkspaceDeleteResult {
  path: string;
  deleted: boolean;
  error?: string;
}

export interface WorkspaceExecMount {
  workspace: string;
  /** Mounted read-only: a write fails with EROFS. */
  readOnly?: boolean;
}

export interface WorkspaceExecOptions {
  /** A sandbox config id to run on; by default the deployment's own provider, egress denied. */
  sandbox?: string;
  timeoutSeconds?: number;
  outputLimitBytes?: number;
  /** Narrows the sandbox's egress for this call; it can never open more than the config. */
  network?: {
    mode: "allow-all" | "deny-all" | "restricted";
    allowDomains?: string[];
    allowCidrs?: string[];
  };
  /** Lists the files the command created or changed, up to 200. */
  listChanges?: boolean;
  /** Variables for this command only, laid over the sandbox config's `envVars`. */
  env?: Record<string, string>;
}

export interface WorkspaceExecResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  provider: string;
  changedPaths?: string[];
  timing: { totalMs: number; mountMs?: number; commandMs?: number };
}

export interface WorkspaceMountToken {
  tokenId: string;
  name: string;
  readOnly: boolean;
  status: "active" | "expired" | "revoked";
  expiresAt: number;
  createdAt: number;
  revokedAt?: number;
}

/** The token is shown once; `server` and `tls` are what `byeol mount` dials. */
export interface CreatedWorkspaceMountToken extends WorkspaceMountToken {
  token: string;
  server: string;
  tls: boolean;
  /** Only the first mount that uses it gets in. */
  once?: boolean;
  /** The networks the workspace's outside mounts dial from, set with this token. */
  allowedIps?: string[];
}

/** A git repo on its own disk, served over HTTPS at `remoteUrl` to repo tokens only. */
export interface Repo {
  repoId: string;
  name: string;
  defaultBranch: string;
  diskId: string;
  createdAt: number;
  /** The repo this one was forked from. */
  forkOf?: string;
  remoteUrl: string;
}

export interface RepoToken {
  tokenId: string;
  name: string;
  /** False: clone and fetch only. */
  write: boolean;
  status: "active" | "expired" | "revoked";
  expiresAt: number;
  createdAt: number;
  revokedAt?: number;
}

/** The token is shown once. git takes it as the password, any username. */
export interface CreatedRepoToken extends RepoToken {
  token: string;
  username: string;
  remoteUrl: string;
}

export interface RepoRefs {
  /** The ref HEAD points at, like `refs/heads/main`. */
  head: string | null;
  refs: { name: string; sha: string }[];
}

export interface RepoTreeEntry {
  name: string;
  path: string;
  type: "blob" | "tree" | "commit";
  mode: string;
  sha: string;
  size?: number;
}

export interface RepoCommit {
  sha: string;
  parents: string[];
  author: { name: string; email: string; date: string };
  committer: { name: string; email: string; date: string };
  message: string;
}

export interface RepoComparison {
  base: string;
  head: string;
  /** Null when the two share no history. */
  mergeBase: string | null;
  ahead: number;
  behind: number;
  /** Status letters as `git diff --name-status` prints them: A, M, D, T. */
  files: { path: string; status: string }[];
  patch?: string;
  patchTruncated?: boolean;
}

/** A write (content, UTF-8 or base64) or a delete of one file. */
export type RepoFileChange =
  | {
      path: string;
      content: string;
      encoding?: "utf-8" | "base64";
      mode?: "100644" | "100755" | "120000";
    }
  | { path: string; delete: true };

export interface RepoCommitInput {
  branch: string;
  message: string;
  author: { name: string; email: string };
  committer?: { name: string; email: string };
  files: RepoFileChange[];
  /** Where a branch that does not exist yet starts. */
  baseRef?: string;
  /** The branch head the commit expects; 40 zeros: the branch must not exist yet. */
  expectedHead?: string;
}

export interface GitWebhook {
  webhookId: string;
  url: string;
  /** Unset: every repo in the account. */
  repoIds?: string[];
  createdAt: number;
  lastError?: string;
  lastDeliveredAt?: number;
}

/** One indexed chunk that matched: `line` is where it starts; `score` is a vector search's. */
export interface WorkspaceSearchHit {
  path: string;
  line: number;
  text: string;
  score?: number;
}

/** Matches, best first, and how far the index has come: `upToDate` once it reached every change. */
export interface WorkspaceSearchResult {
  results: WorkspaceSearchHit[];
  index: {
    folders: string[];
    vectors: boolean;
    files: number;
    upToDate: boolean;
    indexedAt?: string;
    error?: string;
  };
}

/** A `runs-on` label whose GitHub Actions jobs run on a Broods sandbox config. */
export interface GitHubRunner {
  label: string;
  sandboxId: string;
  accountId: string;
  createdAt: number;
}

/** What `broods github runners` shows: the org's labels and its latest jobs. */
export interface GitHubRunners {
  /** False until the operator turns runners on. */
  enabled: boolean;
  runners: GitHubRunner[];
  jobs: {
    owner: string;
    repo: string;
    jobId: number;
    runId: number;
    name: string;
    label: string;
    status: "queued" | "starting" | "running" | "completed" | "failed";
    conclusion?: string;
    error?: string;
    createdAt: number;
    updatedAt: number;
  }[];
}

export interface AgentSignup {
  accountId: string;
  /** The account key, shown once. */
  secret: string;
  /** For a person to run `broods signup claim <code>` under their own login. */
  claimCode: string;
  /** Unix ms; the account is disabled then unless claimed. */
  expiresAt: number;
  claim: string;
}

export interface WorkspaceCheckpoint {
  name: string;
  createdAt: string;
}

export interface WorkspaceCheckpoints {
  /** Newest first. */
  checkpoints: WorkspaceCheckpoint[];
  /** Sandbox mounts writing the workspace now. A restore waits until there are none. */
  writers: number;
}

export interface WorkspaceChange {
  path: string;
  change: "added" | "changed" | "removed";
  kind: "file" | "dir" | "symlink";
}

export interface WorkspaceChanges {
  changes: WorkspaceChange[];
  /** True when the list stopped at 100,000 paths. */
  truncated: boolean;
}

export interface WorkspaceFork {
  workspace: AccountWorkspace;
  forkedFrom: { workspaceId: string; checkpoint: string };
}

export interface WorkspaceRestore {
  restored: string;
  /** The checkpoint of live taken just before the restore, so it can be undone. */
  savedAs: string;
}

/** A computer registered with its own key, which opens only the machine socket. */
export interface AccountMachine {
  sandboxId: string;
  name: string;
  /** SHA-256 of the registered public key, in hex. */
  keyId: string;
  /** Agent ids this computer serves. Starts empty: no agent may use it. */
  allowedAgents: string[];
  createdAt: string;
  updatedAt: string;
}

/** `config` secrets such as `envVars` come back redacted. */
export interface AccountSandbox {
  accountId: string;
  sandboxId: string;
  name: string;
  description?: string;
  labels?: Record<string, string>;
  config: SandboxConfig;
  createdAt: string;
  updatedAt: string;
  [key: string]: unknown;
}

export interface AccountPolicy {
  accountId: string;
  policyId: string;
  name: string;
  description?: string;
  document: PolicyDocument;
  status: string;
  createdAt: string;
  updatedAt: string;
}

/** `policy` uses API actions (`agents:read`); `projectId` + `stageId` bound who may assume it. */
export interface AccountRole {
  accountId: string;
  roleId: string;
  name: string;
  projectId?: string;
  stageId?: string;
  status: "active" | "disabled";
  policy: PolicyDocument;
  createdAt: string;
  updatedAt: string;
}

export type AuditPrincipalLink =
  | { kind: "user"; id: string; name?: string; channel?: string }
  | { kind: "api"; keyKind: "account" | "deployment" | "cron" | "role" }
  | { kind: "agent"; agentId: string };

/**
 * `hash` is sha256 of the canonical JSON of every other field (an absent optional is left
 * out, not null); `prevHash` is the previous row's `hash`.
 */
export interface AuditEvent {
  accountId: string;
  seq: number;
  prevHash: string;
  hash: string;
  /** Unix ms. */
  at: number;
  actor: {
    kind: string;
    id?: string;
    email?: string;
    name?: string;
    agentId?: string;
    /** On an agent actor: who asked, then each agent that delegated, oldest first. */
    chain?: AuditPrincipalLink[];
  };
  action: string;
  resource: { kind: string; id?: string; name?: string };
  summary: string;
  detailsJson?: string;
  projectId?: string;
  stageId?: string;
  traceId?: string;
}

export interface AuditPage {
  events: AuditEvent[];
  nextSince: number;
  head: { seq: number; hash: string } | null;
}

export interface AuditVerification {
  ok: boolean;
  brokenAtSeq?: number;
  checkedFrom?: number;
  checkedTo?: number;
}

export interface AuditSink {
  kind: "webhook";
  url: string;
  exportedSeq: number;
  lastError?: string;
  updatedAt: string;
}

export interface AssumeRoleResult {
  token: string;
  expiresAt: string;
}

export interface AccountChannel {
  accountId: string;
  channelId: string;
  platform: string;
  externalId: string;
  workspaceRef?: string;
  name: string;
  description?: string;
  config: ChannelRecordConfig;
  status: "active" | "deleted";
  createdAt: string;
  updatedAt: string;
}

/** A channel record narrows and adds; it never grants capability the agent lacks. */
export interface ChannelRecordConfig {
  /** Appended after the agent's own system prompt. */
  instructions?: string;
  agentBindings: Array<{ agentId: string; isDefault?: boolean }>;
  workspaces?: Array<{ name: string; workspaceId: string }>;
  policies?: string[];
  /** Also covers sandbox tools (`bash`, `read`, …); unknown names are ignored. */
  denyTools?: string[];
  /** Slack only. `source` replies where the message came from, threading only if it was. */
  replyIn?: ChannelReplyIn;
  partition?: ChannelPartition;
  sandboxImages?: string[];
  /** Readable from policy conditions as `userRoles`. */
  tagRoles?: Array<{ roleId: string; userIds: string[] }>;
}

export interface StageScope {
  project: string;
  stage: string;
}

/**
 * Refresh-token grant; the runtime mints the Bearer itself. `clientSecret` and `refreshToken`
 * must be `${NAME}` env refs; `tokenUrl` defaults to https://oauth2.googleapis.com/token.
 */
export interface McpOauthInput {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  tokenUrl?: string;
}

/** `auto` (the default) runs a hosted bundle on Cloudflare Workers when it can, else Lambda. */
export type McpRuntime = "auto" | "lambda";

export interface AccountMcp {
  accountId: string;
  /** True once a person signed in through `/v1/mcp-connections/{serverId}`. */
  connected?: boolean;
  serverId: string;
  projectId: string;
  stageId: string;
  name: string;
  description?: string;
  /** `http` sets `url`, `hosted` sets `sha256`/`runtime`, `machine` sets `sandbox`/`command`. */
  transport: "http" | "hosted" | "machine";
  url?: string;
  sandbox?: string;
  command?: string[];
  sha256?: string;
  runtime?: McpRuntime;
  headers?: Record<string, string>;
  oauth?: McpOauthInput;
  allowedTools?: string[];
  sensitive?: boolean | string[] | "hash-only";
  disabled: boolean;
  status: string;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
}

/** `bundle` inline is ≤10 MB, a larger one goes through `uploadMcpBundle` first. */
export interface CreateMcpInput {
  name: string;
  description?: string;
  url?: string;
  sandbox?: string;
  command?: string[];
  bundle?: string;
  bundleStorageId?: string;
  sha256?: string;
  headers?: Record<string, string>;
  oauth?: McpOauthInput;
  allowedTools?: string[];
  sensitive?: boolean | string[] | "hash-only";
  runtime?: McpRuntime;
}

export interface UpdateMcpInput {
  name?: string;
  description?: string;
  url?: string;
  sandbox?: string;
  command?: string[];
  bundle?: string;
  bundleStorageId?: string;
  sha256?: string;
  headers?: Record<string, string>;
  oauth?: McpOauthInput;
  allowedTools?: string[];
  sensitive?: boolean | string[] | "hash-only";
  runtime?: McpRuntime;
  disabled?: boolean;
}

/** `json` needs name, description, content; `files` a root `SKILL.md`; `github` a tree `url`. */
export interface SkillUploadInput {
  source: "json" | "files" | "github";
  name?: string;
  description?: string;
  content?: string;
  files?: Array<{ path: string; contentBase64: string; contentType?: string }>;
  url?: string;
}

/** A scoped `bask_` key as listed: `keyHint` is its last characters, never the secret. */
export interface AccountKey {
  keyId: string;
  name: string;
  description?: string;
  keyHint: string;
  actions: ApiPolicyAction[];
  project?: string;
  stage?: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface CreateKeyInput {
  actions: ApiPolicyAction[];
  /** At most a year: every key minted over the API expires. */
  expiresInSeconds: number;
  name?: string;
  description?: string;
  /** Pins the key to one stage; omit both for an account-wide key. */
  scope?: StageScope;
}

/** `token` is shown only once. The key reaches this stage's `/mcp` and `/v1/runs`, no more. */
export interface StageKey {
  keyId: string;
  token: string;
  keyHint: string;
  name: string;
  project: string;
  stage: string;
  expiresAt: string;
}

export interface RotateSecretResult {
  account: BroodsAccount;
  secret: string;
}

/** The owner's own login sees the seat pool; any other caller sees only the plan's status. */
export type AccountBilling =
  | {
      kind: "owner";
      seats: number;
      developers: number;
      subscription: {
        status: string;
        /** Unix seconds, as Stripe sends it. */
        currentPeriodEnd: number;
        cancelAtPeriodEnd: boolean;
      } | null;
    }
  | { kind: "member"; status: string | null };

/**
 * `externalId` is per account and sent on every AssumeRole; it is never set in config.
 * `principalArn` and `trustPolicy` are absent on a deployment with no AWS.
 */
export interface StorageTrust {
  externalId: string;
  principalArn?: string;
  trustPolicy?: string;
}

export type SsoRole = "admin" | "member";

/** A person in `group` at their first SSO sign-in also joins `orgId` with `role`. */
export interface SsoGroupRule {
  group: string;
  orgId: string;
  role: SsoRole;
}

/**
 * One identity provider for one email domain and its subdomains. Register `callbackUrl` at the
 * provider: the OIDC redirect URI or the SAML ACS URL. `metadataUrl` is the SAML SP metadata
 * and entity id. The client secret is never returned.
 */
export interface SsoConnection {
  id: string;
  type: "oidc" | "saml";
  domain: string;
  issuer: string;
  callbackUrl: string;
  metadataUrl?: string;
}

/** Self-hosted only. `groupsClaim` and `groupsAttribute` default to `groups`. */
export type SsoConnectionInput =
  | {
      type: "oidc";
      domain: string;
      issuer: string;
      clientId: string;
      clientSecret: string;
      discoveryUrl?: string;
      groupsClaim?: string;
    }
  | {
      type: "saml";
      domain: string;
      entityId: string;
      ssoUrl: string;
      /** PEM. */
      certificate: string;
      groupsAttribute?: string;
    };

/**
 * Who joins the org through SSO. `self-host` signs in through the org's own connections;
 * `workos` is the managed service, set up through the WorkOS Admin Portal.
 */
export interface SsoSettings {
  provider: "self-host" | "workos";
  defaultRole: SsoRole;
  groupRules: Array<SsoGroupRule & { orgName: string }>;
  connections: SsoConnection[];
  workosOrganizationId: string | null;
}

/** `groupRules` replaces the whole list. */
export interface SsoSettingsPatch {
  defaultRole?: SsoRole;
  groupRules?: SsoGroupRule[];
}

export type SsoPortalIntent = "sso" | "dsync" | "domain_verification";

export interface DeleteAccountResult {
  deleted: boolean;
  cleanup?: Record<string, number>;
}

export type { WorkspaceGrepInput };

export interface WorkspaceGrepResult {
  matches: { path: string; line: number; endLine?: number; text: string }[];
  groups?: {
    path: string;
    lines: { line: number; text: string; match: boolean }[];
  }[];
  /** `max_results`, `deadline` or `incomplete` when the search stopped before the end. */
  stoppedReason: "completed" | "max_results" | "deadline" | "incomplete";
  filesScanned: number;
  filesSkipped: number;
  durationMs: number;
}

export interface SandboxLifecycleResult {
  status: string;
}

/** A new instance of the same sandbox config, under its own reservation key. */
export interface SandboxForkResult {
  status: "running";
  reservationKey: string;
  externalId: string;
}

/** A live reservation of a sandbox config; `sandboxId` is unset on one Broods made for itself. */
export interface SandboxInstance {
  sandboxId?: string;
  reservationKey: string;
  name: string;
  provider: SandboxProvider;
  status: "running" | "suspending" | "suspended" | "terminating" | "error";
  errorMessage?: string;
  externalId: string;
  snapshotId?: string;
  specs: { vcpu: number; memoryMb: number; storageGb?: number };
  project?: string;
  stage?: string;
  agentId?: string;
  workspaceId?: string;
  /** Lives for one call: no outside action may reach it. */
  ephemeral: boolean;
  createdAt: string;
  lastUsedAt: string;
}

export interface SandboxExecResult {
  ok: boolean;
  runtime: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  truncated: boolean;
  provider: string;
}

export type SandboxProcessState = "running" | "exited" | "unknown";

/** Output from a byte `cursor`; pass the returned `cursor` back to read on without rereading. */
export interface SandboxProcessRead {
  processId: string;
  state: SandboxProcessState;
  exitCode: number | null;
  output: string;
  cursor: number;
}

/** One frame of an attached process or a streaming exec; stdout and stderr come merged. */
export type SandboxProcessEvent =
  | { type: "started"; processId: string }
  | { type: "output"; data: string; cursor: number }
  | { type: "exit"; exitCode: number | null; cursor: number }
  | { type: "detached"; reason: string }
  | { type: "error"; message: string };

/** A running `execWorkspaceStream`: iterate `events`; leaving the loop stops the command. */
export interface WorkspaceExecStream {
  processId: string;
  events: AsyncGenerator<SandboxProcessEvent>;
  sendInput(data: string): Promise<void>;
  closeStdin(): Promise<void>;
  kill(): Promise<void>;
}

/** A `config.services` entry on one instance: `backoff` waits to restart it after an exit. */
export interface SandboxServiceStatus {
  name: string;
  state: "running" | "backoff" | "stopped";
  restarts: number;
}

/** An exposed port: private ones need a port token, public ones answer anyone. */
export interface SandboxPort {
  port: number;
  public: boolean;
  /** Where the port answers; private ports want the token in `X-Broods-Port-Token`. */
  url: string;
  createdAt: number;
}

export interface SandboxPortToken {
  tokenId: string;
  name: string;
  port: number;
  expiresAt: number;
  createdAt: number;
}

/** A new port token: `token` is shown only here, send it in the `header` header to `url`. */
export interface SandboxPortTokenGrant extends SandboxPortToken {
  token: string;
  header: string;
  url: string;
}

export interface SandboxRefreshResult {
  status: SandboxInstance["status"] | "terminated";
  externalId?: string;
}

export interface SandboxSnapshotResult {
  status: string;
  snapshotId?: string;
  externalImageId?: string;
}

export interface SandboxTerminalTicket {
  token: string;
  expiresAt: number;
  websocketPath: string;
}

export class BroodsAccountApiError extends BroodsApiError {
  constructor(method: string, path: string, status: number, body: string) {
    super(`${method} ${path} failed with ${status}:`, status, body);
    this.name = "BroodsAccountApiError";
  }
}

/**
 * A repo call the server refused. `code` names why (`head_mismatch`, `has_forks`,
 * `branch_not_found`, `base_ref_not_found`, `path_conflict`, `path_not_found`,
 * `payload_too_large`, ...); `currentHead` and `forks` come with the first two.
 */
export class BroodsGitError extends BroodsAccountApiError {
  readonly currentHead?: string;
  readonly forks?: { repoId: string; name: string }[];

  constructor(cause: BroodsAccountApiError, method: string, path: string) {
    super(method, path, cause.status, cause.body);
    this.name = "BroodsGitError";
    const extra = gitErrorExtra(cause.body);
    if (extra.currentHead !== undefined) this.currentHead = extra.currentHead;
    if (extra.forks !== undefined) this.forks = extra.forks;
  }
}

declare const process: { env?: Record<string, string | undefined> } | undefined;

export function envPlaceholder(name: string): string {
  if (!ACCOUNT_ENV_VAR_NAME_PATTERN.test(name) || name.length > 64) {
    throw new Error(
      "envPlaceholder name must match /^[A-Z][A-Z0-9_]*$/ and be at most 64 characters.",
    );
  }

  return `\${${name}}`;
}

/** The constructor's env fallback, for callers that must not throw without one. */
export function resolveEnvCredential(): string | undefined {
  return envVar("BROODS_SESSION_TOKEN") ?? envVar("BROODS_ACCOUNT_SECRET");
}

export type UsageResource =
  | "sandbox"
  | "mcp"
  | "storage"
  | "egress"
  | "ingress";

export interface ResourceAmounts {
  sandboxHours: number;
  hostedMcpHours: number;
  hostedMcpRequests: number;
  /** A size, not a sum: the last daily snapshot in the range. Null before the first one. */
  storageGb: number | null;
  egressGb: number;
  ingressGb: number;
}

export interface ResourceUsageRow {
  /** Null: the meter knew no agent. */
  agent: { id: string; name: string; deleted: boolean } | null;
  /** More than one agent used this service in the range; each has its own row. */
  shared: boolean;
  service: {
    kind: "sandbox" | "mcp" | "workspace";
    id: string;
    name: string;
    deleted: boolean;
  } | null;
  totals: ResourceAmounts;
  days: Array<ResourceAmounts & { day: string }>;
}

/**
 * A project's metered resources per UTC day, split by agent and service. With no filter the
 * rows add up to what the project was billed: the row with no agent and no service holds
 * what none of the others claims.
 */
export interface ResourceUsage {
  project: string;
  from: string;
  to: string;
  /** The first day in the range that has a split; earlier days are all unattributed. */
  trackedFrom: string | null;
  totals: ResourceAmounts;
  rows: ResourceUsageRow[];
}

export interface ResourceUsageOptions {
  /** UTC days like 2026-01-31. Default: the 30 days ending today. */
  from?: string;
  to?: string;
  resource?: UsageResource;
  /** An id or a name. */
  agent?: string;
  service?: string;
}

/**
 * What this month costs so far and at its daily pace to the month's end. Broods charges a
 * flat plan; usage past a cap stops runs and is never billed. Model tokens are billed by the
 * provider and estimated here at public rates; models with no public rate are left out.
 */
export interface StageBill {
  /** The current UTC month, like 2026-12. */
  month: string;
  /** False on a self-hosted install: no plan, no caps. */
  enforced: boolean;
  plan: "free" | "pro";
  /** The plan's own monthly price; extra developer seats are billed on top. */
  planEur: number;
  modelCost: {
    soFarUsd: number;
    forecastUsd: number;
    unpricedModels: string[];
  };
  /** The plan's caps, shared by the stage's organization; storage has no forecast. */
  limits: Array<{
    resource: "sandboxHours" | "hostedMcpHours" | "storageGb" | "egressGb";
    used: number | null;
    cap: number | null;
    forecast: number | null;
    /** The UTC day the cap is reached at this pace, when that is within the month. */
    runsOut: string | null;
  }>;
}

export interface StageUsage {
  range: string;
  startTimeMs: number;
  endTimeMs: number;
  totals: {
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
    totalTokens: number;
    invocations: number;
    modelCalls: number;
    runtimeWallMs: number;
    agentSandboxCpuUsec: number;
    toolSandboxCpuUsec: number;
  };
}

const AUDIT_SCAN = 500;

/**
 * Lookups, updates and deletes return `null`/`false` on a 404, so upserts need no try/catch.
 * Any other failure throws {@link BroodsAccountApiError}.
 */
export class BroodsAccountClient {
  private readonly baseUrl: string;
  private readonly bearerToken: string;
  private readonly fetchImpl: typeof fetch;
  private readonly transport: TransportOptions;

  constructor(options: BroodsAccountClientOptions = {}) {
    const baseUrl =
      options.baseUrl ?? envVar("BROODS_BASE_URL") ?? DEFAULT_ACCOUNT_BASE_URL;
    const bearerToken =
      options.sessionToken ?? options.accountSecret ?? resolveEnvCredential();
    if (!bearerToken)
      throw new Error(
        "BroodsAccountClient requires an accountSecret or sessionToken (or BROODS_ACCOUNT_SECRET / BROODS_SESSION_TOKEN).",
      );
    let baseUrlEnd = baseUrl.length;
    while (baseUrlEnd > 0 && baseUrl.charCodeAt(baseUrlEnd - 1) === 47)
      baseUrlEnd -= 1;
    this.baseUrl = baseUrl.slice(0, baseUrlEnd);
    this.bearerToken = bearerToken;
    this.fetchImpl = options.fetch ?? fetch;
    this.transport = {
      ...(options.retries === undefined ? {} : { retries: options.retries }),
      ...(options.timeoutMs === undefined
        ? {}
        : { timeoutMs: options.timeoutMs }),
    };
  }

  /** A read-only ticket for one stage's logs and traces. Needs a `broods login` credential. */
  async openObservabilitySession(
    project: string,
    stage: string,
  ): Promise<ObservabilityClientOptions> {
    const session = await this.request<{
      token: string;
      projectSlug: string;
      stageSlug: string;
    }>("POST", "/v1/account/observability-session", {
      project: project,
      stage: stage,
    });
    if (!session)
      throw new Error("This Broods server cannot open a logs session.");

    return {
      baseUrl: this.baseUrl,
      credential: async (): Promise<string> => session.token,
      project: session.projectSlug,
      stage: session.stageSlug,
    };
  }

  async readLogPage(
    scope: StageScope,
    options: {
      range: ObservabilityHistoryRange;
      sandboxId?: string;
      level?: LogLevel;
      limit?: number;
    },
  ): Promise<{
    logs: LogLine[];
    range: ObservabilityHistoryRange;
    nextTo?: number;
    incomplete?: string;
  }> {
    const { fetchObservabilityLogPage } = await observabilityClient();
    const result = await fetchObservabilityLogPage(
      await this.openObservabilitySession(scope.project, scope.stage),
      {
        range: options.range,
        ...(options.sandboxId ? { sandboxId: options.sandboxId } : {}),
        limit: options.limit ?? 50,
        minLevel: options.level ?? "INFO",
      },
    );

    return {
      logs: result.rows.map(logLine),
      range: options.range,
      ...(result.nextTo !== undefined ? { nextTo: result.nextTo } : {}),
      ...(result.error ? { incomplete: result.error } : {}),
    };
  }

  async readLogs(
    scope: StageScope,
    options: {
      level?: LogLevel;
      limit?: number;
      sandboxId?: string;
      range?: ObservabilityHistoryRange;
    } = {},
  ): Promise<LogLine[]> {
    const { fetchObservabilityLogs } = await observabilityClient();
    const entries = await fetchObservabilityLogs(
      await this.openObservabilitySession(scope.project, scope.stage),
      {
        limit: options.limit ?? 50,
        minLevel: options.level ?? "INFO",
        ...(options.range ? { range: options.range } : {}),
        ...(options.sandboxId ? { sandboxId: options.sandboxId } : {}),
      },
    );

    return entries.map(logLine);
  }

  /** With `reveal`, core opens sensitive content for a permitted login and audits each step. */
  async readTrace(
    scope: StageScope,
    traceId: string,
    options: { reveal?: boolean } = {},
  ): Promise<TraceStep[]> {
    const {
      fetchObservabilityTrace,
      revealObservabilityTrace,
      TraceRevealRefusedError,
    } = await observabilityClient();
    const spans = await fetchObservabilityTrace(
      await this.openObservabilitySession(scope.project, scope.stage),
      traceId,
    );
    if (!options.reveal) return traceSteps(spans);
    // A lent or role credential cannot open a stage session, so it cannot reveal either.
    const session = await this.request<{ token: string }>(
      "POST",
      "/v1/account/stage-session",
      { project: scope.project, stage: scope.stage },
    ).catch((error: unknown): never => {
      if (error instanceof BroodsAccountApiError && error.status === 401)
        throw new TraceRevealRefusedError(
          `You can't see sensitive trace content in project ${scope.project} (stage ${scope.stage}). Ask an owner or admin for "See sensitive trace content".`,
        );
      throw error;
    });
    if (!session)
      throw new Error("This Broods server cannot open a stage session.");
    const opened = await revealObservabilityTrace(
      {
        baseUrl: this.baseUrl,
        credential: async (): Promise<string> => session.token,
      },
      traceId,
      spans,
      TRACE_STEP_FIELDS,
    );

    return traceSteps(opened.spans);
  }

  async listRuns(
    scope: StageScope,
    options: {
      agentId?: string;
      limit?: number;
      status?: string;
      range?: ObservabilityHistoryRange;
    } = {},
  ): Promise<{ runs: RunSummary[]; nextTo?: number; incomplete?: string }> {
    const limit = options.limit ?? 20;
    const backfill =
      options.status && !options.range
        ? MAX_OBSERVABILITY_BACKFILL
        : Math.min(MAX_OBSERVABILITY_BACKFILL, limit);
    const { fetchObservabilitySpans } = await observabilityClient();
    const session = await this.openObservabilitySession(
      scope.project,
      scope.stage,
    );
    let result = await fetchObservabilitySpans(
      session,
      backfill,
      options.agentId,
      options.range,
    );
    // No echo: a gateway that predates the agent filter sent every agent's newest traces.
    if (
      options.agentId &&
      result.agentId !== options.agentId &&
      backfill < MAX_OBSERVABILITY_BACKFILL
    )
      result = await fetchObservabilitySpans(
        session,
        MAX_OBSERVABILITY_BACKFILL,
        options.agentId,
        options.range,
      );
    const { error, rows } = result;

    return {
      runs: runSummaries(rows, { ...options, limit: limit }),
      ...(result.nextTo !== undefined ? { nextTo: result.nextTo } : {}),
      ...(error ? { incomplete: error } : {}),
    };
  }

  /** Newest first and without the hash chain; says how much of the ledger it looked at. */
  async readAudit(
    options: { action?: string; agentId?: string; limit?: number } = {},
  ): Promise<{
    scanned: string;
    matched: number;
    events: AuditEventSummary[];
  }> {
    const page = async (
      query: string,
    ): Promise<{
      events: AuditLedgerRow[];
      head: { seq: number } | null;
    }> =>
      (await this.request("GET", `/v1/audit?${query}`)) ?? {
        events: [],
        head: null,
      };
    const newest = (await page("limit=1")).head?.seq ?? 0;
    const since = Math.max(0, newest - AUDIT_SCAN);
    const { events } = await page(`since=${since}&limit=${AUDIT_SCAN}`);

    return {
      scanned: `newest ${events.length} of ${newest} events${since > 0 ? "; older ones not checked" : ""}`,
      ...auditSummaries(events, { ...options, limit: options.limit ?? 30 }),
    };
  }

  async readBill(scope: StageScope): Promise<StageBill | null> {
    return await this.request<StageBill>(
      "GET",
      `/v1/usage${stageScopeQuery(scope)}&view=bill`,
    );
  }

  async readWorkspaceUsage(
    workspaceId: string,
    range = "30d",
  ): Promise<WorkspaceUsage | null> {
    const query = new URLSearchParams({
      workspaceId: workspaceId,
      range: range,
    });

    return await this.request<WorkspaceUsage>(
      "GET",
      `/v1/usage?${query.toString()}`,
    );
  }

  async readUsage(scope: StageScope, range = "7d"): Promise<StageUsage | null> {
    return await this.request<StageUsage>(
      "GET",
      `/v1/usage${stageScopeQuery(scope)}&range=${encodeURIComponent(range)}`,
    );
  }

  /** Null when the account has no such project. */
  async readResourceUsage(
    project: string,
    options: ResourceUsageOptions = {},
  ): Promise<ResourceUsage | null> {
    const query = new URLSearchParams({ view: "resources", project: project });
    for (const [name, value] of Object.entries(options)) {
      if (typeof value === "string") query.set(name, value);
    }

    return await this.request<ResourceUsage>(
      "GET",
      `/v1/usage?${query.toString()}`,
    );
  }

  async getAccount(): Promise<BroodsAccount> {
    const result = await this.request<{ account: BroodsAccount }>(
      "GET",
      "/v1/account",
    );
    if (!result)
      throw new BroodsAccountApiError(
        "GET",
        "/v1/account",
        404,
        "Account not found",
      );

    return result.account;
  }

  async getBilling(): Promise<AccountBilling> {
    const path = "/v1/account/billing";
    const result = await this.request<{ billing: AccountBilling }>("GET", path);
    if (!result)
      throw new BroodsAccountApiError("GET", path, 404, "No organization");

    return result.billing;
  }

  /** Needs a member's own `broods login` with members:write, never a key or a role. */
  async getSso(): Promise<SsoSettings> {
    const path = "/v1/account/sso";
    const result = await this.request<{ sso: SsoSettings }>("GET", path);
    if (!result)
      throw new BroodsAccountApiError("GET", path, 404, "No organization");

    return result.sso;
  }

  /** `groupRules` replaces the whole list. */
  async updateSso(patch: SsoSettingsPatch): Promise<SsoSettings> {
    const path = "/v1/account/sso";
    const result = await this.request<{ sso: SsoSettings }>(
      "PATCH",
      path,
      patch,
    );
    if (!result)
      throw new BroodsAccountApiError("PATCH", path, 404, "No organization");

    return result.sso;
  }

  /** Self-hosted only; the managed service answers 400 and sets SSO up through `ssoPortalLink`. */
  async addSsoConnection(input: SsoConnectionInput): Promise<SsoConnection> {
    const path = "/v1/account/sso/connections";
    const result = await this.request<{ connection: SsoConnection }>(
      "POST",
      path,
      input,
    );
    if (!result)
      throw new BroodsAccountApiError("POST", path, 404, "No organization");

    return result.connection;
  }

  /** `id` is the connection's domain. False when there was no such connection. */
  async removeSsoConnection(id: string): Promise<boolean> {
    const path = `/v1/account/sso/connections/${encodeURIComponent(id)}`;
    const response = await this.send("DELETE", path);
    if (response.status === 404) return false;
    if (!response.ok)
      throw new BroodsAccountApiError(
        "DELETE",
        path,
        response.status,
        await response.text(),
      );

    return true;
  }

  /** A WorkOS Admin Portal link for the org, on the managed service only. */
  async ssoPortalLink(intent: SsoPortalIntent): Promise<string> {
    const path = "/v1/account/sso/portal";
    const result = await this.request<{ url: string }>("POST", path, {
      intent: intent,
    });
    if (!result)
      throw new BroodsAccountApiError("POST", path, 404, "No organization");

    return result.url;
  }

  /** Needs a `broods login` token: the runners belong to the org the login acts in. */
  async githubRunners(): Promise<GitHubRunners> {
    return await this.githubRunnersRequest("GET");
  }

  /** Jobs whose `runs-on` names `label` run on that sandbox config, one fresh sandbox each. */
  async addGitHubRunner(
    label: string,
    sandboxId: string,
  ): Promise<GitHubRunner> {
    return await this.githubRunnersRequest("POST", {
      label: label,
      sandbox: sandboxId,
    });
  }

  /** False when the org had no such label. */
  async removeGitHubRunner(label: string): Promise<boolean> {
    const result = await this.githubRunnersRequest<{ removed: boolean }>(
      "DELETE",
      {
        label: label,
      },
    );

    return result.removed;
  }

  async getStorageTrust(): Promise<StorageTrust> {
    const result = await this.request<{ storageTrust: StorageTrust }>(
      "GET",
      "/v1/account/storage-trust",
    );
    if (!result)
      throw new BroodsAccountApiError(
        "GET",
        "/v1/account/storage-trust",
        404,
        "Account not found",
      );

    return result.storageTrust;
  }

  async updateAccount(patch: {
    username?: string;
    description?: string | null;
    /** 1 to 3650 days, or null for the 90 day default. */
    auditRetentionDays?: number | null;
  }): Promise<BroodsAccount | null> {
    const result = await this.request<{ account: BroodsAccount }>(
      "PATCH",
      "/v1/account",
      patch,
    );

    return result?.account ?? null;
  }

  /**
   * A runtime key may assume only roles scoped to its own project and stage.
   * Act as the role with `new BroodsAccountClient({ sessionToken: result.token })`.
   */
  async assumeRole(
    roleId: string,
    options: { ttlSeconds?: number } = {},
  ): Promise<AssumeRoleResult> {
    const result = await this.request<AssumeRoleResult>(
      "POST",
      "/v1/account/assume-role",
      {
        roleId: roleId,
        ...(options.ttlSeconds !== undefined
          ? { ttlSeconds: options.ttlSeconds }
          : {}),
      },
    );
    if (!result)
      throw new BroodsAccountApiError(
        "POST",
        "/v1/account/assume-role",
        404,
        "Role not found",
      );

    return result;
  }

  /**
   * Mints a scoped key that may start and read its own runs on one stage, for an MCP client or
   * script that runs without you. It must expire: `expiresInSeconds` is at most a year.
   */
  async createStageKey(
    scope: StageScope,
    input: { expiresInSeconds: number; name?: string },
  ): Promise<StageKey> {
    const path = "/v1/account/keys";
    const result = await this.request<StageKey>("POST", path, {
      ...scope,
      ...input,
    });
    if (!result)
      throw new BroodsAccountApiError(
        "POST",
        path,
        404,
        `No stage ${scope.project}/${scope.stage}`,
      );

    return result;
  }

  /** Scoped keys only; the account key itself is not listed. */
  async listKeys(): Promise<AccountKey[]> {
    const result = await this.request<{ keys: AccountKey[] }>(
      "GET",
      "/v1/account/keys",
    );

    return result?.keys ?? [];
  }

  /**
   * Mints a key allowed only `actions`, optionally pinned to one stage. Needs the account key or
   * a CLI login: a scoped key cannot mint keys. `token` is shown only once.
   */
  async createKey(
    input: CreateKeyInput,
  ): Promise<AccountKey & { token: string }> {
    const path = "/v1/account/keys";
    const { scope, ...body } = input;
    const result = await this.request<AccountKey & { token: string }>(
      "POST",
      path,
      { ...body, ...scope },
    );
    if (!result)
      throw new BroodsAccountApiError(
        "POST",
        path,
        404,
        `No stage ${scope?.project}/${scope?.stage}`,
      );

    return result;
  }

  /** The key stops authenticating at once. */
  async revokeKey(keyId: string): Promise<boolean> {
    const result = await this.request<{ deleted: boolean }>(
      "DELETE",
      `/v1/account/keys/${encodeURIComponent(keyId)}`,
    );

    return result?.deleted ?? false;
  }

  /** The old key dies at once and `secret` is shown only once: persist it before exiting. */
  async rotateSecret(): Promise<RotateSecretResult> {
    const result = await this.request<RotateSecretResult>(
      "POST",
      "/v1/account/rotate-secret",
    );
    if (!result)
      throw new BroodsAccountApiError(
        "POST",
        "/v1/account/rotate-secret",
        404,
        "Account not found",
      );

    return result;
  }

  async deleteAccount(): Promise<DeleteAccountResult> {
    const result = await this.request<DeleteAccountResult>(
      "DELETE",
      "/v1/account",
    );

    return result ?? { deleted: false };
  }

  /** One URL per account and channel type; the credentials that verify a request pick the agent. */
  webhookUrl(accountId: string, channelType: string): string {
    const segments = [accountId, channelType].map(encodeURIComponent);

    return `${this.baseUrl}/v1/webhooks/${segments.join("/")}`;
  }

  async listAgents(): Promise<AccountAgent[]> {
    const result = await this.request<{ agents: AccountAgent[] }>(
      "GET",
      "/v1/agents",
    );

    return result?.agents ?? [];
  }

  async createAgent(input: {
    name: string;
    description?: string;
    config: AgentConfig;
  }): Promise<CreateAgentResult> {
    const result = await this.request<CreateAgentResult>(
      "POST",
      "/v1/agents",
      input,
    );
    if (!result)
      throw new BroodsAccountApiError("POST", "/v1/agents", 404, "Not found");

    return result;
  }

  async getAgent(agentId: string): Promise<AccountAgent | null> {
    return await this.request<AccountAgent>(
      "GET",
      `/v1/agents/${encodeURIComponent(agentId)}`,
    );
  }

  async updateAgent(
    agentId: string,
    patch: UpdateAgentInput,
  ): Promise<AccountAgent | null> {
    return await this.request<AccountAgent>(
      "PATCH",
      `/v1/agents/${encodeURIComponent(agentId)}`,
      patch,
    );
  }

  async deleteAgent(agentId: string): Promise<boolean> {
    const result = await this.request<{ deleted: boolean }>(
      "DELETE",
      `/v1/agents/${encodeURIComponent(agentId)}`,
    );

    return result?.deleted ?? false;
  }

  async listEnvVars(): Promise<AccountEnvVar[]> {
    const result = await this.request<{ env: AccountEnvVar[] }>(
      "GET",
      "/v1/env",
    );

    return result?.env ?? [];
  }

  async setEnvVar(name: string, value: string): Promise<void> {
    await this.request<{ name: string }>(
      "PUT",
      `/v1/env/${encodeURIComponent(name)}`,
      { value: value },
    );
  }

  async deleteEnvVar(name: string): Promise<boolean> {
    const result = await this.request<{ deleted: boolean }>(
      "DELETE",
      `/v1/env/${encodeURIComponent(name)}`,
    );

    return result?.deleted ?? false;
  }

  async listConnections(): Promise<Connection[]> {
    const result = await this.request<{ connections: Connection[] }>(
      "GET",
      "/v1/account/connections",
    );

    return result?.connections ?? [];
  }

  async getConnection(type: ConnectionType): Promise<Connection | null> {
    return await this.request<Connection>(
      "GET",
      `/v1/account/connections/${type}`,
    );
  }

  async startConnection(
    type: ConnectionType,
    start: ConnectionStart,
  ): Promise<ConnectionStartResult> {
    const result = await this.request<ConnectionStartResult>(
      "POST",
      `/v1/account/connections/${type}/start`,
      start,
    );
    if (!result)
      throw new BroodsAccountApiError(
        "POST",
        `/v1/account/connections/${type}/start`,
        404,
        "This deployment has no /v1/account/connections yet",
      );

    return result;
  }

  async connect(
    type: ConnectionType,
    code: ConnectionCode,
  ): Promise<Connection> {
    const result = await this.request<Connection>(
      "PUT",
      `/v1/account/connections/${type}`,
      code,
    );
    if (!result)
      throw new BroodsAccountApiError(
        "PUT",
        `/v1/account/connections/${type}`,
        404,
        "This deployment has no /v1/account/connections yet",
      );

    return result;
  }

  async disconnect(type: ConnectionType): Promise<boolean> {
    const result = await this.request<{ deleted: boolean }>(
      "DELETE",
      `/v1/account/connections/${type}`,
    );

    return result?.deleted ?? false;
  }

  async listCrons(): Promise<Cron[]> {
    const result = await this.request<{ crons: Cron[] }>("GET", "/v1/crons");

    return result?.crons ?? [];
  }

  async createCron(input: CreateCronInput): Promise<Cron> {
    const result = await this.request<Cron>("POST", "/v1/crons", input);
    if (!result)
      throw new BroodsAccountApiError("POST", "/v1/crons", 404, "Not found");

    return result;
  }

  async getCron(cronId: string): Promise<Cron | null> {
    return await this.request<Cron>(
      "GET",
      `/v1/crons/${encodeURIComponent(cronId)}`,
    );
  }

  async updateCron(
    cronId: string,
    patch: UpdateCronInput,
  ): Promise<Cron | null> {
    return await this.request<Cron>(
      "PATCH",
      `/v1/crons/${encodeURIComponent(cronId)}`,
      patch,
    );
  }

  async deleteCron(cronId: string): Promise<boolean> {
    const result = await this.request<{ deleted: boolean }>(
      "DELETE",
      `/v1/crons/${encodeURIComponent(cronId)}`,
    );

    return result?.deleted ?? false;
  }

  /** Dispatch the stored job once without enabling its timer. */
  async runCron(cronId: string): Promise<void> {
    const path = `/v1/crons/${encodeURIComponent(cronId)}/runs`;
    const result = await this.request<{ accepted: boolean }>("POST", path, {});
    if (!result?.accepted)
      throw new BroodsAccountApiError("POST", path, 404, "Cron job not found");
  }

  /** Newest first. */
  async listCronRuns(
    cronId: string,
    options: { limit?: number } = {},
  ): Promise<CronRun[]> {
    const query = options.limit !== undefined ? `?limit=${options.limit}` : "";
    const result = await this.request<{ runs: CronRun[] }>(
      "GET",
      `/v1/crons/${encodeURIComponent(cronId)}/runs${query}`,
    );

    return result?.runs ?? [];
  }

  async listWorkspaces(): Promise<AccountWorkspace[]> {
    const result = await this.request<{ workspaces: AccountWorkspace[] }>(
      "GET",
      "/v1/workspaces",
    );

    return result?.workspaces ?? [];
  }

  /** Workspaces in the trash, which `undeleteWorkspace` brings back within 7 days. */
  async listDeletedWorkspaces(): Promise<AccountWorkspace[]> {
    const result = await this.request<{ workspaces: AccountWorkspace[] }>(
      "GET",
      "/v1/workspaces?deleted=1",
    );

    return result?.workspaces ?? [];
  }

  async createWorkspace(input: {
    name: string;
    description?: string;
    config?: WorkspaceConfig;
  }): Promise<AccountWorkspace> {
    const result = await this.request<AccountWorkspace>(
      "POST",
      "/v1/workspaces",
      input,
    );
    if (!result)
      throw new BroodsAccountApiError(
        "POST",
        "/v1/workspaces",
        404,
        "Not found",
      );

    return result;
  }

  async getWorkspace(workspaceId: string): Promise<AccountWorkspace | null> {
    return await this.request<AccountWorkspace>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}`,
    );
  }

  async updateWorkspace(
    workspaceId: string,
    patch: {
      name?: string;
      description?: string | null;
      config?: ConfigPatch<WorkspaceConfig>;
    },
  ): Promise<AccountWorkspace | null> {
    return await this.request<AccountWorkspace>(
      "PATCH",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}`,
      patch,
    );
  }

  /**
   * Moves a workspace to the trash, where `undeleteWorkspace` brings it back with its files for
   * 7 days. `purge` deletes it and its files now, one already in the trash too.
   */
  async deleteWorkspace(
    workspaceId: string,
    options: { purge?: boolean } = {},
  ): Promise<boolean> {
    const result = await this.request<{ deleted: boolean }>(
      "DELETE",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}${options.purge ? "?purge=1" : ""}`,
    );

    return result?.deleted ?? false;
  }

  /**
   * Lists an own-bucket workspace's bucket now, instead of at its next 5-minute listing, and
   * answers it with its disk status. 409 for a managed workspace, which holds every change.
   */
  async relistWorkspace(workspaceId: string): Promise<AccountWorkspace> {
    const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/relist`;
    const result = await this.request<AccountWorkspace>("POST", path);
    if (!result)
      throw new BroodsAccountApiError("POST", path, 404, "Workspace not found");

    return result;
  }

  /**
   * Searches the folders `config.search` indexes. `text` matches words; `vector` matches meaning
   * and needs `config.search.vectors` and the deployment's embedding model. 409 when search is off.
   */
  async searchWorkspace(
    workspaceId: string,
    query: string,
    options: { mode?: "text" | "vector"; folder?: string; limit?: number } = {},
  ): Promise<WorkspaceSearchResult> {
    const params = new URLSearchParams({ query: query });
    if (options.mode) params.set("mode", options.mode);
    if (options.folder) params.set("folder", options.folder);
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/search`;
    const result = await this.request<WorkspaceSearchResult>(
      "GET",
      `${path}?${params.toString()}`,
    );
    if (!result)
      throw new BroodsAccountApiError("GET", path, 404, "Workspace not found");

    return result;
  }

  /** Brings a workspace back from the trash with its files; 409 when its name is taken. */
  async undeleteWorkspace(workspaceId: string): Promise<AccountWorkspace> {
    const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/undelete`;
    const result = await this.request<AccountWorkspace>("POST", path);
    if (!result)
      throw new BroodsAccountApiError(
        "POST",
        path,
        404,
        "Workspace is not in the trash",
      );

    return result;
  }

  async listWorkspaceFiles(workspaceId: string): Promise<WorkspaceFileEntry[]> {
    const result = await this.request<{ files: WorkspaceFileEntry[] }>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/files`,
    );

    return result?.files ?? [];
  }

  /**
   * One page of files under `prefix`, sorted by path. `delimiter: "/"` lists one level, with its
   * folders as entries. At most 1000 a page.
   */
  async listWorkspaceFilesPage(
    workspaceId: string,
    options: {
      prefix?: string;
      delimiter?: "/";
      limit?: number;
      cursor?: string;
    } = {},
  ): Promise<WorkspaceFilesPage> {
    const query = new URLSearchParams({
      limit: String(options.limit ?? 1000),
      ...(options.prefix ? { prefix: options.prefix } : {}),
      ...(options.delimiter ? { delimiter: options.delimiter } : {}),
      ...(options.cursor ? { cursor: options.cursor } : {}),
    });
    const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/files?${query.toString()}`;
    const result = await this.request<WorkspaceFilesPage>("GET", path);
    if (!result)
      throw new BroodsAccountApiError("GET", path, 404, "Workspace not found");

    return result;
  }

  /**
   * Searches a workspace's files on its file server, ripgrep regex syntax. Recursive from
   * `directory` (default the root) unless `recursive: false`; `globs` follow `rg -g`.
   */
  async grepWorkspace(
    workspaceId: string,
    input: WorkspaceGrepInput,
  ): Promise<WorkspaceGrepResult> {
    const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/grep`;
    const result = await this.request<WorkspaceGrepResult>("POST", path, input);
    if (!result)
      throw new BroodsAccountApiError("POST", path, 404, "Workspace not found");

    return result;
  }

  /** The file's bytes as a stream, or one byte range of them (206). Null when missing. */
  async readWorkspaceFile(
    workspaceId: string,
    path: string,
    options: { range?: { start: number; end?: number } } = {},
  ): Promise<Response | null> {
    const range = options.range;
    const response = await this.send(
      "GET",
      workspaceFilePath(workspaceId, path),
      range ? { Range: `bytes=${range.start}-${range.end ?? ""}` } : {},
    );

    return await rawFileResponse("GET", path, response);
  }

  async statWorkspaceFile(
    workspaceId: string,
    path: string,
  ): Promise<WorkspaceFileStat | null> {
    const response = await rawFileResponse(
      "HEAD",
      path,
      await this.send("HEAD", workspaceFilePath(workspaceId, path)),
    );

    return response
      ? {
          size: Number(response.headers.get("content-length")),
          etag: response.headers.get("etag"),
        }
      : null;
  }

  /**
   * Writes the whole file, up to 64 MiB a call, streamed through. `mode`, `uid` and `gid` set its
   * owner and permission bits as a mount sees them; `ifMatch` refuses the write if it changed.
   */
  async writeWorkspaceFile(
    workspaceId: string,
    path: string,
    body: FileBody,
    options: {
      mode?: number;
      uid?: number;
      gid?: number;
      ifMatch?: string;
    } = {},
  ): Promise<void> {
    const query = new URLSearchParams();
    for (const field of ["mode", "uid", "gid"] as const) {
      const value = options[field];
      if (value !== undefined) query.set(field, String(value));
    }
    const response = await this.send(
      "PUT",
      workspaceFilePath(workspaceId, path, query),
      options.ifMatch ? { "If-Match": options.ifMatch } : {},
      body,
    );

    await fileWrite("PUT", path, response);
  }

  /** Appends at the end, creating the file; concurrent appends never overwrite each other. */
  async appendWorkspaceFile(
    workspaceId: string,
    path: string,
    body: FileBody,
  ): Promise<void> {
    const response = await this.send(
      "POST",
      workspaceFilePath(workspaceId, path),
      {},
      body,
    );

    await fileWrite("POST", path, response);
  }

  /** Up to 2000 paths; a missing or invalid path is its own row, never the call's error. */
  async deleteWorkspaceFiles(
    workspaceId: string,
    paths: string[],
  ): Promise<WorkspaceDeleteResult[]> {
    const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/files`;
    const result = await this.request<{ results: WorkspaceDeleteResult[] }>(
      "DELETE",
      path,
      { paths: paths },
    );
    if (!result)
      throw new BroodsAccountApiError(
        "DELETE",
        path,
        404,
        "Workspace not found",
      );

    return result.results;
  }

  async getWorkspaceFileUrl(
    workspaceId: string,
    path: string,
  ): Promise<string | null> {
    const query = `?path=${encodeURIComponent(path)}`;
    const result = await this.request<{ url: string }>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/files${query}`,
    );

    return result?.url ?? null;
  }

  /**
   * Runs one command on a fresh sandbox with the workspace mounted as its working directory.
   * Its writes are saved before this returns, so the next call reads them.
   */
  async execWorkspace(
    workspaceId: string,
    command: string,
    options: WorkspaceExecOptions & { readOnly?: boolean } = {},
  ): Promise<WorkspaceExecResult> {
    const { readOnly, ...rest } = options;

    return await this.postExec({
      command: command,
      workspace: workspaceId,
      ...(readOnly ? { readOnly: true } : {}),
      ...rest,
    });
  }

  /**
   * `execWorkspace` with several workspaces, each mounted at its key under the working
   * directory. Every one mounts or none do.
   */
  async execWorkspaces(
    command: string,
    workspaces: Record<string, string | WorkspaceExecMount>,
    options: WorkspaceExecOptions = {},
  ): Promise<WorkspaceExecResult> {
    return await this.postExec({
      command: command,
      workspaces: workspaces,
      ...options,
    });
  }

  /**
   * `execWorkspace` that answers once the command starts: output streams in `events`, stdin
   * stays open. Its sandbox lives as long as the command; leaving the loop stops both.
   */
  async execWorkspaceStream(
    workspaceId: string,
    command: string,
    options: Omit<WorkspaceExecOptions, "listChanges"> & {
      readOnly?: boolean;
    } = {},
  ): Promise<WorkspaceExecStream> {
    const path = "/v1/exec";
    const events = this.processEvents(
      "POST",
      path,
      await this.send(
        "POST",
        path,
        { "Content-Type": "application/json" },
        JSON.stringify({
          command: command,
          workspace: workspaceId,
          stream: true,
          ...options,
        }),
      ),
    );
    const first = await events.next();
    if (first.done || first.value.type !== "started")
      throw new BroodsAccountApiError(
        "POST",
        path,
        502,
        "The exec stream did not start",
      );
    const processId = first.value.processId;
    const control = async (verb: string, body: unknown): Promise<void> => {
      await this.request("POST", `/v1/exec/${processId}/${verb}`, body);
    };

    return {
      processId: processId,
      events: events,
      sendInput: (data): Promise<void> => control("stdin", { data: data }),
      closeStdin: (): Promise<void> => control("stdin", { close: true }),
      kill: (): Promise<void> => control("kill", {}),
    };
  }

  /** Makes the agent's own org this login's; it then lives on without the signup caps. */
  async claimAgentSignup(
    code: string,
  ): Promise<{ orgId: string; name: string }> {
    const result = await this.request<{ orgId: string; name: string }>(
      "POST",
      "/v1/account/claim",
      { code: code },
    );
    if (!result)
      throw new BroodsAccountApiError(
        "POST",
        "/v1/account/claim",
        404,
        "Claim code not found",
      );

    return result;
  }

  /**
   * A token that mounts the workspace from any machine with `byeol mount`, read-write or
   * read-only, for up to 24 hours (the default). Off unless the deployment opens its mount
   * address to outside clients.
   */
  async createWorkspaceMountToken(
    workspaceId: string,
    options: {
      name?: string;
      readOnly?: boolean;
      ttlSeconds?: number;
      /** Only the first mount that uses the token gets in. */
      once?: boolean;
      /** Sets the workspace's outside-mount address list (CIDRs or IPs); empty allows any. */
      allowedIps?: string[];
    } = {},
  ): Promise<CreatedWorkspaceMountToken> {
    const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/mount-tokens`;
    const created = await this.request<CreatedWorkspaceMountToken>(
      "POST",
      path,
      options,
    );
    if (!created)
      throw new BroodsAccountApiError("POST", path, 404, "Workspace not found");

    return created;
  }

  /** Read-only for every writer (mounts, the file API, S3) until set back to false. */
  async setWorkspaceImmutable(
    workspaceId: string,
    immutable: boolean,
  ): Promise<{ immutable: boolean }> {
    const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/immutable`;
    const result = await this.request<{ immutable: boolean }>("PUT", path, {
      immutable: immutable,
    });
    if (!result)
      throw new BroodsAccountApiError("PUT", path, 404, "Workspace not found");

    return result;
  }

  async listWorkspaceMountTokens(
    workspaceId: string,
  ): Promise<WorkspaceMountToken[]> {
    const result = await this.request<{ tokens: WorkspaceMountToken[] }>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/mount-tokens`,
    );

    return result?.tokens ?? [];
  }

  /** Ends the token's mounts within seconds and refuses it from then on. Null when unknown. */
  async revokeWorkspaceMountToken(
    workspaceId: string,
    tokenId: string,
  ): Promise<WorkspaceMountToken | null> {
    return await this.request<WorkspaceMountToken>(
      "DELETE",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/mount-tokens/${encodeURIComponent(tokenId)}`,
    );
  }

  async listRepos(): Promise<Repo[]> {
    return (
      (await this.repoRequest<{ repos: Repo[] }>("GET", "/v1/repos"))?.repos ??
      []
    );
  }

  /** A new empty repo with HEAD on `defaultBranch` (default `main`). */
  async createRepo(input: {
    name: string;
    defaultBranch?: string;
  }): Promise<Repo> {
    return await this.requiredRepoRequest<Repo>("POST", "/v1/repos", input);
  }

  /** A repo by id or name. */
  async getRepo(repo: string): Promise<Repo | null> {
    return await this.repoRequest<Repo>("GET", repoPath(repo));
  }

  /** Deletes the repo, its disk and its LFS objects now. `cascade` deletes its forks first. */
  async deleteRepo(
    repo: string,
    options: { cascade?: boolean } = {},
  ): Promise<{ deleted: string[] } | null> {
    return await this.repoRequest<{ deleted: string[] }>(
      "DELETE",
      `${repoPath(repo)}${options.cascade ? "?cascade=1" : ""}`,
    );
  }

  /** A copy-on-write copy of every branch, tag and LFS object, ready at once whatever the size. */
  async forkRepo(
    repo: string,
    input: { name: string; ref?: string },
  ): Promise<Repo> {
    return await this.requiredRepoRequest<Repo>(
      "POST",
      `${repoPath(repo)}/fork`,
      input,
    );
  }

  /**
   * A token for git and Git LFS on this repo only: read unless `write`, for 1 hour unless
   * `ttlSeconds` (up to 24 h).
   */
  async createRepoToken(
    repo: string,
    options: { name?: string; write?: boolean; ttlSeconds?: number } = {},
  ): Promise<CreatedRepoToken> {
    return await this.requiredRepoRequest<CreatedRepoToken>(
      "POST",
      `${repoPath(repo)}/tokens`,
      options,
    );
  }

  async listRepoTokens(repo: string): Promise<RepoToken[]> {
    return (
      (
        await this.repoRequest<{ tokens: RepoToken[] }>(
          "GET",
          `${repoPath(repo)}/tokens`,
        )
      )?.tokens ?? []
    );
  }

  /** git refuses the token within seconds. Null when unknown. */
  async revokeRepoToken(
    repo: string,
    tokenId: string,
  ): Promise<RepoToken | null> {
    return await this.repoRequest<RepoToken>(
      "DELETE",
      `${repoPath(repo)}/tokens/${encodeURIComponent(tokenId)}`,
    );
  }

  async repoRefs(repo: string): Promise<RepoRefs> {
    return await this.requiredRepoRequest<RepoRefs>(
      "GET",
      `${repoPath(repo)}/refs`,
    );
  }

  /** One folder at a ref (default: the default branch), without a clone. */
  async repoTree(
    repo: string,
    options: { ref?: string; path?: string } = {},
  ): Promise<{ commit: string; path: string; entries: RepoTreeEntry[] }> {
    return await this.requiredRepoRequest(
      "GET",
      `${repoPath(repo)}/tree${optionalQuery(options)}`,
    );
  }

  /** One file's bytes at a ref; `lfs: "resolve"` answers an LFS file's content, not its pointer. */
  async readRepoFile(
    repo: string,
    path: string,
    options: { ref?: string; lfs?: "resolve" } = {},
  ): Promise<Response | null> {
    const route = `${repoPath(repo)}/blob${optionalQuery({ ...options, path: path })}`;

    return await rawFileResponse("GET", path, await this.send("GET", route));
  }

  /** Commits newest first; pass `nextCursor` back for the next page. */
  async repoLog(
    repo: string,
    options: {
      ref?: string;
      path?: string;
      limit?: number;
      cursor?: string;
    } = {},
  ): Promise<{ commits: RepoCommit[]; nextCursor: string | null }> {
    return await this.requiredRepoRequest(
      "GET",
      `${repoPath(repo)}/log${optionalQuery(options)}`,
    );
  }

  /** How `head` differs from `base` since they parted: counts, files, and the diff with `patch`. */
  async compareRepo(
    repo: string,
    base: string,
    head: string,
    options: { patch?: boolean } = {},
  ): Promise<RepoComparison> {
    return await this.requiredRepoRequest(
      "GET",
      `${repoPath(repo)}/compare${optionalQuery({ base: base, head: head, patch: options.patch ? "1" : undefined })}`,
    );
  }

  /** One commit from file changes, without git; it moves the branch and sends a push event. */
  async commitRepo(
    repo: string,
    input: RepoCommitInput,
  ): Promise<{ commit: string; parent: string | null; branch: string }> {
    return await this.requiredRepoRequest(
      "POST",
      `${repoPath(repo)}/commits`,
      input,
    );
  }

  async listGitWebhooks(): Promise<GitWebhook[]> {
    return (
      (
        await this.repoRequest<{ webhooks: GitWebhook[] }>(
          "GET",
          "/v1/git/webhooks",
        )
      )?.webhooks ?? []
    );
  }

  /**
   * POSTs a signed `git.push` event per push to `url`, for `repos` (ids or names) or all. The
   * signing secret is shown once.
   */
  async createGitWebhook(input: {
    url: string;
    repos?: string[];
  }): Promise<GitWebhook & { secret: string }> {
    return await this.requiredRepoRequest("POST", "/v1/git/webhooks", input);
  }

  async deleteGitWebhook(webhookId: string): Promise<boolean> {
    return (
      (await this.repoRequest<{ deleted: boolean }>(
        "DELETE",
        `/v1/git/webhooks/${encodeURIComponent(webhookId)}`,
      )) !== null
    );
  }

  /**
   * A link to one file that anyone holding it can download, Range included, until it expires
   * (default a day, at most 30). `inline` shows it in the browser, sandboxed. Null when the
   * workspace or file does not exist.
   */
  async createWorkspaceDownloadLink(
    workspaceId: string,
    path: string,
    options: { expiresInSeconds?: number; inline?: boolean } = {},
  ): Promise<WorkspaceDownloadLink | null> {
    const result = await this.request<{
      downloadPath: string;
      path: string;
      expiresInSeconds: number;
    }>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/download-links`,
      { path: path, ...options },
    );

    return result
      ? {
          url: `${this.baseUrl}${result.downloadPath}`,
          path: result.path,
          expiresInSeconds: result.expiresInSeconds,
        }
      : null;
  }

  /** A link anyone holding it can PUT one file's bytes to, up to 64 MiB, until it expires. */
  async createWorkspaceUploadLink(
    workspaceId: string,
    path: string,
    options: { expiresInSeconds?: number } = {},
  ): Promise<WorkspaceDownloadLink | null> {
    const result = await this.request<{
      uploadPath: string;
      path: string;
      expiresInSeconds: number;
    }>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/upload-links`,
      { path: path, ...options },
    );

    return result
      ? {
          url: `${this.baseUrl}${result.uploadPath}`,
          path: result.path,
          expiresInSeconds: result.expiresInSeconds,
        }
      : null;
  }

  async uploadWorkspaceFile(
    workspaceId: string,
    input: { path: string; contentBase64: string; contentType?: string },
  ): Promise<WorkspaceFileEntry> {
    const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/files`;
    const result = await this.request<{ file: WorkspaceFileEntry }>(
      "POST",
      path,
      input,
    );
    if (!result)
      throw new BroodsAccountApiError("POST", path, 404, "Workspace not found");

    return result.file;
  }

  async renameWorkspaceFile(
    workspaceId: string,
    path: string,
    newPath: string,
  ): Promise<number> {
    const filesPath = `/v1/workspaces/${encodeURIComponent(workspaceId)}/files`;
    const result = await this.request<{ renamed: number }>("PATCH", filesPath, {
      path: path,
      newPath: newPath,
    });
    if (!result)
      throw new BroodsAccountApiError(
        "PATCH",
        filesPath,
        404,
        "Workspace not found",
      );

    return result.renamed;
  }

  async deleteWorkspaceFile(
    workspaceId: string,
    path: string,
  ): Promise<number> {
    const result = await this.request<{ deleted: number }>(
      "DELETE",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/files`,
      { path: path },
    );

    return result?.deleted ?? 0;
  }

  async listWorkspaceCheckpoints(
    workspaceId: string,
  ): Promise<WorkspaceCheckpoints> {
    const path = checkpointsPath(workspaceId);
    const result = await this.request<WorkspaceCheckpoints>("GET", path);
    if (!result)
      throw new BroodsAccountApiError("GET", path, 404, "Workspace not found");

    return result;
  }

  /** Without a name the checkpoint is called `checkpoint-<UTC time>`. */
  async createWorkspaceCheckpoint(
    workspaceId: string,
    name?: string,
  ): Promise<WorkspaceCheckpoint> {
    const path = checkpointsPath(workspaceId);
    const result = await this.request<{ checkpoint: WorkspaceCheckpoint }>(
      "POST",
      path,
      name === undefined ? {} : { name: name },
    );
    if (!result)
      throw new BroodsAccountApiError("POST", path, 404, "Workspace not found");

    return result.checkpoint;
  }

  async deleteWorkspaceCheckpoint(
    workspaceId: string,
    name: string,
  ): Promise<boolean> {
    const result = await this.request<{ deleted: boolean }>(
      "DELETE",
      checkpointsPath(workspaceId, name),
    );

    return result?.deleted ?? false;
  }

  /**
   * Forks a workspace from one of its checkpoints into a new workspace with the same config,
   * whose files start as the checkpoint holds them and then change on their own.
   */
  async forkWorkspaceCheckpoint(
    workspaceId: string,
    checkpoint: string,
    options: { name?: string } = {},
  ): Promise<WorkspaceFork> {
    const path = checkpointsPath(workspaceId, checkpoint, "fork");
    const result = await this.request<WorkspaceFork>(
      "POST",
      path,
      options.name ? { name: options.name } : {},
    );
    if (!result)
      throw new BroodsAccountApiError(
        "POST",
        path,
        404,
        "Checkpoint not found",
      );

    return result;
  }

  /** Checkpoints live first, then puts the workspace back as `name` holds it. */
  async restoreWorkspaceCheckpoint(
    workspaceId: string,
    name: string,
  ): Promise<WorkspaceRestore> {
    const path = checkpointsPath(workspaceId, name, "restore");
    const result = await this.request<WorkspaceRestore>("POST", path);
    if (!result)
      throw new BroodsAccountApiError(
        "POST",
        path,
        404,
        "Checkpoint not found",
      );

    return result;
  }

  /** Paths changed since checkpoint `name`, up to live or to checkpoint `options.to`. */
  async listWorkspaceChanges(
    workspaceId: string,
    name: string,
    options: { to?: string } = {},
  ): Promise<WorkspaceChanges> {
    const query =
      options.to === undefined ? "" : `?to=${encodeURIComponent(options.to)}`;
    const path = `${checkpointsPath(workspaceId, name, "changes")}${query}`;
    const result = await this.request<WorkspaceChanges>("GET", path);
    if (!result)
      throw new BroodsAccountApiError("GET", path, 404, "Checkpoint not found");

    return result;
  }

  /** Sandboxes matching every filter given: an exact name, a name prefix, and each label. */
  async listSandboxes(
    filter: {
      name?: string;
      namePrefix?: string;
      labels?: Record<string, string>;
    } = {},
  ): Promise<AccountSandbox[]> {
    const query = new URLSearchParams();
    if (filter.name) query.set("name", filter.name);
    if (filter.namePrefix) query.set("namePrefix", filter.namePrefix);
    for (const [key, value] of Object.entries(filter.labels ?? {}))
      query.append("label", `${key}=${value}`);
    const search = query.size > 0 ? `?${query.toString()}` : "";
    const result = await this.request<{ sandboxes: AccountSandbox[] }>(
      "GET",
      `/v1/sandboxes${search}`,
    );

    return result?.sandboxes ?? [];
  }

  /**
   * A new name is 1 to 63 lowercase letters, digits or hyphens and unique in the account (409
   * when taken); without one the sandbox gets `sandbox-<8 letters>`. Up to 32 labels.
   */
  async createSandbox(input: {
    name?: string;
    description?: string;
    labels?: Record<string, string>;
    config?: SandboxConfig;
  }): Promise<AccountSandbox> {
    const result = await this.request<AccountSandbox>(
      "POST",
      "/v1/sandboxes",
      input,
    );
    if (!result)
      throw new BroodsAccountApiError(
        "POST",
        "/v1/sandboxes",
        404,
        "Not found",
      );

    return result;
  }

  async getSandbox(sandboxId: string): Promise<AccountSandbox | null> {
    return await this.request<AccountSandbox>(
      "GET",
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}`,
    );
  }

  async updateSandbox(
    sandboxId: string,
    patch: {
      name?: string;
      description?: string | null;
      /** Replaces every label; `null` clears them. */
      labels?: Record<string, string> | null;
      config?: ConfigPatch<SandboxConfig>;
    },
  ): Promise<AccountSandbox | null> {
    return await this.request<AccountSandbox>(
      "PATCH",
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}`,
      patch,
    );
  }

  async deleteSandbox(sandboxId: string): Promise<boolean> {
    const result = await this.request<{ deleted: boolean }>(
      "DELETE",
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}`,
    );

    return result?.deleted ?? false;
  }

  async listMachines(): Promise<AccountMachine[]> {
    const result = await this.request<{ machines: AccountMachine[] }>(
      "GET",
      "/v1/machines",
    );

    return result?.machines ?? [];
  }

  /**
   * Registers a computer on an account-level machine sandbox with the public key it made
   * (`createMachineKey`). A registered one is refused unless `rotate` is set, which replaces
   * the key, keeps the allow list and disconnects the computer.
   */
  async registerMachine(
    sandboxId: string,
    publicKey: string,
    options: { rotate?: boolean } = {},
  ): Promise<AccountMachine> {
    const path = `/v1/machines/${encodeURIComponent(sandboxId)}`;
    const result = await this.request<AccountMachine>("PUT", path, {
      publicKey: publicKey,
      ...(options.rotate ? { rotate: true } : {}),
    });
    if (!result) throw new BroodsAccountApiError("PUT", path, 404, "Not found");

    return result;
  }

  /** Replaces the list of agent ids a registered computer serves. */
  async setMachineAgents(
    sandboxId: string,
    allowedAgents: string[],
  ): Promise<AccountMachine | null> {
    return await this.request<AccountMachine>(
      "PATCH",
      `/v1/machines/${encodeURIComponent(sandboxId)}`,
      { allowedAgents: allowedAgents },
    );
  }

  /** Removes the registration and disconnects the computer. The sandbox record stays. */
  async revokeMachine(sandboxId: string): Promise<boolean> {
    const result = await this.request<{ revoked: boolean }>(
      "DELETE",
      `/v1/machines/${encodeURIComponent(sandboxId)}`,
    );

    return result?.revoked ?? false;
  }

  /** Live reservations, newest rows the dashboard shows; narrow by sandbox or stage. */
  async listSandboxInstances(
    filter: { sandboxId?: string; scope?: StageScope } = {},
  ): Promise<SandboxInstance[]> {
    const query = new URLSearchParams({
      ...(filter.sandboxId ? { sandboxId: filter.sandboxId } : {}),
      ...filter.scope,
    });
    const result = await this.request<{ instances: SandboxInstance[] }>(
      "GET",
      `/v1/sandbox-instances${query.size > 0 ? `?${query.toString()}` : ""}`,
    );

    return result?.instances ?? [];
  }

  /** Runs bash on a persistent reservation; a non-zero exit is `ok: false`, not a throw. */
  async execSandbox(
    sandboxId: string,
    reservationKey: string,
    code: string,
    options: {
      timeoutSeconds?: number;
      outputLimitBytes?: number;
      env?: Record<string, string>;
    } = {},
  ): Promise<SandboxExecResult> {
    return await this.sandboxAction<SandboxExecResult>(sandboxId, "exec", {
      reservationKey: reservationKey,
      code: code,
      ...options,
    });
  }

  /**
   * Starts `command` detached on the reservation, stdin open, with no time limit.
   * `env` is laid over the sandbox config's `envVars` for this process only.
   */
  async startSandboxProcess(
    sandboxId: string,
    reservationKey: string,
    command: string,
    options: { env?: Record<string, string>; cwd?: string } = {},
  ): Promise<{ processId: string; state: "running"; cursor: number }> {
    return await this.sandboxAction(sandboxId, "processes", {
      reservationKey: reservationKey,
      command: command,
      ...options,
    });
  }

  /** The process's state and its output from `cursor` (default 0), or null when unknown. */
  async readSandboxProcess(
    sandboxId: string,
    reservationKey: string,
    processId: string,
    options: { cursor?: number } = {},
  ): Promise<SandboxProcessRead | null> {
    return await this.request<SandboxProcessRead>(
      "GET",
      processPath(sandboxId, reservationKey, processId, "", options),
    );
  }

  /**
   * Streams output from `cursor` until the process exits. Leaving the loop disconnects and
   * keeps the process running. A second attach takes over unless `shared`.
   */
  async *attachSandboxProcess(
    sandboxId: string,
    reservationKey: string,
    processId: string,
    options: { cursor?: number; shared?: boolean } = {},
  ): AsyncGenerator<SandboxProcessEvent> {
    const path = processPath(
      sandboxId,
      reservationKey,
      processId,
      "/attach",
      options,
    );
    yield* this.processEvents("GET", path, await this.send("GET", path));
  }

  /** Appends `data` to the process's stdin; `close: true` sends end of file. */
  async writeSandboxProcessStdin(
    sandboxId: string,
    reservationKey: string,
    processId: string,
    data: string,
    options: { close?: boolean } = {},
  ): Promise<{ processId: string; bytes: number; closed: boolean }> {
    return await this.sandboxAction(
      sandboxId,
      `processes/${encodeURIComponent(processId)}/stdin`,
      { reservationKey: reservationKey, data: data, ...options },
    );
  }

  /** Stops the process and everything it started; answers its final state. */
  async killSandboxProcess(
    sandboxId: string,
    reservationKey: string,
    processId: string,
  ): Promise<Omit<SandboxProcessRead, "output" | "cursor">> {
    return await this.sandboxAction(
      sandboxId,
      `processes/${encodeURIComponent(processId)}/kill`,
      { reservationKey: reservationKey },
    );
  }

  /** The declared services' state; reading it runs a command, so it wakes a suspended instance. */
  async getSandboxServices(
    sandboxId: string,
    reservationKey: string,
  ): Promise<SandboxServiceStatus[]> {
    const path = `/v1/sandboxes/${encodeURIComponent(sandboxId)}/services?${new URLSearchParams({ reservationKey: reservationKey }).toString()}`;
    const read = await this.request<{ services: SandboxServiceStatus[] }>(
      "GET",
      path,
    );
    if (!read)
      throw new BroodsAccountApiError("GET", path, 404, "Sandbox not found");

    return read.services;
  }

  /**
   * Makes a port of the reservation reachable at its `url`. Private by default: each request
   * then needs a port token. `public: true` opens it to anyone with the URL.
   */
  async exposeSandboxPort(
    sandboxId: string,
    reservationKey: string,
    port: number,
    options: { public?: boolean } = {},
  ): Promise<SandboxPort> {
    const path = portsPath(sandboxId, `/${port}`);
    const exposed = await this.request<PortAnswer>("PUT", path, {
      reservationKey: reservationKey,
      public: options.public === true,
    });
    if (!exposed)
      throw new BroodsAccountApiError("PUT", path, 404, "Sandbox not found");

    return this.portWithUrl(exposed);
  }

  async listSandboxPorts(
    sandboxId: string,
    reservationKey: string,
  ): Promise<SandboxPort[]> {
    const listed = await this.request<{ ports: PortAnswer[] }>(
      "GET",
      portsPath(sandboxId, "", reservationKey),
    );

    return (listed?.ports ?? []).map((port): SandboxPort =>
      this.portWithUrl(port),
    );
  }

  /** Closes the port and revokes every token for it. */
  async unexposeSandboxPort(
    sandboxId: string,
    reservationKey: string,
    port: number,
  ): Promise<void> {
    await this.request(
      "DELETE",
      portsPath(sandboxId, `/${port}`, reservationKey),
    );
  }

  /** Mints a token for one exposed port, 24 hours unless `ttlSeconds` (up to a year). */
  async createSandboxPortToken(
    sandboxId: string,
    reservationKey: string,
    port: number,
    options: { ttlSeconds?: number; name?: string } = {},
  ): Promise<SandboxPortTokenGrant> {
    const path = portsPath(sandboxId, `/${port}/tokens`);
    const grant = await this.request<
      Omit<SandboxPortTokenGrant, "url"> & { path: string }
    >("POST", path, { reservationKey: reservationKey, ...options });
    if (!grant)
      throw new BroodsAccountApiError("POST", path, 404, "Port is not exposed");
    const { path: portPath, ...rest } = grant;

    return { ...rest, url: `${this.baseUrl}${portPath}` };
  }

  /** The port's live tokens; the token values themselves are never stored. */
  async listSandboxPortTokens(
    sandboxId: string,
    reservationKey: string,
    port: number,
  ): Promise<SandboxPortToken[]> {
    const listed = await this.request<{ tokens: SandboxPortToken[] }>(
      "GET",
      portsPath(sandboxId, `/${port}/tokens`, reservationKey),
    );

    return listed?.tokens ?? [];
  }

  /** New requests with the token are refused from now on; false when it was not found. */
  async revokeSandboxPortToken(
    sandboxId: string,
    reservationKey: string,
    port: number,
    tokenId: string,
  ): Promise<boolean> {
    const revoked = await this.request(
      "DELETE",
      portsPath(
        sandboxId,
        `/${port}/tokens/${encodeURIComponent(tokenId)}`,
        reservationKey,
      ),
    );

    return revoked !== null;
  }

  /** Asks the provider for the reservation's state and records it. */
  async refreshSandbox(
    sandboxId: string,
    reservationKey: string,
  ): Promise<SandboxRefreshResult> {
    return await this.sandboxAction<SandboxRefreshResult>(
      sandboxId,
      "refresh",
      { reservationKey: reservationKey },
    );
  }

  async suspendSandbox(
    sandboxId: string,
    reservationKey: string,
  ): Promise<SandboxLifecycleResult> {
    return await this.sandboxAction<SandboxLifecycleResult>(
      sandboxId,
      "suspend",
      { reservationKey: reservationKey },
    );
  }

  async resumeSandbox(
    sandboxId: string,
    reservationKey: string,
  ): Promise<SandboxLifecycleResult> {
    return await this.sandboxAction<SandboxLifecycleResult>(
      sandboxId,
      "resume",
      { reservationKey: reservationKey },
    );
  }

  async terminateSandbox(
    sandboxId: string,
    reservationKey: string,
  ): Promise<SandboxLifecycleResult> {
    return await this.sandboxAction<SandboxLifecycleResult>(
      sandboxId,
      "terminate",
      { reservationKey: reservationKey },
    );
  }

  /**
   * Providers `sandbox`, `daytona`, `e2b`, `vercel` and `lambda` (`building` until its image
   * lands). Only the source stage may pin the snapshot; any other stage gets a 400.
   */
  async snapshotSandbox(
    sandboxId: string,
    reservationKey: string,
    name: string,
  ): Promise<SandboxSnapshotResult> {
    return await this.sandboxAction<SandboxSnapshotResult>(
      sandboxId,
      "snapshot",
      { reservationKey: reservationKey, name: name },
    );
  }

  /** Drops memory and processes, keeps the root disk. Providers `daytona` and `vercel`. */
  async stopSandbox(
    sandboxId: string,
    reservationKey: string,
  ): Promise<SandboxLifecycleResult> {
    return await this.sandboxAction<SandboxLifecycleResult>(sandboxId, "stop", {
      reservationKey: reservationKey,
    });
  }

  /** Boots a stopped reservation again from its kept disk. */
  async startSandbox(
    sandboxId: string,
    reservationKey: string,
  ): Promise<SandboxLifecycleResult> {
    return await this.sandboxAction<SandboxLifecycleResult>(
      sandboxId,
      "start",
      { reservationKey: reservationKey },
    );
  }

  /** Copies the reservation's disk into a new instance. Providers `sandbox` and `daytona`. */
  async forkSandbox(
    sandboxId: string,
    reservationKey: string,
    options: { forkKey?: string } = {},
  ): Promise<SandboxForkResult> {
    return await this.sandboxAction<SandboxForkResult>(sandboxId, "fork", {
      reservationKey: reservationKey,
      ...options,
    });
  }

  /** Restarts the reservation's idle countdown from now. */
  async resetSandboxTimeout(
    sandboxId: string,
    reservationKey: string,
  ): Promise<{ idleTimeoutSeconds: number }> {
    return await this.sandboxAction<{ idleTimeoutSeconds: number }>(
      sandboxId,
      "timeout",
      { reservationKey: reservationKey },
    );
  }

  /** Puts the config's current `network` on the running reservation (daytona, vercel). */
  async applySandboxNetwork(
    sandboxId: string,
    reservationKey: string,
  ): Promise<{ network: SandboxConfig["network"] | null }> {
    return await this.sandboxAction<{
      network: SandboxConfig["network"] | null;
    }>(sandboxId, "network", { reservationKey: reservationKey });
  }

  /** Writes a whole file at an absolute path, parent directories made, up to 32 MiB. */
  async uploadSandboxFile(
    sandboxId: string,
    reservationKey: string,
    path: string,
    body: FileBody,
  ): Promise<{ path: string; bytes: number }> {
    const target = sandboxFilePath(sandboxId, reservationKey, path);
    const response = await this.send("PUT", target, {}, body);
    if (!response.ok)
      throw new BroodsAccountApiError(
        "PUT",
        target,
        response.status,
        await response.text(),
      );

    return (await response.json()) as { path: string; bytes: number };
  }

  /** A file's bytes, or null when there is none at that path. */
  async downloadSandboxFile(
    sandboxId: string,
    reservationKey: string,
    path: string,
  ): Promise<Uint8Array | null> {
    const response = await rawFileResponse(
      "GET",
      path,
      await this.send("GET", sandboxFilePath(sandboxId, reservationKey, path)),
    );

    return response ? new Uint8Array(await response.arrayBuffer()) : null;
  }

  /** Providers `sandbox`, `lambda` and `cloudflare` only. */
  async openSandboxTerminal(
    sandboxId: string,
    reservationKey: string,
  ): Promise<SandboxTerminalTicket> {
    return await this.sandboxAction<SandboxTerminalTicket>(
      sandboxId,
      "terminal",
      { reservationKey: reservationKey },
    );
  }

  async listMcp(scope: StageScope): Promise<AccountMcp[]> {
    const path = `/v1/mcp${stageScopeQuery(scope)}`;
    const result = await this.request<{ servers: AccountMcp[] }>("GET", path);
    if (!result) throw new BroodsAccountApiError("GET", path, 404, "Not found");

    return result.servers ?? [];
  }

  async createMcp(
    scope: StageScope,
    input: CreateMcpInput,
  ): Promise<AccountMcp> {
    const path = `/v1/mcp${stageScopeQuery(scope)}`;
    const result = await this.request<AccountMcp>("POST", path, input);
    if (!result)
      throw new BroodsAccountApiError("POST", path, 404, "Not found");

    return result;
  }

  async uploadMcpBundle(
    bundle: string,
  ): Promise<{ bundleStorageId: string; sha256: string }> {
    const path = "/v1/mcp/uploads";
    const minted = await this.request<{ uploadUrl: string }>("POST", path);
    if (!minted?.uploadUrl)
      throw new BroodsAccountApiError(
        "POST",
        path,
        502,
        "response omitted uploadUrl",
      );
    const stored = await this.fetchImpl(minted.uploadUrl, {
      method: "POST",
      headers: { "Content-Type": "application/javascript" },
      body: bundle,
    });
    if (!stored.ok) {
      throw new BroodsAccountApiError(
        "POST",
        path,
        stored.status,
        await stored.text(),
      );
    }
    const { storageId } = (await stored.json()) as { storageId?: string };
    if (!storageId)
      throw new BroodsAccountApiError(
        "POST",
        path,
        502,
        "upload response omitted storageId",
      );
    const digestBytes = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(bundle),
    );
    const digest = Array.from(new Uint8Array(digestBytes))
      .map((byte): string => byte.toString(16).padStart(2, "0"))
      .join("");

    return { bundleStorageId: storageId, sha256: digest };
  }

  async getMcp(serverId: string): Promise<AccountMcp | null> {
    return await this.request<AccountMcp>(
      "GET",
      `/v1/mcp/${encodeURIComponent(serverId)}`,
    );
  }

  async updateMcp(
    serverId: string,
    patch: UpdateMcpInput,
  ): Promise<AccountMcp | null> {
    return await this.request<AccountMcp>(
      "PATCH",
      `/v1/mcp/${encodeURIComponent(serverId)}`,
      patch,
    );
  }

  async deleteMcp(serverId: string): Promise<boolean> {
    const result = await this.request<{ deleted: boolean }>(
      "DELETE",
      `/v1/mcp/${encodeURIComponent(serverId)}`,
    );

    return result?.deleted ?? false;
  }

  async listPolicies(): Promise<AccountPolicy[]> {
    const result = await this.request<{ policies: AccountPolicy[] }>(
      "GET",
      "/v1/policies",
    );

    return result?.policies ?? [];
  }

  async createPolicy(input: {
    name: string;
    description?: string;
    document: PolicyDocument;
  }): Promise<AccountPolicy> {
    const result = await this.request<AccountPolicy>(
      "POST",
      "/v1/policies",
      input,
    );
    if (!result)
      throw new BroodsAccountApiError("POST", "/v1/policies", 404, "Not found");

    return result;
  }

  async getPolicy(policyId: string): Promise<AccountPolicy | null> {
    return await this.request<AccountPolicy>(
      "GET",
      `/v1/policies/${encodeURIComponent(policyId)}`,
    );
  }

  async updatePolicy(
    policyId: string,
    patch: {
      name?: string;
      description?: string | null;
      document?: PolicyDocument;
      status?: string;
    },
  ): Promise<AccountPolicy | null> {
    return await this.request<AccountPolicy>(
      "PATCH",
      `/v1/policies/${encodeURIComponent(policyId)}`,
      patch,
    );
  }

  async deletePolicy(policyId: string): Promise<boolean> {
    const result = await this.request<{ deleted: boolean }>(
      "DELETE",
      `/v1/policies/${encodeURIComponent(policyId)}`,
    );

    return result?.deleted ?? false;
  }

  /** Roles need the account key: a session cannot list, mint, or edit them. */
  async listRoles(): Promise<AccountRole[]> {
    const result = await this.request<{ roles: AccountRole[] }>(
      "GET",
      "/v1/roles",
    );

    return result?.roles ?? [];
  }

  async createRole(input: {
    name: string;
    policy: PolicyDocument;
    projectId?: string;
    stageId?: string;
  }): Promise<AccountRole> {
    const result = await this.request<AccountRole>("POST", "/v1/roles", input);
    if (!result)
      throw new BroodsAccountApiError("POST", "/v1/roles", 404, "Not found");

    return result;
  }

  async getRole(roleId: string): Promise<AccountRole | null> {
    return await this.request<AccountRole>(
      "GET",
      `/v1/roles/${encodeURIComponent(roleId)}`,
    );
  }

  /** `status: "disabled"` kills every live session of the role. */
  async updateRole(
    roleId: string,
    patch: {
      name?: string;
      policy?: PolicyDocument;
      status?: "active" | "disabled";
    },
  ): Promise<AccountRole | null> {
    return await this.request<AccountRole>(
      "PATCH",
      `/v1/roles/${encodeURIComponent(roleId)}`,
      patch,
    );
  }

  async deleteRole(roleId: string): Promise<boolean> {
    const result = await this.request<{ deleted: boolean }>(
      "DELETE",
      `/v1/roles/${encodeURIComponent(roleId)}`,
    );

    return result?.deleted ?? false;
  }

  readonly audit = {
    /** Rows with `seq > since`, oldest first; `limit` defaults to 100, max 500. */
    list: async (
      options: { since?: number; limit?: number } = {},
    ): Promise<AuditPage> => {
      const result = await this.request<AuditPage>(
        "GET",
        `/v1/audit${optionalQuery(options)}`,
      );
      if (!result)
        throw new BroodsAccountApiError("GET", "/v1/audit", 404, "Not found");

      return result;
    },
    /**
     * At most 1000 rows per call: `ok` covers only `checkedFrom` to `checkedTo`, so on a longer
     * ledger call again with `fromSeq: checkedTo + 1`.
     */
    verify: async (
      options: { fromSeq?: number; toSeq?: number } = {},
    ): Promise<AuditVerification> => {
      const result = await this.request<AuditVerification>(
        "GET",
        `/v1/audit/verify${optionalQuery(options)}`,
      );
      if (!result)
        throw new BroodsAccountApiError(
          "GET",
          "/v1/audit/verify",
          404,
          "Not found",
        );

      return result;
    },
    getSink: async (): Promise<AuditSink | null> => {
      return await this.request<AuditSink>("GET", "/v1/audit/sink");
    },
    /** `url` must be public https; `secret` signs each batch. */
    setSink: async (input: {
      url: string;
      secret: string;
    }): Promise<AuditSink> => {
      const result = await this.request<AuditSink>(
        "PUT",
        "/v1/audit/sink",
        input,
      );
      if (!result)
        throw new BroodsAccountApiError(
          "PUT",
          "/v1/audit/sink",
          404,
          "Not found",
        );

      return result;
    },
    deleteSink: async (): Promise<boolean> => {
      const result = await this.request<{ deleted: boolean }>(
        "DELETE",
        "/v1/audit/sink",
      );

      return result?.deleted ?? false;
    },
  };

  async listChannels(): Promise<AccountChannel[]> {
    const result = await this.request<{ channels: AccountChannel[] }>(
      "GET",
      "/v1/channels",
    );

    return result?.channels ?? [];
  }

  async createChannel(input: {
    platform: string;
    externalId: string;
    workspaceRef?: string;
    name: string;
    description?: string;
    config: ChannelRecordConfig;
  }): Promise<AccountChannel> {
    const result = await this.request<AccountChannel>(
      "POST",
      "/v1/channels",
      input,
    );
    if (!result)
      throw new BroodsAccountApiError("POST", "/v1/channels", 404, "Not found");

    return result;
  }

  async getChannel(channelId: string): Promise<AccountChannel | null> {
    return await this.request<AccountChannel>(
      "GET",
      `/v1/channels/${encodeURIComponent(channelId)}`,
    );
  }

  async updateChannel(
    channelId: string,
    patch: {
      name?: string;
      description?: string | null;
      workspaceRef?: string | null;
      config?: ChannelRecordConfig;
      status?: "active" | "deleted";
    },
  ): Promise<AccountChannel | null> {
    return await this.request<AccountChannel>(
      "PATCH",
      `/v1/channels/${encodeURIComponent(channelId)}`,
      patch,
    );
  }

  async deleteChannel(channelId: string): Promise<boolean> {
    const result = await this.request<{ deleted: boolean }>(
      "DELETE",
      `/v1/channels/${encodeURIComponent(channelId)}`,
    );

    return result?.deleted ?? false;
  }

  async listSkills(): Promise<Skill[]> {
    const result = await this.request<{ skills: Skill[] }>("GET", "/v1/skills");

    return result?.skills ?? [];
  }

  async createSkill(input: SkillUploadInput): Promise<Skill> {
    const result = await this.request<Skill>("POST", "/v1/skills", input);
    if (!result)
      throw new BroodsAccountApiError("POST", "/v1/skills", 404, "Not found");

    return result;
  }

  async getSkill(skillName: string): Promise<Skill | null> {
    return await this.request<Skill>(
      "GET",
      `/v1/skills/${encodeURIComponent(skillName)}`,
    );
  }

  async uploadSkill(
    skillName: string,
    input: SkillUploadInput,
  ): Promise<Skill> {
    const path = `/v1/skills/${encodeURIComponent(skillName)}`;
    const result = await this.request<Skill>("PUT", path, input);
    if (!result)
      throw new BroodsAccountApiError("PUT", path, 404, "Skill not found");

    return result;
  }

  async deleteSkill(skillName: string): Promise<boolean> {
    const result = await this.request<{ deleted: boolean }>(
      "DELETE",
      `/v1/skills/${encodeURIComponent(skillName)}`,
    );

    return result?.deleted ?? false;
  }

  private portWithUrl(port: PortAnswer): SandboxPort {
    return {
      port: port.port,
      public: port.public,
      url: `${this.baseUrl}${port.path}`,
      createdAt: port.createdAt,
    };
  }

  private async sandboxAction<T>(
    sandboxId: string,
    action: string,
    body: unknown,
  ): Promise<T> {
    const path = `/v1/sandboxes/${encodeURIComponent(sandboxId)}/${action}`;
    const result = await this.request<T>("POST", path, body);
    if (!result)
      throw new BroodsAccountApiError("POST", path, 404, "Sandbox not found");

    return result;
  }

  private async *processEvents(
    method: string,
    path: string,
    response: Response,
  ): AsyncGenerator<SandboxProcessEvent> {
    if (!response.ok || !response.body)
      throw new BroodsAccountApiError(
        method,
        path,
        response.status,
        await response.text(),
      );
    for await (const data of readSseStream(response.body))
      yield JSON.parse(data) as SandboxProcessEvent;
  }

  // Waits past the command's own timeout: the default request timeout would cut a long command.
  private async postExec(
    body: WorkspaceExecOptions & {
      command: string;
      workspace?: string;
      readOnly?: boolean;
      workspaces?: Record<string, string | WorkspaceExecMount>;
    },
  ): Promise<WorkspaceExecResult> {
    const response = await sendWithRetry(
      this.fetchImpl,
      `${this.baseUrl}/v1/exec`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.bearerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      },
      {
        ...this.transport,
        timeoutMs: ((body.timeoutSeconds ?? EXEC_DEFAULT_SECONDS) + 120) * 1000,
      },
    );
    if (!response.ok)
      throw new BroodsAccountApiError(
        "POST",
        "/v1/exec",
        response.status,
        await response.text(),
      );

    return (await response.json()) as WorkspaceExecResult;
  }

  private async repoRequest<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T | null> {
    try {
      return await this.request<T>(method, path, body);
    } catch (err) {
      throw err instanceof BroodsAccountApiError
        ? new BroodsGitError(err, method, path)
        : err;
    }
  }

  private async githubRunnersRequest<T>(
    method: "GET" | "POST" | "DELETE",
    body?: Record<string, string>,
  ): Promise<T> {
    const path = "/v1/account/github/runners";
    const result = await this.request<T>(method, path, body);
    if (!result)
      throw new BroodsAccountApiError(method, path, 404, "Not found");

    return result;
  }

  private async requiredRepoRequest<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const result = await this.repoRequest<T>(method, path, body);
    if (result === null)
      throw new BroodsAccountApiError(method, path, 404, "Repo not found");

    return result;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T | null> {
    const response = await this.send(
      method,
      path,
      body !== undefined ? { "Content-Type": "application/json" } : {},
      body !== undefined ? JSON.stringify(body) : undefined,
    );
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new BroodsAccountApiError(
        method,
        path,
        response.status,
        await response.text(),
      );
    }

    return (await response.json()) as T;
  }

  private async send(
    method: string,
    path: string,
    headers: Record<string, string> = {},
    body?: FileBody,
  ): Promise<Response> {
    return await sendWithRetry(
      this.fetchImpl,
      `${this.baseUrl}${path}`,
      {
        method: method,
        headers: { Authorization: `Bearer ${this.bearerToken}`, ...headers },
        ...(body !== undefined ? { body: body } : {}),
        // A streamed body must say so to Node's fetch.
        ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
      },
      this.transport,
    );
  }
}

/**
 * An agent signs itself up, with no credential: it gets an account key for a capped account
 * (two workspaces, one running sandbox) and a claim code. A person claims it with
 * `broods signup claim <code>` before `expiresAt`, or the account is disabled.
 */
export async function signupAgent(
  options: { baseUrl?: string; name?: string; fetch?: typeof fetch } = {},
): Promise<AgentSignup> {
  const baseUrl = (
    options.baseUrl ??
    envVar("BROODS_BASE_URL") ??
    DEFAULT_ACCOUNT_BASE_URL
  ).replace(/\/+$/, "");
  const response = await (options.fetch ?? fetch)(
    `${baseUrl}/v1/account/signup`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(options.name ? { name: options.name } : {}),
    },
  );
  if (!response.ok)
    throw new BroodsAccountApiError(
      "POST",
      "/v1/account/signup",
      response.status,
      await response.text(),
    );

  return (await response.json()) as AgentSignup;
}

// Lazy: the socket client reaches Node-only config, and this entry also loads on edge runtimes.
async function observabilityClient(): Promise<
  typeof import("./observability-client.ts")
> {
  return await import("./observability-client.ts");
}

function checkpointsPath(
  workspaceId: string,
  name?: string,
  leaf?: "changes" | "fork" | "restore",
): string {
  const base = `/v1/workspaces/${encodeURIComponent(workspaceId)}/checkpoints`;
  if (name === undefined) return base;

  return `${base}/${encodeURIComponent(name)}${leaf ? `/${leaf}` : ""}`;
}

function gitErrorExtra(body: string): {
  currentHead?: string;
  forks?: { repoId: string; name: string }[];
} {
  try {
    return (
      (
        JSON.parse(body) as {
          error?: {
            currentHead?: string;
            forks?: { repoId: string; name: string }[];
          };
        }
      ).error ?? {}
    );
  } catch {
    return {};
  }
}

function envVar(name: string): string | undefined {
  return typeof process !== "undefined" ? process?.env?.[name] : undefined;
}

function optionalQuery(
  params: Record<string, number | string | undefined>,
): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) query.set(name, String(value));
  }

  return query.size > 0 ? `?${query.toString()}` : "";
}

function repoPath(repo: string): string {
  return `/v1/repos/${encodeURIComponent(repo)}`;
}

function stageScopeQuery(scope: StageScope): string {
  const query = new URLSearchParams({
    project: scope.project,
    stage: scope.stage,
  });

  return `?${query.toString()}`;
}

async function fileWrite(
  method: string,
  path: string,
  response: Response,
): Promise<void> {
  if (!response.ok)
    throw new BroodsAccountApiError(
      method,
      path,
      response.status,
      await response.text(),
    );
  await response.body?.cancel();
}

async function rawFileResponse(
  method: string,
  path: string,
  response: Response,
): Promise<Response | null> {
  if (response.status === 404) {
    await response.body?.cancel();

    return null;
  }
  if (!response.ok)
    throw new BroodsAccountApiError(
      method,
      path,
      response.status,
      await response.text(),
    );

  return response;
}

function workspaceFilePath(
  workspaceId: string,
  path: string,
  query = new URLSearchParams(),
): string {
  query.set("path", path);

  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/file?${query.toString()}`;
}

function portsPath(
  sandboxId: string,
  suffix: string,
  reservationKey?: string,
): string {
  const query =
    reservationKey === undefined
      ? ""
      : `?${new URLSearchParams({ reservationKey: reservationKey }).toString()}`;

  return `/v1/sandboxes/${encodeURIComponent(sandboxId)}/ports${suffix}${query}`;
}

function processPath(
  sandboxId: string,
  reservationKey: string,
  processId: string,
  suffix: string,
  options: { cursor?: number; shared?: boolean },
): string {
  const query = new URLSearchParams({ reservationKey: reservationKey });
  if (options.cursor !== undefined) query.set("cursor", String(options.cursor));
  if (options.shared) query.set("shared", "true");

  return `/v1/sandboxes/${encodeURIComponent(sandboxId)}/processes/${encodeURIComponent(processId)}${suffix}?${query.toString()}`;
}

function sandboxFilePath(
  sandboxId: string,
  reservationKey: string,
  path: string,
): string {
  const query = new URLSearchParams({
    reservationKey: reservationKey,
    path: path,
  });

  return `/v1/sandboxes/${encodeURIComponent(sandboxId)}/files?${query.toString()}`;
}
