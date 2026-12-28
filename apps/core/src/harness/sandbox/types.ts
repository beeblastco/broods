import type { SandboxImage } from "@broods/convex/model/sandboxRules";
import type {
  SandboxNetworkMode,
  SandboxProvider,
  SandboxRuntimeName as SandboxRuntime,
} from "../../shared/domain/sandbox-config.ts";
import type { WorkspaceStorageConfig } from "../../shared/domain/workspace-config.ts";
import type {
  SandboxControlPlane,
  SandboxRunMetadata,
  SandboxSize,
} from "../../shared/sandbox-sizes.ts";
import type { WorkspaceNotice } from "./file-system-session.ts";

export type {
  SandboxNetworkMode,
  SandboxProvider,
  SandboxRuntimeName as SandboxRuntime,
} from "../../shared/domain/sandbox-config.ts";

export interface SandboxNetworkConfig {
  mode: SandboxNetworkMode;
  allowDomains?: string[];
  allowCidrs?: string[];
}

export interface SandboxExecutorConfig {
  provider: SandboxProvider;
  // Takes an ephemeral run `provider` refuses for capacity; never valid beside `persistent`.
  fallbackProvider?: SandboxProvider;
  size?: SandboxSize;
  image?: SandboxImage;
  snapshot?: string;
  runtimes?: SandboxRuntime[];
  network?: SandboxNetworkConfig;
  timeout?: number;
  outputLimitBytes?: number;
  persistent?: boolean;
  lifecycle?: SandboxLifecycle;
  onCreate?: string[];
  onResume?: string[];
  envVars?: Record<string, string | undefined>;
  options?: Record<string, unknown>;
  storage?: WorkspaceStorageConfig;
  controlPlane?: SandboxControlPlane;
}

export interface SandboxLifecycle {
  idleTimeoutSeconds?: number;
  maxLifetimeSeconds?: number;
}

export interface SandboxRunRequest {
  code: string;
  namespace?: string;
  reservationKey?: string;
  workspaceRoot?: string;
  timeoutSeconds: number;
  outputLimitBytes: number;
  // Blocking execs only: a background job outlives the run and its token.
  principal?: SandboxRunPrincipal;
  metadata?: SandboxRunMetadata;
  callback?: SandboxJobCallback;
}

export interface SandboxBackgroundRequest extends SandboxRunRequest {
  // Caller-chosen, so the tracking row exists before the background job can finish.
  jobId: string;
}

export interface SandboxRunPrincipal {
  accountId: string;
  agentId: string;
  runToken: string;
  baseUrl?: string;
}

export interface SandboxEnvLayers {
  requestEnv?: Record<string, string>;
  principal?: SandboxRunPrincipal;
}

export interface SandboxJobCallback {
  url: string;
  token: string;
}

export interface SandboxRunResult {
  ok: boolean;
  runtime: SandboxRuntime;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut?: boolean;
  truncated?: boolean;
  provider: SandboxProvider;
  cpuUsec?: number;
  /** Writes lost before this command: put `tellNotice` before what a reader gets. */
  notice?: WorkspaceNotice;
}

// The hosted-MCP Lambda; metering it as "lambda" would bill it to the agent's sandbox.
export type ToolComputeProvider = "mcp-sandbox";

export interface SandboxCpuSample {
  type: SandboxProvider | ToolComputeProvider;
  role: "agent" | "tool";
  toolName?: string;
  toolCallId?: string;
  cpuUsec: number;
}

export type SandboxJobState = "running" | "completed" | "failed" | "unknown";

export interface SandboxJobHandle {
  jobId: string;
  externalId: string;
  /** Where this machine keeps workspaces and jobs; the config's root may change later. */
  mountRoot?: string;
  notice?: WorkspaceNotice;
}

export interface SandboxJobStatus {
  jobId: string;
  state: SandboxJobState;
  exitCode?: number | null;
}

export interface SandboxJobLogs {
  jobId: string;
  logs: string;
  truncated?: boolean;
}

export interface SandboxJobRequest {
  jobId: string;
  namespace?: string;
  reservationKey?: string;
  workspaceRoot?: string;
  outputLimitBytes?: number;
}

export interface SandboxJobReadRequest {
  jobId: string;
  reservationKey: string;
  // The machine the job was launched on; a replacement never holds its files.
  externalId: string;
  // As the launch answered it.
  mountRoot?: string;
  // Negative reads that many bytes from the end.
  offset: number;
  maxBytes: number;
  // Asks the provider whether the machine is up and runs nothing on it, so it can still go idle.
  machineOnly?: boolean;
}

