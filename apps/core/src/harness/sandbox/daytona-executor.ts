import { ClientError } from "@broods/convex/model/clientError";
import { assertNoRetiredOptions } from "@broods/convex/model/sandboxRules";
import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { Daytona, type DaytonaV2Client } from "@daytona/sdk";
import {
  type CreateSandboxOptions,
  DaytonaError,
  DISABLED,
  ImageBuildTimeoutError,
  LimitExceededError,
  type NetworkPolicyInput,
  type ProcessResult,
  QueueTimeoutError,
  RequestTimeoutError,
  type Sandbox,
  SandboxTerminalStateError,
} from "@daytona/sdk/v2";
import { setSandboxInstanceStatus } from "../../shared/convex/sandbox-instances.ts";
import { optionalEnv } from "../../shared/env.ts";
import { toErrorMessage } from "../../shared/errors.ts";
import { waitUntil } from "../../shared/in-flight.ts";
import { logWarn } from "../../shared/log.ts";
import type { SandboxSpecs } from "../../shared/sandbox-sizes.ts";
import {
  MAX_CONCURRENT_BACKGROUND_JOBS,
  resolveSandboxLifecycle,
} from "../../shared/sandbox.ts";
import {
  claimSandboxInstance,
  deleteSandboxInstance,
  getSandboxExternalId,
  saveSandboxInstance,
} from "./instance-store.ts";
import {
  callbackEnv,
  launchScript,
  lifecycleScript,
  liveJobCountScript,
  logsScript,
  parseJobRead,
  parseJobStatus,
  readScript,
  statusScript,
  stopScript,
} from "./jobs.ts";
import {
  type S3MountIdentity,
  executorS3Context,
  resolveS3Mount,
  resolveS3MountIdentity,
} from "./s3-mount.ts";
import type {
  SandboxBackgroundRequest,
  SandboxExecutor,
  SandboxExecutorConfig,
  SandboxJobHandle,
  SandboxJobLogs,
  SandboxJobRead,
  SandboxJobReadRequest,
  SandboxJobRequest,
  SandboxJobStatus,
  SandboxReleaseRequest,
  SandboxReservationRef,
  SandboxRunRequest,
  SandboxRunResult,
  SandboxSnapshotResult,
} from "./types.ts";
import { queueMirrorUpsert, queueMirrorWrite } from "./mirror-writes.ts";
import {
  assertSnapshotBootable,
  configString,
  isSandboxGoneError,
  mergeSandboxEnv,
  meterEphemeralSandbox,
  SandboxCapacityError,
  SandboxGoneError,
  keyNamespace,
  sandboxReservationKey,
  shellQuote,
  truncateText,
  workspacePath,
} from "./utils.ts";

const CREATE_TIMEOUT_SECONDS = 45;
const CREATE_WAIT_SECONDS = 60;
const FALLBACK_CREATE_TIMEOUT_SECONDS = 25;
const FALLBACK_CREATE_WAIT_SECONDS = 30;
const POST_CREATE_WAIT_SECONDS = 15;
const SNAPSHOT_TIMEOUT_SECONDS = 300;
const IMAGE_PULL_QUEUE_TIMEOUT_SECONDS = 60;
const IMAGE_PULL_TIMEOUT_SECONDS = 600;
// Covers create and setup around the command; the platform deletes a leaked ephemeral sandbox.
const EPHEMERAL_SETUP_SECONDS = 300;
// Daytona caps its wall-clock stop per plan (24 h on the plan tested); a busy sandbox re-arms it.
const PERSISTENT_TIMEOUT_SECONDS = 24 * 60 * 60;
const WAKE_QUEUE_TIMEOUT_SECONDS = 30;
const WAKE_TIMEOUT_SECONDS = 60;
const WAKE_OPTIONS = {
  queueTimeoutSeconds: WAKE_QUEUE_TIMEOUT_SECONDS,
  timeoutSeconds: WAKE_TIMEOUT_SECONDS,
};
const CAPACITY_ERROR_CODES: ReadonlySet<string> = new Set([
  "OVERLOADED",
  "PLACEMENT_UNAVAILABLE",
  "REGION_UNAVAILABLE",
  "SERVICE_UNAVAILABLE",
]);
// Answers for a sandbox id from before SDK 2.x: the reservation is recreated on v2.
const V0_GONE_CODES: ReadonlySet<string> = new Set([
  "V0_SANDBOX_NOT_FOUND",
  "V0_SANDBOX_NOT_IMPORTABLE",
]);
const GONE_STATES: ReadonlySet<Sandbox["state"]> = new Set([
  "destroying",
  "destroyed",
  "error",
]);
const clients = new Map<string, DaytonaV2Client>();

