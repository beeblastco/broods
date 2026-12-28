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
  fileSystemHostCidr,
  fileSystemMountHost,
  revokeSandboxTokens,
} from "./file-system-mount.ts";
import {
  captureSandbox,
  closeSandbox,
  flushSessions,
  inSandbox,
  inWorkspace,
  mountWorkspace,
  type SandboxSessions,
  workspacePoint,
  WRITES_LOST_EXIT,
} from "./file-system-session.ts";
import { deleteSaved, releaseTarget, SANDBOX_FAILED } from "./release-drain.ts";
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
  SandboxReservationRecord,
  SandboxReservationRef,
  SandboxRunRequest,
  SandboxRunResult,
  SandboxSnapshotResult,
} from "./types.ts";
import { queueMirrorUpsert } from "./mirror-writes.ts";
import {
  assertNamesWorkspace,
  EXEC_GRACE_MS,
  answerAfter,
  assertSnapshotBootable,
  configString,
  isSandboxGoneError,
  mergeSandboxEnv,
  meterEphemeralSandbox,
  SandboxCapacityError,
  SandboxGoneError,
  keyNamespace,
  requestNamespace,
  sandboxReservationKey,
  shellQuote,
  truncateText,
} from "./utils.ts";

const DEFAULT_WORKSPACE_ROOT = "/mnt/workspaces";

// workdir answers an out-of-range auto_stop with a 400; clamp so a legal config still creates.
const AUTO_STOP_MIN_SECONDS = 30;
const AUTO_STOP_MAX_SECONDS = 60 * 60;

