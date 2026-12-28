import { ClientError } from "@broods/convex/model/clientError";
import {
  CreateMicrovmAuthTokenCommand,
  CreateMicrovmImageCommand,
  CreateMicrovmShellAuthTokenCommand,
  GetMicrovmCommand,
  type GetMicrovmCommandOutput,
  GetMicrovmImageCommand,
  GetMicrovmImageVersionCommand,
  LambdaMicrovms,
  type LambdaMicrovmsServiceException,
  type MicrovmState,
  ResumeMicrovmCommand,
  RunMicrovmCommand,
  type RunMicrovmRequest,
  SuspendMicrovmCommand,
  TerminateMicrovmCommand,
} from "@aws-sdk/client-lambda-microvms";
import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";
import { recordSandboxBurst } from "../../shared/convex/sandbox-instances.ts";
import type {
  SandboxExecRequest,
  SandboxExecResponse,
} from "../../shared/domain/sandbox-config.ts";
import { waitUntil } from "../../shared/in-flight.ts";
import type { SandboxRunMetadata } from "../../shared/sandbox-sizes.ts";
import { optionalEnv, requireEnv } from "../../shared/env.ts";
import { isTimeoutError, toErrorMessage } from "../../shared/errors.ts";
import { logWarn } from "../../shared/log.ts";
import { getObservabilityContext } from "../../shared/otel.ts";
import { stripTrailingSlashes } from "../../shared/paths.ts";
import {
  copyS3Object,
  deleteS3Object,
  getS3ObjectUrl,
  putS3ObjectUrl,
} from "../../shared/s3.ts";
import {
  DEFAULT_RELEASE_GRACE_SECONDS,
  MAX_CONCURRENT_BACKGROUND_JOBS,
  resolveSandboxLifecycle,
} from "../../shared/sandbox.ts";
import {
  claimSandboxInstance,
  deleteSandboxInstance,
  getSandboxExternalId,
  getSandboxReservationRecord,
  saveSandboxInstance,
} from "./instance-store.ts";
import {
  callbackEnv,
  launchScript,
  lifecycleScript,
  logsScript,
  parseJobRead,
  parseJobStatus,
  readScript,
  statusScript,
  stopScript,
} from "./jobs.ts";
import {
  fileSystemMountTarget,
  MOUNT_TOKEN_REWRITE_SECONDS,
  revokeSandboxTokens,
  type FileSystemMountTarget,
} from "./file-system-mount.ts";
import {
  closeSandbox,
  inSandbox,
  oweNotice,
  SESSION_WAIT_SECONDS,
  type SandboxSessions,
  type ShellResult,
  toldNotice,
  type WorkspaceNotice,
} from "./file-system-session.ts";
import { snapshotCapture } from "./microvm-snapshot.ts";
import { deleteSaved, releaseTarget } from "./release-drain.ts";
import { mountAttribution } from "./s3-mount.ts";
import type {
  SandboxBackgroundRequest,
  SandboxEnvLayers,
  SandboxExecutor,
  SandboxExecutorConfig,
  SandboxInstanceInfo,
  SandboxJobHandle,
  SandboxJobLogs,
  SandboxJobRead,
  SandboxJobReadRequest,
  SandboxJobRequest,
  SandboxJobStatus,
  SandboxGuestPost,
  ReservedMounts,
  SandboxReleaseRequest,
  SandboxReservationRecord,
  SandboxReservationRef,
  SandboxReservedPost,
  SandboxRunRequest,
  SandboxRunResult,
  SandboxSnapshotBuildState,
  SandboxSnapshotResult,
} from "./types.ts";
import {
  queueMirrorRemove,
  queueMirrorUpsert,
  queueMirrorWrite,
} from "./mirror-writes.ts";
import {
  assertNamesWorkspace,
  assertSnapshotBootable,
  configuredSandboxSpecs,
  configString,
  EXEC_GRACE_MS,
  execRunResult,
  isSandboxGoneError,
  mergeSandboxEnv,
  parseExecResponse,
  SandboxCapacityError,
  SandboxGoneError,
  keyNamespace,
  requestNamespace,
  sandboxReservationKey,
  shellQuote,
  truncateText,
} from "./utils.ts";

const MICROVM_PROXY_PORT = 8080;
const AUTH_TOKEN_TTL_MINUTES = 15;
const AUTH_TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const WARMUP_BUDGET_MS = 30_000;
const WARMUP_RETRY_MIN_DELAY_MS = 150;
const WARMUP_RETRY_MAX_DELAY_MS = 750;
const CACHED_WARMUP_BUDGET_MS = 1_200;
const CAPACITY_EXCEPTIONS: ReadonlySet<string> = new Set([
  "InsufficientCapacityException",
  "ServiceQuotaExceededException",
  "ThrottlingException",
  "TooManyRequestsException",
]);
// An endpoint outlives suspend, so caching it is safe; the TTL caps how long a reservation
// moved by another pod goes unnoticed here.
const RESERVED_ENDPOINT_TTL_MS = 3 * 60_000;
const CACHE_MAX_ENTRIES = 512;
const MAX_MICROVM_DURATION_SECONDS = 28_800;
const DEFAULT_WORKSPACE_ROOT = "/mnt/workspaces";

const PROVIDER = "lambda" as const;
// Must match apps/lambda/sandbox-log-forwarder.mjs.
const LOG_STREAM_MAC_LENGTH = 16;

// The image's mount reads its token file on every reconnect and before the token's 24 h run out;
// a push rewrites that file as often as a mount script would, so a VM in use stays ahead of expiry.
const MOUNT_TOKEN_REFRESH_MS = MOUNT_TOKEN_REWRITE_SECONDS * 1000;
const MOUNT_TOKEN_PATH = "/workspace/token";
// Over what the image waits: 33 s for a command that still mounts, then 30 s for the save.
const DRAIN_TIMEOUT_SECONDS = 70;

const MOUNT_ASSERT_BUDGET_MS = 30_000;
const MOUNT_ASSERT_MIN_DELAY_MS = 250;
const MOUNT_ASSERT_MAX_DELAY_MS = 2_000;

// Module-scope caches, since an executor is built per request; evictToCap bounds each one.
const mountTokenRefreshes = new Map<string, { expiresAt: number }>();
const authTokens = new Map<string, { token: string; expiresAt: number }>();
const burstReported = new Map<
  string,
  { vcpuSeconds: number; gbSeconds: number; expiresAt: number }
>();
const BURST_REPORT_MIN_GROWTH = 0.01;
const BURST_REPORT_TTL_MS = 24 * 60 * 60 * 1000;
const reservedEndpoints = new Map<
  string,
  MicrovmTarget & { image: string; expiresAt: number }
>();
// Endpoints a job read may use without asking AWS. A suspend drops the entry, because any
// request to a suspended VM resumes it; the short life covers a suspend from another pod.
const JOB_READ_ENDPOINT_TTL_MS = 30_000;
const jobReadEndpoints = new Map<
  string,
  { endpoint: string; expiresAt: number }
>();

// The VM reaches only the filesystem bucket, so zips stage there; the build role may read
// only the artifact bucket's MicroVM image prefix.
const SNAPSHOT_STAGING_PREFIX = "sandbox-snapshots/";
const SNAPSHOT_ARTIFACT_PREFIX = "microvm-images/broods-snapshots/";
const SNAPSHOT_IMAGE_PREFIX = "broods-snapshot-";
const SNAPSHOT_CAPTURE_TIMEOUT_SECONDS = 600;

export const MICROVM_SHELL_AUTH_HEADER = "X-aws-proxy-auth";
const SHELL_TOKEN_TTL_MINUTES = 30;

// A refused or reset connection is a VM still restoring, but a timeout means the command ran
// past its budget, and retrying would run it twice.
const EXEC_RETRY: GuestRetry = {
  fetchError: (err: unknown): boolean => !isTimeoutError(err),
  warmingStatus: true,
};
// Only a connection that never opened: a reset or 502/503 can follow a call the guest ran.
const GUEST_ROUTE_RETRY: GuestRetry = {
  fetchError: (err: unknown): boolean =>
    err instanceof Error && "code" in err && err.code === "ECONNREFUSED",
  warmingStatus: false,
};

const GUEST_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;

const burstTotals = z.object({
  vcpu_seconds: z.number(),
  gb_seconds: z.number(),
});

type Warming<T> =
  | { retry: true; status: number | string }
  | { retry: false; response: T };

interface GuestRetry {
  fetchError: (err: unknown) => boolean;
  warmingStatus: boolean;
}

type GuestWorkspace = Pick<SandboxExecRequest, "namespace" | "workspace_root">;

interface MicrovmTarget {
  microvmId: string;
  endpoint: string;
  mountRoot?: string;
  mountSub?: string;
}

export interface MicrovmHarnessReservation {
  readonly microvmId: string;
  readonly endpoint: string;
  readonly isFirstCreate: boolean;
  /** The folder its workspace is mounted under. Unset, like `mountSub`, when it mounts none. */
  readonly mountRoot?: string;
  /** The one `sub` of every mount token this VM gets. */
  readonly mountSub?: string;
}

// The VM is terminal or runs another image: recreate it rather than retry.
class MicrovmGoneError extends SandboxGoneError {}

// The proxy never took the request, so it never ran: the one failure safe to retry elsewhere.
class MicrovmNotReadyError extends Error {}

// The guest's 409: its workspace mount is down and would not come back, so it ran nothing.
class WorkspaceUnmountedError extends Error {
  readonly microvmId: string;

