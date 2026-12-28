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
  getSandboxExternalId,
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
  type ResolvedS3Mount,
  type S3MountIdentity,
  executorS3Context,
  freshMountScript,
  resolveS3Mount,
  resolveS3MountIdentity,
} from "./s3-mount.ts";
import type {
  SandboxBackgroundRequest,
  SandboxExecutor,
  SandboxExecutorConfig,
  SandboxJobHandle,
  SandboxJobLogs,
  SandboxJobRequest,
  SandboxJobStatus,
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
  sandboxReservationKey,
  shellQuote,
  truncateText,
  workspacePath,
} from "./utils.ts";

const GENERATION_LENGTH = 8;
const KEEP_ALIVE_SLACK_MS = 60_000;
const EPHEMERAL_SETUP_SECONDS = 5 * 60;
const MOUNT_LOCK = "/tmp/.fp-s3-mount.lock";
// Vercel images lack mount-s3; fetching it needs egress to this host and the apt mirrors.
const MOUNT_S3_PACKAGE =
  "https://s3.amazonaws.com/mountpoint-s3-release/latest/${arch}/mount-s3.deb";
const SNAPSHOT_ID_PREFIX = "snap_";

type VercelSandboxClass = typeof import("@vercel/sandbox").Sandbox;
type VercelCreateOptions = NonNullable<
  Parameters<VercelSandboxClass["create"]>[0]
