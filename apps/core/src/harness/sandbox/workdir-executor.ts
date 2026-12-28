import { posix } from "node:path";
import { ClientError } from "@broods/convex/model/clientError";
import {
  Client,
  type CreateOptions,
  type Sandbox,
  SandboxError,
} from "@mv37/workdir";
import { optionalEnv } from "../../shared/env.ts";
import { toErrorMessage } from "../../shared/errors.ts";
import { assertPublicHttpsUrl, publicHostFetch } from "../../shared/http.ts";
import { waitUntil } from "../../shared/in-flight.ts";
import { logWarn } from "../../shared/log.ts";
import { stripTrailingSlashes } from "../../shared/paths.ts";
import {
  positiveNumber,
  type SandboxRunMetadata,
  type SandboxSpecs,
  workdirResources,
} from "../../shared/sandbox-sizes.ts";
import {
  MAX_CONCURRENT_BACKGROUND_JOBS,
  outlivedMaxLifetime,
  resolveSandboxLifecycle,
} from "../../shared/sandbox.ts";
import type { TerminalTicket } from "../../shared/terminal-ticket.ts";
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
  type ResolvedS3Mount,
  executorS3Context,
  freshMountScript,
  mountRoleArn,
  resolveS3Mount,
  resolveS3MountIdentity,
} from "./s3-mount.ts";
import type {
  SandboxBackgroundRequest,
  SandboxExecutor,
  SandboxExecutorConfig,
  SandboxInstanceInfo,
  SandboxJobHandle,
  SandboxJobLogs,
  SandboxJobRead,
  SandboxJobReadRequest,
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
  assertNamesWorkspace,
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

const DEFAULT_WORKSPACE_ROOT = "/mnt/workspaces";
const DEFAULT_S3_SECRET_NAMES = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"];

// workdir answers an out-of-range auto_stop with a 400; clamp so a legal config still creates.
const AUTO_STOP_MIN_SECONDS = 30;
const AUTO_STOP_MAX_SECONDS = 60 * 60;

// workdir refuses a second resume while one runs (409), so parallel calls share it.
// Core runs one replica, so an in-memory map sees every caller.
const resumesInFlight = new Map<string, Promise<void>>();

// The SDK sets no request timeout, so a hung host would hold a tool call until fetch gives up.
const RECONNECT_BUDGET_MS = 60_000;

interface WorkdirErrorBody {
  error?: { code?: string; message?: string };
}

type WorkdirHttpRequest = (
  method: string,
  path: string,
  body?: unknown,
) => Promise<unknown>;

interface WorkdirRecord {
  error?: unknown;
  /** `cpu` is a label: "0.5 shared vCPU". */
  resources?: { cpu?: string; disk_gb?: unknown; memory_mb?: unknown };
}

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
    let sandbox: Sandbox;
    try {
      sandbox = await this.#reconnect(externalId);
    } catch (error) {
      // The caller starts a new conversation on this class, so the host must confirm it first.
      await this.#retireGone(request.reservationKey, externalId, error);
      throw new SandboxGoneError(toErrorMessage(error), { cause: error });
    }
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
      options: { specs: workdirSpecs(sandbox) },
    });
    request.abortSignal?.throwIfAborted();

    return sandbox;
  }

  async run(request: SandboxRunRequest): Promise<SandboxRunResult> {
    const startedAt = Date.now();
    const persistent = this.#persistent(request);
    const execMount = this.#s3MountStrategy(request) === "exec";
    const ephemeralMount =
      execMount && !persistent
        ? resolveS3Mount(executorS3Context(this.#config, request))
        : undefined;
    void ephemeralMount?.catch((): void => {});
    const { sandbox, isFirstCreate } = await this.#acquireWithState(request);
    const endMeter = persistent
      ? undefined
      : meterEphemeralSandbox(
          this.#config.controlPlane,
          "sandbox",
          sandbox.id,
          request.metadata,
          () => workdirSpecs(sandbox),
        );

    try {
      if (execMount)
        await this.#ensureS3Mount(
          sandbox,
          request,
          isFirstCreate,
          ephemeralMount,
        );
      if (persistent)
        await this.#runLifecycle(
          sandbox,
          this.#workDir(sandboxReservationKey(request, this.#config)!),
        );
      const cwd = request.namespace
        ? workspacePath(request, this.#workspaceRoot())
        : undefined;
      // The workdir API has no exec timeout, so the command carries its own.
      const execStartedAt = Date.now();
      const result = await sandbox.exec(
        `timeout -k 5 ${request.timeoutSeconds} bash -c ${shellQuote(request.code)}`,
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

      // 124/137 are timeout's TERM/KILL, but before the deadline the command's own exit or an OOM.
      const pastDeadline =
        Date.now() - execStartedAt >= request.timeoutSeconds * 1000;
      const timedOut =
        pastDeadline && (result.exit_code === 124 || result.exit_code === 137);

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
      }
    }
  }

  async runBackground(
    request: SandboxBackgroundRequest,
  ): Promise<SandboxJobHandle> {
    const ns = this.#requirePersistent(request);
    const { sandbox, isFirstCreate } = await this.#acquireWithState(request);
    if (this.#s3MountStrategy(request) === "exec")
      await this.#ensureS3Mount(sandbox, request, isFirstCreate);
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

  async readJob(request: SandboxJobReadRequest): Promise<SandboxJobRead> {
    const sandbox = await this.#lookUp(request.externalId).catch(
      (error: unknown): never => {
        throw hostAnswersGone(error)
          ? new SandboxGoneError(toErrorMessage(error))
          : error;
      },
    );
    const state = mapWorkdirState(sandbox.state);
    if (state === "error" || state === "terminating") {
      throw new SandboxGoneError(
        `workdir sandbox ${request.externalId} is ${sandbox.state}`,
      );
    }
    if (state !== "running") {
      return { state: "suspended", chunk: Buffer.alloc(0) };
    }
    if (request.machineOnly) {
      return { state: "running", chunk: Buffer.alloc(0) };
    }
    const read = parseJobRead(
      request.jobId,
      await this.#shell(
        sandbox,
        readScript(this.#jobsDir(request.reservationKey), request),
      ),
    );
    void queueMirrorUpsert({
      controlPlane: this.#config.controlPlane,
      provider: "sandbox",
      reservationKey: request.reservationKey,
      externalId: request.externalId,
    });

    return read;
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
    if (sandbox) await sandbox.pause();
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
    const data = (await sandbox.snapshot()) as Record<string, unknown>;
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
      const sandbox = await this.#lookUp(externalId);
      const state = mapWorkdirState(sandbox.state);

      return {
        externalId: externalId,
        state: state,
        errorMessage:
          state === "error" ? workdirRecordError(sandbox) : undefined,
      };
    } catch (err) {
      if (hostAnswersGone(err))
        return { externalId: externalId, state: "terminating" };
      throw err;
    }
  }

  async release(request: SandboxReleaseRequest): Promise<void> {
    const key = sandboxReservationKey(request, this.#config);
    if (!key) return;
    const externalId =
      request.expectedExternalId ??
      (await getSandboxExternalId("sandbox", key));
    if (!externalId) return;
    try {
      await this.#deleteFromHost(await this.#lookUp(externalId));
    } catch (err) {
      if (!hostAnswersGone(err)) throw err;
    }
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
        "background jobs require a persistent workdir sandbox reservation key",
      );
    }

    return sandboxReservationKey(request, this.#config)!;
  }

  #workspaceRoot(): string {
    return stripTrailingSlashes(
      configString(this.#options().workspaceRoot) ?? DEFAULT_WORKSPACE_ROOT,
    );
  }

  #workDir(key: string): string {
    return `${this.#workspaceRoot()}/${keyNamespace(key)}`;
  }

  #jobsDir(key: string): string {
    return `${this.#workspaceRoot()}/.fp-jobs/${keyNamespace(key)}`;
  }

  // `exec` passes scoped credentials per call, which workdir's org-global secrets cannot hold.
  // Keyed on namespace, not `storage`: a managed workspace carries no storage block.
  #s3MountStrategy(request: {
    namespace?: string;
  }): "none" | "exec" | "declarative" {
    if (!request.namespace && this.#options().mountAwsS3Buckets !== true)
      return "none";

    return this.#config.storage?.auth?.type === "r2" ||
      mountRoleArn(this.#config.storage)
      ? "exec"
      : "declarative";
  }

  #mountPath(request: { namespace?: string; workspaceRoot?: string }): string {
    const root = (request.workspaceRoot ?? this.#workspaceRoot()).replace(
      /\/+$/,
      "",
    );

    return `${root}/${request.namespace}`;
  }

  #s3Mounts(request: {
    namespace?: string;
    workspaceRoot?: string;
  }): CreateOptions["mounts"] | undefined {
    if (this.#s3MountStrategy(request) !== "declarative") return undefined;
    const { bucket, prefix, region, endpoint } = resolveS3MountIdentity(
      executorS3Context(this.#config, request),
    );

    return [
      {
        type: "s3",
        bucket: bucket,
        mount_path: this.#mountPath(request),
        read_only: false,
        ...(prefix ? { prefix: prefix } : {}),
        ...(region ? { region: region } : {}),
        ...(endpoint ? { endpoint: endpoint } : {}),
      },
    ];
  }

  #createOptions(
    request: { namespace?: string; workspaceRoot?: string },
    persistent: boolean,
  ): CreateOptions {
    const options = this.#options();
    const mounts = this.#s3Mounts(request);

    const network = workdirNetwork(this.#config.network);
    // The host mounts from inside the sandbox and goes on without the mount when that fails.
    if (mounts && network.egress === "none")
      throw new ClientError(
        "This sandbox has no internet, so it cannot reach its workspace's bucket: set network.mode to allow-all, or to restricted with the bucket's host in allowDomains",
      );
    const startup: Record<string, unknown> = { network: network };
    if (mounts) startup.secrets = s3SecretNames(options);

    const image = configString(this.#config.snapshot);

    return {
      ...(workdirResources(this.#config)
        ? { resources: workdirResources(this.#config) }
        : {}),
      ...(image ? { image: image } : {}),
      ...(configString(options.imageVersion)
        ? { image_version: configString(options.imageVersion) }
        : {}),
      ...(mounts ? { mounts: mounts } : {}),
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
      startup: startup,
    };
  }

  async #reservedId(
    request: SandboxReservationRef,
  ): Promise<string | undefined> {
    const key = sandboxReservationKey(request, this.#config);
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
    const ns = sandboxReservationKey(request, this.#config)!;
    const reserved = await getSandboxReservationRecord("sandbox", ns);
    const expired =
      reserved !== null &&
      outlivedMaxLifetime(
        resolveSandboxLifecycle(this.#config.lifecycle),
        reserved.claimedAt,
      );
    if (expired) {
      assertNamesWorkspace(request, ns);
      // Not caught: a failed delete would leak the old sandbox once the new one claims the key.
      await this.release({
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
          options: { specs: workdirSpecs(sandbox) },
        });

        return { sandbox: sandbox, isFirstCreate: false };
      } catch (error) {
        // Only a gone sandbox is recreated; on a transient error the live one would be orphaned.
        if (!isSandboxGoneError(error)) throw error;
        assertNamesWorkspace(request, ns);
        await this.#retireGone(ns, externalId, error);
      }
    } else {
      assertNamesWorkspace(request, ns);
    }
    const created = await this.#create(this.#createOptions(request, true));
    const mirrorCreated = (): void => {
      void queueMirrorUpsert({
        controlPlane: this.#config.controlPlane,
        provider: "sandbox",
        reservationKey: ns,
        externalId: created.id,
        metadata: "metadata" in request ? request.metadata : undefined,
        options: { specs: workdirSpecs(created) },
      });
    };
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
        mirrorCreated();

        return { sandbox: created, isFirstCreate: true };
      }
    } catch (error) {
      // The claim may have committed despite the rejection. Its record goes only after the sandbox.
      await this.#deleteFromHost(created)
        .then(
          () =>
            deleteSandboxInstance(
              "sandbox",
              ns,
              this.#config.controlPlane?.accountId,
              created.id,
            ),
          (failure: unknown): void => {
            logWarn("workdir sandbox cleanup failed", {
              sandboxId: created.id,
              error: toErrorMessage(failure),
            });
            // Its owner needs the row to stop it. Convex refuses one that has no reservation.
            mirrorCreated();
          },
        )
        .catch(() => {});
      throw error;
    }
    await this.#deleteFromHost(created).catch((error: unknown): void => {
      logWarn("workdir sandbox delete failed", {
        sandboxId: created.id,
        error: toErrorMessage(error),
      });
    });
    const winner = await getSandboxExternalId("sandbox", ns);
    if (!winner)
      throw new Error("failed to reserve workdir sandbox (lost create race)");

    return {
      sandbox: await this.#reconnect(winner),
      isFirstCreate: false,
    };
  }

  /** Drops a stored sandbox the host itself calls gone; otherwise throws and keeps it. */
  async #retireGone(
    key: string,
    externalId: string,
    cause: unknown,
  ): Promise<void> {
    if (!isSandboxGoneError(cause)) throw cause;
    // `cause` can be a SandboxGoneError, which callers take as confirmed.
    const unconfirmed = new Error(
      `workdir did not confirm that sandbox ${externalId} is gone (${toErrorMessage(cause)}), so it is kept; try again`,
      { cause: cause },
    );
    let sandbox: Sandbox | undefined;
    try {
      sandbox = await this.#lookUp(externalId);
    } catch (error) {
      if (!hostAnswersGone(error)) throw unconfirmed;
    }
    if (sandbox) {
      const state = mapWorkdirState(sandbox.state);
      if (state !== "error" && state !== "terminating") throw unconfirmed;
      await this.#deleteFromHost(sandbox);
    }
    await deleteSandboxInstance(
      "sandbox",
      key,
      this.#config.controlPlane?.accountId,
      externalId,
    ).catch(() => {});
  }

  async #deleteFromHost(sandbox: Sandbox): Promise<void> {
    // workdir keeps the record of a deleted sandbox.
    if (mapWorkdirState(sandbox.state) === "terminating") return;
    try {
      await this.#withinReconnectBudget(sandbox.id, () => sandbox.delete());
    } catch (error) {
      // Also for one the host calls failed: a pause that went wrong can leave it running.
      if (!hostAnswersGone(error)) throw error;
    }
  }

  #lookUp(externalId: string): Promise<Sandbox> {
    return this.#withinReconnectBudget(externalId, () =>
      this.#client.sandboxes.get(externalId),
    );
  }

  #reconnect(externalId: string): Promise<Sandbox> {
    return this.#withinReconnectBudget(externalId, () =>
      this.#reconnectStored(externalId),
    );
  }

  async #withinReconnectBudget<Result>(
    externalId: string,
    call: () => Promise<Result>,
  ): Promise<Result> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject): void => {
      timer = setTimeout((): void => {
        reject(
          new Error(
            `workdir host did not answer for sandbox ${externalId} within ${RECONNECT_BUDGET_MS / 1000}s; it may still be busy, try again`,
          ),
        );
      }, RECONNECT_BUDGET_MS);
    });
    try {
      return await Promise.race([call(), expired]);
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
    const key = sandboxReservationKey(request, this.#config);
    if (!key)
      throw new Error(
        "job operations require a persistent sandbox reservation key",
      );
    const externalId = await getSandboxExternalId("sandbox", key);
    if (!externalId)
      throw new Error("no reserved workdir sandbox for this workspace");
    const sandbox = await this.#reconnect(externalId);
    void saveSandboxInstance(
      "sandbox",
      key,
      externalId,
      this.#config.controlPlane?.accountId,
      this.#config.controlPlane?.releaseAfterIdleSeconds,
    ).catch(() => {});

    return {
      sandbox: sandbox,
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

  // Never the harness's own broad credentials: any code the agent runs could read them.
  async #ensureS3Mount(
    sandbox: Sandbox,
    request: Pick<
      SandboxRunRequest,
      "namespace" | "workspaceRoot" | "metadata"
    >,
    isFirstCreate: boolean,
    minted?: Promise<ResolvedS3Mount>,
  ): Promise<void> {
    const context = executorS3Context(this.#config, request);
    if (!isFirstCreate) {
      const check = await sandbox.exec(
        freshMountScript(
          this.#mountPath(request),
          Math.floor(Date.now() / 1000),
        ),
      );
      if (check.exit_code === 0) return;
    }
    await this.#mountS3(
      sandbox,
      request,
      await (minted ?? resolveS3Mount(context)),
    );
  }

  async #mountS3(
    sandbox: Sandbox,
    request: { namespace?: string; workspaceRoot?: string },
    mount: ResolvedS3Mount,
  ): Promise<void> {
    if (!mount.credentials) {
      throw new Error("workdir S3 assume-role mount resolved no credentials");
    }
    const mountPath = this.#mountPath(request);
    const mountArgs = [
      mount.bucket,
      mountPath,
      ...(mount.prefix ? ["--prefix", mount.prefix] : []),
      "--allow-delete",
      "--allow-overwrite",
      ...(mount.region ? ["--region", mount.region] : []),
      ...(mount.endpoint ? ["--endpoint-url", mount.endpoint] : []),
    ]
      .map(shellQuote)
      .join(" ");
    const quotedPath = shellQuote(mountPath);
    const now = Math.floor(Date.now() / 1000);
    const result = await sandbox.exec(
      [
        // Parallel calls after a resume would otherwise unmount each other's fresh mount.
        // mkdir first: an agent-isolated namespace's parent folder may not exist yet.
        `mkdir -p ${shellQuote(posix.dirname(mountPath))} && exec 9>${shellQuote(`${mountPath}.lock`)} && flock 9;`,
        `if ! { ${freshMountScript(mountPath, now)}; }; then`,
        `fusermount -u ${quotedPath} 2>/dev/null || umount -l ${quotedPath} 2>/dev/null;`,
        `${clockScript()} 2>&1;`,
        // 9>&-: the mount-s3 daemon would otherwise inherit the lock and hold it for good.
        `mkdir -p ${quotedPath} && mount-s3 ${mountArgs} 9>&- && echo ${now} > "$stamp_file";`,
        `fi`,
      ].join("\n"),
      {
        env: {
          ...mount.credentials,
          // No IMDS in the guest; the AWS client would stall ~4s probing it on every mount.
          AWS_EC2_METADATA_DISABLED: "true",
          ...(mount.region
            ? { AWS_REGION: mount.region, AWS_DEFAULT_REGION: mount.region }
            : {}),
        },
      },
    );
    if (result.exit_code !== 0) {
      throw new Error(
        result.stderr || result.stdout || "workdir S3 workspace mount failed",
      );
    }
  }
}