interface DaytonaCreate {
  snapshot?: string;
  registryImage?: string;
  options: CreateSandboxOptions;
}

export class DaytonaSandboxExecutor implements SandboxExecutor {
  readonly #config: SandboxExecutorConfig;
  #stopRecorded = false;

  constructor(config: SandboxExecutorConfig) {
    this.#config = config;
  }

  async run(request: SandboxRunRequest): Promise<SandboxRunResult> {
    const startedAt = Date.now();
    const persistent = this.#persistent(request);
    const sandbox = await this.#acquire(request);
    const endMeter = persistent
      ? undefined
      : meterEphemeralSandbox(
          this.#config.controlPlane,
          "daytona",
          sandbox.id,
          request.metadata,
          () => daytonaSpecs(sandbox),
        );

    try {
      await mountAwsS3Buckets(sandbox, request, this.#config);
      if (persistent) {
        await this.#runLifecycle(
          sandbox,
          this.#workDir(sandboxReservationKey(request, this.#config)!),
        );
      }
      const response = await sandbox.process.run(request.code, {
        cwd: workspacePath(request),
        // Per exec too: create options never reach a reconnected sandbox, nor would an edited env.
        env: this.#execEnvVars(request),
        executionTimeoutSeconds: request.timeoutSeconds,
      });
      const stdout = truncateText(response.stdout, request.outputLimitBytes);
      const stderr = truncateText(response.stderr, request.outputLimitBytes);

      return {
        ok: exitedCleanly(response),
        runtime: "bash",
        exitCode: response.exitCode ?? null,
        stdout: stdout.value,
        stderr: stderr.value,
        durationMs: Date.now() - startedAt,
        timedOut: response.reason === "timed_out",
        truncated: stdout.truncated || stderr.truncated,
        provider: "daytona",
      };
    } finally {
      if (!persistent) {
        waitUntil(
          sandbox.delete().then(
            (): void => endMeter?.(),
            (error: unknown): void => {
              logWarn("daytona sandbox delete failed", {
                sandboxId: sandbox.id,
                error: toErrorMessage(error),
              });
            },
          ),
        );
      }
    }
  }

