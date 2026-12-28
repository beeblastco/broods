import { ClientError } from "@broods/convex/model/clientError";
import { randomUUID } from "node:crypto";
import type {
  CommandFinished,
  NetworkPolicy,
  Sandbox as VercelSandbox,
} from "@vercel/sandbox";
import { optionalEnv } from "../../shared/env.ts";
import { toErrorMessage } from "../../shared/errors.ts";
import { logWarn } from "../../shared/log.ts";
import type { SandboxSpecs } from "../../shared/sandbox-sizes.ts";
import {
  MAX_CONCURRENT_BACKGROUND_JOBS,
  type ResolvedSandboxLifecycle,
  outlivedMaxLifetime,
  resolveSandboxLifecycle,
} from "../../shared/sandbox.ts";
import {
  claimSandboxInstance,
  deleteSandboxInstance,
  getSandboxReservationRecord,
  saveSandboxInstance,
} from "./instance-store.ts";
import {
  callbackEnv,
  launchScript,
  logsScript,
  parseJobStatus,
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
  inSandbox,
  inWorkspace,
  mountWorkspace,
  type SandboxSessions,
  workspacePoint,
  type WorkspaceNotice,
} from "./file-system-session.ts";
import { deleteSaved, releaseTarget } from "./release-drain.ts";
import type {
  SandboxBackgroundRequest,
  SandboxExecutor,
  SandboxExecutorConfig,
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
  assertNamesWorkspace,
  assertSnapshotBootable,
  configString,
  isSandboxGoneError,
  isWorkspaceKey,
  mergeSandboxEnv,
  meterEphemeralSandbox,
  sandboxNamePrefix,
  keyNamespace,
  requestNamespace,
  sandboxReservationKey,
  shellQuote,
  truncateText,
  workspacePath,
} from "./utils.ts";

const GENERATION_LENGTH = 8;
const KEEP_ALIVE_SLACK_MS = 60_000;
const EPHEMERAL_SETUP_SECONDS = 5 * 60;
const SNAPSHOT_ID_PREFIX = "snap_";

type VercelSandboxClass = typeof import("@vercel/sandbox").Sandbox;
type VercelCreateOptions = NonNullable<
  Parameters<VercelSandboxClass["create"]>[0]
>;

interface VercelReservation {
  sandbox: VercelSandbox;
  /** The folder its workspace is mounted under; unset when it was made for none. */
  mountRoot?: string;
}

export class VercelSandboxExecutor implements SandboxExecutor {
  readonly #config: SandboxExecutorConfig;
  readonly #lifecycle: ResolvedSandboxLifecycle;
  #sandboxClass?: Promise<VercelSandboxClass>;

  constructor(config: SandboxExecutorConfig) {
    this.#config = config;
    this.#lifecycle = resolveSandboxLifecycle(config.lifecycle);
  }

