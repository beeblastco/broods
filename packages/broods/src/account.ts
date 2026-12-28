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
import type { Cron, CronRun, Dream, Skill } from "./types.ts";
import { MCP_PROTOCOL_VERSION } from "../../../apps/core/src/shared/mcp-protocol.ts";
import type {
  Connection,
  ConnectionCode,
  ConnectionStart,
  ConnectionStartResult,
  ConnectionType,
} from "../../convex/model/connections.ts";

export { BroodsApiError };

// Copy of `DEFAULT_CORE_BASE_URL`: importing client.ts would pull in Node-only code.
const DEFAULT_ACCOUNT_BASE_URL = "https://gateway.broods.app";
const ACCOUNT_ENV_VAR_NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const LOGIN_TOKEN_PREFIX = "bcli_";

/** Objects merge key by key, `null` deletes a key, arrays and scalars replace. */
export type ConfigPatch<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: ConfigPatch<T[K]> | null }
    : T;

export interface BroodsAccountClientOptions {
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
}

export interface WorkspaceDownloadLink {
  url: string;
  path: string;
  expiresInSeconds: number;
}

export interface WorkspaceFileEntry {
  path: string;
  name: string;
  isFolder: boolean;
  sizeBytes?: number;
  updatedAt?: string;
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

/**
 * `externalId` is per account and sent on every AssumeRole; it is never set in config.
 * `principalArn` and `trustPolicy` are absent on a deployment with no AWS.
 */
export interface StorageTrust {
  externalId: string;
  principalArn?: string;
  trustPolicy?: string;
}

export interface DeleteAccountResult {
  deleted: boolean;
  cleanup?: Record<string, number>;
}

export interface SandboxLifecycleResult {
  status: string;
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
 * flat plan. Past a cap, Hobby stops runs and is never billed; Pro keeps running and pays for
 * the extra while `extraUsage.state` is `on`. Model tokens are billed by the provider and
 * estimated here at public rates; models with no public rate are left out.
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
  /**
   * Use past the caps. `on` keeps running, and is billed where a limit's `extraRateEur` is
   * set; `paused` stops at the caps until a failed payment for extra usage is paid; `off`
   * stops at the caps. This and a limit's two `extra` fields are absent on an older backend.
   */
  extraUsage?: {
    state: "off" | "on" | "paused";
    /** This month's extra usage, with what `billedEur` already invoiced. */
    soFarEur: number;
    billedEur: number;
  };
  /** The plan's caps, shared by the stage's organization; storage has no forecast. */
  limits: Array<{
    resource: "sandboxHours" | "hostedMcpHours" | "storageGb" | "egressGb";
    used: number | null;
    cap: number | null;
    forecast: number | null;
    /** The UTC day the cap is reached at this pace, when that is within the month. */
    runsOut: string | null;
    /** This month's extra usage of the resource so far. */
    extraEur?: number;
    /** Price of one hour or GB past the cap; null while extra usage is not charged. */
    extraRateEur?: number | null;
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
      allSandboxes?: boolean;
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
        ...(options.allSandboxes ? { allSandboxes: true } : {}),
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
      allSandboxes?: boolean;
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
        ...(options.allSandboxes ? { allSandboxes: true } : {}),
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
      withoutSealedFields,
    } = await observabilityClient();
    const spans = await fetchObservabilityTrace(
      await this.openObservabilitySession(scope.project, scope.stage),
      traceId,
    );
    if (!options.reveal) return traceSteps(spans.map(withoutSealedFields));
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

  /**
   * Runs one agent of the stage and waits up to 50 seconds for its answer. A run that takes
   * longer, or asks something, answers with the run id `continueRun` takes.
   */
  async askAgent(
    scope: StageScope,
    input: { agent: string; prompt: string; conversationId?: string },
  ): Promise<string> {
    const token = await this.runToken(scope);
    // A ticket reaches one stage; a key reaches more, so find a name in this stage first.
    const agent =
      token === this.bearerToken
        ? await this.stageAgentId(scope, token, input.agent)
        : input.agent;

    return await this.callRunTool(token, "ask_agent", {
      ...input,
      agent: agent,
    });
  }

  /** Waits up to 50 seconds more for a run; `answers` maps the question ids it asked to answers. */
  async continueRun(
    scope: StageScope,
    runId: string,
    answers?: Record<string, string>,
  ): Promise<string> {
    return await this.callRunTool(await this.runToken(scope), "continue_run", {
      runId: runId,
      ...(answers ? { answers: answers } : {}),
    });
  }