  constructor(message: string, microvmId: string) {
    super(message);
    this.microvmId = microvmId;
  }
}

const defaultMicrovmClients = new Map<string, LambdaMicrovms>();

function defaultMicrovmClient(): LambdaMicrovms {
  const region = process.env.AWS_REGION ?? "";
  let client = defaultMicrovmClients.get(region);
  if (!client) {
    client = new LambdaMicrovms({
      region: region.length > 0 ? region : undefined,
    });
    defaultMicrovmClients.set(region, client);
  }

  return client;
}

export class MicrovmSandboxExecutor implements SandboxExecutor {
  readonly #config: SandboxExecutorConfig;
  readonly #client: LambdaMicrovms;

  constructor(config: SandboxExecutorConfig, client = defaultMicrovmClient()) {
    this.#config = config;
    this.#client = client;
  }

  // A shared VM survives a failed setup: another conversation may already hold it.
  async acquireHarnessReservation(request: {
    reservationKey: string;
    abortSignal?: AbortSignal;
    metadata?: SandboxRunMetadata;
    shared?: boolean;
  }): Promise<MicrovmHarnessReservation> {
    request.abortSignal?.throwIfAborted();
    if (!this.#persistent(request)) {
      throw new Error(
        "Harness sessions require a persistent lambda (MicroVM) reservation key",
      );
    }
    const reservation = await this.#acquire(
      this.#harnessRequest(request.reservationKey, request.metadata),
    );
    try {
      await this.#runLifecycle(
        reservation,
        request,
        WARMUP_BUDGET_MS,
        request.abortSignal,
      );
      request.abortSignal?.throwIfAborted();