// Workdir's own answer for a sandbox it does not have. A proxy's 404 lacks the code.
function hostAnswersGone(error: unknown): boolean {
  return (
    error instanceof SandboxError &&
    error.status === 404 &&
    error.code === "not_found"
  );
}

function workdirConnection(config: SandboxExecutorConfig): {
  baseUrl: string;
  apiKey: string;
  // The account named the host, not the operator, so only a public address may answer.
  customHost: boolean;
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
    customHost: customBaseUrl !== undefined,
  };
}

// The host mints a one-time PTY token, so a terminal ticket never carries the API key.
export async function workdirTerminalTarget(
  config: SandboxExecutorConfig,
  externalId: string,
): Promise<Pick<TerminalTicket, "url" | "authorization" | "customHost">> {
  const { baseUrl, apiKey, customHost } = workdirConnection(config);
  const sandboxUrl = `${stripTrailingSlashes(baseUrl)}/v1/sandboxes/${encodeURIComponent(externalId)}`;
  const response = await (customHost ? publicHostFetch : fetch)(
    `${sandboxUrl}/pty-token`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}` },
      redirect: "manual",
    },
  );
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
    ...(customHost ? { customHost: true } : {}),
  };
}

function workdirClient(config: SandboxExecutorConfig): Client {
  const { baseUrl, apiKey, customHost } = workdirConnection(config);
  const client = new Client(baseUrl, apiKey);
  if (customHost) {
    // The SDK takes no fetch: this is its own request over `publicHostFetch`.
    const http: { request: WorkdirHttpRequest } = client["http"];
    http.request = async (method, path, body): Promise<unknown> => {
      const response = await publicHostFetch(
        `${stripTrailingSlashes(baseUrl)}${path}`,
        {
          method: method,
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        },
      );
      const text = await response.text();
      if (response.ok) return text ? JSON.parse(text) : {};
      const { error } = JSON.parse(text || "{}") as WorkdirErrorBody;

      throw new SandboxError(
        response.status,
        error?.code ?? "error",
        error?.message ?? text,
      );
    };
  }

  return client;
}

function workdirNetwork(
  config: SandboxNetworkConfig | undefined,
): Record<string, unknown> {
  const network = config ?? { mode: "deny-all" as const };
  if (network.mode === "allow-all") return { egress: "default" };
  if (network.mode === "deny-all") return { egress: "none" };
  const allow = [
    ...(network.allowDomains ?? []).map((value) => ({
      type: "domain",
      value: value,
    })),
    ...(network.allowCidrs ?? []),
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
// so S3 refuses every request mount-s3 signs with it (RequestTimeTooSkewed).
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

// The SDK types `data` private and has no getter for these fields of it.
function workdirRecord(sandbox: Sandbox): WorkdirRecord {
  const { data } = sandbox as unknown as { data?: WorkdirRecord };

  return data ?? {};
}

function workdirRecordError(sandbox: Sandbox): string | undefined {
  return configString(workdirRecord(sandbox).error);
}

// The size the host really gave: without one in the config, it takes the host's default.
function workdirSpecs(sandbox: Sandbox): SandboxSpecs | undefined {
  const { cpu, disk_gb, memory_mb } = workdirRecord(sandbox).resources ?? {};
  const vcpu = positiveNumber(Number.parseFloat(cpu ?? ""));
  const memoryMb = positiveNumber(memory_mb);
  const storageGb = positiveNumber(disk_gb);
  if (vcpu === undefined || memoryMb === undefined) return undefined;

  return {
    vcpu: vcpu,
    memoryMb: memoryMb,
    ...(storageGb === undefined ? {} : { storageGb: storageGb }),
  };
}

function s3SecretNames(options: Record<string, unknown>): string[] {
  const names = options.s3SecretNames;
  if (Array.isArray(names)) {
    const list = names.filter(
      (n): n is string => typeof n === "string" && n.trim().length > 0,
    );
    if (list.length > 0) return list;
  }

  return DEFAULT_S3_SECRET_NAMES;
}
