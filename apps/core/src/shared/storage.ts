import type { JSONValue } from "ai";
import type { AccountHookRecord } from "./domain/account-hooks.ts";
import type { McpRecord } from "./domain/mcp.ts";
import type { RolePrincipal } from "@broods/convex/model/apiAuthorization";
import type { ConnectionType } from "@broods/convex/model/connections";
import type { EncryptedBlob } from "@broods/convex/model/envelope";
import type { UsageQuantities } from "@broods/convex/model/pricing";
import type { WorkspaceBucketKeys } from "@broods/convex/model/workspaceRules";
import type { BudgetStatus } from "@broods/convex/model/usageMeter";
import type { AccountRecord, CreateAccountInput } from "./domain/accounts.ts";
import type { PolicyRecord } from "./domain/policy.ts";
import type { PrincipalLink } from "./domain/principal.ts";
import type { AgentRecord } from "./domain/agents.ts";
import type { ChannelRecord } from "./domain/channel-record.ts";
import type {
  CreateCronInput,
  CronRecord,
  CronRunRecord,
  UpdateCronInput,
} from "./domain/cron.ts";
import type { SandboxConfigRecord } from "./domain/sandbox-config.ts";
import type { SandboxSpecs } from "./sandbox-sizes.ts";
import type { WorkspaceConfigRecord } from "./domain/workspace-config.ts";

export interface AgentDeploymentScope {
  accountId: string;
  endpointId: string;
  projectSlug: string;
  stageSlug: string;
}

/** A deployment scope with the Convex ids a role's pin compares against. */
export interface AgentStageScope extends AgentDeploymentScope {
  projectId: string;
  stageId: string;
}

export interface TaskUsageInput {
  accountId: string;
  endpointId?: string;
  agentId: string;
  principalChain?: PrincipalLink[];
  conversationKey: string;
  /** `${eventId}#${traceId}`: one row per model pass. */
  taskId: string;
  waiting?: boolean;
  modelProvider: string;
  modelId: string;
  finishedAt: number;
  durationMs: number;
  status: "completed" | "failed";
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  runtimeKind: string;
  runtimeWallMs: number;
  runtimeMemoryMb: number;
  sandboxUsage: SandboxUsageEntry[];
  stepCount: number;
  toolCallCount: number;
  inputPreview?: string;
}

export interface MachineConnectionRef {
  accountId: string;
  /** New on every connect, so a replaced connection's late writes miss. */
  connectionId: string;
  sandboxConfigId: string;
}

/** One daemon: `instance` stays the same over its reconnects, an old CLI sends none. */
export interface MachineDaemonRef extends MachineConnectionRef {
  instance?: string;
}

export interface MachineConnectionRecord extends MachineDaemonRef {
  computer: boolean;
  hostname?: string;
  mcp: string[];
  platform?: string;
  specs?: SandboxSpecs;
}

export interface SandboxUsageEntry {
  type: string;
  role: "agent" | "tool";
  toolName?: string;
  cpuUsec: number;
}

export interface AccountLoginRecord {
  account: AccountRecord;
  admin: boolean;
  authId: string;
  readOnly: boolean;
}

interface AccountStore {
  getById(accountId: string): Promise<AccountRecord | null>;
  getBySecretHash(secretHash: string): Promise<AccountRecord | null>;
  /** Whose `bcli_` login this is; `readOnly` once the agent it is lent to has read logs. */
  getByLogin(tokenHash: string): Promise<AccountLoginRecord | null>;
  /** The account a WorkOS user's `broods login` lands on, below admin their role, or why none. */
  getForUser(
    authId: string,
    org?: string,
  ): Promise<
    { account: AccountRecord; role?: RolePrincipal } | { refused: string }
  >;
  create(
    input: CreateAccountInput,
  ): Promise<{ account: AccountRecord; secret: string }>;
  disable(accountId: string): Promise<AccountRecord | null>;
  remove(accountId: string): Promise<boolean>;
}

export interface AgentScope {
  project: string;
  stage: string;
}