  /**
   * Asks a run to stop at its next model step, and says where it stands: `working` until that
   * step, then `cancelled`. A run that finished, waits on input or is queued stays as it is.
   */
  async stopRun(
    scope: StageScope,
    runId: string,
  ): Promise<{ runId: string; status: string }> {
    const token = await this.runToken(scope);
    await this.callHostedMcp(token, "tasks/cancel", { taskId: runId });
    const run = await this.callHostedMcp<{ status: string }>(
      token,
      "tasks/get",
      { taskId: runId },
    );

    return { runId: runId, status: run.status };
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

  /** An agent's last 30 dreams, newest first. */
  async listDreams(agentId: string): Promise<Dream[]> {
    const path = `/v1/agents/${encodeURIComponent(agentId)}/dreams`;
    const result = await this.request<{ dreams: Dream[] }>("GET", path);
    if (!result)
      throw new BroodsAccountApiError("GET", path, 404, "Agent not found");

    return result.dreams;
  }

  /** Dream now instead of tonight. False when no chat is new or a dream is already running. */
  async startDream(agentId: string): Promise<boolean> {
    const path = `/v1/agents/${encodeURIComponent(agentId)}/dreams`;
    const result = await this.request<{ started: boolean }>("POST", path, {});
    if (!result)
      throw new BroodsAccountApiError("POST", path, 404, "Agent not found");

    return result.started;
  }

  /** Put the memory back as it was before a dream. Files changed since then stay as they are. */
  async undoDream(agentId: string, dreamId: string): Promise<void> {
    const path = `/v1/agents/${encodeURIComponent(agentId)}/dreams/${encodeURIComponent(dreamId)}/undo`;
    const result = await this.request<{ undone: boolean }>("POST", path, {});
    if (!result)
      throw new BroodsAccountApiError("POST", path, 404, "Dream not found");
  }

  async listWorkspaces(): Promise<AccountWorkspace[]> {
    const result = await this.request<{ workspaces: AccountWorkspace[] }>(
      "GET",
      "/v1/workspaces",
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

  async deleteWorkspace(workspaceId: string): Promise<boolean> {
    const result = await this.request<{ deleted: boolean }>(
      "DELETE",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}`,
    );

    return result?.deleted ?? false;
  }

  async listWorkspaceFiles(workspaceId: string): Promise<WorkspaceFileEntry[]> {
    const result = await this.request<{ files: WorkspaceFileEntry[] }>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/files`,
    );

    return result?.files ?? [];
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
   * A link to one file that anyone holding it can download until it expires
   * (default a day, at most 30). Null when the workspace or file does not exist.
   */
  async createWorkspaceDownloadLink(
    workspaceId: string,
    path: string,
    options: { expiresInSeconds?: number } = {},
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
        "Workspace or path not found",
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

  async listSandboxes(): Promise<AccountSandbox[]> {
    const result = await this.request<{ sandboxes: AccountSandbox[] }>(
      "GET",
      "/v1/sandboxes",
    );

    return result?.sandboxes ?? [];
  }

  async createSandbox(input: {
    name: string;
    description?: string;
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

  /** Roles need the account key or an owner or admin's login, never a role session. */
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

  // One request to core's `/mcp`, which holds the run rules this client would otherwise repeat.
  private async callHostedMcp<T>(
    token: string,
    method: string,
    params: { taskId: string } | { name: string; arguments: object },
  ): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
        "Mcp-Method": method,
        "Mcp-Name": "taskId" in params ? params.taskId : params.name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientInfo": {
              name: "broods",
              version: "1",
            },
            // `tasks/*` needs the tasks extension, which would turn a tool's answer into a task.
            "io.modelcontextprotocol/clientCapabilities":
              "taskId" in params
                ? { extensions: { "io.modelcontextprotocol/tasks": {} } }
                : {},
          },
        },
      }),
    });
    const body = await response.text();
    if (!response.ok)
      throw new BroodsAccountApiError("POST", "/mcp", response.status, body);
    const answer = JSON.parse(body) as {
      result: T;
      error?: { message: string };
    };
    if (answer.error) throw new Error(answer.error.message);

    return answer.result;
  }

  private async callRunTool(
    token: string,
    name: string,
    args: object,
  ): Promise<string> {
    const result = await this.callHostedMcp<{
      content: Array<{ text: string }>;
      isError?: boolean;
    }>(token, "tools/call", { name: name, arguments: args });
    const text = result.content.map((part): string => part.text).join("\n");
    if (result.isError) throw new Error(text);

    return text;
  }

  // Core takes no login on its run routes, so a login first opens a ticket for the stage.
  private async runToken(scope: StageScope): Promise<string> {
    if (!this.bearerToken.startsWith(LOGIN_TOKEN_PREFIX))
      return this.bearerToken;
    const session = await this.request<{ token: string }>(
      "POST",
      "/v1/account/stage-session",
      { project: scope.project, stage: scope.stage },
    );
    if (!session)
      throw new Error(
        `Project ${scope.project} (stage ${scope.stage}) was not found, or has nothing deployed.`,
      );

    return session.token;
  }

  // An id is taken as it is; a name only from the asked stage, never from another one.
  private async stageAgentId(
    scope: StageScope,
    token: string,
    wanted: string,
  ): Promise<string> {
    const listed = await this.callRunTool(token, "list_agents", {});
    const agents = listed.startsWith("{")
      ? (
          JSON.parse(listed) as {
            agents: Array<{
              id: string;
              name: string;
              project?: string;
              stage?: string;
            }>;
          }
        ).agents
      : [];
    const same = (left: string, right: string | undefined): boolean =>
      left.toLowerCase() === right?.toLowerCase();
    const found =
      agents.find(({ id }): boolean => id === wanted) ??
      agents.find(
        ({ name, project, stage }): boolean =>
          same(wanted, name) &&
          same(scope.project, project) &&
          same(scope.stage, stage),
      );
    if (!found)
      throw new Error(
        `No agent ${wanted} that this credential may run in project ${scope.project} (stage ${scope.stage}).`,
      );

    return found.id;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T | null> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: method,
      headers: {
        Authorization: `Bearer ${this.bearerToken}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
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
}

// Lazy: the socket client reaches Node-only config, and this entry also loads on edge runtimes.
async function observabilityClient(): Promise<
  typeof import("./observability-client.ts")
> {
  return await import("./observability-client.ts");
}

function envVar(name: string): string | undefined {
  return typeof process !== "undefined" ? process?.env?.[name] : undefined;
}

function optionalQuery(params: Record<string, number | undefined>): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) query.set(name, String(value));
  }

  return query.size > 0 ? `?${query.toString()}` : "";
}

function stageScopeQuery(scope: StageScope): string {
  const query = new URLSearchParams({
    project: scope.project,
    stage: scope.stage,
  });

  return `?${query.toString()}`;
}
