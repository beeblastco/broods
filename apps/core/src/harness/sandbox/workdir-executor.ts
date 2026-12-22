import { ClientError } from "@broods/convex/model/clientError";
import {
  Client,
  type CreateOptions,
  type Sandbox,
  SandboxError,
} from "@mv37/workdir";
import { optionalEnv } from "../../shared/env.ts";
import { toErrorMessage } from "../../shared/errors.ts";
import { assertPublicHttpsUrl } from "../../shared/http.ts";
import { waitUntil } from "../../shared/in-flight.ts";
import { logWarn } from "../../shared/log.ts";
import { stripTrailingSlashes } from "../../shared/paths.ts";
import {
  type SandboxRunMetadata,
  workdirResources,
} from "../../shared/sandbox-sizes.ts";
import {
  MAX_CONCURRENT_BACKGROUND_JOBS,
  outlivedMaxLifetime,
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
  parseJobStatus,
  statusScript,
  stopScript,
} from "./jobs.ts";
import {
  afterRemount,
  byeolDrainAllScript,
  byeolFlushAllScript,
  byeolHostCidr,
  byeolMount,
  byeolMountHost,
  byeolUnmountAllScript,
  revokeSandboxTokens,
  withDrain,
  withoutMounts,
  WRITES_LOST_EXIT,
} from "./byeol-mount.ts";
import { drainBeforeRelease, type DrainResult } from "./release-drain.ts";
import { mountAttribution } from "./s3-mount.ts";
import type {
  SandboxBackgroundRequest,
  SandboxExecutor,
  SandboxExecutorConfig,
  SandboxInstanceInfo,
  SandboxJobHandle,
  SandboxJobLogs,
  SandboxJobRequest,
  SandboxJobStatus,
  SandboxNetworkConfig,
  SandboxReleaseRequest,
  SandboxReservationRef,
  SandboxRunRequest,
  SandboxRunResult,
  SandboxSnapshotResult,
} from "./types.ts";
import { queueMirrorUpsert } from "./mirror-writes.ts";
import {
  assertSnapshotBootable,
  configuredSandboxSpecs,
  configString,
  isSandboxGoneError,
  mergeSandboxEnv,
  meterEphemeralSandbox,
  SandboxCapacityError,
  SandboxGoneError,
  sandboxReservationKey,
  shellQuote,
  truncateText,
  workspacePath,
} from "./utils.ts";

const DEFAULT_WORKSPACE_ROOT = "/mnt/workspaces";

// workdir answers an out-of-range auto_stop with a 400; clamp so a legal config still creates.
const AUTO_STOP_MIN_SECONDS = 30;
const AUTO_STOP_MAX_SECONDS = 60 * 60;

// workdir refuses a second resume while one runs (409), so parallel calls share it.
// Core runs one replica, so an in-memory map sees every caller.
const resumesInFlight = new Map<string, Promise<void>>();

// The SDK sets no request timeout, so a hung host would hold a tool call until fetch gives up.
const RECONNECT_BUDGET_MS = 60_000;

interface WorkdirPtyToken {
  token: string;
}

export interface WorkdirHarnessReservation {
  readonly sandbox: Sandbox;
  readonly isFirstCreate: boolean;
}

export class WorkdirSandboxExecutor implements SandboxExecutor {
  readonly #config: SandboxExecutorConfig;
  readonly #client: Client;

  constructor(config: SandboxExecutorConfig) {
    this.#config = config;
    this.#client = workdirClient(config);
  }

  // A `shared` machine survives a failed first setup; the unset onCreate marker retries it.
  async acquireHarnessReservation(request: {
    reservationKey: string;
    abortSignal?: AbortSignal;
    metadata?: SandboxRunMetadata;
    shared?: boolean;
  }): Promise<WorkdirHarnessReservation> {
    request.abortSignal?.throwIfAborted();
    if (!this.#persistent(request)) {
      throw new Error(
        "Harness sessions require a persistent workdir sandbox reservation key",
      );
    }
    const reservation = await this.#acquireWithState(request);
    try {
      await this.#runLifecycle(
        reservation.sandbox,
        this.#workDir(request.reservationKey),
      );
    } catch (error) {
      if (reservation.isFirstCreate && request.shared !== true) {
        await this.release(request).catch(() => {});
      }
      throw error;
    }
    request.abortSignal?.throwIfAborted();