      return reservation;
    } catch (error) {
      if (reservation.isFirstCreate && request.shared !== true) {
        await this.release(request).catch(() => {});
      }
      throw error;
    }
  }

  async resumeHarnessReservation(request: {
    reservationKey: string;
    abortSignal?: AbortSignal;
    metadata?: SandboxRunMetadata;
  }): Promise<Omit<MicrovmHarnessReservation, "isFirstCreate">> {
    request.abortSignal?.throwIfAborted();
    if (!this.#persistent(request)) {
      throw new Error(
        "Harness sessions require a persistent lambda (MicroVM) reservation key",
      );
    }
    const reserved = await getSandboxReservationRecord(
      PROVIDER,
      request.reservationKey,
    );
    if (!reserved) {
      throw new SandboxGoneError(
        "no reserved MicroVM for this Harness session",
      );
    }
    const reservation = await this.#reconnect(
      reserved,
      request.reservationKey,
    ).catch((error: unknown): never => {
      throw isSandboxGoneError(error)
        ? new MicrovmGoneError(toErrorMessage(error), { cause: error })
        : error;
    });
    await this.#runLifecycle(
      reservation,
      request,
      WARMUP_BUDGET_MS,
      request.abortSignal,
    );
    await saveSandboxInstance(
      PROVIDER,
      request.reservationKey,
      reservation.microvmId,
      this.#config.controlPlane?.accountId,
      this.#config.controlPlane?.releaseAfterIdleSeconds,
    ).catch(() => {});
    void queueMirrorUpsert({
      controlPlane: this.#config.controlPlane,
      provider: PROVIDER,
      reservationKey: request.reservationKey,
      externalId: reservation.microvmId,
      metadata: request.metadata,
      options: { specs: configuredSandboxSpecs(this.#config) },
    });
    request.abortSignal?.throwIfAborted();

    return reservation;
  }

  // Harness state lives under `~/.ai-sdk-harness`, so every command gets the reservation's HOME.
  async runHarnessCommand(request: {
    microvmId: string;
    endpoint: string;
    reservationKey: string;
    code: string;
    env?: Record<string, string>;
    timeoutSeconds?: number;
    abortSignal?: AbortSignal;
    sendSignal?: AbortSignal;
  }): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    request.abortSignal?.throwIfAborted();
    const response = await inSandbox(request.microvmId, () =>
      this.#exec(
        request.microvmId,
        request.endpoint,
        {
          runtime: "bash",
          code: request.code,
          timeout_ms:
            (request.timeoutSeconds ?? this.#config.timeout ?? 120) * 1000,
          env: {
            ...this.#sandboxEnvVars({ requestEnv: request.env }),
            ...homeEnv(this.#workDir(request, undefined)),
          },
        },
        WARMUP_BUDGET_MS,
        request.sendSignal ?? request.abortSignal,
      ),
    );
    request.abortSignal?.throwIfAborted();
    // Cut output ends in the server's truncation marker, which callers would read as data.
    if (response.truncated === true) {
      throw new Error("MicroVM harness command output passed the exec cap");
    }

    return {
      stdout: response.stdout,
      stderr: response.stderr,
      exitCode: response.exit_code ?? (response.ok ? 0 : 1),
    };
  }

  async createHarnessAuthToken(
    microvmId: string,
    port: number,
  ): Promise<string> {
    return this.#authToken(microvmId, port);
  }

  async postReserved(request: SandboxReservedPost): Promise<unknown> {
    if (!this.#persistent(request)) {
      throw new Error(
        "a guest route needs a persistent lambda (MicroVM) sandbox reservation",
      );
    }
    const post = async (
      target: { microvmId: string; endpoint: string },
      budgetMs: number,
    ): Promise<unknown> => {
      const readyBy = Date.now() + budgetMs;
      await this.#whileWarming(target.microvmId, budgetMs, () =>
        this.#ready(target, readyBy, request.abortSignal),
      );

      return this.#whileWarming(
        target.microvmId,
        Math.max(0, readyBy - Date.now()),
        () =>
          this.#post(
            target,
            request,
            GUEST_ROUTE_RETRY,
            (text, headers): unknown => {
              this.#reportBurst(target.microvmId, burstHeader(headers));

              return JSON.parse(text);
            },
          ),
      );
    };
    const reach: SandboxRunRequest = {
      ...this.#harnessRequest(
        sandboxReservationKey(request, this.#config) ?? "",
      ),
      reservationKey: request.reservationKey,
      namespace: request.namespace,
      workspaceRoot: request.workspaceRoot,
    };
    const cached = this.#cachedTarget(request);
    if (cached) {
      await this.#refreshMountToken(reach, cached);
      try {
        return await inSandbox(cached.microvmId, async () => {
          await this.#runLifecycle(cached, reach, CACHED_WARMUP_BUDGET_MS);

          return await post(cached, CACHED_WARMUP_BUDGET_MS);
        });
      } catch (error) {
        if (!(error instanceof MicrovmNotReadyError)) throw error;
        reservedEndpoints.delete(
          sandboxReservationKey(request, this.#config) ?? "",
        );
      }
    }
    const acquired = await this.#acquire(reach);

    return await inSandbox(acquired.microvmId, async () => {
      await this.#prepareWorkspaceMount(reach, acquired);
      await this.#runLifecycle(acquired, reach);
      request.abortSignal?.throwIfAborted();

      return await post(acquired, WARMUP_BUDGET_MS);
    });
  }

  async run(request: SandboxRunRequest): Promise<SandboxRunResult> {
    return await this.#onLiveWorkspace(request, () => this.#run(request));
  }

  async #run(request: SandboxRunRequest): Promise<SandboxRunResult> {
    const startedAt = Date.now();
    const persistent = this.#persistent(request);
    const cached = persistent ? this.#cachedTarget(request) : null;
    if (cached) {
      const response = await inSandbox(cached.microvmId, async () => {
        await this.#refreshMountToken(request, cached);

        return await this.#execReserved(cached, request);
      });
      if (response) {
        return execRunResult(
          request,
          response,
          PROVIDER,
          startedAt,
          cached.microvmId,
        );
      }
    }
    const acquired = await this.#acquire(request);
    const { microvmId, endpoint } = acquired;

    try {
      const response = await inSandbox(
        microvmId,
        async () => {
          if (persistent) {
            await this.#prepareWorkspaceMount(request, acquired);
            await this.#remounting(request, acquired, () =>
              this.#runLifecycle(acquired, request),
            );
          } else if (request.namespace) {
            await this.#assertWorkspaceMounted(acquired, request);
          }

          return await this.#remounting(request, acquired, () =>
            this.#exec(
              microvmId,
              endpoint,
              this.#execPayload(request, acquired),
            ),
          );
        },
        // The image's terminate hook ends the mount but cannot fail the run; this can.
        !persistent && request.namespace ? this.#sessions(acquired) : undefined,
      );

      return execRunResult(request, response, PROVIDER, startedAt, microvmId);
    } finally {
      // Off the caller's clock. The billing row goes only once the VM is gone, queued after
      // the upsert and burst writes so a slow upsert cannot recreate it.
      if (!persistent) {
        waitUntil(
          this.#terminate(microvmId)
            .then(
              (): Promise<void> => this.#unmirror(microvmId),
              (): void => {},
            )
            .then(async (): Promise<void> => {
              if (acquired.mountSub)
                await revokeSandboxTokens(request.namespace, acquired.mountSub);
            }),
        );
      }
    }
  }

  async runBackground(
    request: SandboxBackgroundRequest,
  ): Promise<SandboxJobHandle> {
    return await this.#onLiveWorkspace(request, () =>
      this.#launchBackground(request),
    );
  }

  async #launchBackground(
    request: SandboxBackgroundRequest,
  ): Promise<SandboxJobHandle> {
    const key = this.#requirePersistent(request);
    const acquired = await this.#acquire(request);

    return await inSandbox(acquired.microvmId, async () => {
      const { microvmId, endpoint } = acquired;
      const workDir = this.#workDir(request, acquired.mountRoot);
      await this.#prepareWorkspaceMount(request, acquired);
      await this.#remounting(request, acquired, () =>
        this.#runLifecycle(acquired, request),
      );
      const jobId = request.jobId;
      const script = launchScript(
        this.#jobsDir(key, acquired.mountRoot),
        jobId,
        workDir,
        request.code,
        {
          maxConcurrentJobs: MAX_CONCURRENT_BACKGROUND_JOBS,
          ...(request.callback ? { callback: request.callback } : {}),
        },
      );
      const result = await this.#remounting(request, acquired, () =>
        this.#shell(microvmId, endpoint, script, {
          timeoutSeconds: 30,
          env: callbackEnv(request.callback),
          home: workDir,
          workspace: guestWorkspace(request, acquired.mountRoot),
        }),
      );
      if (result.exitCode !== null && result.exitCode !== 0) {
        throw new Error(
          result.stderr || result.stdout || "failed to launch background job",
        );
      }

      return {
        jobId: jobId,
        externalId: microvmId,
        ...(acquired.mountRoot ? { mountRoot: acquired.mountRoot } : {}),
        ...(result.notice ? { notice: result.notice } : {}),
      };
    });
  }

  async jobStatus(request: SandboxJobRequest): Promise<SandboxJobStatus> {
    const { microvmId, endpoint, jobsDir } = await this.#jobContext(request);
    const result = await this.#shell(
      microvmId,
      endpoint,
      statusScript(jobsDir, request.jobId),
    );

    return parseJobStatus(request.jobId, result.stdout);
  }

  async jobLogs(request: SandboxJobRequest): Promise<SandboxJobLogs> {
    const bytes = request.outputLimitBytes ?? 64 * 1024;
    const { microvmId, endpoint, jobsDir } = await this.#jobContext(request);
    const result = await this.#shell(
      microvmId,
      endpoint,
      logsScript(jobsDir, request.jobId, bytes),
    );
    const logs = truncateText(result.stdout, bytes);

    return {
      jobId: request.jobId,
      logs: logs.value,
      truncated: logs.truncated,
    };
  }

  async readJob(request: SandboxJobReadRequest): Promise<SandboxJobRead> {
    const { externalId, reservationKey } = request;
    const endpoint = await this.#jobReadEndpoint(externalId);
    if (!endpoint) return { state: "suspended", chunk: Buffer.alloc(0) };
    if (request.machineOnly) {
      return { state: "running", chunk: Buffer.alloc(0) };
    }
    try {
      const result = await this.#shell(
        externalId,
        endpoint,
        readScript(this.#jobsDir(reservationKey, request.mountRoot), request),
        { timeoutSeconds: 30, budgetMs: CACHED_WARMUP_BUDGET_MS },
      );
      void queueMirrorUpsert({
        controlPlane: this.#config.controlPlane,
        provider: PROVIDER,
        reservationKey: reservationKey,
        externalId: externalId,
      });

      return parseJobRead(request.jobId, result.stdout);
    } catch (error) {
      jobReadEndpoints.delete(externalId);
      throw error;
    }
  }

  async stopJob(request: SandboxJobRequest): Promise<SandboxJobStatus> {
    const { microvmId, endpoint, jobsDir } = await this.#jobContext(request);
    await this.#shell(microvmId, endpoint, stopScript(jobsDir, request.jobId));
    const result = await this.#shell(
      microvmId,
      endpoint,
      statusScript(jobsDir, request.jobId),
    );

    return parseJobStatus(request.jobId, result.stdout);
  }

  async suspend(request: SandboxReservationRef): Promise<void> {
    const microvmId = await this.#reservedId(request);
    if (!microvmId) return;
    await closeSandbox(microvmId, async (): Promise<void> => {
      jobReadEndpoints.delete(microvmId);
      await this.#client.send(
        new SuspendMicrovmCommand({ microvmIdentifier: microvmId }),
      );
      // Again: a read between the two may have cached the endpoint of a VM still running.
      jobReadEndpoints.delete(microvmId);
    });
  }

  async resume(request: SandboxReservationRef): Promise<void> {
    const microvmId = await this.#reservedId(request);
    if (microvmId)
      await this.#client.send(
        new ResumeMicrovmCommand({ microvmIdentifier: microvmId }),
      );
  }

  async snapshot(
    request: SandboxReservationRef,
  ): Promise<SandboxSnapshotResult> {
    const key = sandboxReservationKey(request, this.#config) ?? "";
    const reserved = await getSandboxReservationRecord(PROVIDER, key);
    if (!reserved) {
      throw new ClientError(
        "no reserved MicroVM to snapshot for this sandbox",
        "not_found",
      );
    }
    const target = await this.#reconnect(reserved, key);
    const { microvmId } = target;
    const vm = await this.#client.send(
      new GetMicrovmCommand({ microvmIdentifier: microvmId }),
    );
    if (!vm.imageArn || !vm.imageVersion || !vm.startedAt) {
      throw new Error(`MicroVM ${microvmId} does not report the image it runs`);
    }
    const source = await this.#client.send(
      new GetMicrovmImageVersionCommand({
        imageIdentifier: vm.imageArn,
        imageVersion: vm.imageVersion,
      }),
    );
    const artifact = s3Location(source.codeArtifact?.uri);
    if (!artifact) {
      throw new Error(`MicroVM image ${vm.imageArn} has no S3 code artifact`);
    }
    const staging = requireEnv("FILESYSTEM_BUCKET_NAME");
    const snapshotId = randomUUID().replaceAll("-", "").slice(0, 20);
    const stagedSource = `${SNAPSHOT_STAGING_PREFIX}${snapshotId}/source.zip`;
    const stagedImage = `${SNAPSHOT_STAGING_PREFIX}${snapshotId}/image.zip`;
    const artifactKey = `${SNAPSHOT_ARTIFACT_PREFIX}${snapshotId}.zip`;
    try {
      await copyS3Object(artifact.bucket, artifact.key, staging, stagedSource);
      const capture = snapshotCapture({
        snapshotId: snapshotId,
        startedAt: vm.startedAt,
        sourceUrl: await getS3ObjectUrl(staging, stagedSource, {
          expiresInSeconds: SNAPSHOT_CAPTURE_TIMEOUT_SECONDS,
        }),
        uploadUrl: await putS3ObjectUrl(staging, stagedImage, {
          expiresInSeconds: SNAPSHOT_CAPTURE_TIMEOUT_SECONDS,
        }),
        workspaceRoot: target.mountRoot ?? this.#workspaceRoot(),
      });
      const captured = await this.#shell(
        target.microvmId,
        target.endpoint,
        capture.script,
        { timeoutSeconds: SNAPSHOT_CAPTURE_TIMEOUT_SECONDS, env: capture.env },
      );
      if (captured.exitCode !== 0) {
        throw new Error(
          `snapshot capture failed: ${captured.stderr || captured.stdout}`,
        );
      }
      await copyS3Object(staging, stagedImage, artifact.bucket, artifactKey);
    } finally {
      await Promise.all([
        deleteS3Object(staging, stagedSource),
        deleteS3Object(staging, stagedImage),
      ]).catch(() => {});
    }
    const created = await this.#client
      .send(
        new CreateMicrovmImageCommand({
          name: `${SNAPSHOT_IMAGE_PREFIX}${snapshotId}`,
          description: `Broods snapshot of ${microvmId} on ${vm.imageArn}`,
          baseImageArn: source.baseImageArn,
          // Versions read back as "1.0", but create takes only the major number.
          baseImageVersion: source.baseImageVersion?.split(".")[0],
          buildRoleArn: source.buildRoleArn,
          codeArtifact: { uri: `s3://${artifact.bucket}/${artifactKey}` },
          hooks: source.hooks,
          additionalOsCapabilities: source.additionalOsCapabilities,
          cpuConfigurations: source.cpuConfigurations,
          resources: source.resources,
          environmentVariables: source.environmentVariables,
          egressNetworkConnectors: source.egressNetworkConnectors,
          logging: source.logging,
        }),
      )
      .catch(async (error: unknown): Promise<never> => {
        await deleteS3Object(artifact.bucket, artifactKey).catch(() => {});
        throw error;
      });
    if (!created.imageArn) {
      throw new Error("CreateMicrovmImage returned no image ARN");
    }

    return {
      snapshotId: snapshotId,
      externalImageId: created.imageArn,
      status: "building",
    };
  }

  async snapshotStatus(
    externalImageId: string,
  ): Promise<SandboxSnapshotBuildState> {
    const image = await this.#client.send(
      new GetMicrovmImageCommand({ imageIdentifier: externalImageId }),
    );
    if (image.latestActiveImageVersion) return "active";
    if (image.latestFailedImageVersion || image.state === "CREATE_FAILED") {
      return "build_failed";
    }

    return "building";
  }

  async getInstanceInfo(
    request: SandboxReservationRef,
  ): Promise<SandboxInstanceInfo | null> {
    const microvmId = await this.#reservedId(request);
    if (!microvmId) return null;
    try {
      const info = await this.#client.send(
        new GetMicrovmCommand({ microvmIdentifier: microvmId }),
      );

      return { externalId: microvmId, state: mapMicrovmState(info.state) };
    } catch (error) {
      if (isSandboxGoneError(error)) {
        return null;
      }

      return {
        externalId: microvmId,
        state: "unknown",
        errorMessage: toErrorMessage(error),
      };
    }
  }

  async release(request: SandboxReleaseRequest): Promise<void> {
    const key = sandboxReservationKey(request, this.#config);
    if (!key) return;
    const target = await releaseTarget(PROVIDER, key, request);
    reservedEndpoints.delete(key);
    mountTokenRefreshes.delete(key);
    if (!target) return;
    const { externalId: microvmId, ...mounts } = target;
    const { mountSub } = mounts;
    await deleteSaved(
      { ...request, ...mounts, reservationKey: key },
      PROVIDER,
      microvmId,
      this.#config.controlPlane?.accountId,
      (start) => this.#runningSessions(microvmId, mounts, start),
      (): Promise<void> => this.#terminate(microvmId),
    );
    // Last: the image's /terminate hook may still ship for longer than the file server then allows.
    if (mountSub)
      await revokeSandboxTokens(
        request.namespace ?? keyNamespace(key),
        mountSub,
      );
    await deleteSandboxInstance(
      PROVIDER,
      key,
      this.#config.controlPlane?.accountId,
      microvmId,
    ).catch(() => {});
  }

  // A pin must stay in the default image's account and region: anything else would boot a
  // foreign image under the platform role, and tenants cannot build MicroVM images.
  #image(): { imageIdentifier: string; imageVersion?: string } {
    const fallback = optionalEnv("MICROVM_IMAGE_IDENTIFIER");
    const pinned = configString(this.#config.snapshot);
    if (pinned) {
      const scope = fallback ? microvmImageScope(fallback) : undefined;
      if (!scope || microvmImageScope(pinned) !== scope) {
        throw new ClientError(
          "config.snapshot must name a platform MicroVM image in this region",
        );
      }

      return { imageIdentifier: pinned };
    }
    if (this.#config.image) {
      const variant = fallback
        ? microvmImageVariant(fallback, this.#config.image)
        : undefined;
      if (!variant) {
        throw new Error(
          "config.image needs MICROVM_IMAGE_IDENTIFIER to be a MicroVM image ARN in the harness runtime.",
        );
      }

      return { imageIdentifier: variant };
    }
    if (!fallback) {
      throw new Error(
        "MicroVM sandbox requires MICROVM_IMAGE_IDENTIFIER in the harness runtime.",
      );
    }
    const imageVersion = optionalEnv("MICROVM_IMAGE_VERSION");

    return {
      imageIdentifier: fallback,
      ...(imageVersion ? { imageVersion: imageVersion } : {}),
    };
  }

  #imageName(): string {
    return microvmImageName(this.#image().imageIdentifier);
  }

  #persistent(request: SandboxReservationRef): boolean {
    return (
      this.#config.persistent === true &&
      !!sandboxReservationKey(request, this.#config)
    );
  }

  async #reservedId(request: SandboxReservationRef): Promise<string | null> {
    const key = sandboxReservationKey(request, this.#config);

    return key ? getSandboxExternalId(PROVIDER, key) : null;
  }

  #requirePersistent(request: SandboxReservationRef): string {
    const key = sandboxReservationKey(request, this.#config);
    if (this.#config.persistent !== true || !key) {
      throw new Error(
        "background jobs require a persistent lambda (MicroVM) sandbox reservation key",
      );
    }

    return key;
  }

  #workspaceRoot(): string {
    const options = this.#config.options ?? {};

    return stripTrailingSlashes(
      configString(options.workspaceRoot) ?? DEFAULT_WORKSPACE_ROOT,
    );
  }

  // `mountRoot` is where the reservation's workspace is: the config's own root may have changed.
  #workDir(
    request: SandboxReservationRef,
    mountRoot: string | undefined,
  ): string {
    return mountRoot
      ? `${mountRoot}/${localNamespace(request)}`
      : `${this.#workspaceRoot()}/${requestNamespace(request)}`;
  }

  #harnessRequest(
    reservationKey: string,
    metadata?: SandboxRunMetadata,
  ): SandboxRunRequest {
    return {
      code: "true",
      reservationKey: reservationKey,
      timeoutSeconds: this.#config.timeout ?? 120,
      outputLimitBytes: this.#config.outputLimitBytes ?? 64 * 1024,
      ...(metadata ? { metadata: metadata } : {}),
    };
  }

  // A row from before it kept the folder still names the session of a VM with a workspace.
  #mountRoot({ mountRoot, mountSub }: ReservedMounts): string | undefined {
    return mountRoot ?? (mountSub ? this.#workspaceRoot() : undefined);
  }

  #jobsDir(key: string, mountRoot = this.#workspaceRoot()): string {
    return `${mountRoot}/.fp-jobs/${keyNamespace(key)}`;
  }

  // Undefined while the VM is suspended. Only a running VM's endpoint is cached.
  async #jobReadEndpoint(microvmId: string): Promise<string | undefined> {
    const now = Date.now();
    const cached = jobReadEndpoints.get(microvmId);
    if (cached && cached.expiresAt > now) return cached.endpoint;
    const info = await this.#client
      .send(new GetMicrovmCommand({ microvmIdentifier: microvmId }))
      .catch((error: unknown): never => {
        throw isSandboxGoneError(error)
          ? new MicrovmGoneError(toErrorMessage(error))
          : error;
      });
    if (isTerminalMicrovmState(info.state)) {
      throw new MicrovmGoneError(`MicroVM ${microvmId} is ${info.state}`);
    }
    if (info.state !== "RUNNING" || !info.endpoint) return undefined;
    evictToCap(jobReadEndpoints, now);
    jobReadEndpoints.set(microvmId, {
      endpoint: info.endpoint,
      expiresAt: now + JOB_READ_ENDPOINT_TTL_MS,
    });

    return info.endpoint;
  }

  #cachedTarget(request: SandboxReservationRef): MicrovmTarget | null {
    const key = sandboxReservationKey(request, this.#config);
    const cached = key ? reservedEndpoints.get(key) : undefined;
    if (!cached || cached.expiresAt <= Date.now()) return null;
    if (cached.image !== this.#imageName()) {
      return null;
    }
    if (request.namespace && !cached.mountSub) return null;

    return {
      microvmId: cached.microvmId,
      endpoint: cached.endpoint,
      mountRoot: cached.mountRoot,
      mountSub: cached.mountSub,
    };
  }

  async #acquire(
    request: SandboxRunRequest,
  ): Promise<MicrovmHarnessReservation> {
    if (!this.#persistent(request)) {
      const created = await this.#runMicrovm(request);
      void queueMirrorUpsert({
        controlPlane: this.#config.controlPlane,
        provider: PROVIDER,
        reservationKey: created.microvmId,
        externalId: created.microvmId,
        metadata: request.metadata,
        options: {
          ephemeral: true,
          logStream: created.logStream,
          specs: configuredSandboxSpecs(this.#config),
        },
      });

      return {
        microvmId: created.microvmId,
        endpoint: created.endpoint,
        isFirstCreate: true,
        mountRoot: created.mountRoot,
        mountSub: created.mountSub,
      };
    }
    const key = sandboxReservationKey(request, this.#config)!;
    const reserved = await getSandboxReservationRecord(PROVIDER, key);
    // A VM takes a workspace only at its start.
    if (reserved && request.namespace && !reserved.mountSub) {
      await this.release({
        reservationKey: key,
        expectedExternalId: reserved.externalId,
      });
      oweNotice(
        request.namespace,
        "it had a sandbox without this workspace, which was deleted with the files made in it",
      );
    } else if (reserved) {
      const existing = reserved.externalId;
      try {
        const reconnected = await this.#reconnect(reserved, key);
        void saveSandboxInstance(
          PROVIDER,
          key,
          existing,
          this.#config.controlPlane?.accountId,
          this.#config.controlPlane?.releaseAfterIdleSeconds,
          reconnected.mountRoot,
        ).catch(() => {});
        void queueMirrorUpsert({
          controlPlane: this.#config.controlPlane,
          provider: PROVIDER,
          reservationKey: key,
          externalId: existing,
          metadata: request.metadata,
          options: { specs: configuredSandboxSpecs(this.#config) },
        });

        return {
          ...this.#cacheTarget(key, reconnected),
          isFirstCreate: false,
        };
      } catch (error) {
        // Recreate only a VM gone for good. Replacing a still-allocated (e.g. suspended) one
        // leaks it and burns the MicroVM memory quota until nothing can launch.
        if (!isSandboxGoneError(error)) throw error;
        assertNamesWorkspace(request, key);
        await deleteSandboxInstance(
          PROVIDER,
          key,
          this.#config.controlPlane?.accountId,
          existing,
        ).catch(() => {});
        if (reserved.mountSub)
          waitUntil(
            revokeSandboxTokens(
              request.namespace ?? keyNamespace(key),
              reserved.mountSub,
            ),
          );
      }
    } else {
      assertNamesWorkspace(request, key);
    }
    const created = await this.#runMicrovm(request);
    const mirrorCreated = (): void => {
      void queueMirrorUpsert({
        controlPlane: this.#config.controlPlane,
        provider: PROVIDER,
        reservationKey: key,
        externalId: created.microvmId,
        metadata: request.metadata,
        options: {
          logStream: created.logStream,
          specs: configuredSandboxSpecs(this.#config),
        },
      });
    };
    try {
      if (
        await claimSandboxInstance(
          PROVIDER,
          key,
          created.microvmId,
          this.#config.controlPlane?.accountId,
          this.#config.controlPlane?.releaseAfterIdleSeconds,
          { mountRoot: created.mountRoot, mountSub: created.mountSub },
        )
      ) {
        mirrorCreated();

        return {
          ...this.#cacheTarget(key, created),
          isFirstCreate: true,
        };
      }
    } catch (error) {
      // The claim may have committed despite the rejection. Its record goes only after the VM:
      // its owner needs the row to stop it, and Convex refuses one that has no reservation.
      await Promise.allSettled([
        this.#terminate(created.microvmId).then(
          (): Promise<boolean> =>
            deleteSandboxInstance(
              PROVIDER,
              key,
              this.#config.controlPlane?.accountId,
              created.microvmId,
            ),
          mirrorCreated,
        ),
        this.#revokeMount(request, created.mountSub),
      ]);
      throw error;
    }
    await this.#terminate(created.microvmId).catch((): void => {});
    await this.#revokeMount(request, created.mountSub);
    const winner = await getSandboxReservationRecord(PROVIDER, key);
    if (!winner)
      throw new Error("failed to reserve MicroVM (lost create race)");

    return {
      ...this.#cacheTarget(key, await this.#reconnect(winner, key)),
      isFirstCreate: false,
    };
  }

  #cacheTarget(key: string, target: MicrovmTarget): MicrovmTarget {
    const now = Date.now();
    evictToCap(reservedEndpoints, now);
    const entry: MicrovmTarget = {
      microvmId: target.microvmId,
      endpoint: target.endpoint,
      mountRoot: target.mountRoot,
      mountSub: target.mountSub,
    };
    reservedEndpoints.set(key, {
      ...entry,
      image: this.#imageName(),
      expiresAt: now + RESERVED_ENDPOINT_TTL_MS,
    });

    return entry;
  }

  async #reconnect(
    reserved: SandboxReservationRecord,
    reservationKey: string,
  ): Promise<MicrovmTarget> {
    const microvmId = reserved.externalId;
    let info = await this.#client.send(
      new GetMicrovmCommand({ microvmIdentifier: microvmId }),
    );
    if (
      !isTerminalMicrovmState(info.state) &&
      info.imageArn &&
      microvmImageName(info.imageArn) !== this.#imageName() &&
      (await this.#replaced(reserved, reservationKey))
    ) {
      throw new MicrovmGoneError(
        `MicroVM ${microvmId} runs ${info.imageArn}, not the sandbox's image`,
      );
    }
    if (isSuspendedMicrovmState(info.state))
      info = await this.#resumed(microvmId, info);
    // GetMicrovm still answers for a terminal VM; re-checked as one can end while we wait.
    if (isTerminalMicrovmState(info.state)) {
      throw new MicrovmGoneError(`MicroVM ${microvmId} is ${info.state}`);
    }
    if (!info.endpoint) throw new Error(`MicroVM ${microvmId} has no endpoint`);

    return {
      microvmId: microvmId,
      endpoint: info.endpoint,
      mountRoot: this.#mountRoot(reserved),
      mountSub: reserved.mountSub,
    };
  }

  async #execReserved(
    target: MicrovmTarget,
    request: SandboxRunRequest,
  ): Promise<SandboxExecResponse | null> {
    void queueMirrorUpsert({
      controlPlane: this.#config.controlPlane,
      provider: PROVIDER,
      reservationKey:
        sandboxReservationKey(request, this.#config) ?? target.microvmId,
      externalId: target.microvmId,
      metadata: request.metadata,
      options: { specs: configuredSandboxSpecs(this.#config) },
    });
    try {
      await this.#remounting(request, target, () =>
        this.#runLifecycle(target, request, CACHED_WARMUP_BUDGET_MS),
      );

      return await this.#remounting(request, target, () =>
        this.#exec(
          target.microvmId,
          target.endpoint,
          this.#execPayload(request, target),
          CACHED_WARMUP_BUDGET_MS,
        ),
      );
    } catch (error) {
      if (!(error instanceof MicrovmNotReadyError)) throw error;
      const key = sandboxReservationKey(request, this.#config);
      if (key) reservedEndpoints.delete(key);

      return null;
    }
  }

  // Its mount keeps the `sub` made here for as long as the VM lives: the file server takes a mount
  // that comes back under another one for a new writer, and drops what it had not shipped.
  async #runMicrovm(
    request: SandboxRunRequest,
  ): Promise<MicrovmTarget & { logStream: string }> {
    const logStream = this.#logStream();
    const mountSub = request.namespace ? crypto.randomUUID() : undefined;
    const command = new RunMicrovmCommand(
      await this.#runInput(request, logStream, mountSub),
    );
    const result = await this.#client.send(command).catch((error: unknown) => {
      if (error instanceof Error && CAPACITY_EXCEPTIONS.has(error.name)) {
        throw new SandboxCapacityError(error.message);
      }
      throw error;
    });
    if (!result.microvmId || !result.endpoint) {
      throw new Error("RunMicrovm did not return a microvmId and endpoint");
    }

    return {
      microvmId: result.microvmId,
      endpoint: result.endpoint,
      logStream: logStream,
      ...(mountSub
        ? { mountRoot: this.#workspaceRoot(), mountSub: mountSub }
        : {}),
    };
  }

  async #runInput(
    request: SandboxRunRequest,
    logStream: string,
    mountSub: string | undefined,
  ): Promise<RunMicrovmRequest> {
    const image = this.#image();
    // All snapshot images sit in the platform account, so boot one only for its own account.
    const imageName = image.imageIdentifier.split(":")[6] ?? "";
    if (imageName.startsWith(SNAPSHOT_IMAGE_PREFIX)) {
      const registered = await assertSnapshotBootable(
        this.#config.controlPlane,
        microvmImageName(image.imageIdentifier),
      );
      if (!registered) {
        throw new ClientError(
          "config.snapshot names a snapshot of another account",
        );
      }
    }
    // From the runtime env only: an account naming the build role would get its IMDS creds.
    const executionRoleArn = optionalEnv("MICROVM_EXECUTION_ROLE_ARN");
    const logGroup = optionalEnv("MICROVM_LOG_GROUP_NAME");
    const persistent = this.#persistent(request);
    const lifecycle = resolveSandboxLifecycle(this.#config.lifecycle);
    const runHookPayload = await this.#runHookPayload(request, mountSub);

    return {
      ...image,
      ...(executionRoleArn ? { executionRoleArn: executionRoleArn } : {}),
      ...(logGroup
        ? {
            logging: {
              cloudWatch: { logGroup: logGroup, logStream: logStream },
            },
          }
        : {}),
      ...(persistent
        ? {
            idlePolicy: {
              maxIdleDurationSeconds: lifecycle.idleTimeoutSeconds,
              suspendedDurationSeconds:
                lifecycle.maxLifetimeSeconds ?? DEFAULT_RELEASE_GRACE_SECONDS,
              autoResumeEnabled: true,
            },
          }
        : {}),
      maximumDurationInSeconds: persistent
        ? Math.min(
            lifecycle.maxLifetimeSeconds ?? MAX_MICROVM_DURATION_SECONDS,
            MAX_MICROVM_DURATION_SECONDS,
          )
        : Math.min(request.timeoutSeconds + 60, MAX_MICROVM_DURATION_SECONDS),
      ...this.#networkConnectors(persistent, Boolean(runHookPayload)),
      ...(runHookPayload ? { runHookPayload: runHookPayload } : {}),
    };
  }

  // `<account>/<project>/<stage>/<uuid>[/<mac>]`, parsed by the log forwarder to label the tenant.
  // A guest can create any stream in the group, so the forwarder labels only names core signed.
  #logStream(): string {
    const scope = getObservabilityContext();
    const name = [
      scope?.accountId || this.#config.controlPlane?.accountId || "-",
      scope?.project || "-",
      scope?.stage || "-",
      crypto.randomUUID(),
    ].join("/");
    // Trimmed: the forwarder trims its copy, and the two must key the MAC alike.
    const key = optionalEnv("OTEL_EXPORTER_OTLP_HEADERS")?.trim();
    if (!key) return name;
    const mac = createHmac("sha256", key)
      .update(name)
      .digest("hex")
      .slice(0, LOG_STREAM_MAC_LENGTH);

    return `${name}/${mac}`;
  }

  // The image's `/run` hook mounts the disk on this token; core's file server secrets never reach
  // the VM.
  async #runHookPayload(
    request: SandboxRunRequest,
    mountSub: string | undefined,
  ): Promise<string | undefined> {
    if (!request.namespace || !mountSub) return undefined;

    return JSON.stringify({
      workspace: {
        namespace: localNamespace(request),
        root: this.#workspaceRoot(),
        fileSystem: await this.#mountTarget(
          request.namespace,
          request,
          mountSub,
        ),
      },
    });
  }

  #mountTarget(
    namespace: string,
    request: SandboxRunRequest,
    sub: string,
  ): Promise<FileSystemMountTarget> {
    return fileSystemMountTarget(
      this.#config.storage,
      namespace,
      mountAttribution(this.#config, request),
      sub,
      { address: this.#closedRoute()?.address },
    );
  }

  // The deployment's closed network that reaches the file server and nothing else, and the server's
  // address there. An open sandbox has no use for it.
  #closedRoute(): { connector: string; address: string } | undefined {
    if (this.#config.network?.mode === "allow-all") return undefined;
    const connector = optionalEnv("MICROVM_FILE_SYSTEM_NETWORK_CONNECTOR_ARN");
    const address = optionalEnv("FILE_SYSTEM_CLOSED_MOUNT_ADDRESS");

    return connector && address
      ? { connector: connector, address: address }
      : undefined;
  }

  // Fail closed without the egress connector: the service default is open internet. Connectors
  // are fixed at RunMicrovm, so a reserved VM takes SHELL_INGRESS up front for the terminal.
  #networkConnectors(
    persistent: boolean,
    mounts: boolean,
  ): Pick<
    RunMicrovmRequest,
    "egressNetworkConnectors" | "ingressNetworkConnectors"
  > {
    // AWS rejects ALL_INGRESS beside other connectors; HTTP_INGRESS restores the default path.
    const ingress = persistent
      ? {
          ingressNetworkConnectors: [
            managedIngressConnectorArn("HTTP_INGRESS"),
            managedIngressConnectorArn("SHELL_INGRESS"),
          ],
        }
      : {};
    const network = this.#config.network ?? { mode: "deny-all" as const };
    if (network.mode === "allow-all") return ingress;
    const egress =
      (mounts && this.#closedRoute()?.connector) ||
      optionalEnv("MICROVM_EGRESS_NETWORK_CONNECTOR_ARN");
    if (!egress) {
      throw new Error(
        `MicroVM sandbox cannot enforce ${network.mode} egress without MICROVM_EGRESS_NETWORK_CONNECTOR_ARN`,
      );
    }
    if (
      (network.allowDomains?.length ?? 0) > 0 ||
      (network.allowCidrs?.length ?? 0) > 0
    ) {
      throw new ClientError(
        "MicroVM sandbox cannot enforce network.allowDomains or network.allowCidrs; use deny-all or allow-all",
      );
    }

    return { ...ingress, egressNetworkConnectors: [egress] };
  }

  // A closed network without a working route to the file server is a dead mount to the guest.
  #closedNetworkHint(): string {
    const mode = this.#config.network?.mode ?? "deny-all";

    if (mode === "allow-all") return "";

    return this.#closedRoute()
      ? `. This sandbox's network (${mode}) reaches the workspace file server only over the deployment's closed network, which its operator should check: until it works, use network: { mode: "allow-all" } or another sandbox provider`
      : `. This sandbox's network (${mode}) may have no way to the workspace file server: use network: { mode: "allow-all" } or another sandbox provider`;
  }

  #execPayload(
    request: SandboxRunRequest,
    { mountRoot }: MicrovmTarget,
  ): SandboxExecRequest {
    const home =
      this.#persistent(request) && !mountRoot
        ? this.#workDir(request, undefined)
        : undefined;

    return {
      runtime: "bash",
      code: request.code,
      ...guestWorkspace(request, mountRoot),
      timeout_ms: request.timeoutSeconds * 1000,
      env: {
        ...this.#sandboxEnvVars({ principal: request.principal }),
        ...homeEnv(home),
      },
    };
  }

  #sandboxEnvVars(layers?: SandboxEnvLayers): Record<string, string> {
    return mergeSandboxEnv(this.#config.envVars, layers);
  }

  async #exec(
    microvmId: string,
    endpoint: string,
    payload: SandboxExecRequest,
    budgetMs = WARMUP_BUDGET_MS,
    sendSignal?: AbortSignal,
  ): Promise<SandboxExecResponse> {
    const ack = payload.namespace ? toldNotice(microvmId) : undefined;
    const response = await this.#whileWarming(microvmId, budgetMs, () =>
      this.#post(
        { microvmId: microvmId, endpoint: endpoint },
        {
          path: "/exec",
          body: { ...payload, ...(ack === undefined ? {} : { ack: ack }) },
          // The guest first mounts a dead workspace again.
          timeoutMs:
            payload.timeout_ms +
            (payload.namespace ? SESSION_WAIT_SECONDS * 1000 : 0),
          sendSignal: sendSignal,
        },
        EXEC_RETRY,
        (text): SandboxExecResponse => parseExecResponse(text, "MicroVM exec"),
      ),
    );
    this.#reportBurst(microvmId, response.burst);

    return response;
  }

  async #whileWarming<T>(
    microvmId: string,
    budgetMs: number,
    post: () => Promise<Warming<T>>,
  ): Promise<T> {
    const deadline = Date.now() + budgetMs;
    let wait = WARMUP_RETRY_MIN_DELAY_MS;
    for (;;) {
      const warming = await post();
      if (!warming.retry) return warming.response;
      if (Date.now() + wait >= deadline) {
        throw new MicrovmNotReadyError(
          `MicroVM ${microvmId} did not become ready within ${budgetMs}ms (last status ${warming.status})`,
        );
      }
      await Bun.sleep(wait);
      wait = Math.min(wait * 2, WARMUP_RETRY_MAX_DELAY_MS);
    }
  }

  // Convex bills only growth, so a resend is harmless; totals below the last mean a fresh VM.
  #reportBurst(microvmId: string, burst: SandboxExecResponse["burst"]): void {
    const accountId = this.#config.controlPlane?.accountId;
    if (!burst || !accountId) return;
    const totals = {
      vcpuSeconds: burst.vcpu_seconds,
      gbSeconds: burst.gb_seconds,
    };
    const last = burstReported.get(microvmId);
    const since =
      last &&
      totals.vcpuSeconds >= last.vcpuSeconds &&
      totals.gbSeconds >= last.gbSeconds
        ? last
        : { vcpuSeconds: 0, gbSeconds: 0 };
    if (
      totals.vcpuSeconds - since.vcpuSeconds < BURST_REPORT_MIN_GROWTH &&
      totals.gbSeconds - since.gbSeconds < BURST_REPORT_MIN_GROWTH
    ) {
      return;
    }
    // A newer report replaces a pending one, so a backlog sends the latest totals once.
    void queueMirrorWrite(accountId, microvmId, {
      kind: "burst",
      externalId: microvmId,
      send: async (): Promise<void> => {
        if (!(await recordSandboxBurst(accountId, microvmId, totals))) return;
        const now = Date.now();
        evictToCap(burstReported, now);
        burstReported.set(microvmId, {
          ...totals,
          expiresAt: now + BURST_REPORT_TTL_MS,
        });
      },
    });
  }

  // A 504 is fatal: the proxy gave up on a guest that may still be running the call.
  async #post<T>(
    target: { microvmId: string; endpoint: string },
    request: SandboxGuestPost,
    retry: GuestRetry,
    parse: (text: string, headers: Headers) => T,
  ): Promise<Warming<T>> {
    const token = await this.#authToken(target.microvmId);
    request.sendSignal?.throwIfAborted();
    const deadline = AbortSignal.timeout(request.timeoutMs + EXEC_GRACE_MS);
    let res: Response;
    try {
      res = await fetch(
        `https://${target.endpoint.replace(/^https?:\/\//, "")}${request.path}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [MICROVM_SHELL_AUTH_HEADER]: token,
            "X-aws-proxy-port": String(MICROVM_PROXY_PORT),
          },
          body: JSON.stringify(request.body),
          signal: request.abortSignal
            ? AbortSignal.any([deadline, request.abortSignal])
            : deadline,
        },
      );
    } catch (err) {
      if (!retry.fetchError(err)) throw err;

      return {
        retry: true,
        status: err instanceof Error ? err.message : "fetch error",
      };
    }
    // The endpoint itself answers 429, so the guest never got the call.
    if (
      res.status === 429 ||
      (retry.warmingStatus && (res.status === 502 || res.status === 503))
    ) {
      await res.body?.cancel();

      return { retry: true, status: res.status };
    }
    const text = await boundedText(res, request.path);
    if (res.status === 409 && text.includes('"error":"workspace_')) {
      const why = parseExecResponse(text, "MicroVM exec").stderr;
      const message = `the MicroVM's workspace could not be mounted, so nothing was run: ${why}${this.#closedNetworkHint()}`;
      throw text.includes('"workspace_unmounted"')
        ? new WorkspaceUnmountedError(message, target.microvmId)
        : new Error(message);
    }
    if (!res.ok) {
      throw new Error(
        `MicroVM ${request.path} failed (${res.status}): ${text || res.statusText}`,
      );
    }

    return { retry: false, response: parse(text, res.headers) };
  }

  async #ready(
    target: { microvmId: string; endpoint: string },
    readyBy: number,
    abortSignal?: AbortSignal,
  ): Promise<Warming<void>> {
    const token = await this.#authToken(target.microvmId);
    const deadline = AbortSignal.timeout(Math.max(1, readyBy - Date.now()));
    try {
      const res = await fetch(
        `https://${target.endpoint.replace(/^https?:\/\//, "")}/healthz`,
        {
          headers: {
            [MICROVM_SHELL_AUTH_HEADER]: token,
            "X-aws-proxy-port": String(MICROVM_PROXY_PORT),
          },
          signal: abortSignal
            ? AbortSignal.any([deadline, abortSignal])
            : deadline,
        },
      );
      await res.body?.cancel();

      return res.ok
        ? { retry: false, response: undefined }
        : { retry: true, status: res.status };
    } catch (err) {
      abortSignal?.throwIfAborted();

      return {
        retry: true,
        status: err instanceof Error ? err.message : "fetch error",
      };
    }
  }

  async #authToken(
    microvmId: string,
    port = MICROVM_PROXY_PORT,
  ): Promise<string> {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error(`MicroVM auth token port is invalid: ${port}`);
    }
    // Keyed per port: a token is scoped to the ports it was minted for.
    const cacheKey = `${microvmId}:${port}`;
    const now = Date.now();
    const cached = authTokens.get(cacheKey);
    if (cached && cached.expiresAt > now) return cached.token;
    const result = await this.#client.send(
      new CreateMicrovmAuthTokenCommand({
        microvmIdentifier: microvmId,
        expirationInMinutes: AUTH_TOKEN_TTL_MINUTES,
        allowedPorts: [{ port: port }],
      }),
    );
    const token = result.authToken?.["X-aws-proxy-auth"];
    if (!token)
      throw new Error(
        "CreateMicrovmAuthToken did not return an X-aws-proxy-auth token",
      );
    evictToCap(authTokens, now);
    authTokens.set(cacheKey, {
      token: token,
      expiresAt:
        now + AUTH_TOKEN_TTL_MINUTES * 60_000 - AUTH_TOKEN_REFRESH_MARGIN_MS,
    });

    return token;
  }

  async #shell(
    microvmId: string,
    endpoint: string,
    script: string,
    options: {
      timeoutSeconds?: number;
      budgetMs?: number;
      env?: Record<string, string>;
      home?: string;
      sendSignal?: AbortSignal;
      /** Runs in this request's workspace, which the guest mounts again first if it died. */
      workspace?: GuestWorkspace;
    } = {},
  ): Promise<ShellResult & { notice?: WorkspaceNotice }> {
    const response = await this.#exec(
      microvmId,
      endpoint,
      {
        runtime: "bash",
        code: script,
        ...options.workspace,
        timeout_ms: (options.timeoutSeconds ?? 60) * 1000,
        env: {
          ...this.#sandboxEnvVars(),
          ...options.env,
          ...homeEnv(options.home),
        },
      },
      options.budgetMs ?? WARMUP_BUDGET_MS,
      options.sendSignal,
    );

    return {
      stdout: response.stdout,
      stderr: response.stderr,
      exitCode: response.exit_code ?? null,
      ...(response.notice
        ? { notice: { ...response.notice, mount: microvmId } }
        : {}),
    };
  }

  // A failed `/run` hook leaves a plain local dir whose writes die with the VM. /exec answers
  // before the hook finishes mounting, so poll up to the image's own hook budget.
  async #assertWorkspaceMounted(
    { microvmId, endpoint, mountRoot }: MicrovmTarget,
    request: SandboxRunRequest,
  ): Promise<void> {
    const workDir = this.#workDir(request, mountRoot);
    const deadline = Date.now() + MOUNT_ASSERT_BUDGET_MS;
    let wait = MOUNT_ASSERT_MIN_DELAY_MS;
    for (;;) {
      const result = await this.#shell(
        microvmId,
        endpoint,
        `mountpoint -q ${shellQuote(workDir)}`,
        { timeoutSeconds: 30 },
      );
      if (result.exitCode === 0) return;
      if (Date.now() >= deadline) break;
      await Bun.sleep(wait);
      wait = Math.min(wait * 2, MOUNT_ASSERT_MAX_DELAY_MS);
    }

    throw new Error(
      `MicroVM workspace mount is not live at ${workDir}; the sandbox would write to local disk instead of its file system disk${this.#closedNetworkHint()}`,
    );
  }

  #markMountTokenFresh(request: SandboxRunRequest): void {
    const key = sandboxReservationKey(request, this.#config);
    if (key) markMountTokenFresh(key);
  }

  async #prepareWorkspaceMount(
    request: SandboxRunRequest,
    acquired: MicrovmHarnessReservation,
  ): Promise<void> {
    if (!acquired.isFirstCreate || !request.namespace) {
      await this.#refreshMountToken(request, acquired);

      return;
    }
    try {
      await this.#assertWorkspaceMounted(acquired, request);
    } catch (error) {
      // Release it, or every later call reuses a VM writing to local disk.
      await this.release({ ...request, discard: true }).catch(() => {});
      throw error;
    }
    this.#markMountTokenFresh(request);
  }

  // A VM whose mount cannot come back ran nothing, so a new one takes its place, once, after what
  // the mount still holds is saved. The new one's first result says what was lost.
  async #onLiveWorkspace<T>(
    request: SandboxRunRequest,
    run: () => Promise<T>,
  ): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof WorkspaceUnmountedError) || !request.namespace)
        throw error;
      logWarn("replacing a MicroVM that cannot mount its workspace", {
        namespace: request.namespace,
        error: error.message,
      });
      if (this.#persistent(request))
        await this.release({
          ...request,
          expectedExternalId: error.microvmId,
        });
    }

    return await run();
  }

  // The guest mounts a dead workspace again itself, unless its token ran out: a fresh one, once.
  async #remounting<T>(
    request: SandboxRunRequest,
    target: MicrovmTarget,
    run: () => Promise<T>,
  ): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (
        !(error instanceof WorkspaceUnmountedError) ||
        !(await this.#pushMountToken(request, target))
      )
        throw error;
    }

    return await run();
  }

  async #revokeMount(
    request: SandboxRunRequest,
    mountSub: string | undefined,
  ): Promise<void> {
    if (mountSub) await revokeSandboxTokens(request.namespace, mountSub);
  }

  // Best effort: a failed push is retried next call and must never fail the caller's exec.
  async #refreshMountToken(
    request: SandboxRunRequest,
    target: MicrovmTarget,
  ): Promise<void> {
    if (!request.namespace) return;
    const key = sandboxReservationKey(request, this.#config);
    if (!key) return;
    const refreshed = mountTokenRefreshes.get(key);
    if (refreshed && refreshed.expiresAt > Date.now()) return;
    if (await this.#pushMountToken(request, target)) markMountTokenFresh(key);
  }

  // Hands the VM's mount its next token. Best effort: answers whether it took it.
  async #pushMountToken(
    request: SandboxRunRequest,
    { microvmId, endpoint, mountSub }: MicrovmTarget,
  ): Promise<boolean> {
    if (!request.namespace || !mountSub) return false;
    try {
      const mount = await this.#mountTarget(
        request.namespace,
        request,
        mountSub,
      );
      const token = await this.#authToken(microvmId);
      const res = await fetch(
        `https://${endpoint.replace(/^https?:\/\//, "")}${MOUNT_TOKEN_PATH}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [MICROVM_SHELL_AUTH_HEADER]: token,
            "X-aws-proxy-port": String(MICROVM_PROXY_PORT),
          },
          body: JSON.stringify({ token: mount.token }),
          signal: AbortSignal.timeout(EXEC_GRACE_MS),
        },
      );
      await res.body?.cancel();

      return res.ok;
    } catch (error) {
      logWarn("failed to refresh MicroVM mount token", {
        namespace: request.namespace,
        error: error instanceof Error ? error.message : String(error),
      });

      return false;
    }
  }

  async #runLifecycle(
    { microvmId, endpoint, mountRoot }: MicrovmTarget,
    request: SandboxReservationRef,
    budgetMs = WARMUP_BUDGET_MS,
    sendSignal?: AbortSignal,
  ): Promise<void> {
    const workDir = this.#workDir(request, mountRoot);
    const script = lifecycleScript(
      workDir,
      this.#config.onCreate,
      this.#config.onResume,
    );
    if (!script) return;
    const result = await this.#shell(microvmId, endpoint, script, {
      timeoutSeconds: this.#config.timeout ?? 120,
      budgetMs: budgetMs,
      home: workDir,
      sendSignal: sendSignal,
      workspace: guestWorkspace(request, mountRoot),
    });
    if (result.exitCode !== null && result.exitCode !== 0) {
      throw new Error(
        result.stderr || result.stdout || "MicroVM lifecycle hook failed",
      );
    }
  }

  async #jobContext(
    request: SandboxJobRequest,
  ): Promise<{ microvmId: string; endpoint: string; jobsDir: string }> {
    const key = sandboxReservationKey(request, this.#config);
    if (!key)
      throw new Error(
        "job operations require a persistent sandbox reservation key",
      );
    const reserved = await getSandboxReservationRecord(PROVIDER, key);
    if (!reserved) throw new Error("no reserved MicroVM for this workspace");
    const { microvmId, endpoint, mountRoot } = await this.#reconnect(
      reserved,
      key,
    );
    void saveSandboxInstance(
      PROVIDER,
      key,
      microvmId,
      this.#config.controlPlane?.accountId,
      this.#config.controlPlane?.releaseAfterIdleSeconds,
    ).catch(() => {});

    return {
      microvmId: microvmId,
      endpoint: endpoint,
      jobsDir: this.#jobsDir(key, mountRoot),
    };
  }

  #sessions(target: MicrovmTarget): SandboxSessions {
    const { microvmId, endpoint, mountRoot } = target;
    const root = mountRoot ?? this.#workspaceRoot();

    return {
      shell: (script) =>
        this.#shell(microvmId, endpoint, script, {
          timeoutSeconds: DRAIN_TIMEOUT_SECONDS,
        }),
      root: root,
      end: () => this.#endWorkspace(target, root),
    };
  }

  // Not an exec: that waits for the running command, which this one has to stop.
  async #endWorkspace(
    target: MicrovmTarget,
    root: string,
  ): Promise<ShellResult> {
    const answer = await this.#whileWarming(
      target.microvmId,
      WARMUP_BUDGET_MS,
      () =>
        this.#post(
          target,
          {
            path: "/workspace/end",
            body: { root: root },
            timeoutMs: DRAIN_TIMEOUT_SECONDS * 1000,
          },
          EXEC_RETRY,
          (text): SandboxExecResponse =>
            parseExecResponse(text, "MicroVM workspace end"),
        ),
    );

    return {
      exitCode: answer.exit_code,
      stdout: answer.stdout,
      stderr: answer.stderr,
    };
  }

  // Nothing for a VM that is gone. A suspended one is resumed when `start`: Lambda does not say
  // whether its /suspend hook saved what the mount held.
  async #runningSessions(
    microvmId: string,
    mounts: ReservedMounts,
    start: boolean,
  ): Promise<SandboxSessions | undefined> {
    try {
      let info = await this.#client.send(
        new GetMicrovmCommand({ microvmIdentifier: microvmId }),
      );
      if (isSuspendedMicrovmState(info.state) && start)
        info = await this.#resumed(microvmId, info);
      else if (info.state !== "RUNNING") return undefined;
      if (isTerminalMicrovmState(info.state)) return undefined;
      if (!info.endpoint)
        throw new Error(`MicroVM ${microvmId} has no endpoint`);

      return this.#sessions({
        microvmId: microvmId,
        endpoint: info.endpoint,
        mountRoot: this.#mountRoot(mounts),
      });
    } catch (error) {
      if (isSandboxGoneError(error)) return undefined;
      throw error;
    }
  }

  // A resumed VM is not polled to RUNNING: its endpoint outlives suspend and #exec retries the
  // proxy's 502/503 while it restores. Only a record with no endpoint waits.
  async #resumed(
    microvmId: string,
    suspended: GetMicrovmCommandOutput,
  ): Promise<GetMicrovmCommandOutput> {
    await this.#client.send(
      new ResumeMicrovmCommand({ microvmIdentifier: microvmId }),
    );
    let info = suspended;
    const deadline = Date.now() + WARMUP_BUDGET_MS;
    let wait = WARMUP_RETRY_MIN_DELAY_MS;
    while (
      !info.endpoint &&
      !isTerminalMicrovmState(info.state) &&
      Date.now() < deadline
    ) {
      await Bun.sleep(wait);
      wait = Math.min(wait * 2, WARMUP_RETRY_MAX_DELAY_MS);
      info = await this.#client.send(
        new GetMicrovmCommand({ microvmIdentifier: microvmId }),
      );
    }

    return info;
  }

  // Ends a VM on another image. False for one that cannot save its writes, or whose command goes
  // on: it serves on.
  async #replaced(
    { externalId: microvmId, mountRoot, mountSub }: SandboxReservationRecord,
    reservationKey: string,
  ): Promise<boolean> {
    const mounts = { mountRoot: mountRoot, mountSub: mountSub };
    try {
      await deleteSaved(
        {
          ...mounts,
          reservationKey: reservationKey,
          unsavedSince: Date.now(),
        },
        PROVIDER,
        microvmId,
        this.#config.controlPlane?.accountId,
        (start) => this.#runningSessions(microvmId, mounts, start),
        async (): Promise<void> => {
          await this.#terminate(microvmId);
        },
        true,
      );

      return true;
    } catch (error) {
      if (!(error instanceof ClientError)) throw error;
      logWarn("MicroVM on an old image kept", {
        microvmId: microvmId,
        error: error.message,
      });

      return false;
    }
  }

  /** Resolves once the VM is gone or ending; a refusal is logged and throws AWS's error name. */
  async #terminate(microvmId: string): Promise<void> {
    for (const key of authTokens.keys()) {
      if (key.startsWith(`${microvmId}:`)) authTokens.delete(key);
    }

    try {
      await this.#client.send(
        new TerminateMicrovmCommand({ microvmIdentifier: microvmId }),
      );
    } catch (error) {
      if (isSandboxGoneError(error)) return;
      // AWS's text can name our role and account, and the user sees a run's warnings too.
      const { $metadata, name } =
        error as Partial<LambdaMicrovmsServiceException>;
      logWarn("failed to terminate MicroVM", {
        microvmId: microvmId,
        error: name,
        awsRequestId: $metadata?.requestId,
      });
      throw new Error(`failed to terminate MicroVM ${microvmId} (${name})`, {
        cause: error,
      });
    }
  }

  async #unmirror(microvmId: string): Promise<void> {
    const accountId = this.#config.controlPlane?.accountId;
    if (accountId) await queueMirrorRemove(accountId, microvmId, microvmId);
  }
}

// Every command of a VM made for a workspace runs in it, also one that asks for none.
function guestWorkspace(
  request: SandboxReservationRef,
  mountRoot: string | undefined,
): GuestWorkspace {
  return mountRoot
    ? { namespace: localNamespace(request), workspace_root: mountRoot }
    : {};
}

export async function microvmShellConnection(
  microvmId: string,
  client = defaultMicrovmClient(),
): Promise<{ url: string; authorization: string }> {
  const [info, result] = await Promise.all([
    client.send(new GetMicrovmCommand({ microvmIdentifier: microvmId })),
    client.send(
      new CreateMicrovmShellAuthTokenCommand({
        microvmIdentifier: microvmId,
        expirationInMinutes: SHELL_TOKEN_TTL_MINUTES,
      }),
    ),
  ]);
  if (!info.endpoint) throw new Error(`MicroVM ${microvmId} has no endpoint`);
  const token = result.authToken?.[MICROVM_SHELL_AUTH_HEADER];
  if (!token)
    throw new Error(
      "CreateMicrovmShellAuthToken did not return an X-aws-proxy-auth token",
    );

  return {
    url: `wss://${info.endpoint.replace(/^https?:\/\//, "")}`,
    authorization: token,
  };
}

async function boundedText(res: Response, path: string): Promise<string> {
  const tooLarge = (): Error =>
    new Error(
      `MicroVM ${path} answered more than ${GUEST_RESPONSE_MAX_BYTES} bytes`,
    );
  if (Number(res.headers.get("content-length")) > GUEST_RESPONSE_MAX_BYTES) {
    await res.body?.cancel();
    throw tooLarge();
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > GUEST_RESPONSE_MAX_BYTES) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }

  return Buffer.concat(chunks).toString("utf8");
}