  async runBackground(
    request: SandboxBackgroundRequest,
  ): Promise<SandboxJobHandle> {
    const ns = this.#requirePersistent(request);
    const sandbox = await this.#acquire(request);
    await mountAwsS3Buckets(sandbox, request, this.#config);
    await this.#runLifecycle(sandbox, this.#workDir(ns));
    const jobId = request.jobId;
    const script = launchScript(
      this.#jobsDir(ns),
      jobId,
      this.#workDir(ns),
      request.code,
      {
        maxConcurrentJobs: MAX_CONCURRENT_BACKGROUND_JOBS,
        ...(request.callback ? { callback: request.callback } : {}),
      },
    );
    // Daytona's idle timer does not see a detached job, so it is off until the jobs end.
    await sandbox.updateLifecyclePolicy({ idleExpirySeconds: DISABLED });
    const response = await sandbox.process.run(script, {
      env: {
        ...mergeSandboxEnv(this.#config.envVars),
        ...callbackEnv(request.callback),
      },
    });
    if (!exitedCleanly(response)) {
      throw new Error(response.output || "failed to launch background job");
    }
    // A call racing the launch may have restored idle before the job's marker existed.
    await sandbox.updateLifecyclePolicy({ idleExpirySeconds: DISABLED });

    return { jobId: jobId, externalId: sandbox.id };
  }

  async jobStatus(request: SandboxJobRequest): Promise<SandboxJobStatus> {
    const { sandbox, jobsDir } = await this.#reserved(request);

    return parseJobStatus(
      request.jobId,
      await this.#shell(sandbox, statusScript(jobsDir, request.jobId)),
    );
  }

  // Reconnecting restores the idle stop once no job is left alive.
  async jobFinished(request: SandboxJobRequest): Promise<void> {
    await this.#reserved(request);
  }

  async jobLogs(request: SandboxJobRequest): Promise<SandboxJobLogs> {
    const bytes = request.outputLimitBytes ?? 64 * 1024;
    const { sandbox, jobsDir } = await this.#reserved(request);
    const logs = truncateText(
      await this.#shell(sandbox, logsScript(jobsDir, request.jobId, bytes)),
      bytes,
    );

    return {
      jobId: request.jobId,
      logs: logs.value,
      truncated: logs.truncated,
    };
  }

  async readJob(request: SandboxJobReadRequest): Promise<SandboxJobRead> {
    const { externalId, jobId, reservationKey } = request;
    const sandbox = await daytonaClient(this.#config)
      .get(externalId)
      .catch((error: unknown): null => {
        if (isSandboxGoneError(error) || isV0Gone(error)) return null;
        throw error;
      });
    if (sandbox?.state !== "started") {
      await this.#recordStop(reservationKey, externalId);
      if (!sandbox || GONE_STATES.has(sandbox.state)) {
        throw new SandboxGoneError(`daytona sandbox ${externalId} is gone`);
      }

      return { state: "suspended", chunk: Buffer.alloc(0) };
    }
    this.#stopRecorded = false;
    const jobsDir = this.#jobsDir(reservationKey);
    const { state, exitCode, chunk } = parseJobRead(
      jobId,
      await this.#shell(sandbox, readScript(jobsDir, request)),
    );
    if (state !== "running") await this.#idleAfterJobs(sandbox, jobsDir);
    void queueMirrorUpsert({
      controlPlane: this.#config.controlPlane,
      provider: "daytona",
      reservationKey: reservationKey,
      externalId: externalId,
    });

    // No usage: it would let the watch rest, but idle is off, so a quiet job's machine stays up.
    return { state: state, exitCode: exitCode, chunk: chunk };
  }

  async stopJob(request: SandboxJobRequest): Promise<SandboxJobStatus> {
    const { sandbox, jobsDir } = await this.#reserved(request);
    await this.#shell(sandbox, stopScript(jobsDir, request.jobId));
    const status = parseJobStatus(
      request.jobId,
      await this.#shell(sandbox, statusScript(jobsDir, request.jobId)),
    );
    if (status.state !== "running") await this.#idleAfterJobs(sandbox, jobsDir);

    return status;
  }

  async release(request: SandboxReleaseRequest): Promise<void> {
    const key = sandboxReservationKey(request, this.#config);
    if (!key) return;
    const externalId =
      request.expectedExternalId ??
      (await getSandboxExternalId("daytona", key));
    if (!externalId) return;
    if (this.#config.options && "apiUrl" in this.#config.options) {
      // A v2 id is a Daytona Cloud sandbox of another config, so the cleanup tries the next one.
      if (externalId.startsWith("sbx_")) {
        throw new ClientError(
          "a config with a removed apiUrl cannot release a Daytona Cloud sandbox",
        );
      }
      // It lives on the account's own Daytona, which SDK 2.x cannot reach; its key stays unsent.
      logWarn("daytona sandbox on a removed apiUrl forgotten, not deleted", {
        externalId: externalId,
      });
    } else {
      try {
        await daytonaClient(this.#config).delete(externalId);
      } catch (err) {
        // Only a gone sandbox is forgotten; wrong creds throw so the caller tries its next config.
        if (!isSandboxGoneError(err) && !isV0Gone(err)) throw err;
      }
    }
    await deleteSandboxInstance(
      "daytona",
      key,
      this.#config.controlPlane?.accountId,
      externalId,
    ).catch(() => {});
  }

  async snapshot(
    request: SandboxReservationRef,
  ): Promise<SandboxSnapshotResult> {
    // Names are unique per Daytona org; the account's own name for it stays in the snapshot row.
    const name = `broods-${randomUUID()}`;
    const { sandbox } = await this.#reserved(request);
    const image = await sandbox.captureImage({ name: name });
    // Waits here: a poller holds no account key, so it could not read an own-key account's image.
    const client = daytonaClient(this.#config);
    const failure = await client.images
      .get(image.id, {
        wait: "ready",
        timeoutSeconds: SNAPSHOT_TIMEOUT_SECONDS,
      })
      .then(
        (captured): Error | undefined =>
          captured.status === "ready"
            ? undefined
            : new Error(
                `Daytona image ${name} is ${captured.status}, not ready`,
              ),
        (error: unknown): unknown => error,
      );
    if (failure) {
      // Nothing records an image that is not ready, so nothing else would delete it.
      await client.images.delete(image.id).catch(() => {});
      throw failure;
    }

    return { snapshotId: name };
  }

  #persistent(request: {
    namespace?: string;
    reservationKey?: string;
  }): boolean {
    return (
      this.#config.persistent === true &&
      !!sandboxReservationKey(request, this.#config)
    );
  }

  #requirePersistent(request: {
    namespace?: string;
    reservationKey?: string;
  }): string {
    if (!this.#persistent(request)) {
      throw new Error(
        "background jobs require a persistent daytona sandbox reservation key",
      );
    }

    return sandboxReservationKey(request, this.#config)!;
  }

  #workspaceRoot(): string {
    const options = this.#config.options ?? {};

    return (configString(options.workspaceRoot) ?? "/mnt/workspaces").replace(
      /\/+$/,
      "",
    );
  }

  #workDir(key: string): string {
    return `${this.#workspaceRoot()}/${keyNamespace(key)}`;
  }

  // Beside the S3 mount, not under it, so the markers stay on the native, stop-persistent disk.
  #jobsDir(key: string): string {
    return `${this.#workspaceRoot()}/.fp-jobs/${keyNamespace(key)}`;
  }

  async #acquire(request: SandboxRunRequest): Promise<Sandbox> {
    const client = daytonaClient(this.#config);
    if (!this.#persistent(request)) {
      return this.#create(
        client,
        await daytonaCreateOptions(this.#config, request, false),
      );
    }
    const ns = sandboxReservationKey(request, this.#config)!;
    const externalId = await getSandboxExternalId("daytona", ns);
    if (externalId) {
      try {
        const sandbox = await this.#reconnect(
          client,
          externalId,
          this.#jobsDir(ns),
        );
        void saveSandboxInstance(
          "daytona",
          ns,
          externalId,
          this.#config.controlPlane?.accountId,
        ).catch(() => {});
        void queueMirrorUpsert({
          controlPlane: this.#config.controlPlane,
          provider: "daytona",
          reservationKey: ns,
          externalId: externalId,
          metadata: request.metadata,
          options: { specs: await daytonaSpecs(sandbox) },
        });

        return sandbox;
      } catch (error) {
        // Recreate only when really gone: a transient error would orphan the live sandbox.
        if (!isSandboxGoneError(error)) throw error;
        await deleteSandboxInstance(
          "daytona",
          ns,
          this.#config.controlPlane?.accountId,
          externalId,
        ).catch(() => {});
      }
    }
    const sandbox = await this.#create(
      client,
      await daytonaCreateOptions(this.#config, request, true),
    );
    try {
      if (
        await claimSandboxInstance(
          "daytona",
          ns,
          sandbox.id,
          this.#config.controlPlane?.accountId,
        )
      ) {
        void queueMirrorUpsert({
          controlPlane: this.#config.controlPlane,
          provider: "daytona",
          reservationKey: ns,
          externalId: sandbox.id,
          metadata: request.metadata,
          options: { specs: await daytonaSpecs(sandbox) },
        });

        return sandbox;
      }
    } catch (error) {
      // The claim may have committed though it rejected: undo both sides, conditionally.
      await Promise.allSettled([
        sandbox.delete(),
        deleteSandboxInstance(
          "daytona",
          ns,
          this.#config.controlPlane?.accountId,
          sandbox.id,
        ),
      ]);
      throw error;
    }
    const winner = await getSandboxExternalId("daytona", ns);
    await sandbox.delete().catch(() => {});
    if (!winner)
      throw new Error("failed to reserve daytona sandbox (lost create race)");

    return this.#reconnect(client, winner, this.#jobsDir(ns));
  }

  #execEnvVars(request: SandboxRunRequest): Record<string, string> | undefined {
    const env = mergeSandboxEnv(this.#config.envVars, {
      principal: request.principal,
    });

