import { ClientError } from "@broods/convex/model/clientError";
import { assertNoRetiredOptions } from "@broods/convex/model/sandboxRules";
import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { Daytona, type DaytonaV2Client } from "@daytona/sdk";
import {
  type CreateSandboxOptions,
  DaytonaError,
  DISABLED,
  type NetworkPolicyInput,
  type ProcessResult,
  type Sandbox,
  SandboxTerminalStateError,
} from "@daytona/sdk/v2";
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
  parseJobStatus,
  statusScript,
  stopScript,
} from "./jobs.ts";
import {
  byeolDrainAllScript,
  byeolMount,
  byeolMountCidrs,
  revokeSandboxTokens,
  withDrain,
} from "./byeol-mount.ts";
import { mountAttribution } from "./s3-mount.ts";
import type {
  ReservedSandbox,
  SandboxBackgroundRequest,
  SandboxExecutor,
  SandboxExecutorConfig,
  SandboxJobHandle,
  SandboxJobLogs,
  SandboxJobRequest,
  SandboxJobStatus,
  SandboxForkRequest,
  SandboxReleaseRequest,
  SandboxReservationRef,
  SandboxRunRequest,
  SandboxRunResult,
  SandboxSnapshotResult,
} from "./types.ts";
import { queueMirrorUpsert } from "./mirror-writes.ts";
import { declaredServices } from "./services.ts";
import {
  assertSnapshotBootable,
  configString,
  isSandboxGoneError,
  mergeSandboxEnv,
  meterEphemeralSandbox,
  SandboxCapacityError,
  SandboxGoneError,
  sandboxReservationKey,
  reachesByeol,
  requiredWorkspacePath,
  shellQuote,
  truncateText,
  workspacePath,
} from "./utils.ts";

const SNAPSHOT_TIMEOUT_SECONDS = 300;
const IMAGE_PULL_TIMEOUT_SECONDS = 600;
// Covers create and setup around the command; the platform deletes a leaked ephemeral sandbox.
const EPHEMERAL_SETUP_SECONDS = 300;
// Daytona caps its wall-clock stop per plan (24 h on the plan tested); a busy sandbox re-arms it.
const PERSISTENT_TIMEOUT_SECONDS = 24 * 60 * 60;
const CAPACITY_ERROR_CODES: ReadonlySet<string> = new Set([
  "OVERLOADED",
  "PLACEMENT_UNAVAILABLE",
  "REGION_UNAVAILABLE",
]);
// Answers for a sandbox id from before SDK 2.x: the reservation is recreated on v2.
const V0_GONE_CODES: ReadonlySet<string> = new Set([
  "V0_SANDBOX_NOT_FOUND",
  "V0_SANDBOX_NOT_IMPORTABLE",
]);
const clients = new Map<string, DaytonaV2Client>();

interface DaytonaCreate {
  snapshot?: string;
  registryImage?: string;
  options: CreateSandboxOptions;
}