function evictToCap<T extends { expiresAt: number }>(
  cache: Map<string, T>,
  now: number,
): void {
  if (cache.size < CACHE_MAX_ENTRIES) return;
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(key);
  }
  if (cache.size < CACHE_MAX_ENTRIES) return;
  const oldest = cache.keys().next().value;
  if (oldest) cache.delete(oldest);
}

// HOME and TMPDIR for an exec the guest would otherwise give a throwaway home.
function homeEnv(home: string | undefined): Record<string, string> {
  return home ? { HOME: home, TMPDIR: "/tmp" } : {};
}

function isSuspendedMicrovmState(state: MicrovmState | undefined): boolean {
  return state === "SUSPENDED" || state === "SUSPENDING";
}

function isTerminalMicrovmState(state: MicrovmState | undefined): boolean {
  return state === "TERMINATED" || state === "TERMINATING";
}

function managedIngressConnectorArn(name: string): string {
  const region = optionalEnv("AWS_REGION") ?? optionalEnv("AWS_DEFAULT_REGION");
  if (!region) throw new Error("MicroVM ingress connectors require AWS_REGION");

  return `arn:aws:lambda:${region}:aws:network-connector:aws-network-connector:${name}`;
}

function mapMicrovmState(
  state: MicrovmState | undefined,
): SandboxInstanceInfo["state"] {
  switch (state) {
    case "RUNNING":
    case "PENDING":
      return "running";
    case "SUSPENDED":
    case "SUSPENDING":
      return "suspended";
    case "TERMINATING":
    case "TERMINATED":
      return "terminating";
    default:
      return "unknown";
  }
}