    return Object.keys(env).length > 0 ? env : undefined;
  }

  // Hands the sandbox back to Daytona's idle stop once no background job is left running.
  async #idleAfterJobs(sandbox: Sandbox, jobsDir: string): Promise<void> {
    if (sandbox.lifecyclePolicy?.idleExpirySeconds !== undefined) return;
    try {
      const running = await this.#shell(sandbox, liveJobCountScript(jobsDir));
      if (Number(running.trim()) > 0) return;
      await sandbox.updateLifecyclePolicy({
        idleExpirySeconds: idleExpirySeconds(this.#config),
        onIdleTimeout: "stop",
      });
      // A launch that started after the count may have switched idle off before this restore.
      const since = await this.#shell(sandbox, liveJobCountScript(jobsDir));
      if (Number(since.trim()) > 0) {
        await sandbox.updateLifecyclePolicy({ idleExpirySeconds: DISABLED });
      }
    } catch (error) {
      // The next call tries again, so the caller's own work is not failed for it.
      logWarn("daytona idle stop not restored", {
        sandboxId: sandbox.id,
        error: toErrorMessage(error),
      });
    }
  }

  // The row's last refresh counts an idle timeout ahead, which a stopped machine never runs.
  async #recordStop(key: string, externalId: string): Promise<void> {
    const accountId = this.#config.controlPlane?.accountId;
    if (!accountId || this.#stopRecorded) return;
    // The key may name a newer machine by now, whose row must stay as it is.
    if ((await getSandboxExternalId("daytona", key)) === externalId) {
      void queueMirrorWrite(accountId, key, {
        kind: "status",
        externalId: externalId,
        send: (): Promise<boolean> =>
          setSandboxInstanceStatus(accountId, key, "suspended", {
            observed: true,
          }),
      });
    }
    this.#stopRecorded = true;
  }

  async #reserved(
    request: SandboxReservationRef,
  ): Promise<{ sandbox: Sandbox; jobsDir: string }> {
    const key = sandboxReservationKey(request, this.#config);
    if (!key)
      throw new ClientError("a persistent sandbox reservation key is required");
    const externalId = await getSandboxExternalId("daytona", key);
    if (!externalId)
      throw new ClientError(
        "no reserved daytona sandbox for this reservation",
        "not_found",
      );
    const jobsDir = this.#jobsDir(key);
    const sandbox = await this.#reconnect(
      daytonaClient(this.#config),
      externalId,
      jobsDir,
    );

    return { sandbox: sandbox, jobsDir: jobsDir };
  }

  async #create(
    client: DaytonaV2Client,
    { snapshot, registryImage, options }: DaytonaCreate,
  ): Promise<Sandbox> {
    let queuedWaitTimeout = false;
    try {
      const image = registryImage
        ? await pulledImageName(client, registryImage)
        : snapshot;
      const sandbox = await client
        .create(image, options)
        .catch((error: unknown): never => {
          // The sandbox exists, and only this error still holds its id.
          if (error instanceof SandboxTerminalStateError) {
            const { sandboxId } = error;
            waitUntil(
              client.delete(sandboxId).catch((deleteError: unknown): void => {
                logWarn("daytona sandbox delete failed", {
                  sandboxId: sandboxId,
                  error: toErrorMessage(deleteError),
                });
              }),
            );
          }
          throw error;
        });
      // create() hands back the sandbox even when its wait ends before it started.
      if (sandbox.state !== "started") {
        // No row names it yet, so a sandbox that never starts would outlive this call.
        await sandbox
          .wait({ timeoutSeconds: POST_CREATE_WAIT_SECONDS })
          .catch(async (error: unknown): Promise<never> => {
            queuedWaitTimeout =
              sandbox.state === "queued" &&
              error instanceof RequestTimeoutError;
            await sandbox.delete().catch(() => {});
            throw error;
          });
      }

      return sandbox;
    } catch (err) {
      const code = queuedWaitTimeout
        ? "QUEUE_TIMEOUT"
        : createCapacityErrorCode(err);
      if (code) {
        throw new SandboxCapacityError(
          `Daytona cannot place a sandbox in the selected region right now (${code}). Retry, or pick another region.`,
        );
      }
      throw err;
    }
  }

  async #reconnect(
    client: DaytonaV2Client,
    externalId: string,
    jobsDir: string,
  ): Promise<Sandbox> {
    const sandbox = await client
      .get(externalId)
      .catch((error: unknown): never => {
        if (isV0Gone(error)) throw new SandboxGoneError(toErrorMessage(error));
        throw error;
      });
    switch (sandbox.state) {
      case "started":
        break;
      case "starting":
      case "creating":
      case "queued":
        await sandbox.wait().catch((error: unknown): never => {
          // A sandbox destroyed while starting is gone, so the caller recreates it.
          if (error instanceof SandboxTerminalStateError) {
            throw new SandboxGoneError(error.message);
          }
          throw error;
        });
        break;
      case "pausing":
        await sandbox.wait({ until: "paused" });
        await sandbox.resume(WAKE_OPTIONS);
        break;
      case "paused":
        await sandbox.resume(WAKE_OPTIONS);
        break;
      case "destroying":
      case "destroyed":
      case "error":
        throw new SandboxGoneError(
          `daytona sandbox ${externalId} is ${sandbox.state}`,
        );
      case "stopping":
        await sandbox.wait({ until: "stopped" });
        await sandbox.start(WAKE_OPTIONS);
        break;
      default:
        await sandbox.start(WAKE_OPTIONS);
    }
    // The wall-clock stop would hit a sandbox still in use, so each call re-arms it past halfway.
    const timeoutAt = Date.parse(sandbox.lifecyclePolicy?.timeoutAt ?? "");
    if (timeoutAt - Date.now() < (PERSISTENT_TIMEOUT_SECONDS * 1000) / 2) {
      await sandbox.updateLifecyclePolicy({
        timeoutSeconds: PERSISTENT_TIMEOUT_SECONDS,
      });
    }
    // A job callback settles its status without a call here, so any later call may be the first.
    await this.#idleAfterJobs(sandbox, jobsDir);

    return sandbox;
  }

  async #shell(sandbox: Sandbox, code: string): Promise<string> {
    return (await sandbox.process.run(code)).stdout;
  }

  async #runLifecycle(sandbox: Sandbox, workDir: string): Promise<void> {
    const script = lifecycleScript(
      workDir,
      this.#config.onCreate,
      this.#config.onResume,
    );
    if (!script) return;
    const response = await sandbox.process.run(script);
    if (!exitedCleanly(response)) {
      throw new Error(response.output || "daytona lifecycle hook failed");
    }
  }
}

