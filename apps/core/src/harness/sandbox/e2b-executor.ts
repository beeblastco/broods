import { ClientError } from "@broods/convex/model/clientError";
import type { CommandResult, Sandbox } from "e2b";
import { Buffer } from "node:buffer";
import { posix } from "node:path";
import { setSandboxInstanceSpecs } from "../../shared/convex/sandbox-instances.ts";
import { optionalEnv } from "../../shared/env.ts";
import { toErrorMessage } from "../../shared/errors.ts";
import { waitUntil } from "../../shared/in-flight.ts";
import { logWarn } from "../../shared/log.ts";
import { resolveSandboxLifecycle } from "../../shared/sandbox.ts";
import type { SandboxSpecs } from "../../shared/sandbox-sizes.ts";
import {
  claimSandboxInstance,
  deleteSandboxInstance,
  getSandboxExternalId,
  saveSandboxInstance,
} from "./instance-store.ts";
import {
  byeolDrainAllScript,
  byeolMount,
  revokeSandboxTokens,
  withDrain,
} from "./byeol-mount.ts";
import { callbackEnv, callbackSnippet } from "./jobs.ts";
import { mountAttribution } from "./s3-mount.ts";
import type {
  SandboxBackgroundRequest,
  SandboxExecutor,
  SandboxExecutorConfig,
  SandboxJobHandle,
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
  sandboxReservationKey,
  shellQuote,
  truncateText,
  workspacePath,
} from "./utils.ts";

const SPECS_READ_TIMEOUT_MS = 3_000;