  async run(request: SandboxRunRequest): Promise<SandboxRunResult> {
    const startedAt = Date.now();
    const persistent = this.#persistent(request);
    const { sandbox, mountRoot } = await this.#acquire(request);
    const sessions = vercelSessions(sandbox, this.#workspaceRoot(), mountRoot);
    const endMeter = persistent
      ? undefined
      : meterEphemeralSandbox(
          this.#config.controlPlane,
          "vercel",
          sandbox.name,
          request.metadata,
          () => vercelSpecs(sandbox),
        );

    try {
      return await inSandbox(
        sandbox.name,
        async () => {
          const key = persistent
            ? sandboxReservationKey(request, this.#config)
            : undefined;
          if (key) await this.#keepAlive(sandbox, request.timeoutSeconds);
          const mount = await mountWorkspace(
            sessions,
            this.#config,
            request,
            sandbox.name,
          );
          const point = workspacePoint(mountRoot, request);
          const folder = key ? this.#workDir(key) : workspacePath(request);
          const cwd = point ? undefined : folder;
          if (cwd)
            await this.#shell(sandbox, `mkdir -p ${shellQuote(cwd)}`, {
              cwd: "/",
            });
          if (key) {
            // Around the hooks: they cannot outlast the session, and the command keeps its window.
            await this.#keepAlive(sandbox, request.timeoutSeconds);
            await this.#runLifecycle(sandbox, key, mountRoot);
            await this.#keepAlive(sandbox, request.timeoutSeconds);
          }
          const result = await sandbox.runCommand({
            cmd: "bash",
            args: ["-lc", inWorkspace(point, request.code)],
            ...(cwd ? { cwd: cwd } : {}),
            env: mergeSandboxEnv(this.#config.envVars, {
              principal: request.principal,
            }),
            timeoutMs: request.timeoutSeconds * 1000,
          });

          return await this.#adaptResult(
            result,
            request,
            startedAt,
            mount?.notice,
          );
        },
        !persistent && request.namespace ? sessions : undefined,
      );
    } finally {
      if (!persistent) {
        await sandbox.stop().then(
          (): void => endMeter?.(),
          (): void => {},
        );
        await revokeSandboxTokens(request.namespace, sandbox.name);
      }
    }
  }

  async runBackground(
    request: SandboxBackgroundRequest,
  ): Promise<SandboxJobHandle> {
    const ns = this.#requirePersistent(request);
    const { sandbox, mountRoot } = await this.#acquire(request);

    return await inSandbox(sandbox.name, async () => {
      const workDir = this.#workDir(ns, mountRoot);
      await this.#keepAlive(sandbox, request.timeoutSeconds);
      const mount = await mountWorkspace(
        vercelSessions(sandbox, this.#workspaceRoot(), mountRoot),
        this.#config,
        request,
        sandbox.name,
      );
      const point = workspacePoint(mountRoot, request);
      const jobId = request.jobId;
      await this.#keepAlive(sandbox, request.timeoutSeconds);
      await this.#runLifecycle(sandbox, ns, mountRoot);
      await this.#keepAlive(sandbox, request.timeoutSeconds);
      const script = launchScript(
        this.#jobsDir(ns, mountRoot),
        jobId,
        workDir,
        request.code,
        {
          maxConcurrentJobs: MAX_CONCURRENT_BACKGROUND_JOBS,
          ...(request.callback ? { callback: request.callback } : {}),
        },
      );
      const result = await sandbox.runCommand({
        cmd: "bash",
        args: ["-lc", inWorkspace(point, script)],
        env: {
          ...mergeSandboxEnv(this.#config.envVars),
          ...callbackEnv(request.callback),
        },
        timeoutMs: request.timeoutSeconds * 1000,
      });
      if (result.exitCode !== 0) {
        throw new Error(
          await commandError(result, "failed to launch background job"),
        );
      }

      return {
        jobId: jobId,
        externalId: sandbox.name,
        ...(mount?.notice ? { notice: mount.notice } : {}),
      };
    });
  }

  async jobStatus(request: SandboxJobRequest): Promise<SandboxJobStatus> {
    const { sandbox, jobsDir } = await this.#reserved(request);

    return parseJobStatus(
      request.jobId,
      await this.#shell(sandbox, statusScript(jobsDir, request.jobId)),
    );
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

    return parseJobStatus(
      request.jobId,
      await this.#shell(sandbox, statusScript(jobsDir, request.jobId)),
    );
  }

  async release(request: SandboxReleaseRequest): Promise<void> {
    const key = sandboxReservationKey(request, this.#config);
    if (!key) return;
    const target = await releaseTarget("vercel", key, request);
    if (!target) return;
    const { externalId: name, mountRoot } = target;
    try {
      const Sandbox = await this.#Sandbox();
      // The SDK leaves `resume` to the API; booting a VM to delete it widens the acquire race.
      const stored = (resume: boolean): Promise<VercelSandbox> =>
        Sandbox.get({
          name: name,
          resume: resume,
          ...vercelAuthOptions(this.#config),
        });
      const sandbox = await stored(false);
      await deleteSaved(
        { ...request, reservationKey: key, mountRoot: mountRoot },
        "vercel",
        name,
        this.#config.controlPlane?.accountId,
        async (start) => {
          const now = await stored(false);
          if (now.status !== "running" && !start) return undefined;

          return vercelSessions(
            now.status === "running" ? now : await stored(true),
            this.#workspaceRoot(),
            mountRoot,
          );
        },
        async (): Promise<void> => {
          await sandbox.delete();
        },
      );
    } catch (err) {
      if (!isSandboxGoneError(err)) throw err;
    }
    await revokeSandboxTokens(request.namespace ?? keyNamespace(key), name);
    await deleteSandboxInstance(
      "vercel",
      key,
      this.#config.controlPlane?.accountId,
      name,
    ).catch(() => {});
  }

  async snapshot(
    request: SandboxReservationRef,
  ): Promise<SandboxSnapshotResult> {
    try {
      const { sandbox, mountRoot } = await this.#reserved(request);
      const snapshot = await captureSandbox(
        sandbox.name,
        mountRoot === undefined ? undefined : requestNamespace(request),
        async () => vercelSessions(sandbox, this.#workspaceRoot(), mountRoot),
        // Vercel expires a snapshot after 30 days by default; a pinned one must not.
        () => sandbox.snapshot({ expiration: 0 }),
        (copy) => copy.delete(),
      );

      if (snapshot.status !== "created") {
        throw new Error(
          `Vercel snapshot ${snapshot.snapshotId} ended ${snapshot.status}`,
        );
      }

      return { snapshotId: snapshot.snapshotId };
    } catch (err) {
      throw classifyVercelError(err);
    }
  }

  // Vercel's timeout is a hard cap, not an idle timer; past the plan's cap a refusal only logs.
  async #keepAlive(sandbox: VercelSandbox, callSeconds: number): Promise<void> {
    const expiresAt = sandbox.expiresAt?.getTime();
    if (expiresAt === undefined) return;
    const shortMs =
      Date.now() +
      (this.#lifecycle.idleTimeoutSeconds + callSeconds) * 1000 -
      expiresAt;
    if (shortMs <= 0) return;
    const extendMs = Math.ceil(shortMs) + KEEP_ALIVE_SLACK_MS;
    await sandbox.extendTimeout(extendMs).catch((err: unknown): void => {
      logWarn("vercel sandbox session extension refused", {
        sandbox: sandbox.name,
        error: toErrorMessage(err),
      });
    });
  }

  async #moveNetwork(sandbox: VercelSandbox): Promise<void> {
    const networkId = configString(this.#config.options?.networkId);
    if (sandbox.networkId === networkId) return;
    await sandbox.update({ networkId: networkId ?? null });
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
        "background jobs require a persistent vercel sandbox reservation key",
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

  // `mountRoot` is where the reservation's workspace is: the config's own root may have changed.
  #workDir(key: string, mountRoot = this.#workspaceRoot()): string {
    return `${mountRoot}/${keyNamespace(key)}`;
  }

  // Off the workspace mount: a marker in it would skip a new sandbox's onCreate.
  #jobsDir(key: string, mountRoot = this.#workspaceRoot()): string {
    return `${mountRoot}/.fp-jobs/${keyNamespace(key)}`;
  }

  async #acquire(request: SandboxRunRequest): Promise<VercelReservation> {
    try {
      return await this.#acquireSandbox(request);
    } catch (err) {
      throw classifyVercelError(err);
    }
  }

  async #acquireSandbox(
    request: SandboxRunRequest,
  ): Promise<VercelReservation> {
    const Sandbox = await this.#Sandbox();
    const configured = request.namespace ? this.#workspaceRoot() : undefined;
    if (!this.#persistent(request)) {
      await assertSnapshotBootable(
        this.#config.controlPlane,
        this.#config.snapshot,
      );

      return {
        sandbox: await Sandbox.create(
          vercelCreateOptions(this.#config, request, false),
        ),
        mountRoot: configured,
      };
    }

    const key = sandboxReservationKey(request, this.#config)!;
    const reserved = await getSandboxReservationRecord("vercel", key);
    if (reserved) {
      const storedName = reserved.externalId;
      const sandbox = await Sandbox.get({
        name: storedName,
        ...vercelAuthOptions(this.#config),
      }).catch((error: unknown): undefined => {
        // Only a gone sandbox is recreated; on a transient error the live one would be orphaned.
        if (!isSandboxGoneError(error)) throw error;
      });
      if (
        sandbox &&
        !outlivedMaxLifetime(this.#lifecycle, sandbox.createdAt.getTime())
      ) {
        await this.#moveNetwork(sandbox);
        void saveSandboxInstance(
          "vercel",
          key,
          storedName,
          this.#config.controlPlane?.accountId,
          undefined,
          configured,
        ).catch(() => {});
        void queueMirrorUpsert({
          controlPlane: this.#config.controlPlane,
          provider: "vercel",
          reservationKey: key,
          externalId: storedName,
          metadata: request.metadata,
          options: { specs: vercelSpecs(sandbox) },
        });

        return {
          sandbox: sandbox,
          mountRoot: reserved.mountRoot ?? configured,
        };
      }
      assertNamesWorkspace(request, key);
      // Gone, or past its lifetime: retired at acquire, never on a timer, so no command is cut.
      await this.release({
        namespace: request.namespace,
        reservationKey: key,
        expectedExternalId: storedName,
      });
    } else {
      assertNamesWorkspace(request, key);
    }

    // Fresh name: `getOrCreate` on a key-derived one could hand back a machine being swept.
    const name = vercelSandboxName(key);
    await assertSnapshotBootable(
      this.#config.controlPlane,
      this.#config.snapshot,
    );
    const sandbox = await Sandbox.create({
      ...vercelCreateOptions(this.#config, request, true),
      name: name,
    });
    try {
      if (
        await claimSandboxInstance(
          "vercel",
          key,
          name,
          this.#config.controlPlane?.accountId,
          undefined,
          { mountRoot: configured },
        )
      ) {
        void queueMirrorUpsert({
          controlPlane: this.#config.controlPlane,
          provider: "vercel",
          reservationKey: key,
          externalId: name,
          metadata: request.metadata,
          options: { specs: vercelSpecs(sandbox) },
        });

        return { sandbox: sandbox, mountRoot: configured };
      }
    } catch (error) {
      // The claim may have committed even though it rejected.
      await deleteSandboxInstance(
        "vercel",
        key,
        this.#config.controlPlane?.accountId,
        name,
      ).catch(() => {});
      await sandbox.delete().catch(() => {});
      throw error;
    }

    const winner = await getSandboxReservationRecord("vercel", key);
    await sandbox.delete().catch(() => {});
    if (!winner)
      throw new Error("failed to reserve vercel sandbox (lost create race)");

    return {
      sandbox: await Sandbox.get({
        name: winner.externalId,
        ...vercelAuthOptions(this.#config),
      }),
      mountRoot: winner.mountRoot ?? configured,
    };
  }

  async #reserved(
    request: SandboxReservationRef,
  ): Promise<VercelReservation & { jobsDir: string }> {
    const key = sandboxReservationKey(request, this.#config);
    if (!key)
      throw new ClientError("a persistent sandbox reservation key is required");
    const reserved = await getSandboxReservationRecord("vercel", key);
    if (!reserved)
      throw new ClientError(
        "no reserved vercel sandbox for this reservation",
        "not_found",
      );
    const Sandbox = await this.#Sandbox();
    const sandbox = await Sandbox.get({
      name: reserved.externalId,
      ...vercelAuthOptions(this.#config),
    });
    await this.#keepAlive(sandbox, 0);
    const { mountRoot } = reserved;

    return {
      sandbox: sandbox,
      jobsDir: this.#jobsDir(key, mountRoot),
      mountRoot: mountRoot,
    };
  }

  async #shell(
    sandbox: VercelSandbox,
    code: string,
    opts: { cwd?: string } = {},
  ): Promise<string> {
    const result = await sandbox.runCommand({
      cmd: "bash",
      args: ["-lc", code],
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      env: mergeSandboxEnv(this.#config.envVars),
    });
    if (result.exitCode !== 0) {
      throw new Error(
        await commandError(result, "vercel sandbox setup command failed"),
      );
    }

    return await result.stdout();
  }

  async #runLifecycle(
    sandbox: VercelSandbox,
    key: string,
    mountRoot: string | undefined,
  ): Promise<void> {
    if (!this.#config.onCreate?.length && !this.#config.onResume?.length)
      return;
    const workDir = this.#workDir(key, mountRoot);
    const jobsDir = this.#jobsDir(key, mountRoot);
    const marker = `${jobsDir}/.fp-lifecycle-created`;
    const createCommands = this.#config.onCreate ?? [];
    const resumeCommands = this.#config.onResume ?? [];
    const script = [
      "set -e",
      `mkdir -p ${shellQuote(workDir)} ${shellQuote(jobsDir)}`,
      `exec 9>${shellQuote(`${jobsDir}/.fp-lifecycle.lock`)}`,
      "flock 9",
      `cd ${shellQuote(workDir)}`,
      // Hooks run without fd 9, so a process they leave behind cannot hold the lock.
      "{",
      `if [ ! -f ${shellQuote(marker)} ]; then`,
      ...createCommands.map((cmd) => `  ${cmd}`),
      `  touch ${shellQuote(marker)}`,
      "else",
      "  :",
      ...resumeCommands.map((cmd) => `  ${cmd}`),
      "fi",
      "} 9>&-",
    ].join("\n");
    const point = workspacePoint(mountRoot, { reservationKey: key });
    await this.#shell(sandbox, inWorkspace(point, script), { cwd: "/" });
  }

  async #adaptResult(
    result: CommandFinished,
    request: SandboxRunRequest,
    startedAt: number,
    notice: WorkspaceNotice | undefined,
  ): Promise<SandboxRunResult> {
    const [rawStdout, rawStderr] = await Promise.all([
      result.stdout(),
      result.stderr(),
    ]);
    const stdout = truncateText(rawStdout, request.outputLimitBytes);
    const stderr = truncateText(rawStderr, request.outputLimitBytes);

    return {
      ok: result.exitCode === 0,
      runtime: "bash",
      exitCode: result.exitCode,
      stdout: stdout.value,
      stderr: stderr.value,
      durationMs: Date.now() - startedAt,
      truncated: stdout.truncated || stderr.truncated,
      provider: "vercel",
      ...(notice ? { notice: notice } : {}),
    };
  }

  #Sandbox(): Promise<VercelSandboxClass> {
    this.#sandboxClass ??= import("@vercel/sandbox").then((mod) => mod.Sandbox);

    return this.#sandboxClass;
  }
}

// A Secure Compute network the team cannot use also answers 401, so keep the API's reason.
export function classifyVercelError(err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err);
  const numericStatus = [
    (err as { status?: unknown })?.status,
    (err as { statusCode?: unknown })?.statusCode,
    (err as { response?: { status?: unknown } })?.response?.status,
  ].find((value): value is number => typeof value === "number");
  const matched = /status code (401|403)\b/i.exec(message);
  const status = numericStatus ?? (matched ? Number(matched[1]) : undefined);
  if (status === 401 || status === 403) {
    const reason = /status code \d+ is not ok:\s*(.+)/is.exec(message)?.[1];

    return new Error(
      `Vercel Sandbox rejected the request (HTTP ${status}): ` +
        `${reason ?? "the VERCEL_TOKEN is invalid or lacks access to the configured team/project."} ` +
        "Verify VERCEL_TOKEN, VERCEL_TEAM_ID, VERCEL_PROJECT_ID, and options.networkId when set.",
    );
  }

  return err instanceof Error ? err : new Error(message);
}

async function commandError(
  result: CommandFinished,
  fallback: string,
): Promise<string> {
  const [stderr, stdout] = await Promise.all([
    result.stderr(),
    result.stdout(),
  ]);

  return [stderr, stdout].filter(Boolean).join("\n") || fallback;
}

function mountsWorkspace(request: { namespace?: string }): boolean {
  return !!request.namespace;
}

function vercelAuthOptions(config: SandboxExecutorConfig): {
  token: string;
  teamId: string;
  projectId: string;
} {
  const options = config.options ?? {};
  const token = configString(options.token) ?? optionalEnv("VERCEL_TOKEN");
  const teamId = configString(options.teamId) ?? optionalEnv("VERCEL_TEAM_ID");
  const projectId =
    configString(options.projectId) ?? optionalEnv("VERCEL_PROJECT_ID");
  const missing = Object.entries({
    token: token,
    teamId: teamId,
    projectId: projectId,
  })
    .filter(([, value]) => !value)
    .map(([key]) => key);
  if (missing.length > 0) {
    throw new Error(
      `vercel sandbox auth is missing ${missing.join(", ")}; set config.options.{token,teamId,projectId} or VERCEL_TOKEN/VERCEL_TEAM_ID/VERCEL_PROJECT_ID`,
    );
  }

  return { token: token!, teamId: teamId!, projectId: projectId! };
}

function vercelCreateOptions(
  config: SandboxExecutorConfig,
  request: SandboxRunRequest,
  persistent: boolean,
): VercelCreateOptions {
  const lifecycle = resolveSandboxLifecycle(config.lifecycle);
  const snapshot = config.snapshot;
  const source = snapshot?.startsWith(SNAPSHOT_ID_PREFIX)
    ? { source: { type: "snapshot" as const, snapshotId: snapshot } }
    : snapshot
      ? { image: snapshot }
      : {};
  const networkId = configString(config.options?.networkId);

  return {
    ...vercelAuthOptions(config),
    ...source,
    ...(networkId ? { networkId: networkId } : {}),
    persistent: persistent,
    timeout:
      (persistent
        ? lifecycle.idleTimeoutSeconds
        : request.timeoutSeconds + EPHEMERAL_SETUP_SECONDS) * 1000,
    networkPolicy: vercelNetworkPolicy(config, request),
    // No run identity: the sandbox outlives its run, and each exec lays its own on top.
    env: mergeSandboxEnv(config.envVars),
    tags: { app: "broods", provider: "vercel" },
  };
}

function vercelNetworkPolicy(
  config: SandboxExecutorConfig,
  request: SandboxRunRequest,
): NetworkPolicy {
  const network = config.network ?? { mode: "deny-all" as const };
  if (network.mode === "allow-all") return "allow-all";
  const fileSystem = mountsWorkspace(request)
    ? fileSystemMountHost()
    : undefined;
  if (network.mode === "deny-all" && !fileSystem) return "deny-all";
  const listed: Omit<SandboxNetworkConfig, "mode"> =
    network.mode === "deny-all" ? {} : network;
  const allow = [
    ...(listed.allowDomains ?? []),
    ...(fileSystem && !fileSystem.ip ? [fileSystem.host] : []),
  ];
  const subnets = [
    ...(listed.allowCidrs ?? []),
    ...(fileSystem?.ip ? [fileSystemHostCidr(fileSystem)] : []),
  ];

  return {
    ...(allow.length ? { allow: allow } : {}),
    ...(subnets.length ? { subnets: { allow: subnets } } : {}),
  };
}

function vercelSandboxName(reservationKey: string): string {
  return `${sandboxNamePrefix(reservationKey)}-${randomUUID().slice(0, GENERATION_LENGTH)}`;
}

// `mountRoot` is set for a sandbox made for a workspace, whatever root the config names now.
function vercelSessions(
  sandbox: VercelSandbox,
  configRoot: string,
  mountRoot: string | undefined,
): SandboxSessions {
  return {
    shell: async (script, env) => {
      const result = await sandbox.runCommand({
        cmd: "bash",
        args: ["-lc", script],
        cwd: "/",
        ...(env ? { env: env } : {}),
      });

      return {
        exitCode: result.exitCode,
        stdout: await result.stdout(),
        stderr: await result.stderr(),
      };
    },
    root: mountRoot ?? configRoot,
  };
}

function vercelSpecs(sandbox: VercelSandbox): SandboxSpecs | undefined {
  const { vcpus, memory } = sandbox;
  if (vcpus === undefined || memory === undefined) return undefined;

  return { vcpu: vcpus, memoryMb: memory };
}