function createCapacityErrorCode(err: unknown): string | undefined {
  if (
    err instanceof QueueTimeoutError ||
    (err instanceof SandboxTerminalStateError &&
      err.reason === "queue_timed_out") ||
    (err instanceof ImageBuildTimeoutError && err.reason === "queue_timed_out")
  ) {
    return "QUEUE_TIMEOUT";
  }
  if (err instanceof LimitExceededError && err.limit === "max_queued_vms") {
    return err.code ?? "LIMIT_EXCEEDED";
  }
  if (err instanceof DaytonaError && CAPACITY_ERROR_CODES.has(err.code ?? "")) {
    return err.code;
  }

  return undefined;
}

// One client per key: each holds a share of the SDK's events socket for as long as it lives.
function daytonaClient(config: SandboxExecutorConfig): DaytonaV2Client {
  // Teardown skips the load-time check; a stored apiUrl must still never reach Daytona Cloud.
  if (config.options && "apiUrl" in config.options) {
    assertNoRetiredOptions("daytona", config.options);
  }
  const apiKey =
    configString(config.options?.apiKey) ??
    optionalEnv("DAYTONA_API_KEY") ??
    "";
  let client = clients.get(apiKey);
  if (!client) {
    client = new Daytona(apiKey ? { apiKey: apiKey } : {}).v2;
    clients.set(apiKey, client);
  }

  return client;
}