interface AgentStore {
  getById(accountId: string, agentId: string): Promise<AgentRecord | null>;
  listForAccount(accountId: string): Promise<AgentRecord[]>;
  listForProduction(accountId: string): Promise<AgentRecord[]>;
  listForEndpoint(
    accountId: string,
    endpointId: string,
  ): Promise<AgentRecord[]>;
  listForStage(
    accountId: string,
    projectId: string,
    stageId: string,
  ): Promise<AgentRecord[]>;
  /** One account's agents: project and stage names by id, for those in exactly one stage. */
  scopes(agents: AgentRecord[]): Promise<Map<string, AgentScope>>;
  removeAllForAccount(accountId: string): Promise<number>;
}

interface ChannelRecordStore {
  getByExternalId(
    accountId: string,
    platform: string,
    externalId: string,
  ): Promise<ChannelRecord | null>;
  getById(
    accountId: string,
    channelRecordId: string,
  ): Promise<ChannelRecord | null>;
  removeAllForAccount(accountId: string): Promise<number>;
}

interface AgentDeploymentStore {
  getByApiKeyHash(apiKeyHash: string): Promise<
    | (AgentDeploymentScope & {
        account: AccountRecord;
        userTokenSecret?: EncryptedBlob;
      })
    | null
  >;
  touchLastUsed(apiKeyHash: string, usedAt: number): Promise<void>;
  getByAgentId?(
    accountId: string,
    agentId: string,
  ): Promise<AgentStageScope | null>;
}

/** One memory file a dream changed, before and after; an absent text means no file. */
export interface DreamFile {
  workspaceId: string;
  namespace: string;
  file: string;
  before?: string;
  after?: string;
  beforeLine?: string;
  /** The disk the folder had, so undo leaves one alone that was made in its place. */
  diskIdentity?: string;
}

export interface DreamOutcome {
  dreamId: string;
  status: "completed" | "failed";
  chatsRead: number;
  subject?: string;
  traceId?: string;
  changes: {
    kind: "learned" | "fixed" | "merged" | "removed";
    title: string;
    note: string;
  }[];
  modelProvider?: string;
  modelId?: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  error?: string;
}

interface DreamStore {
  // Null: no chat is new, or a dream of this agent is still running.
  begin(
    accountId: string,
    agentId: string,
  ): Promise<{
    dreamId: string;
    since: number;
    conversationKeys: string[];
  } | null>;
  finish(outcome: DreamOutcome): Promise<void>;
  // The copies undo needs, stored before the files are written.
  saveFiles(dreamId: string, files: DreamFile[]): Promise<void>;
}

interface CronStore {
  create(accountId: string, input: CreateCronInput): Promise<CronRecord>;
  getById(accountId: string, cronId: string): Promise<CronRecord | null>;
  list(accountId: string, agentId?: string): Promise<CronRecord[]>;
  remove(accountId: string, cronId: string): Promise<boolean>;
  // Null: the job is gone, possibly deleted while the patch was in flight.
  update(
    accountId: string,
    cronId: string,
    patch: UpdateCronInput,
  ): Promise<CronRecord | null>;
  // A fire that failed before its run row. `firedAt` keeps an older fire from showing over a newer.
  markFailed(
    accountId: string,
    cronId: string,
    error: string,
    firedAt: Date,
  ): Promise<void>;
  createRun(
    input: Omit<CronRunRecord, "runId" | "status" | "startedAt">,
    firedAt: Date,
  ): Promise<CronRunRecord>;
  completeRun(
    accountId: string,
    cronId: string,
    runId: string,
    result: JSONValue,
  ): Promise<void>;
  failRun(
    accountId: string,
    cronId: string,
    runId: string,
    error: string,
  ): Promise<void>;
}

interface MachineConnectionStore {
  connected(connection: MachineConnectionRecord): Promise<void>;
  disconnected(ref: MachineConnectionRef): Promise<void>;
  /** Revokes the mount tokens of a daemon that was refused. */
  endMounts(daemon: MachineDaemonRef): Promise<void>;
  /** Records a workspace the daemon is about to mount; answers the `sub` its token must name. */
  openMount(daemon: MachineDaemonRef, namespace: string): Promise<string>;
  seen(ref: MachineConnectionRef): Promise<void>;
}