export class E2BSandboxExecutor implements SandboxExecutor {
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
          "e2b",
          sandbox.sandboxId,
          request.metadata,
          () => e2bSpecs(sandbox),
        );

    try {
      return await withDrain(async (drainWith) => {
        const drain = await this.#mountWorkspace(sandbox, request);
        // The sandbox is killed next, so what the mount holds must reach Byeol first.
        if (!persistent && drain)
          drainWith(async (): Promise<void> => {
            const drained = await e2bExec(sandbox, drain, {});
            if (drained.exitCode !== 0)
              throw new Error(
                `E2B workspace drain failed\n${e2bOutput(drained)}`,
              );
          });
        const cwd = workspacePath(request);
        const result = await e2bExec(sandbox, request.code, {
          timeoutMs: request.timeoutSeconds * 1000,
          ...(cwd ? { cwd: cwd } : {}),
          envs: mergeSandboxEnv(this.#config.envVars, {
            principal: request.principal,
            ...(request.env ? { requestEnv: request.env } : {}),
          }),
        });
        const stdout = truncateText(
          result.stdout ?? "",
          request.outputLimitBytes,
        );
        const stderr = truncateText(
          e2bOutput(result),
          request.outputLimitBytes,
        );

        return {
          ok: (result.exitCode ?? null) === 0,
          runtime: "bash",
          exitCode: result.exitCode ?? null,
          stdout: stdout.value,
          stderr: stderr.value,
          durationMs: Date.now() - startedAt,
          truncated: stdout.truncated || stderr.truncated,
          provider: "e2b",
        };
      });
    } finally {
      if (!persistent) {
        waitUntil(
          sandbox.kill().then(
            (): void => endMeter?.(),
            (error: unknown): void => {
              logWarn("e2b sandbox kill failed", {
                sandboxId: sandbox.sandboxId,
                error: toErrorMessage(error),
              });
            },
          ),
        );
        waitUntil(revokeSandboxTokens(request.namespace, sandbox.sandboxId));
      }
    }
  }

  async runBackground(
    request: SandboxBackgroundRequest,
  ): Promise<SandboxJobHandle> {
    this.#requirePersistent(request);
    const sandbox = await this.#acquire(request);
    await this.#mountWorkspace(sandbox, request);
    const jobId = request.jobId;
    const handle = await sandbox.commands.run(
      e2bBackgroundCommand(request, jobId),
      {
        background: true,
        timeoutMs: request.timeoutSeconds * 1000,
        envs: {
          ...mergeSandboxEnv(this.#config.envVars),
          ...callbackEnv(request.callback),
        },
      },
    );
    await handle.disconnect().catch(() => {});

    return { jobId: jobId, externalId: sandbox.sandboxId };
  }

  async release(request: SandboxReleaseRequest): Promise<void> {
    const key = sandboxReservationKey(request);
    if (!key) return;
    const externalId =
      request.expectedExternalId ?? (await getSandboxExternalId("e2b", key));
    if (!externalId) return;
    const { Sandbox } = await e2bModule();
    await this.#drainBeforeRelease(externalId);
    try {
      await Sandbox.kill(externalId, e2bApiOptions(this.#config));
    } catch (err) {
      // Only a gone sandbox is forgotten; wrong creds throw so the caller tries its next config.
      if (!isSandboxGoneError(err)) throw err;
    }
    await deleteSandboxInstance(
      "e2b",
      key,
      this.#config.controlPlane?.accountId,
      externalId,
    ).catch(() => {});
    await revokeSandboxTokens(request.namespace ?? key, externalId);
  }

  async snapshot(
    request: SandboxReservationRef,
  ): Promise<SandboxSnapshotResult> {
    const key = sandboxReservationKey(request);
    const externalId = key ? await getSandboxExternalId("e2b", key) : null;
    if (!externalId) {
      throw new ClientError(
        "no reserved e2b sandbox to snapshot for this sandbox",
        "not_found",
      );
    }
    const { Sandbox } = await e2bModule();
    const snapshot = await Sandbox.createSnapshot(
      externalId,
      e2bApiOptions(this.#config),
    );

    return { snapshotId: snapshot.snapshotId };
  }

  // A paused sandbox's mounts ship what they hold before the kill; a failure only logs.
  async #drainBeforeRelease(externalId: string): Promise<void> {
    try {
      const { Sandbox } = await e2bModule();
      const sandbox = await Sandbox.connect(
        externalId,
        e2bApiOptions(this.#config),
      );
      const drained = await e2bExec(sandbox, byeolDrainAllScript(), {});
      if (drained.exitCode !== 0) throw new Error(e2bOutput(drained));
    } catch (error) {
      if (isSandboxGoneError(error)) return;
      logWarn("e2b workspace drain before release failed", {
        externalId: externalId,
        error: toErrorMessage(error),
      });
    }
  }

  // Every call: a resumed sandbox loses its FUSE mounts. The token rides only this setup
  // command's env, never the agent's. Answers the drain script.
  async #mountWorkspace(
    sandbox: Sandbox,
    request: SandboxRunRequest,
  ): Promise<string | undefined> {
    const path = workspacePath(request);
    if (!request.namespace || !path) return undefined;
    const mountPath = shellQuote(path);
    const parent = shellQuote(posix.dirname(path));
    const mount = await byeolMount(
      this.#config.storage,
      request.namespace,
      (): string => mountPath,
      mountAttribution(this.#config, request),
      sandbox.sandboxId,
      request.mount?.root,
    );
    const ready = await e2bExec(
      sandbox,
      `sudo mkdir -p ${parent} ${mountPath} && sudo chown "$(id -u)":"$(id -g)" ${parent} ${mountPath}`,
      {},
    );
    const mounted =
      ready.exitCode === 0
        ? await e2bExec(sandbox, mount.script, { envs: mount.env })
        : ready;
    if (mounted.exitCode !== 0)
      throw new Error(`E2B workspace mount failed\n${e2bOutput(mounted)}`);

    return mount.drain;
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
  }): void {
    if (!this.#persistent(request)) {
      throw new Error(
        "background jobs require a persistent e2b sandbox reservation key",
      );
    }
  }

  async #acquire(request: SandboxRunRequest): Promise<Sandbox> {
    const { Sandbox } = await e2bModule();
    if (!this.#persistent(request)) {
      await assertSnapshotBootable(
        this.#config.controlPlane,
        this.#config.snapshot,
      );

      return Sandbox.create(e2bCreateOptions(this.#config, false));
    }
    const ns = sandboxReservationKey(request)!;
    const externalId = await getSandboxExternalId("e2b", ns);
    if (externalId) {
      try {
        const sandbox = await Sandbox.connect(
          externalId,
          e2bApiOptions(this.#config),
        );
        await saveSandboxInstance(
          "e2b",
          ns,
          externalId,
          this.#config.controlPlane?.accountId,
        ).catch(() => {});
        void queueMirrorUpsert({
          controlPlane: this.#config.controlPlane,
          provider: "e2b",
          reservationKey: ns,
          externalId: externalId,
          metadata: request.metadata,
        });

        return sandbox;
      } catch (error) {
        // Recreate only when really gone: a transient error would orphan the live sandbox.
        if (!isSandboxGoneError(error)) throw error;
        await deleteSandboxInstance(
          "e2b",
          ns,
          this.#config.controlPlane?.accountId,
          externalId,
        ).catch(() => {});
      }
    }
    await assertSnapshotBootable(
      this.#config.controlPlane,
      this.#config.snapshot,
    );
    const created = await Sandbox.create(e2bCreateOptions(this.#config, true));
    try {
      if (
        await claimSandboxInstance(
          "e2b",
          ns,
          created.sandboxId,
          this.#config.controlPlane?.accountId,
        )
      ) {
        void queueMirrorUpsert({
          controlPlane: this.#config.controlPlane,
          provider: "e2b",
          reservationKey: ns,
          externalId: created.sandboxId,
          metadata: request.metadata,
        });
        // Read once, off the acquire path; reconnects send no size and the row keeps this one.
        const accountId = this.#config.controlPlane?.accountId;
        if (accountId) {
          void e2bSpecs(created).then((specs): void => {
            if (specs) {
              void queueMirrorWrite(accountId, ns, {
                kind: "specs",
                externalId: created.sandboxId,
                send: (): Promise<void> =>
                  setSandboxInstanceSpecs(
                    accountId,
                    ns,
                    created.sandboxId,
                    specs,
                  ),
              });
            }
          });
        }

        return created;
      }
    } catch (error) {
      // The claim may have committed though it rejected: undo both sides, conditionally.
      await Promise.allSettled([
        Sandbox.kill(created.sandboxId, e2bApiOptions(this.#config)),
        deleteSandboxInstance(
          "e2b",
          ns,
          this.#config.controlPlane?.accountId,
          created.sandboxId,
        ),
      ]);
      throw error;
    }
    const winner = await getSandboxExternalId("e2b", ns);
    await Sandbox.kill(created.sandboxId, e2bApiOptions(this.#config)).catch(
      () => {},
    );
    if (!winner)
      throw new Error("failed to reserve e2b sandbox (lost create race)");

    return Sandbox.connect(winner, e2bApiOptions(this.#config));
  }
}

function e2bApiOptions(config: SandboxExecutorConfig): Record<string, unknown> {
  const options = config.options ?? {};
  const apiKey = configString(options.apiKey) ?? optionalEnv("E2B_API_KEY");

  return {
    ...(apiKey ? { apiKey: apiKey } : {}),
    timeoutMs:
      resolveSandboxLifecycle(config.lifecycle).idleTimeoutSeconds * 1000,
  };
}

function e2bBackgroundCommand(
  request: SandboxRunRequest,
  jobId: string,
): string {
  if (!request.callback) {
    return request.code;
  }
  if (!/^[A-Za-z0-9_-]+$/.test(jobId)) {
    throw new Error(`Invalid job id: ${jobId}`);
  }
  const logFile = `/tmp/fp-e2b-job-${jobId}.log`;
  const codeB64 = Buffer.from(request.code, "utf8").toString("base64");

  return [
    `bash -lc "$(printf %s ${shellQuote(codeB64)} | base64 -d)" > ${shellQuote(logFile)} 2>&1`,
    `__rc=$?`,
    callbackSnippet(request.callback, logFile),
    `rm -f ${shellQuote(logFile)}`,
    `exit "$__rc"`,
  ].join("\n");
}

function e2bCreateOptions(
  config: SandboxExecutorConfig,
  persistent: boolean,
): Record<string, unknown> {
  const options = config.options ?? {};
  const apiKey = configString(options.apiKey) ?? optionalEnv("E2B_API_KEY");

  return {
    ...(apiKey ? { apiKey: apiKey } : {}),
    ...(config.snapshot ? { template: config.snapshot } : {}),
    ...(persistent
      ? {
          timeoutMs:
            resolveSandboxLifecycle(config.lifecycle).idleTimeoutSeconds * 1000,
          lifecycle: { onTimeout: "pause" },
        }
      : {}),
  };
}

// A non-zero exit is a result, not an error: E2B throws it as CommandExitError.
async function e2bExec(
  sandbox: Sandbox,
  code: string,
  options: { timeoutMs?: number; cwd?: string; envs?: Record<string, string> },
): Promise<CommandResult> {
  const { CommandExitError } = await e2bModule();

  return await sandbox.commands
    .run(code, options)
    .catch((error: unknown): CommandResult => {
      if (error instanceof CommandExitError) return error;
      throw error;
    });
}

function e2bOutput(result: CommandResult): string {
  return [result.stderr, result.error].filter(Boolean).join("\n");
}

// Lazy: e2b require()s the chalk the pi harness imports as ESM; one eager graph with both races.
async function e2bModule(): Promise<typeof import("e2b")> {
  return import("e2b");
}

async function e2bSpecs(sandbox: Sandbox): Promise<SandboxSpecs | undefined> {
  try {
    const info = await sandbox.getInfo({
      requestTimeoutMs: SPECS_READ_TIMEOUT_MS,
    });

    return { vcpu: info.cpuCount, memoryMb: info.memoryMB };
  } catch {
    return undefined;
  }
}