async function daytonaCreateOptions(
  config: SandboxExecutorConfig,
  request: Pick<SandboxRunRequest, "namespace" | "metadata" | "timeoutSeconds">,
  persistent: boolean,
): Promise<DaytonaCreate> {
  const options = config.options ?? {};
  await assertSnapshotBootable(config.controlPlane, config.snapshot);
  // No run identity: the sandbox outlives this run, and each exec lays its own over this env.
  const baseEnv = mergeSandboxEnv(config.envVars);
  const env = await daytonaEnvVars(config, request, baseEnv);
  const region = configString(options.region) ?? optionalEnv("DAYTONA_REGION");
  const registryImage = configString(options.image);
  const hasFallback = !persistent && Boolean(config.fallbackProvider);

  return {
    ...(config.snapshot ? { snapshot: config.snapshot } : {}),
    ...(registryImage ? { registryImage: registryImage } : {}),
    options: {
      ...(region ? { region: region } : {}),
      ...(Object.keys(env).length > 0 ? { env: env } : {}),
      createTimeoutSeconds: hasFallback
        ? FALLBACK_CREATE_TIMEOUT_SECONDS
        : CREATE_TIMEOUT_SECONDS,
      waitSeconds: hasFallback
        ? FALLBACK_CREATE_WAIT_SECONDS
        : CREATE_WAIT_SECONDS,
      networkPolicy: daytonaNetworkPolicy(config),
      ...(persistent
        ? {
            persistent: true,
            lifecyclePolicy: {
              idleExpirySeconds: idleExpirySeconds(config),
              onIdleTimeout: "stop",
              timeoutSeconds: PERSISTENT_TIMEOUT_SECONDS,
              onTimeout: "stop",
            },
          }
        : {
            lifecyclePolicy: {
              timeoutSeconds: request.timeoutSeconds + EPHEMERAL_SETUP_SECONDS,
              onTimeout: "delete",
            },
          }),
    },
  };
}