export class DaytonaSandboxExecutor implements SandboxExecutor {
  readonly #config: SandboxExecutorConfig;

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
      return await withDrain(async (drainWith) => {
        const drain = await mountWorkspace(sandbox, request, this.#config);
        // The sandbox is deleted next, so what the mount holds must reach Byeol first.
        if (!persistent && drain)
          drainWith(async (): Promise<void> => {
            const drained = await sandbox.process.run(drain);
            if (!exitedCleanly(drained))
              throw new Error(
                `Daytona workspace drain failed\n${drained.output}`,
              );
          });
        if (persistent) {
          await this.#runLifecycle(
            sandbox,
            this.#workDir(sandboxReservationKey(request)!),
          );
        }
        const response = await sandbox.process.run(request.code, {
          cwd: workspacePath(request),
          // Per exec too: create options never reach a reconnected sandbox or an edited env.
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
      });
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
        waitUntil(revokeSandboxTokens(request.namespace, sandbox.id));
      }
    }
  }

  async runBackground(
    request: SandboxBackgroundRequest,
  ): Promise<SandboxJobHandle> {
    const ns = this.#requirePersistent(request);
    const sandbox = await this.#acquire(request);
    await mountWorkspace(sandbox, request, this.#config);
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
    const key = sandboxReservationKey(request);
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
        await drainBeforeRelease(daytonaClient(this.#config), externalId);
        await daytonaClient(this.#config).delete(externalId);
      } catch (err) {
        // Only a gone sandbox is forgotten; wrong creds throw so the caller tries its next config.
        if (!isSandboxGoneError(err) && !isV0Gone(err)) throw err;
      }
      await revokeSandboxTokens(request.namespace ?? key, externalId);
    }
    await deleteSandboxInstance(
      "daytona",
      key,
      this.#config.controlPlane?.accountId,
      externalId,
    ).catch(() => {});
  }

  async applyNetwork(request: SandboxReservationRef): Promise<void> {
    const sandbox = await this.#handle(request);
    const { etag } = await sandbox.getNetworkPolicy();
    await sandbox.updateNetworkPolicy(
      await daytonaNetworkPolicy(this.#config, true),
      { ifMatch: etag },
    );
  }

  // A memory fork: a running source keeps its processes in the fork, a stopped one cold boots.
  async fork(request: SandboxForkRequest): Promise<ReservedSandbox> {
    const source = await this.#handle(request);
    await drainBeforeRelease(daytonaClient(this.#config), source.id);
    const fork = await source.fork({ memory: source.state === "started" });
    const accountId = this.#config.controlPlane?.accountId;
    const claimed = await claimSandboxInstance(
      "daytona",
      request.forkKey,
      fork.id,
      accountId,
    ).catch(async (error: unknown): Promise<never> => {
      await fork.delete().catch(() => {});
      throw error;
    });
    if (!claimed) {
      await fork.delete().catch(() => {});
      throw new ClientError(
        `reservation ${request.forkKey} already names a sandbox`,
        "conflict",
      );
    }
    void queueMirrorUpsert({
      controlPlane: this.#config.controlPlane,
      provider: "daytona",
      reservationKey: request.forkKey,
      externalId: fork.id,
    });

    return {
      provider: "daytona",
      reservationKey: request.forkKey,
      externalId: fork.id,
    };
  }

  async keepAlive(request: SandboxReservationRef): Promise<void> {
    await (await this.#handle(request)).resetIdleTimer();
  }

  async start(request: SandboxReservationRef): Promise<void> {
    await this.#reserved(request);
  }

  async stop(request: SandboxReservationRef): Promise<void> {
    const sandbox = await this.#handle(request);
    await drainBeforeRelease(daytonaClient(this.#config), sandbox.id);
    await sandbox.stop();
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
    return this.#config.persistent === true && !!sandboxReservationKey(request);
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

    return sandboxReservationKey(request)!;
  }

  #workspaceRoot(): string {
    const options = this.#config.options ?? {};

    return (configString(options.workspaceRoot) ?? "/mnt/workspaces").replace(
      /\/+$/,
      "",
    );
  }

  #workDir(namespace: string): string {
    return `${this.#workspaceRoot()}/${namespace}`;
  }

  // Beside the workspace mount, not under it: the markers stay on the stop-persistent disk.
  #jobsDir(reservationKey: string): string {
    return `${this.#workspaceRoot()}/.fp-jobs/${reservationKey}`;
  }

  async #acquire(request: SandboxRunRequest): Promise<Sandbox> {
    const client = daytonaClient(this.#config);
    if (!this.#persistent(request)) {
      return this.#create(
        client,
        await daytonaCreateOptions(this.#config, request, false),
      );
    }
    const ns = sandboxReservationKey(request)!;
    const externalId = await getSandboxExternalId("daytona", ns);
    if (externalId) {
      try {
        const sandbox = await this.#reconnect(
          client,
          externalId,
          this.#jobsDir(ns),
        );
        await saveSandboxInstance(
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
      ...(request.env ? { requestEnv: request.env } : {}),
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

  // The reservation's sandbox as it stands, neither started nor resumed.
  async #handle(request: SandboxReservationRef): Promise<Sandbox> {
    const key = sandboxReservationKey(request);
    const externalId = key ? await getSandboxExternalId("daytona", key) : null;
    if (!externalId)
      throw new ClientError(
        "no reserved daytona sandbox for this reservation",
        "not_found",
      );

    return await daytonaClient(this.#config).get(externalId);
  }

  async #reserved(
    request: SandboxReservationRef,
  ): Promise<{ sandbox: Sandbox; jobsDir: string }> {
    const key = sandboxReservationKey(request);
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
    try {
      const sandbox = await client.create(
        registryImage ? await pulledImageName(client, registryImage) : snapshot,
        options,
      );
      // create() hands back the sandbox even when its wait ends before it started.
      if (sandbox.state !== "started") {
        // No row names it yet, so a sandbox that never starts would outlive this call.
        await sandbox.wait().catch(async (error: unknown): Promise<never> => {
          await sandbox.delete().catch(() => {});
          throw error;
        });
      }

      return sandbox;
    } catch (err) {
      if (
        err instanceof DaytonaError &&
        CAPACITY_ERROR_CODES.has(err.code ?? "")
      ) {
        throw new SandboxCapacityError(
          `Daytona cannot place a sandbox in the selected region right now (${err.code}). Retry, or pick another region.`,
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
        await sandbox.resume();
        break;
      case "paused":
        await sandbox.resume();
        break;
      case "destroying":
      case "destroyed":
      case "error":
        throw new SandboxGoneError(
          `daytona sandbox ${externalId} is ${sandbox.state}`,
        );
      case "stopping":
        await sandbox.wait({ until: "stopped" });
        await sandbox.start();
        break;
      default:
        await sandbox.start();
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
      declaredServices(this.#config),
    );
    if (!script) return;
    const response = await sandbox.process.run(script);
    if (!exitedCleanly(response)) {
      throw new Error(response.output || "daytona lifecycle hook failed");
    }
  }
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
  request: Pick<
    SandboxRunRequest,
    "namespace" | "metadata" | "timeoutSeconds" | "mounts"
  >,
  persistent: boolean,
): Promise<DaytonaCreate> {
  const options = config.options ?? {};
  await assertSnapshotBootable(config.controlPlane, config.snapshot);
  // No run identity: the sandbox outlives this run, and each exec lays its own over this env.
  const env = mergeSandboxEnv(config.envVars);
  const region = configString(options.region) ?? optionalEnv("DAYTONA_REGION");
  const registryImage = configString(options.image);

  return {
    ...(config.snapshot ? { snapshot: config.snapshot } : {}),
    ...(registryImage ? { registryImage: registryImage } : {}),
    options: {
      ...(region ? { region: region } : {}),
      ...(Object.keys(env).length > 0 ? { env: env } : {}),
      networkPolicy: await daytonaNetworkPolicy(config, reachesByeol(request)),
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

// Daytona enforces CIDRs only, so a workspace sandbox gets the Byeol host's addresses.
async function daytonaNetworkPolicy(
  config: SandboxExecutorConfig,
  mounts: boolean,
): Promise<NetworkPolicyInput> {
  const network = config.network ?? { mode: "deny-all" as const };
  if (network.mode === "allow-all") {
    return { blockAll: false };
  }
  const byeolCidrs = mounts ? await byeolMountCidrs() : [];
  if (network.mode === "deny-all") {
    return byeolCidrs.length > 0
      ? { blockAll: true, allowCidrs: byeolCidrs }
      : { blockAll: true };
  }
  if ((network.allowDomains?.length ?? 0) > 0) {
    logWarn(
      "daytona sandbox ignores restricted network domain allowlist; only CIDRs are enforced",
      {
        allowDomains: network.allowDomains?.length ?? 0,
      },
    );
  }

  const allowCidrs = [...(network.allowCidrs ?? []), ...byeolCidrs];

  return {
    blockAll: true,
    ...(allowCidrs.length > 0 ? { allowCidrs: allowCidrs } : {}),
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

// Every call: a restarted sandbox keeps its disk but loses its FUSE mounts. The token rides
// only this setup command's env, never the agent's. Answers the drain script.
// A started sandbox's mounts ship what they hold before the delete; a failure only logs.
async function drainBeforeRelease(
  client: DaytonaV2Client,
  externalId: string,
): Promise<void> {
  try {
    const sandbox = await client.get(externalId);
    if (sandbox.state !== "started") return;
    const drained = await sandbox.process.run(byeolDrainAllScript());
    if (!exitedCleanly(drained)) throw new Error(drained.output);
  } catch (error) {
    if (isSandboxGoneError(error) || isV0Gone(error)) return;
    logWarn("daytona workspace drain before release failed", {
      externalId: externalId,
      error: toErrorMessage(error),
    });
  }
}

async function mountWorkspace(
  sandbox: Sandbox,
  request: Pick<
    SandboxRunRequest,
    "namespace" | "workspaceRoot" | "metadata" | "mount"
  >,
  config: SandboxExecutorConfig,
): Promise<string | undefined> {
  if (!request.namespace) return undefined;
  const workspaceRoot = (request.workspaceRoot ?? "/mnt/workspaces").replace(
    /\/+$/,
    "",
  );
  const path = requiredWorkspacePath(request, workspaceRoot);
  const mountPath = shellQuote(path);
  const parent = shellQuote(posix.dirname(path));
  const mount = await byeolMount(
    config.storage,
    request.namespace,
    (): string => mountPath,
    mountAttribution(config, request),
    sandbox.id,
    request.mount?.root,
  );
  await executeDaytonaSetupCommand(
    sandbox,
    `sudo mkdir -p ${parent} ${mountPath} && sudo chown "$(id -u)":"$(id -g)" ${parent} ${mountPath}`,
  );
  const response = await sandbox.process.run(mount.script, { env: mount.env });
  if (!exitedCleanly(response)) {
    throw new Error(`Daytona workspace mount failed\n${response.output}`);
  }

  return mount.drain;
}

// Pulling a ref under the name it already has returns that image, so every create can pull.
async function pulledImageName(
  client: DaytonaV2Client,
  image: string,
): Promise<string> {
  const name = `broods-${createHash("sha256").update(image).digest("hex").slice(0, 24)}`;
  await client.images.pull(image, {
    name: name,
    timeoutSeconds: IMAGE_PULL_TIMEOUT_SECONDS,
  });

  return name;
}