    return reservation;
  }

  async resumeHarnessReservation(request: {
    reservationKey: string;
    abortSignal?: AbortSignal;
    metadata?: SandboxRunMetadata;
  }): Promise<Sandbox> {
    request.abortSignal?.throwIfAborted();
    if (!this.#persistent(request)) {
      throw new Error(
        "Harness sessions require a persistent workdir sandbox reservation key",
      );
    }
    const externalId = await getSandboxExternalId(
      "sandbox",
      request.reservationKey,
    );
    if (!externalId) {
      throw new SandboxGoneError(
        "no reserved workdir sandbox for this Harness session",
      );
    }
    const sandbox = await this.#reconnect(externalId);
    await this.#runLifecycle(sandbox, this.#workDir(request.reservationKey));
    await saveSandboxInstance(
      "sandbox",
      request.reservationKey,
      externalId,
      this.#config.controlPlane?.accountId,
      this.#config.controlPlane?.releaseAfterIdleSeconds,
    ).catch(() => {});
    void queueMirrorUpsert({
      controlPlane: this.#config.controlPlane,
      provider: "sandbox",
      reservationKey: request.reservationKey,
      externalId: externalId,
      metadata: request.metadata,
    });
    request.abortSignal?.throwIfAborted();

    return sandbox;
  }

  async run(request: SandboxRunRequest): Promise<SandboxRunResult> {
    const startedAt = Date.now();
    const persistent = this.#persistent(request);
    const { sandbox } = await this.#acquireWithState(request);
    const endMeter = persistent
      ? undefined
      : meterEphemeralSandbox(
          this.#config.controlPlane,
          "sandbox",
          sandbox.id,
          request.metadata,
          () => configuredSandboxSpecs(this.#config),
        );

    try {
      return await withDrain(async (drainWith) => {
        const mount = await this.#ensureMount(sandbox, request);
        // The sandbox is deleted next, so what the mount holds must reach Byeol first.
        if (!persistent && mount)
          drainWith(() => this.#drain(sandbox, mount.drain));
        if (persistent)
          await this.#runLifecycle(
            sandbox,
            this.#workDir(sandboxReservationKey(request)!),
          );
        const cwd = request.namespace
          ? workspacePath(request, this.#workspaceRoot())
          : undefined;
        // The workdir API has no exec timeout, so the command carries its own.
        const execStartedAt = Date.now();
        const result = await sandbox.exec(
          `timeout -k 5 ${request.timeoutSeconds} bash -c ${shellQuote(afterRemount(mount?.stderr ?? "", request.code))}`,
          {
            ...(cwd ? { cwd: cwd } : {}),
            env: mergeSandboxEnv(this.#config.envVars, {
              principal: request.principal,
            }),
          },
        );
        const stdout = truncateText(
          result.stdout ?? "",
          request.outputLimitBytes,
        );
        const stderr = truncateText(
          result.stderr ?? "",
          request.outputLimitBytes,
        );

        // 124/137 are timeout's TERM/KILL; before the deadline, the command's own exit or an OOM.
        const pastDeadline =
          Date.now() - execStartedAt >= request.timeoutSeconds * 1000;
        const timedOut =
          pastDeadline &&
          (result.exit_code === 124 || result.exit_code === 137);

        return {
          ok: result.exit_code === 0,
          runtime: "bash",
          exitCode: timedOut ? null : result.exit_code,
          stdout: stdout.value,
          stderr: stderr.value,
          durationMs: Date.now() - startedAt,
          truncated: stdout.truncated || stderr.truncated,
          timedOut: timedOut,
          provider: "sandbox",
        };
      });
    } finally {
      // Off the tool clock, but shutdown drains it: workdir has no TTL to reap a stranded VM.
      if (!persistent) {
        waitUntil(
          sandbox.delete().then(
            (): void => endMeter?.(),
            (error: unknown): void => {
              logWarn("workdir sandbox delete failed", {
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
    const { sandbox } = await this.#acquireWithState(request);
    const mount = await this.#ensureMount(sandbox, request);
    await this.#runLifecycle(sandbox, this.#workDir(ns));
    const jobId = request.jobId;
    const script = launchScript(
      this.#jobsDir(ns),
      jobId,
      this.#workDir(ns),
      afterRemount(mount?.stderr ?? "", request.code),
      {
        maxConcurrentJobs: MAX_CONCURRENT_BACKGROUND_JOBS,
        ...(request.callback ? { callback: request.callback } : {}),
      },
    );
    const result = await sandbox.exec(script, {
      env: {
        ...mergeSandboxEnv(this.#config.envVars),
        ...callbackEnv(request.callback),
      },
    });
    if (result.exit_code !== 0) {
      throw new Error(
        result.stderr || result.stdout || "failed to launch background job",
      );
    }

    return { jobId: jobId, externalId: sandbox.id };
  }

  async jobStatus(request: SandboxJobRequest): Promise<SandboxJobStatus> {
    const { sandbox, jobsDir } = await this.#jobContext(request);

    return parseJobStatus(
      request.jobId,
      await this.#shell(sandbox, statusScript(jobsDir, request.jobId)),
    );
  }

  async jobLogs(request: SandboxJobRequest): Promise<SandboxJobLogs> {
    const bytes = request.outputLimitBytes ?? 64 * 1024;
    const { sandbox, jobsDir } = await this.#jobContext(request);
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
    const { sandbox, jobsDir } = await this.#jobContext(request);
    await this.#shell(sandbox, stopScript(jobsDir, request.jobId));

    return parseJobStatus(
      request.jobId,
      await this.#shell(sandbox, statusScript(jobsDir, request.jobId)),
    );
  }

  async suspend(request: SandboxReservationRef): Promise<void> {
    const sandbox = await this.#reserved(request);
    if (!sandbox) return;
    // Paused, a mount answers no other writer and loses its unsent writes. The next command says
    // what is already lost, so only what could still be saved stops the pause.
    if (mapWorkdirState(sandbox.state) === "running") {
      const flushed = await sandbox.exec(byeolFlushAllScript());
      if (flushed.exit_code !== 0 && flushed.exit_code !== WRITES_LOST_EXIT)
        throw new Error(
          flushed.stderr || flushed.stdout || "workdir workspace flush failed",
        );
    }
    await sandbox.pause();
  }

  async resume(request: SandboxReservationRef): Promise<void> {
    const sandbox = await this.#reserved(request);
    if (sandbox) await resumeWithClock(sandbox);
  }

  async snapshot(
    request: SandboxReservationRef,
  ): Promise<SandboxSnapshotResult> {
    const sandbox = await this.#reserved(request);
    if (!sandbox)
      throw new ClientError(
        "no reserved workdir sandbox to snapshot for this workspace",
        "not_found",
      );
    const data = await withoutMounts(sandbox.id, async () => {
      await this.#drain(sandbox, byeolUnmountAllScript(this.#workspaceRoot()));

      return (await sandbox.snapshot()) as Record<string, unknown>;
    });
    const snapshotId = configString(data.id) ?? configString(data.snapshot_id);
    if (!snapshotId) throw new Error("workdir snapshot did not return an id");
    const externalImageId =
      configString(data.image_id) ?? configString(data.image);

    return {
      snapshotId: snapshotId,
      ...(externalImageId ? { externalImageId: externalImageId } : {}),
    };
  }

  async getInstanceInfo(
    request: SandboxReservationRef,
  ): Promise<SandboxInstanceInfo | null> {
    const externalId = await this.#reservedId(request);
    if (!externalId) return null;
    try {
      const sandbox = await this.#client.sandboxes.get(externalId);
      const state = mapWorkdirState(sandbox.state);

      return {
        externalId: externalId,
        state: state,
        errorMessage:
          state === "error" ? workdirRecordError(sandbox) : undefined,
      };
    } catch (err) {
      if (isSandboxGoneError(err))
        return { externalId: externalId, state: "terminating" };
      throw err;
    }
  }

  async release(request: SandboxReleaseRequest): Promise<void> {
    const key = sandboxReservationKey(request);
    if (!key) return;
    const externalId =
      request.expectedExternalId ??
      (await getSandboxExternalId("sandbox", key));
    if (!externalId) return;
    try {
      const sandbox = await this.#client.sandboxes.get(externalId);
      const state = mapWorkdirState(sandbox.state);
      if (state === "running")
        await drainBeforeRelease(
          request,
          "sandbox",
          externalId,
          this.#config.controlPlane?.accountId,
          async (): Promise<DrainResult> => {
            const drained = await sandbox.exec(
              byeolDrainAllScript(this.#workspaceRoot()),
            );

            return {
              exitCode: drained.exit_code,
              output: drained.stderr || drained.stdout || "",
            };
          },
        );
      // workdir keeps the record of a deleted sandbox and refuses a second delete.
      if (state !== "terminating") await sandbox.delete();
    } catch (err) {
      if (!isSandboxGoneError(err)) throw err;
    }
    await revokeSandboxTokens(request.namespace ?? key, externalId);
    await deleteSandboxInstance(
      "sandbox",
      key,
      this.#config.controlPlane?.accountId,
      externalId,
    ).catch(() => {});
  }

  #options(): Record<string, unknown> {
    return this.#config.options ?? {};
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
        "background jobs require a persistent workdir sandbox reservation key",
      );
    }

    return sandboxReservationKey(request)!;
  }

  #workspaceRoot(): string {
    return stripTrailingSlashes(
      configString(this.#options().workspaceRoot) ?? DEFAULT_WORKSPACE_ROOT,
    );
  }

  #workDir(namespace: string): string {
    return `${this.#workspaceRoot()}/${namespace}`;
  }

  #jobsDir(reservationKey: string): string {
    return `${this.#workspaceRoot()}/.fp-jobs/${reservationKey}`;
  }

  #mountPath(request: { namespace?: string; workspaceRoot?: string }): string {
    const root = (request.workspaceRoot ?? this.#workspaceRoot()).replace(
      /\/+$/,
      "",
    );

    return `${root}/${request.namespace}`;
  }

  #createOptions(
    request: { namespace?: string; workspaceRoot?: string },
    persistent: boolean,
  ): CreateOptions {
    const options = this.#options();
    const startup: Record<string, unknown> = {};
    const network = workdirNetwork(this.#config.network, !!request.namespace);
    if (network) startup.network = network;

    const image = configString(this.#config.snapshot);

    return {
      ...(workdirResources(this.#config)
        ? { resources: workdirResources(this.#config) }
        : {}),
      ...(image ? { image: image } : {}),
      ...(configString(options.imageVersion)
        ? { image_version: configString(options.imageVersion) }
        : {}),
      ...(options.docker === true ? { docker: { enabled: true } } : {}),
      ...(persistent
        ? {
            auto_stop_seconds: Math.min(
              Math.max(
                resolveSandboxLifecycle(this.#config.lifecycle)
                  .idleTimeoutSeconds,
                AUTO_STOP_MIN_SECONDS,
              ),
              AUTO_STOP_MAX_SECONDS,
            ),
          }
        : {}),
      ...(Object.keys(startup).length > 0 ? { startup: startup } : {}),
    };
  }

  async #reservedId(
    request: SandboxReservationRef,
  ): Promise<string | undefined> {
    const key = sandboxReservationKey(request);
    if (!key) return undefined;

    return (await getSandboxExternalId("sandbox", key)) ?? undefined;
  }

  async #reserved(
    request: SandboxReservationRef,
  ): Promise<Sandbox | undefined> {
    const externalId = await this.#reservedId(request);

    return externalId ? this.#client.sandboxes.get(externalId) : undefined;
  }

  async #create(options: CreateOptions): Promise<Sandbox> {
    // One workdir host serves every account, so an image id alone would boot anyone's snapshot.
    await assertSnapshotBootable(this.#config.controlPlane, options.image);
    try {
      return await this.#client.sandboxes.create(options);
    } catch (error) {
      if (
        error instanceof SandboxError &&
        (error.status === 429 || error.status === 503)
      ) {
        throw new SandboxCapacityError(error.message);
      }
      throw error;
    }
  }

  async #acquireWithState(
    request:
      | SandboxRunRequest
      | { namespace?: string; reservationKey?: string },
  ): Promise<WorkdirHarnessReservation> {
    if (!this.#persistent(request)) {
      return {
        sandbox: await this.#create(this.#createOptions(request, false)),
        isFirstCreate: true,
      };
    }
    const ns = sandboxReservationKey(request)!;
    const reserved = await getSandboxReservationRecord("sandbox", ns);
    const expired =
      reserved !== null &&
      outlivedMaxLifetime(
        resolveSandboxLifecycle(this.#config.lifecycle),
        reserved.claimedAt,
      );
    if (expired) {
      // Not caught: a failed delete would leak the old sandbox once the new one claims the key.
      await this.release({
        namespace: request.namespace,
        reservationKey: ns,
        expectedExternalId: reserved.externalId,
      });
    }
    const externalId = expired ? null : (reserved?.externalId ?? null);
    if (externalId) {
      try {
        const sandbox = await this.#reconnect(externalId);
        void saveSandboxInstance(
          "sandbox",
          ns,
          externalId,
          this.#config.controlPlane?.accountId,
          this.#config.controlPlane?.releaseAfterIdleSeconds,
        ).catch(() => {});
        void queueMirrorUpsert({
          controlPlane: this.#config.controlPlane,
          provider: "sandbox",
          reservationKey: ns,
          externalId: externalId,
          metadata: "metadata" in request ? request.metadata : undefined,
        });

        return { sandbox: sandbox, isFirstCreate: false };
      } catch (error) {
        // Only a gone sandbox is recreated; on a transient error the live one would be orphaned.
        if (!isSandboxGoneError(error)) throw error;
        await this.release({
          namespace: request.namespace,
          reservationKey: ns,
          expectedExternalId: externalId,
        });
      }
    }
    const created = await this.#create(this.#createOptions(request, true));
    try {
      if (
        await claimSandboxInstance(
          "sandbox",
          ns,
          created.id,
          this.#config.controlPlane?.accountId,
          this.#config.controlPlane?.releaseAfterIdleSeconds,
        )
      ) {
        void queueMirrorUpsert({
          controlPlane: this.#config.controlPlane,
          provider: "sandbox",
          reservationKey: ns,
          externalId: created.id,
          metadata: "metadata" in request ? request.metadata : undefined,
          options: { specs: configuredSandboxSpecs(this.#config) },
        });

        return { sandbox: created, isFirstCreate: true };
      }
    } catch (error) {
      // The claim may have committed even though it rejected.
      await Promise.allSettled([
        created.delete(),
        deleteSandboxInstance(
          "sandbox",
          ns,
          this.#config.controlPlane?.accountId,
          created.id,
        ),
      ]);
      throw error;
    }
    const winner = await getSandboxExternalId("sandbox", ns);
    await created.delete().catch((error: unknown): void => {
      logWarn("workdir sandbox delete failed", {
        sandboxId: created.id,
        error: toErrorMessage(error),
      });
    });
    if (!winner)
      throw new Error("failed to reserve workdir sandbox (lost create race)");

    return {
      sandbox: await this.#reconnect(winner),
      isFirstCreate: false,
    };
  }

  async #reconnect(externalId: string): Promise<Sandbox> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject): void => {
      timer = setTimeout((): void => {
        reject(
          new Error(
            `workdir host did not answer a reconnect to sandbox ${externalId} within ${RECONNECT_BUDGET_MS / 1000}s; it may still be resuming, try again`,
          ),
        );
      }, RECONNECT_BUDGET_MS);
    });
    try {
      return await Promise.race([this.#reconnectStored(externalId), expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  // `stopped` does not auto-resume on exec. `failed` answers 409 to all but delete, and a
  // `deleted` record to everything, so both count as gone.
  async #reconnectStored(externalId: string): Promise<Sandbox> {
    // The host reports a resume in flight as `resuming`, which the state check would pass.
    await resumesInFlight.get(externalId);
    const sandbox = await this.#client.sandboxes.get(externalId);
    const state = mapWorkdirState(sandbox.state);
    if (state === "error" || state === "terminating") {
      const reason = workdirRecordError(sandbox);
      throw new SandboxGoneError(
        `workdir sandbox ${externalId} is ${sandbox.state}${reason ? `: ${reason}` : ""}`,
      );
    }
    if (sandbox.state === "stopped" || sandbox.state === "standby") {
      await resumeWithClock(sandbox);
    }

    return sandbox;
  }

  async #jobContext(
    request: SandboxJobRequest,
  ): Promise<{ sandbox: Sandbox; jobsDir: string }> {
    const key = sandboxReservationKey(request);
    if (!key)
      throw new Error(
        "job operations require a persistent sandbox reservation key",
      );
    const externalId = await getSandboxExternalId("sandbox", key);
    if (!externalId)
      throw new Error("no reserved workdir sandbox for this workspace");

    return {
      sandbox: await this.#reconnect(externalId),
      jobsDir: this.#jobsDir(key),
    };
  }

  async #shell(sandbox: Sandbox, cmd: string): Promise<string> {
    return (await sandbox.exec(cmd)).stdout ?? "";
  }

  async #runLifecycle(sandbox: Sandbox, workDir: string): Promise<void> {
    const script = lifecycleScript(
      workDir,
      this.#config.onCreate,
      this.#config.onResume,
    );
    if (!script) return;
    const result = await sandbox.exec(script);
    if (result.exit_code !== 0) {
      throw new Error(
        result.stderr || result.stdout || "workdir lifecycle hook failed",
      );
    }
  }

  async #drain(sandbox: Sandbox, drain: string): Promise<void> {
    const result = await sandbox.exec(drain);
    if (result.exit_code !== 0)
      throw new Error(
        result.stderr || result.stdout || "workdir workspace drain failed",
      );
  }

  // Its own exec, so the mount token never reaches the command's env. Answers the drain script and
  // what the mount said.
  async #ensureMount(
    sandbox: Sandbox,
    request: Pick<
      SandboxRunRequest,
      "namespace" | "workspaceRoot" | "metadata"
    >,
  ): Promise<{ drain: string; stderr: string } | undefined> {
    if (!request.namespace) return undefined;
    const mount = await byeolMount(
      this.#config.storage,
      request.namespace,
      (): string => shellQuote(this.#mountPath(request)),
      mountAttribution(this.#config, request),
      sandbox.id,
    );
    const result = await sandbox.exec(mount.script, { env: mount.env });
    if (result.exit_code !== 0) {
      throw new Error(
        result.stderr || result.stdout || "workdir workspace mount failed",
      );
    }

    return { drain: mount.drain, stderr: result.stderr ?? "" };
  }
}

function workdirConnection(config: SandboxExecutorConfig): {
  baseUrl: string;
  apiKey: string;
} {
  const options = config.options ?? {};
  const customBaseUrl = configString(options.workdirUrl);
  if (customBaseUrl) {
    assertPublicHttpsUrl(customBaseUrl, "config.options.workdirUrl");
  }
  const baseUrl = customBaseUrl ?? optionalEnv("WORKDIR_URL");
  if (!baseUrl) {
    throw new Error(
      "workdir sandbox requires config.options.workdirUrl or the WORKDIR_URL environment variable",
    );
  }
  const customApiKey = configString(options.apiKey);
  if (customBaseUrl && !customApiKey) {
    throw new ClientError(
      "config.options.apiKey is required when config.options.workdirUrl is set",
    );
  }

  return {
    baseUrl: baseUrl,
    apiKey: customApiKey ?? optionalEnv("WORKDIR_API_KEY") ?? "",
  };
}

// The host mints a one-time PTY token, so a terminal ticket never carries the API key.
export async function workdirTerminalTarget(
  config: SandboxExecutorConfig,
  externalId: string,
): Promise<{ url: string; authorization: string }> {
  const { baseUrl, apiKey } = workdirConnection(config);
  const sandboxUrl = `${stripTrailingSlashes(baseUrl)}/v1/sandboxes/${encodeURIComponent(externalId)}`;
  const response = await fetch(`${sandboxUrl}/pty-token`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}` },
    redirect: "manual",
  });
  if (response.status >= 300 && response.status < 400) {
    throw new ClientError(
      "The workdir host answered the terminal token request with a redirect; set the workdir URL to its final address",
      "conflict",
    );
  }
  if (response.status === 404 || response.status === 405) {
    throw new ClientError(
      "The workdir host does not issue terminal tokens; update the workdir host to open a live terminal",
      "conflict",
    );
  }
  if (!response.ok) {
    throw new Error(
      `workdir terminal token request failed with ${response.status}`,
    );
  }
  const minted = (await response.json()) as WorkdirPtyToken;

  return {
    url: `${sandboxUrl.replace(/^http/, "ws")}/pty`,
    authorization: `Bearer ${minted.token}`,
  };
}

function workdirClient(config: SandboxExecutorConfig): Client {
  const { baseUrl, apiKey } = workdirConnection(config);

  return new Client(baseUrl, apiKey);
}

// A workspace sandbox always reaches the Byeol server it mounts from.
function workdirNetwork(
  network: SandboxNetworkConfig | undefined,
  mounts: boolean,
): Record<string, unknown> | undefined {
  if (!network) return undefined;
  if (network.mode === "allow-all") return { egress: "default" };
  const listed: Omit<SandboxNetworkConfig, "mode"> =
    network.mode === "deny-all" ? {} : network;
  const byeol = mounts ? byeolMountHost() : undefined;
  const domains = [
    ...(listed.allowDomains ?? []),
    ...(byeol && !byeol.ip ? [byeol.host] : []),
  ];
  const allow = [
    ...domains.map((value) => ({ type: "domain", value: value })),
    ...(listed.allowCidrs ?? []),
    ...(byeol?.ip ? [byeolHostCidr(byeol)] : []),
  ];
  if (allow.length === 0) return { egress: "none" };

  return { egress: "allowlist", allow: allow };
}

function mapWorkdirState(state: unknown): SandboxInstanceInfo["state"] {
  switch (state) {
    case "running":
    case "creating":
    case "resuming":
      return "running";
    case "stopped":
    case "standby":
    case "stopping":
      return "suspended";
    case "deleting":
    case "deleted":
      return "terminating";
    case "failed":
      return "error";
    default:
      return "unknown";
  }
}

// A resumed guest's clock stays where it stopped and the image runs no time sync,
// so every certificate and signed request it checks or makes is judged by a stale clock.
// Best effort: a throw here would reach #acquireWithState, which deletes a "gone" sandbox.
function resumeWithClock(sandbox: Sandbox): Promise<void> {
  const pending = resumesInFlight.get(sandbox.id);
  if (pending) return pending;
  const resume = (async (): Promise<void> => {
    await sandbox.resume();
    try {
      const result = await sandbox.exec(clockScript());
      if (result.exit_code !== 0)
        throw new Error(result.stderr || result.stdout);
    } catch (error) {
      logWarn("workdir sandbox clock sync failed", {
        sandboxId: sandbox.id,
        error: toErrorMessage(error),
      });
    }
  })().finally((): void => {
    resumesInFlight.delete(sandbox.id);
  });
  resumesInFlight.set(sandbox.id, resume);

  return resume;
}

function clockScript(): string {
  return `date -u -s @${Math.floor(Date.now() / 1000)} >/dev/null`;
}

// The SDK types `data` private, and a failed sandbox's `error` in it has no getter.
function workdirRecordError(sandbox: Sandbox): string | undefined {
  const record = sandbox as unknown as { data?: { error?: unknown } };

  return configString(record.data?.error);
}