// mount-s3 runs under `sudo -E` and reads creds from the env, which agent code reads too: only
// the resolver's short-lived, prefix-scoped creds go here, never the harness's own.
async function daytonaEnvVars(
  config: SandboxExecutorConfig,
  request: Pick<SandboxRunRequest, "namespace" | "metadata">,
  baseEnv: Record<string, string>,
): Promise<Record<string, string>> {
  const options = config.options ?? {};
  if (options.mountAwsS3Buckets !== true) {
    return baseEnv;
  }
  const mount = await resolveS3Mount(executorS3Context(config, request));

  return {
    ...baseEnv,
    ...(mount.credentials ?? staticAwsKeys(baseEnv)),
    ...(mount.region
      ? { AWS_REGION: mount.region, AWS_DEFAULT_REGION: mount.region }
      : {}),
  };
}

function daytonaNetworkPolicy(
  config: SandboxExecutorConfig,
): NetworkPolicyInput {
  const network = config.network ?? { mode: "deny-all" as const };
  if (network.mode === "allow-all") {
    return { blockAll: false };
  }
  if (network.mode === "deny-all") {
    return { blockAll: true };
  }
  const { allowCidrs = [], allowDomains = [] } = network;
  // A domain list sends web traffic through Daytona's TLS proxy, unproven under an S3 mount.
  const mounts = config.options?.mountAwsS3Buckets === true;
  if (mounts && allowDomains.length > 0) {
    logWarn("daytona sandbox with an S3 mount ignores network.allowDomains", {
      allowDomains: allowDomains.length,
    });
  }

  return {
    blockAll: true,
    ...(allowCidrs.length > 0 ? { allowCidrs: allowCidrs } : {}),
    ...(!mounts && allowDomains.length > 0
      ? { allowDomains: allowDomains }
      : {}),
  };
}

// Daytona reports CPU in cores (2 vCPUs each), memory and disk in GiB.
async function daytonaSpecs(
  sandbox: Sandbox,
): Promise<SandboxSpecs | undefined> {
  if (sandbox.cpu === undefined) await sandbox.refreshData().catch(() => {});
  const { cpu, memory, disk } = sandbox;
  if (cpu === undefined || memory === undefined) return undefined;

  return {
    vcpu: cpu * 2,
    memoryMb: memory * 1024,
    ...(disk === undefined ? {} : { storageGb: disk }),
  };
}