export interface SandboxJobRead {
  // `suspended`: the machine is paused, so nothing was read.
  state: SandboxJobState | "suspended";
  exitCode?: number | null;
  chunk: Buffer;
  // What a running job has used and printed so far. Absent when the machine cannot tell.
  usage?: SandboxJobUsage;
}

export interface SandboxJobUsage {
  cpuSeconds: number;
  outputBytes: number;
}

export interface SandboxReservationRef {
  namespace?: string;
  reservationKey?: string;
}

// Provider ids are never reused, so `externalId` fences every write to the reservation row.
export interface ReservedSandbox {
  provider: SandboxProvider;
  reservationKey: string;
  externalId: string;
  ttlSeconds?: number;
  /** The folder its workspace is mounted under. Unset when it holds none: a key never says. */
  mountRoot?: string;
  /** The `sub` of its mount tokens when that is not `externalId`: a MicroVM's. */
  mountSub?: string;
  /** When a release first kept it for its unsaved writes, in Unix ms. */
  unsavedSince?: number;
}

/** What a reservation row says about its machine's mounts. */
export type ReservedMounts = Pick<
  ReservedSandbox,
  "mountRoot" | "mountSub" | "unsavedSince"
>;

export interface SandboxReservationRecord {
  externalId: string;
  mountRoot?: string;
  mountSub?: string;
  claimedAt: number;
  /** Unix seconds, the sweeper's clock. */
  expiresAt: number;
}

export interface SandboxReleaseTarget {
  externalId: string | null;
  mountRoot?: string;
  mountSub?: string;
  instance: { ownCredentials: boolean; sandboxConfigId?: string } | null;
}

/** The mounts are set when the reservation row that kept them is already gone. */
export interface SandboxReleaseRequest
  extends SandboxReservationRef, ReservedMounts {
  expectedExternalId?: string;
  /** Nothing is saved first: the workspace's files go too, or it has no live mount. */
  discard?: boolean;
  /** Who an audit event is for when the config names no account. */
  accountId?: string;
}

export type SandboxSnapshotBuildState = "building" | "active" | "build_failed";

export interface SandboxSnapshotResult {
  snapshotId: string;
  externalImageId?: string;
  status?: SandboxSnapshotBuildState;
}

export interface SandboxInstanceInfo {
  externalId: string;
  state: "running" | "suspended" | "terminating" | "error" | "unknown";
  errorMessage?: string;
}

export interface SandboxGuestPost {
  path: string;
  body: unknown;
  timeoutMs: number;
  abortSignal?: AbortSignal;
  /** Ends only the sending; the answer to a call the guest took still comes. */
  sendSignal?: AbortSignal;
}

export type SandboxReservedTarget = Pick<
  SandboxRunRequest,
  "namespace" | "reservationKey" | "workspaceRoot"
>;

export interface SandboxReservedPost
  extends SandboxGuestPost, SandboxReservedTarget {}

export interface SandboxExecutor {
  run(request: SandboxRunRequest): Promise<SandboxRunResult>;
  runBackground?(request: SandboxBackgroundRequest): Promise<SandboxJobHandle>;
  postReserved?(request: SandboxReservedPost): Promise<unknown>;
  jobStatus?(request: SandboxJobRequest): Promise<SandboxJobStatus>;
  jobLogs?(request: SandboxJobRequest): Promise<SandboxJobLogs>;
  // One exec per call, never a resume. Throws a gone error once the machine no longer exists.
  readJob?(request: SandboxJobReadRequest): Promise<SandboxJobRead>;
  stopJob?(request: SandboxJobRequest): Promise<SandboxJobStatus>;
  // A job's callback arrived: a provider that holds its sandbox up for running jobs lets go.
  jobFinished?(request: SandboxJobRequest): Promise<void>;
  // Idempotent. With `expectedExternalId` the row drops only while it still names that
  // machine, so a key re-claimed meanwhile keeps its replacement.
  release?(request: SandboxReleaseRequest): Promise<void>;
  suspend?(request: SandboxReservationRef): Promise<void>;
  resume?(request: SandboxReservationRef): Promise<void>;
  snapshot?(request: SandboxReservationRef): Promise<SandboxSnapshotResult>;
  snapshotStatus?(externalImageId: string): Promise<SandboxSnapshotBuildState>;
  getInstanceInfo?(
    request: SandboxReservationRef,
  ): Promise<SandboxInstanceInfo | null>;
}
