import type {
  SandboxImage,
  SandboxLifecycleConfig as SandboxLifecycle,
  SandboxNetworkConfig,
  SandboxService,
} from "@broods/convex/model/sandboxRules";
import type {
  SandboxProvider,
  SandboxRuntimeName as SandboxRuntime,
  SandboxWorkspaceMount,
} from "../../shared/domain/sandbox-config.ts";
import type { WorkspaceStorageConfig } from "../../shared/domain/workspace-config.ts";
import type {
  SandboxControlPlane,
  SandboxRunMetadata,
  SandboxSize,
} from "../../shared/sandbox-sizes.ts";

export type {
  SandboxNetworkMode,
  SandboxProvider,
  SandboxRuntimeName as SandboxRuntime,
  SandboxWorkspaceMount,
} from "../../shared/domain/sandbox-config.ts";

export type { SandboxLifecycle, SandboxNetworkConfig };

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
  services?: SandboxService[];
  envVars?: Record<string, string | undefined>;
  options?: Record<string, unknown>;
  storage?: WorkspaceStorageConfig;
  mount?: SandboxWorkspaceMount;
  controlPlane?: SandboxControlPlane;
}

export interface SandboxRunRequest {
  code: string;
  namespace?: string;
  reservationKey?: string;
  workspaceRoot?: string;
  // The attach's own mount; only with `namespace`.
  mount?: SandboxWorkspaceMount;
  // Workspaces the command mounts itself, each on its own token: the sandbox reaches Byeol.
  mounts?: SandboxRunMount[];
  timeoutSeconds: number;
  outputLimitBytes: number;
  // Blocking execs only: a background job outlives the run and its token.
  principal?: SandboxRunPrincipal;
  // This exec's own variables, such as a short-lived credential no other command may see.
  env?: Record<string, string>;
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
}

export interface SandboxReleaseTarget {
  externalId: string | null;
  instance: { ownCredentials: boolean; sandboxConfigId?: string } | null;
}

export interface SandboxReleaseRequest extends SandboxReservationRef {
  expectedExternalId?: string;
}

export type SandboxSnapshotBuildState = "building" | "active" | "build_failed";

export interface SandboxSnapshotResult {
  snapshotId: string;
  externalImageId?: string;
  status?: SandboxSnapshotBuildState;
}

export interface SandboxRunMount {
  namespace: string;
  write: boolean;
}

export interface SandboxForkRequest extends SandboxReservationRef {
  // The fork's own reservation key on the same sandbox config.
  forkKey: string;
}

export interface SandboxFileRef extends SandboxReservationRef {
  path: string;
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
  stopJob?(request: SandboxJobRequest): Promise<SandboxJobStatus>;
  // A job's callback arrived: a provider that holds its sandbox up for running jobs lets go.
  jobFinished?(request: SandboxJobRequest): Promise<void>;
  // Idempotent. With `expectedExternalId` the row drops only while it still names that
  // machine, so a key re-claimed meanwhile keeps its replacement.
  release?(request: SandboxReleaseRequest): Promise<void>;
  suspend?(request: SandboxReservationRef): Promise<void>;
  resume?(request: SandboxReservationRef): Promise<void>;
  // Stop drops memory and processes and keeps the root disk; start boots again from that disk.
  stop?(request: SandboxReservationRef): Promise<void>;
  start?(request: SandboxReservationRef): Promise<void>;
  fork?(request: SandboxForkRequest): Promise<ReservedSandbox>;
  // Restarts the provider's idle countdown from now.
  keepAlive?(request: SandboxReservationRef): Promise<void>;
  // Puts the config's current network policy on the running instance, for new connections.
  applyNetwork?(request: SandboxReservationRef): Promise<void>;
  // A native file call; without one, file transfer runs through `run`.
  writeFile?(request: SandboxFileRef, bytes: Uint8Array): Promise<void>;
  readFile?(request: SandboxFileRef): Promise<Uint8Array | null>;
  snapshot?(request: SandboxReservationRef): Promise<SandboxSnapshotResult>;
  snapshotStatus?(externalImageId: string): Promise<SandboxSnapshotBuildState>;
  getInstanceInfo?(
    request: SandboxReservationRef,
  ): Promise<SandboxInstanceInfo | null>;
}