async function executeDaytonaSetupCommand(
  sandbox: Sandbox,
  command: string,
): Promise<void> {
  const response = await sandbox.process.run(command);
  if (!exitedCleanly(response)) {
    throw new Error(
      `Daytona setup command failed: ${command}\n${response.output}`,
    );
  }
}

// exitCode is missing when the process timed out or was killed, which is a failure.
function exitedCleanly(result: ProcessResult): boolean {
  return result.reason === "exited" && result.exitCode === 0;
}

// Daytona raises anything under 60 s to 60 s.
function idleExpirySeconds(config: SandboxExecutorConfig): number {
  return Math.max(
    60,
    resolveSandboxLifecycle(config.lifecycle).idleTimeoutSeconds,
  );
}

function isV0Gone(error: unknown): boolean {
  return error instanceof DaytonaError && V0_GONE_CODES.has(error.code ?? "");
}

async function mountAwsS3Buckets(
  sandbox: Sandbox,
  request: { workspaceRoot?: string; namespace?: string },
  config: SandboxExecutorConfig,
): Promise<void> {
  const options = config.options ?? {};
  if (options.mountAwsS3Buckets !== true) {
    return;
  }
  // Identity only, no STS: the create path already put the assumed role's creds in the env.
  const identity = resolveS3MountIdentity(executorS3Context(config, request));
  const workspaceRoot = (request.workspaceRoot ?? "/mnt/workspaces").replace(
    /\/+$/,
    "",
  );
  await mountS3Bucket(
    sandbox,
    identity,
    `${workspaceRoot}/${request.namespace}`,
  );
}

// Every call: a restarted sandbox keeps its disk but loses its FUSE mounts.
async function mountS3Bucket(
  sandbox: Sandbox,
  mount: S3MountIdentity,
  mountPath: string,
): Promise<void> {
  await executeDaytonaSetupCommand(
    sandbox,
    `sudo mkdir -p ${shellQuote(mountPath)}`,
  );
  await executeDaytonaSetupCommand(
    sandbox,
    `sudo chown "$(id -u)":"$(id -g)" ${shellQuote(mountPath)}`,
  );
  const mountArgs = [
    "--allow-delete",
    "--allow-overwrite",
    "--allow-other",
    ...(mount.prefix ? ["--prefix", mount.prefix] : []),
    ...(mount.region ? ["--region", mount.region] : []),
    ...(mount.endpoint ? ["--endpoint-url", mount.endpoint] : []),
    mount.bucket,
    mountPath,
  ]
    .map(shellQuote)
    .join(" ");
  await executeDaytonaSetupCommand(
    sandbox,
    `mountpoint -q ${shellQuote(mountPath)} || sudo -E mount-s3 --uid "$(id -u)" --gid "$(id -g)" ${mountArgs}`,
  );
}

// Pulling a ref under the name it already has returns that image, so every create can pull.
async function pulledImageName(
  client: DaytonaV2Client,
  image: string,
): Promise<string> {
  const name = `broods-${createHash("sha256").update(image).digest("hex").slice(0, 24)}`;
  await client.images.pull(image, {
    name: name,
    createTimeoutSeconds: IMAGE_PULL_QUEUE_TIMEOUT_SECONDS,
    timeoutSeconds: IMAGE_PULL_TIMEOUT_SECONDS,
  });

  return name;
}

function staticAwsKeys(env: Record<string, string>): Record<string, string> {
  const accessKeyId = env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) {
    throw new Error(
      "Daytona AWS S3 mounts require SANDBOX_MOUNT_ROLE_ARN in the harness runtime or AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY in sandbox envVars.",
    );
  }

  return {
    AWS_ACCESS_KEY_ID: accessKeyId,
    AWS_SECRET_ACCESS_KEY: secretAccessKey,
    ...(env.AWS_SESSION_TOKEN
      ? { AWS_SESSION_TOKEN: env.AWS_SESSION_TOKEN }
      : {}),
  };
}