interface SandboxConfigStore {
  getById(
    accountId: string,
    sandboxId: string,
  ): Promise<SandboxConfigRecord | null>;
  list(accountId: string): Promise<SandboxConfigRecord[]>;
  removeAllForAccount(accountId: string): Promise<number>;
}

interface WorkspaceConfigStore {
  getById(
    accountId: string,
    workspaceId: string,
  ): Promise<WorkspaceConfigRecord | null>;
  /** The live ones, or with `deleted` those in the trash. */
  list(accountId: string, deleted?: boolean): Promise<WorkspaceConfigRecord[]>;
  storageExternalId(accountId: string): Promise<string>;
  /** An own bucket's keys for `prefix`: R2's minted, the other kinds as the account stored them. */
  mintBucketCredentials(
    accountId: string,
    workspaceId: string,
    prefix: string,
  ): Promise<WorkspaceBucketKeys>;
  removeAllForAccount(accountId: string): Promise<number>;
}

interface AccountHookStore {
  getById(accountId: string, hookId: string): Promise<AccountHookRecord | null>;
  removeAllForAccount(accountId: string): Promise<number>;
}

interface McpStore {
  loadExplorerToken(
    accountId: string,
    serverId: string,
    url: string,
    authorization: string,
  ): Promise<string | null>;
  getById(accountId: string, serverId: string): Promise<McpRecord | null>;
  removeAllForAccount(accountId: string): Promise<number>;
  loadConnection(
    accountId: string,
    serverId: string,
  ): Promise<StoredMcpConnection | null>;
  /** False when the server was repointed or removed since the sign-in began. */
  setConnection(
    connection: Omit<StoredMcpConnection, "updatedAt"> & {
      accountId: string;
      serverId: string;
      url: string;
    },
  ): Promise<boolean>;
  /** False when `updatedAt` moved since `loaded` was read: a new sign-in wins. */
  saveRefreshedConnection(
    accountId: string,
    serverId: string,
    loaded: StoredMcpConnection,
    refreshed: Pick<
      StoredMcpConnection,
      "accessToken" | "refreshToken" | "expiresAt"
    >,
  ): Promise<boolean>;
  disconnect(accountId: string, serverId: string): Promise<boolean>;
}

interface AgentPolicyStore {
  getById(accountId: string, policyId: string): Promise<PolicyRecord | null>;
}

export interface StoredConnection {
  type: ConnectionType;
  clientId: string;
  scopes: string[];
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  updatedAt: number;
}

interface ConnectionStore {
  load(
    accountId: string,
    type: ConnectionType,
  ): Promise<StoredConnection | null>;
  /** False when `updatedAt` moved since `loaded` was read: a new sign-in wins. */
  saveRefreshed(
    accountId: string,
    type: ConnectionType,
    loaded: StoredConnection,
    refreshed: Pick<
      StoredConnection,
      "accessToken" | "refreshToken" | "expiresAt"
    >,
  ): Promise<boolean>;
}

export interface StoredMcpConnection {
  clientId: string;
  tokenUrl: string;
  resource: string;
  accessToken: string;
  refreshToken: string;
  clientSecret?: string;
  expiresAt: number;
  updatedAt: number;
}

interface RoleSessionStore {
  resolveByTokenHash(tokenHash: string): Promise<RolePrincipal | null>;
}

interface AccountApiKeyStore {
  resolveByKeyHash(keyHash: string): Promise<{
    keyId: string;
    account: AccountRecord;
    principal: RolePrincipal;
    stampDue: boolean;
  } | null>;
  touchLastUsed(keyId: string, usedAt: number): Promise<void>;
}

interface MachineKeyStore {
  /** True when a computer is registered on this sandbox record. */
  registered(sandboxConfigId: string): Promise<boolean>;
  resolveByKeyHash(keyHash: string): Promise<{
    accountId: string;
    sandboxConfigId: string;
    publicKey: string;
    allowedAgents: string[];
  } | null>;
}

export interface UsageTrace {
  traceId: string;
  endpointId: string;
}