>;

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
    const sandbox = await this.#acquire(request);
    const endMeter = persistent
      ? undefined
      : meterEphemeralSandbox(
          this.#config.controlPlane,
          "vercel",
          sandbox.name,
          request.metadata,
          () => vercelSpecs(sandbox),
        );
    const cwd = persistent
      ? this.#workDir(sandboxReservationKey(request, this.#config)!)
      : workspacePath(request);

    try {
      await this.#ensureS3Mount(sandbox, request);
      if (cwd) {
        await this.#shell(sandbox, `mkdir -p ${shellQuote(cwd)}`, { cwd: "/" });
      }
      if (persistent && cwd) {
        // Around the hooks: they cannot outlast the session, and the command keeps its window.
        await this.#keepAlive(sandbox, request.timeoutSeconds);
        await this.#runLifecycle(
          sandbox,
          sandboxReservationKey(request, this.#config)!,
        );
        await this.#keepAlive(sandbox, request.timeoutSeconds);
      }
      const result = await sandbox.runCommand({
        cmd: "bash",
        args: ["-lc", request.code],
        ...(cwd ? { cwd: cwd } : {}),
        env: mergeSandboxEnv(this.#config.envVars, {
          principal: request.principal,
        }),
        timeoutMs: request.timeoutSeconds * 1000,
      });

      return this.#adaptResult(result, request, startedAt);
    } finally {
      if (!persistent) {
        await sandbox.stop().then(
          (): void => endMeter?.(),
          (): void => {},
        );
      }
    }
  }

  async runBackground(
    request: SandboxBackgroundRequest,
  ): Promise<SandboxJobHandle> {
    const ns = this.#requirePersistent(request);
    const sandbox = await this.#acquire(request);
    const workDir = this.#workDir(ns);
    await this.#ensureS3Mount(sandbox, request);
    await this.#shell(sandbox, `mkdir -p ${shellQuote(workDir)}`, { cwd: "/" });
    const jobId = request.jobId;
    await this.#keepAlive(sandbox, request.timeoutSeconds);
    await this.#runLifecycle(sandbox, ns);
    await this.#keepAlive(sandbox, request.timeoutSeconds);
    const script = launchScript(
      this.#jobsDir(ns),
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
      args: ["-lc", script],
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

    return { jobId: jobId, externalId: sandbox.name };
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
    const name =
      request.expectedExternalId ?? (await getSandboxExternalId("vercel", key));
    if (!name) return;
    try {
      const Sandbox = await this.#Sandbox();
      // The SDK leaves `resume` to the API; booting a VM to delete it widens the acquire race.
      const sandbox = await Sandbox.get({
        name: name,
        resume: false,
        ...vercelAuthOptions(this.#config),
      });
      await sandbox.delete();
    } catch (err) {
      if (!isSandboxGoneError(err)) throw err;
    }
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
      const { sandbox } = await this.#reserved(request);
      // Vercel expires a snapshot after 30 days by default; a pinned one must not.
      const snapshot = await sandbox.snapshot({ expiration: 0 });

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

  // A resumed session loses its FUSE mount, and mount-s3 reads credentials only at start.
  async #ensureS3Mount(
    sandbox: VercelSandbox,
    request: SandboxRunRequest,
  ): Promise<void> {
    if (!mountsWorkspace(request))
      return this.#assertStillMounted(sandbox, request);
    const mountPath = workspacePath(request, this.#workspaceRoot())!;
    const now = Math.floor(Date.now() / 1000);
    const check = await sandbox.runCommand({
      cmd: "bash",
      args: ["-lc", freshMountScript(mountPath, now)],
    });
    if (check.exitCode === 0) return;
    const mount = await resolveS3Mount(
      executorS3Context(this.#config, request),
    );
    if (!mount.credentials) {
      throw new Error(
        "vercel S3 workspace mounts need SANDBOX_MOUNT_ROLE_ARN in the harness runtime, or a workspace bucket with assumeRole or R2 auth",
      );
    }
    if (this.#persistent(request)) {
      await this.#keepAlive(sandbox, request.timeoutSeconds);
    }
    await this.#shell(sandbox, mountScript(mount, mountPath, now), {
      cwd: "/",
      env: {
        ...mount.credentials,
        AWS_EC2_METADATA_DISABLED: "true",
        ...(mount.region
          ? { AWS_REGION: mount.region, AWS_DEFAULT_REGION: mount.region }
          : {}),
      },
    });
  }

  // A call by key alone cannot mount again, so a session that resumed without its mount refuses it.
  async #assertStillMounted(
    sandbox: VercelSandbox,
    request: SandboxRunRequest,
  ): Promise<void> {
    const key = sandboxReservationKey(request, this.#config);
    if (!key || !isWorkspaceKey(key)) return;
    const check = await sandbox.runCommand({
      cmd: "bash",
      args: ["-lc", `mountpoint -q ${shellQuote(this.#workDir(key))}`],
    });
    if (check.exitCode !== 0) assertNamesWorkspace(request, key);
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

  #workDir(key: string): string {
    return `${this.#workspaceRoot()}/${keyNamespace(key)}`;
  }

  // Off the S3 mount: no append there, and a marker in it would skip a new sandbox's onCreate.
  #jobsDir(key: string): string {
    return `${this.#workspaceRoot()}/.fp-jobs/${keyNamespace(key)}`;
  }

  async #acquire(request: SandboxRunRequest): Promise<VercelSandbox> {
    try {
      return await this.#acquireSandbox(request);
    } catch (err) {
      throw classifyVercelError(err);
    }
  }

  async #acquireSandbox(request: SandboxRunRequest): Promise<VercelSandbox> {
    const Sandbox = await this.#Sandbox();
    if (!this.#persistent(request)) {
      await assertSnapshotBootable(
        this.#config.controlPlane,
        this.#config.snapshot,
      );

      return Sandbox.create(vercelCreateOptions(this.#config, request, false));
    }

    const key = sandboxReservationKey(request, this.#config)!;
    const storedName = await getSandboxExternalId("vercel", key);
    if (storedName) {
      try {
        const sandbox = await Sandbox.get({
          name: storedName,
          ...vercelAuthOptions(this.#config),
        });
        if (
          !outlivedMaxLifetime(this.#lifecycle, sandbox.createdAt.getTime())
        ) {
          await this.#moveNetwork(sandbox);
          void saveSandboxInstance(
            "vercel",
            key,
            storedName,
            this.#config.controlPlane?.accountId,
          ).catch(() => {});
          void queueMirrorUpsert({
            controlPlane: this.#config.controlPlane,
            provider: "vercel",
            reservationKey: key,
            externalId: storedName,
            metadata: request.metadata,
            options: { specs: vercelSpecs(sandbox) },
          });

          return sandbox;
        }
        assertNamesWorkspace(request, key);
        // Retired at acquire, never on a timer, so it never cuts a running command.
        await sandbox.delete();
        await deleteSandboxInstance(
          "vercel",
          key,
          this.#config.controlPlane?.accountId,
          storedName,
        ).catch(() => {});
      } catch (error) {
        // Only a gone sandbox is recreated; on a transient error the live one would be orphaned.
        if (!isSandboxGoneError(error)) throw error;
        assertNamesWorkspace(request, key);
        await deleteSandboxInstance(
          "vercel",
          key,
          this.#config.controlPlane?.accountId,
          storedName,
        ).catch(() => {});
      }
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

        return sandbox;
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

    const winner = await getSandboxExternalId("vercel", key);
    await sandbox.delete().catch(() => {});
    if (!winner)
      throw new Error("failed to reserve vercel sandbox (lost create race)");

    return Sandbox.get({
      name: winner,
      ...vercelAuthOptions(this.#config),
    });
  }

  async #reserved(
    request: SandboxReservationRef,
  ): Promise<{ sandbox: VercelSandbox; jobsDir: string }> {
    const key = sandboxReservationKey(request, this.#config);
    if (!key)
      throw new ClientError("a persistent sandbox reservation key is required");
    const name = await getSandboxExternalId("vercel", key);
    if (!name)
      throw new ClientError(
        "no reserved vercel sandbox for this reservation",
        "not_found",
      );
    const Sandbox = await this.#Sandbox();
    const sandbox = await Sandbox.get({
      name: name,
      ...vercelAuthOptions(this.#config),
    });
    await this.#keepAlive(sandbox, 0);

    return { sandbox: sandbox, jobsDir: this.#jobsDir(key) };
  }

  async #shell(
    sandbox: VercelSandbox,
    code: string,
    opts: { cwd?: string; env?: Record<string, string> } = {},
  ): Promise<string> {
    const result = await sandbox.runCommand({
      cmd: "bash",
      args: ["-lc", code],
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      env: { ...mergeSandboxEnv(this.#config.envVars), ...opts.env },
    });
    if (result.exitCode !== 0) {
      throw new Error(
        await commandError(result, "vercel sandbox setup command failed"),
      );
    }

    return await result.stdout();
  }

  async #runLifecycle(sandbox: VercelSandbox, key: string): Promise<void> {
    if (!this.#config.onCreate?.length && !this.#config.onResume?.length)
      return;
    const workDir = this.#workDir(key);
    const jobsDir = this.#jobsDir(key);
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
      ...resumeCommands.map((cmd) => `  ${cmd}`),
      "fi",
      "} 9>&-",
    ].join("\n");
    await this.#shell(sandbox, script, { cwd: "/" });
  }

  async #adaptResult(
    result: CommandFinished,
    request: SandboxRunRequest,
    startedAt: number,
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

// The daemon holds the credentials and the agent has sudo, so they are prefix-scoped for an hour.
function mountScript(
  mount: ResolvedS3Mount,
  mountPath: string,
  now: number,
): string {
  const quotedPath = shellQuote(mountPath);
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

  return [
    "set -e",
    `exec 9>${MOUNT_LOCK}`,
    "flock 9",
    "if ! command -v mount-s3 >/dev/null; then",
    '  arch="$(dpkg --print-architecture | sed s/amd64/x86_64/)"',
    `  curl -fsSL -o /tmp/mount-s3.deb "${MOUNT_S3_PACKAGE}" || { echo "mount-s3 is not installed and could not be fetched; boot a snapshot that has it, or allow egress to s3.amazonaws.com and the Ubuntu mirrors" >&2; exit 1; }`,
    "  sudo apt-get update -qq",
    "  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq /tmp/mount-s3.deb",
    "  rm -f /tmp/mount-s3.deb",
    "fi",
    `if ! { ${freshMountScript(mountPath, now)}; }; then`,
    `  sudo umount -l ${quotedPath} 2>/dev/null || true`,
    `  sudo mkdir -p ${quotedPath}`,
    `  sudo chown "$(id -u)":"$(id -g)" ${quotedPath}`,
    `  sudo -E mount-s3 --uid "$(id -u)" --gid "$(id -g)" ${mountArgs}`,
    `  echo ${now} | sudo tee "$stamp_file" >/dev/null`,
    "fi",
  ].join("\n");
}

function mountsWorkspace(request: { namespace?: string }): boolean {
  return !!request.namespace;
}

function s3Hosts(mount: S3MountIdentity): string[] {
  const host = mount.endpoint
    ? new URL(mount.endpoint).hostname
    : `s3.${mount.region ? `${mount.region}.` : ""}amazonaws.com`;

  return [host, `${mount.bucket}.${host}`];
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
  const mountHosts = mountsWorkspace(request)
    ? s3Hosts(resolveS3MountIdentity(executorS3Context(config, request)))
    : [];
  if (network.mode === "deny-all" && mountHosts.length === 0) return "deny-all";
  const allow = [...(network.allowDomains ?? []), ...mountHosts];

  return {
    ...(allow.length ? { allow: allow } : {}),
    ...(network.allowCidrs?.length
      ? { subnets: { allow: network.allowCidrs } }
      : {}),
  };
}

function vercelSandboxName(reservationKey: string): string {
  return `${sandboxNamePrefix(reservationKey)}-${randomUUID().slice(0, GENERATION_LENGTH)}`;
}

function vercelSpecs(sandbox: VercelSandbox): SandboxSpecs | undefined {
  const { vcpus, memory } = sandbox;
  if (vcpus === undefined || memory === undefined) return undefined;

  return { vcpu: vcpus, memoryMb: memory };
}