// workdir refuses a second resume while one runs (409), so parallel calls of this pod share it. A
// call of a second pod during a deploy fails with that 409 and can be repeated.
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
  /** The folder its workspace is mounted under; unset when it was made for none. */
  readonly mountRoot?: string;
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
        request.reservationKey,
        reservation.mountRoot,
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
    const reserved = await getSandboxReservationRecord(
      "sandbox",
      request.reservationKey,
    );
    if (!reserved) {
      throw new SandboxGoneError(
        "no reserved workdir sandbox for this Harness session",
      );
    }
    const { externalId, mountRoot } = reserved;
    let sandbox: Sandbox;
    try {
      sandbox = await this.#reconnect(externalId);
    } catch (error) {
      // The caller starts a new conversation on this class, so the host must confirm it first.
      await this.#retireGone(
        request.reservationKey,
        externalId,
        error,
        undefined,
      );
      throw new SandboxGoneError(toErrorMessage(error), { cause: error });
    }
    await this.#runLifecycle(sandbox, request.reservationKey, mountRoot);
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
    const { sandbox, mountRoot } = await this.#acquireWithState(request);
    const sessions = workdirSessions(sandbox, this.#workspaceRoot(), mountRoot);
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
      return await inSandbox(
        sandbox.id,
        async () => {
          const mount = await mountWorkspace(
            sessions,
            this.#config,
            request,
            sandbox.id,
          );
          const point = workspacePoint(mountRoot, request);
          if (persistent)
            await this.#runLifecycle(
              sandbox,
              sandboxReservationKey(request, this.#config)!,
              mountRoot,
            );
          // The workdir API has no exec timeout, so the command carries its own.
          const execStartedAt = Date.now();
          const result = await Promise.race([
            sandbox.exec(
              `timeout -k 5 ${request.timeoutSeconds} bash -c ${shellQuote(inWorkspace(point, request.code))}`,
              {
                env: mergeSandboxEnv(this.#config.envVars, {
                  principal: request.principal,
                }),
              },
            ),
            // One that waits for a file server that went away outlives a kill.
            answerAfter(request.timeoutSeconds * 1000 + EXEC_GRACE_MS, {
              exit_code: 124,
              stdout: "",
              stderr: "",
            }),
          ]);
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
            ...(mount?.notice ? { notice: mount.notice } : {}),
          };
        },
        !persistent && request.namespace ? sessions : undefined,
      );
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
    const { sandbox, mountRoot } = await this.#acquireWithState(request);

    return await inSandbox(sandbox.id, async () => {
      const mount = await mountWorkspace(
        workdirSessions(sandbox, this.#workspaceRoot(), mountRoot),
        this.#config,
        request,
        sandbox.id,
      );
      const point = workspacePoint(mountRoot, request);
      await this.#runLifecycle(sandbox, ns, mountRoot);
      const jobId = request.jobId;
      const script = launchScript(
        this.#jobsDir(ns, mountRoot),
        jobId,
        this.#workDir(ns, mountRoot),
        request.code,
        {
          maxConcurrentJobs: MAX_CONCURRENT_BACKGROUND_JOBS,
          ...(request.callback ? { callback: request.callback } : {}),
        },
      );
      const result = await sandbox.exec(inWorkspace(point, script), {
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

      return {
        jobId: jobId,
        externalId: sandbox.id,
        ...(mountRoot ? { mountRoot: mountRoot } : {}),
        ...(mount?.notice ? { notice: mount.notice } : {}),
      };
    });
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
        readScript(
          this.#jobsDir(request.reservationKey, request.mountRoot),
          request,
        ),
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
    const reserved = await this.#reservedRecord(request);
    if (!reserved) return;
    // Paused, a mount answers no other writer and loses its unsent writes. The next command says
    // what is already lost, so only what could still be saved stops the pause.
    await closeSandbox(reserved.externalId, async (): Promise<void> => {
      const sandbox = await this.#client.sandboxes.get(reserved.externalId);
      if (mapWorkdirState(sandbox.state) === "running") {
        const flushed = await flushSessions(
          workdirSessions(sandbox, this.#workspaceRoot(), reserved.mountRoot),
        );
        if (flushed.exitCode !== 0 && flushed.exitCode !== WRITES_LOST_EXIT)
          throw new ClientError(
            `The sandbox was not suspended, because its workspace is not saved yet. Try again: ${flushed.output}`,
            "service_unavailable",
          );
      }
      await sandbox.pause();
    });
  }

  async resume(request: SandboxReservationRef): Promise<void> {
    const reserved = await this.#reservedRecord(request);
    if (reserved)
      await resumeWithClock(
        await this.#client.sandboxes.get(reserved.externalId),
      );
  }

  async snapshot(
    request: SandboxReservationRef,
  ): Promise<SandboxSnapshotResult> {
    const reserved = await this.#reservedRecord(request);
    if (!reserved)
      throw new ClientError(
        "no reserved workdir sandbox to snapshot for this workspace",
        "not_found",
      );
    const { externalId, mountRoot } = reserved;
    const sandbox = await this.#client.sandboxes.get(externalId);

    return await captureSandbox(
      externalId,
      mountRoot === undefined ? undefined : requestNamespace(request),
      async () =>
        workdirSessions(
          await this.#reconnect(externalId),
          this.#workspaceRoot(),
          mountRoot,
        ),
      async () => snapshotResult(await sandbox.snapshot()),
      (copy) =>
        this.#client.images.delete(copy.externalImageId ?? copy.snapshotId),
    );
  }

  async getInstanceInfo(
    request: SandboxReservationRef,
  ): Promise<SandboxInstanceInfo | null> {
    const externalId = (await this.#reservedRecord(request))?.externalId;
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
    const target = await releaseTarget("sandbox", key, request);
    if (!target) return;
    const { externalId, mountRoot } = target;
    try {
      const sandbox = await this.#lookUp(externalId);
      await deleteSaved(
        { ...request, reservationKey: key, mountRoot: mountRoot },
        "sandbox",
        externalId,
        this.#config.controlPlane?.accountId,
        async (start) => {
          await sandbox.refresh();
          const state = mapWorkdirState(sandbox.state);
          if (state !== "running") {
            if (!start || state === "terminating") return undefined;
            if (state === "error") return SANDBOX_FAILED;
            await this.#reconnect(externalId);
          }

          return workdirSessions(sandbox, this.#workspaceRoot(), mountRoot);
        },
        (): Promise<void> => this.#deleteFromHost(sandbox),
      );
    } catch (err) {
      if (!hostAnswersGone(err)) throw err;
    }
    await revokeSandboxTokens(
      request.namespace ?? keyNamespace(key),
      externalId,
    );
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

  // `mountRoot` is where the reservation's workspace is: the config's own root may have changed.
  #workDir(key: string, mountRoot = this.#workspaceRoot()): string {
    return `${mountRoot}/${keyNamespace(key)}`;
  }

  #jobsDir(key: string, mountRoot = this.#workspaceRoot()): string {
    return `${mountRoot}/.fp-jobs/${keyNamespace(key)}`;
  }

  #createOptions(
    request: { namespace?: string; workspaceRoot?: string },
    persistent: boolean,
  ): CreateOptions {
    const options = this.#options();
    const startup: Record<string, unknown> = {
      network: workdirNetwork(this.#config.network, !!request.namespace),
    };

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
      startup: startup,
    };
  }

  async #reservedRecord(
    request: SandboxReservationRef,
  ): Promise<SandboxReservationRecord | null> {
    const key = sandboxReservationKey(request, this.#config);

    return key ? await getSandboxReservationRecord("sandbox", key) : null;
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
    const mountRoot = request.namespace ? this.#workspaceRoot() : undefined;
    if (!this.#persistent(request)) {
      return {
        sandbox: await this.#create(this.#createOptions(request, false)),
        isFirstCreate: true,
        mountRoot: mountRoot,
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
    if (expired || !reserved) assertNamesWorkspace(request, ns);
    if (expired) {
      assertNamesWorkspace(request, ns);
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
          mountRoot,
        ).catch(() => {});
        void queueMirrorUpsert({
          controlPlane: this.#config.controlPlane,
          provider: "sandbox",
          reservationKey: ns,
          externalId: externalId,
          metadata: "metadata" in request ? request.metadata : undefined,
          options: { specs: workdirSpecs(sandbox) },
        });

        return {
          sandbox: sandbox,
          isFirstCreate: false,
          mountRoot: reserved?.mountRoot ?? mountRoot,
        };
      } catch (error) {
        // Only a gone sandbox is recreated; on a transient error the live one would be orphaned.
        if (!isSandboxGoneError(error)) throw error;
        assertNamesWorkspace(request, ns);
        await this.#retireGone(ns, externalId, error, request.namespace);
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
          { mountRoot: mountRoot },
        )
      ) {
        mirrorCreated();

        return {
          sandbox: created,
          isFirstCreate: true,
          mountRoot: mountRoot,
        };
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
    const winner = await getSandboxReservationRecord("sandbox", ns);
    if (!winner)
      throw new Error("failed to reserve workdir sandbox (lost create race)");

    return {
      sandbox: await this.#reconnect(winner.externalId),
      isFirstCreate: false,
      mountRoot: winner.mountRoot ?? mountRoot,
    };
  }

  /** Drops a stored sandbox the host itself calls gone; otherwise throws and keeps it. */
  async #retireGone(
    key: string,
    externalId: string,
    cause: unknown,
    namespace: string | undefined,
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
    await revokeSandboxTokens(namespace ?? keyNamespace(key), externalId);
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
    const reserved = await this.#reservedRecord(request);
    if (!reserved)
      throw new Error("no reserved workdir sandbox for this workspace");
    const sandbox = await this.#reconnect(reserved.externalId);
    void saveSandboxInstance(
      "sandbox",
      key,
      reserved.externalId,
      this.#config.controlPlane?.accountId,
      this.#config.controlPlane?.releaseAfterIdleSeconds,
    ).catch(() => {});

    return {
      sandbox: sandbox,
      jobsDir: this.#jobsDir(key, reserved.mountRoot),
    };
  }

  async #shell(sandbox: Sandbox, cmd: string): Promise<string> {
    return (await sandbox.exec(cmd)).stdout ?? "";
  }

  async #runLifecycle(
    sandbox: Sandbox,
    key: string,
    mountRoot: string | undefined,
  ): Promise<void> {
    const script = lifecycleScript(
      this.#workDir(key, mountRoot),
      this.#config.onCreate,
      this.#config.onResume,
    );
    if (!script) return;
    const point = workspacePoint(mountRoot, { reservationKey: key });
    const result = await sandbox.exec(inWorkspace(point, script));
    if (result.exit_code !== 0) {
      throw new Error(
        result.stderr || result.stdout || "workdir lifecycle hook failed",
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
  const response = await inSandbox(externalId, () =>
    (customHost ? publicHostFetch : fetch)(`${sandboxUrl}/pty-token`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}` },
      redirect: "manual",
    }),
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

// A workspace sandbox always reaches the file server it mounts from.
function workdirNetwork(
  config: SandboxNetworkConfig | undefined,
  mounts: boolean,
): Record<string, unknown> {
  const network = config ?? { mode: "deny-all" as const };
  if (network.mode === "allow-all") return { egress: "default" };
  const listed: Omit<SandboxNetworkConfig, "mode"> =
    network.mode === "deny-all" ? {} : network;
  const fileSystem = mounts ? fileSystemMountHost() : undefined;
  const domains = [
    ...(listed.allowDomains ?? []),
    ...(fileSystem && !fileSystem.ip ? [fileSystem.host] : []),
  ];
  const allow = [
    ...domains.map((value) => ({ type: "domain", value: value })),
    ...(listed.allowCidrs ?? []),
    ...(fileSystem?.ip ? [fileSystemHostCidr(fileSystem)] : []),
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

// The SDK types `data` private and has no getter for these fields of it.
function workdirRecord(sandbox: Sandbox): WorkdirRecord {
  const { data } = sandbox as unknown as { data?: WorkdirRecord };

  return data ?? {};
}

function snapshotResult(data: Record<string, unknown>): SandboxSnapshotResult {
  const snapshotId = configString(data.id) ?? configString(data.snapshot_id);
  if (!snapshotId) throw new Error("workdir snapshot did not return an id");
  const externalImageId =
    configString(data.image_id) ?? configString(data.image);

  return {
    snapshotId: snapshotId,
    ...(externalImageId ? { externalImageId: externalImageId } : {}),
  };
}

// `mountRoot` is set for a sandbox made for a workspace, whatever root the config names now.
function workdirSessions(
  sandbox: Sandbox,
  configRoot: string,
  mountRoot: string | undefined,
): SandboxSessions {
  return {
    shell: async (script, env) => {
      const result = await sandbox.exec(script, env ? { env: env } : {});

      return {
        exitCode: result.exit_code,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
      };
    },
    root: mountRoot ?? configRoot,
  };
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