function markMountTokenFresh(key: string): void {
  const now = Date.now();
  evictToCap(mountTokenRefreshes, now);
  mountTokenRefreshes.set(key, {
    expiresAt: now + MOUNT_TOKEN_REFRESH_MS,
  });
}

function microvmImageName(arn: string): string {
  return arn.split(":").slice(0, 7).join(":");
}

function microvmImageScope(arn: string): string | undefined {
  const parts = arn.split(":");
  if (parts[0] !== "arn" || parts[2] !== "lambda") return undefined;
  if (parts[5] !== "microvm-image" || parts.length < 7) return undefined;

  return parts.slice(0, 6).join(":");
}

function microvmImageVariant(arn: string, variant: string): string | undefined {
  const scope = microvmImageScope(arn);
  const name = arn.split(":")[6];
  if (!scope || !name) return undefined;

  return `${scope}:${name}-${variant}`;
}

function burstHeader(headers: Headers): SandboxExecResponse["burst"] {
  const header = headers.get("x-sandbox-burst");
  if (!header) return undefined;
  try {
    const totals = burstTotals.safeParse(JSON.parse(header));

    return totals.success ? totals.data : undefined;
  } catch {
    return undefined;
  }
}

function s3Location(
  uri: string | undefined,
): { bucket: string; key: string } | undefined {
  const [, bucket, key] = uri?.match(/^s3:\/\/([^/]+)\/(.+)$/) ?? [];

  return bucket && key ? { bucket: bucket, key: key } : undefined;
}

// One folder deep for an isolated workspace too.
function localNamespace(request: SandboxReservationRef): string {
  const namespace = requestNamespace(request) ?? "";

  return namespace.split("/")[0] ?? namespace;
}