export interface UsageSource {
  contributions?: Array<{ traces: UsageTrace[]; usage: MeterUsage }>;
  projectId?: string;
  agentId?: string;
  workspaceId?: string;
  mcpServerId?: string;
  sandboxConfigId?: string;
}

export type MeterUsage = Pick<
  Partial<UsageQuantities>,
  | "hostedMcpGbSeconds"
  | "hostedMcpRequests"
  | "workerMs"
  | "workerRequests"
  | "egressGb"
  | "ingressGb"
>;

export interface SourcedUsage {
  usage: MeterUsage;
  source?: UsageSource;
}

interface BudgetStore {
  get(accountId: string): Promise<BudgetStatus | null>;
  /** Never throws: a failed write is retried, then logged. `others` ride the same write. */
  record(
    accountId: string,
    usage: MeterUsage,
    source?: UsageSource,
    others?: SourcedUsage[],
  ): Promise<void>;
  claimWarning(accountId: string): Promise<boolean>;
}

interface TaskUsageStore {
  record(input: TaskUsageInput): Promise<void>;
}

// run.completed rides the usage write instead, so the per-turn path gains no Convex call.
export type AuditLedgerInput = {
  accountId: string;
  traceId?: string;
  summary: string;
  /** Ids, names and counts only: never tool input or secrets. */
  details?: Record<string, JSONValue | undefined>;
} & (
  | {
      action: "tool.denied";
      agentId?: string;
      chain?: PrincipalLink[];
      resource: { kind: "tool"; name: string };
    }
  | {
      action: "machine.connected" | "machine.replaced";
      resource: { kind: "sandbox"; id: string; name: string };
    }
);

export interface TraceRevealInput {
  accountId: string;
  projectId?: string;
  stageId?: string;
  traceId: string;
  spanId: string;
  fields: string[];
  // The fields that opened; written only on an allowed reveal.
  opened: string[];
  actor: {
    kind:
      | "dashboardUser"
      | "cli"
      | "role"
      | "deployKey"
      | "apiAccountSecret"
      | "agent";
    id?: string;
  };
  // Set for a signed-in person: their current permission decides, not the ticket's age.
  viewerAuthId?: string;
}

interface AuditLedgerStore {
  append(input: AuditLedgerInput): Promise<void>;
  // Writes the reveal's audit row and answers whether it is allowed; throws when it could not.
  recordTraceReveal(input: TraceRevealInput): Promise<boolean>;
}

interface DirectLookupStore {
  accountAndAgent(
    secretHash: string,
    agentId: string,
  ): Promise<{
    account: AccountRecord;
    agent: AgentRecord | null;
    agentDeployment: AgentStageScope | null;
  } | null>;
  deploymentAndAgent(
    apiKeyHash: string,
    agentId: string,
  ): Promise<
    | (AgentDeploymentScope & {
        account: AccountRecord;
        userTokenSecret?: EncryptedBlob;
        agent: AgentRecord | null;
        agentDeployment: AgentStageScope | null;
      })
    | null
  >;
}

export interface Storage {
  auditLedger: AuditLedgerStore;
  accounts: AccountStore;
  accountApiKeys: AccountApiKeyStore;
  agents: AgentStore;
  budgets: BudgetStore;
  agentDeployments: AgentDeploymentStore;
  directLookups?: DirectLookupStore;
  channelRecords: ChannelRecordStore;
  crons: CronStore;
  dreams: DreamStore;
  sandboxConfigs: SandboxConfigStore;
  workspaceConfigs: WorkspaceConfigStore;
  accountHooks: AccountHookStore;
  machineConnections: MachineConnectionStore;
  machineKeys: MachineKeyStore;
  mcp: McpStore;
  agentPolicies: AgentPolicyStore;
  connections: ConnectionStore;
  roleSessions: RoleSessionStore;
  taskUsage: TaskUsageStore;
}

let cached: Storage | null = null;

export function getStorage(): Storage {
  if (cached) return cached;
  const { convexStorage } = require("./convex/storage.ts");
  cached = convexStorage as Storage;

  return cached;
}

export function resetStorageForTests(): void {
  cached = null;
}

export function setStorageForTests(store: Storage | null): void {
  cached = store;
}
