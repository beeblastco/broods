// Local Broods stack: Convex and Traefik in docker, core and gateway as watched bun processes.
// One stack per worktree, on its own port block, with state under ~/.broods-local/<instance>/.
// `up --dashboard` serves next dev, or with `--perf` the production build perf numbers need.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Doc } from "../packages/convex/_generated/dataModel.ts";

import type { Upstream } from "../apps/edge/src/routes.ts";
import { renderFileConfig } from "../apps/edge/src/traefik.ts";
import { createAccountSecret } from "../packages/convex/model/accountSecrets.ts";
import {
  SELF_HOST_ALGORITHM,
  SELF_HOST_KEY_ID,
  publicJwk,
} from "../packages/convex/model/selfHostAuth.ts";
import { BroodsAccountClient } from "../packages/broods/src/account.ts";
import { BroodsClient } from "../packages/broods/src/client.ts";
import { reservePortBase, sidePort } from "./local-stack-ports.ts";
import { verifyCases } from "./local-verify/cases/index.ts";
import {
  CRASH_CASES,
  runCrashRecovery,
  type CrashCase,
} from "./local-verify/crash-recovery.ts";
import { LOCAL_MICROVM } from "./local-verify/fake-microvm.ts";
import { runPerf } from "./local-verify/perf.ts";
import { ensureBucket } from "./local-verify/s3.ts";
import { startLimitedEdge } from "./local-verify/limited-edge.ts";
import { modelTimeReport } from "./local-verify/model-time.ts";
import {
  LOCAL_GITHUB_APP,
  VerifyFailure,
  assertStep,
  lastJsonLine,
  pollUntil,
  probeHttp,
  smokeModel,
  type VerifyContext,
} from "./local-verify/harness.ts";

// To bump: pull ghcr.io/convex/convex-backend:latest and copy its RepoDigests entry.
const CONVEX_IMAGE =
  process.env.BROODS_LOCAL_CONVEX_IMAGE ??
  "ghcr.io/convex/convex-backend@sha256:b756b06641d15a55b5ec0692897ce5ad3715ddccfd02e1e213621e9e764255c8";
// Keep equal to the cluster's Traefik.
const TRAEFIK_IMAGE = "traefik:v3.7.12";
// The S3 store own-bucket and cutover cases use, the one the file server's own tests pin.
const MINIO_IMAGE =
  "chainguard/minio@sha256:8f5871e8b468f4495c6c25abd7823e8b41dd8e74eb3c6befc0447a22bcb24ad5";
const MINIO_KEYS = { id: "broods-local", secret: "broods-local-secret" };
// Where managed workspaces kept their files before the file system, for the cutover import.
const LEGACY_BUCKET = "broods-legacy";
const SKILLS_BUCKET = "broods-skills";
const HEALTH_TIMEOUT_MS = 60_000;
const STATE_ROOT = join(homedir(), ".broods-local");
interface InstancePorts {
  minio: number;
  fileSystemAdmin: number;
  fileSystemMount: number;
  convexApi: number;
  convexSite: number;
  core: number;
  dashboard: number;
  edge: number;
  gateway: number;
  /** The fake GitHub the `github-repo` verify case serves while it runs. */
  github: number;
  /** The fake workdir or MicroVM host the case that needs one serves while it runs. */
  workdir: number;
}

interface InstanceSecrets {
  accountConfigEncryption: string;
  adminAccount: string;
  /** Filled in on an older stack. */
  fileSystemAdmin?: string;
  fileSystemToken?: string;
  /** PKCS#1 PEM the fake GitHub App signs its JWTs with; filled in on an older stack. */
  githubAppKey?: string;
  githubWebhook?: string;
  mediaTicket: string;
  serviceAuth: string;
  sessionSigningKey: string;
  stageTicket: string;
  terminalTicket: string;
}

interface InstanceState {
  adminKey?: string;
  /** The `file-system` binary this stack serves workspaces with, and its size and mtime. */
  fileSystemBin?: string;
  fileSystemBuild?: string;
  convexSourceHash?: string;
  deploymentEnvHash?: string;
  instanceId: string;
  instanceSecret: string;
  perf?: boolean;
  /** The dashboard serves the production build, not next dev. */
  dashboardProduction?: boolean;
  pids: {
    fileSystem?: number;
    core?: number;
    dashboard?: number;
    gateway?: number;
  };
  portBase: number;
  secrets: InstanceSecrets;
}

interface PerfRecord {
  at: string;
  command: string;
  failed?: string;
  steps: PerfStep[];
  totalMs: number;
}

interface PerfStep {
  ms: number;
  step: string;
}

const repoRoot = resolve(import.meta.dir, "..");
const dashboardDir = join(repoRoot, "apps", "dashboard");
const CONVEX_RUN = join(import.meta.dir, "local-verify", "convex-run.ts");
const command = process.argv[2];
const flags = new Set(process.argv.slice(3));
const USAGE =
  "Usage: bun scripts/local-stack.ts <up|down|status|verify|perf|crash|convex> [--fresh|--purge|--perf|--dashboard|--reset-file-system|--key|--record|--shard=1/3]";
const COMMAND_FLAGS: Record<string, string[]> = {
  up: ["--fresh", "--perf", "--dashboard", "--reset-file-system"],
  down: ["--purge"],
  status: ["--key"],
  verify: ["--shard=1/3", "--shard=2/3", "--shard=3/3"],
  perf: ["--record"],
};

if (command !== "convex" && (flags.has("--help") || flags.has("-h"))) {
  console.log(USAGE);
  process.exit(0);
}

// A flag spelled wrong would do the command without it. `crash` and `convex` read their own.
const known = COMMAND_FLAGS[command ?? ""];
const unknown = process.argv.slice(3).find((flag) => !known?.includes(flag));
if (known && unknown !== undefined) {
  console.error(
    `Unknown flag: ${unknown}. ${command} takes ${known.join(", ") || "no flags"}.\n${USAGE}`,
  );
  process.exit(2);
}

switch (command) {
  case "up":
    await up(
      flags.has("--fresh"),
      flags.has("--perf"),
      flags.has("--dashboard"),
      flags.has("--reset-file-system"),
    );
    break;
  case "down":
    await down(flags.has("--purge"));
    break;
  case "status":
    await status(flags.has("--key"));
    break;
  case "verify":
    await verify(shardOf(process.argv.slice(3)));
    break;
  case "perf":
    await perf(flags.has("--record"));
    break;
  case "crash":
    await crash(process.argv.slice(3));
    break;
  case "convex":
    convex(process.argv.slice(3));
    break;
  default:
    console.error(USAGE);
    process.exit(2);
}

async function down(purge: boolean): Promise<void> {
  const instanceId = currentInstanceId();
  const state = loadState(instanceId);
  if (!state) {
    console.log(`no state for ${instanceId}, nothing to stop`);

    return;
  }

  await Promise.all([
    stopProcess(state.pids.dashboard, "dashboard"),
    stopProcess(state.pids.gateway, "gateway"),
    stopProcess(state.pids.core, "core"),
    stopProcess(state.pids.fileSystem, "file-system"),
  ]);
  state.pids = {};
  saveState(state);

  const container = containerName(instanceId);
  if (purge) {
    docker(["rm", "-f", "-v", container], { allowFailure: true });
    docker(["rm", "-f", traefikContainerName(instanceId)], {
      allowFailure: true,
    });
    docker(["rm", "-f", minioContainerName(instanceId)], {
      allowFailure: true,
    });
    docker(["volume", "rm", dataVolumeName(instanceId)], {
      allowFailure: true,
    });
    rmSync(instanceDir(instanceId), { recursive: true, force: true });
    console.log(`purged ${instanceId} (container, volume, state)`);

    return;
  }

  docker(
    [
      "stop",
      container,
      traefikContainerName(instanceId),
      minioContainerName(instanceId),
    ],
    { allowFailure: true },
  );
  console.log(`stopped ${instanceId} (state kept for fast restart)`);
}

function convex(args: readonly string[]): void {
  const state = loadState(currentInstanceId());
  if (!state) {
    console.error(`no local stack for this worktree (${currentInstanceId()})`);
    process.exit(1);
  }
  const result = tryConvexCli(state, ["bunx", "convex", ...args]);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.ok ? 0 : 1;
}

// `--key` output feeds `E2E_ADMIN_KEY=$(...)`: print the key alone.
async function status(printKey: boolean): Promise<void> {
  const instanceId = currentInstanceId();
  const state = loadState(instanceId);
  if (!state) {
    console.error(`no local stack for this worktree (${instanceId})`);
    if (printKey) process.exit(1);

    return;
  }
  if (printKey) {
    console.log(state.secrets.adminAccount);

    return;
  }

  const container = dockerContainerState(containerName(instanceId));
  console.log(`instance  ${instanceId}`);
  console.log(`convex    ${container ?? "not created"}`);
  console.log(
    `traefik   ${dockerContainerState(traefikContainerName(instanceId)) ?? "not created"} (:${ports(state).edge})`,
  );
  console.log(
    `core      ${processState(state.pids.core)} (:${ports(state).core})`,
  );
  console.log(
    `gateway   ${processState(state.pids.gateway)} (:${ports(state).gateway})`,
  );
  console.log(
    `dashboard ${processState(state.pids.dashboard)} (:${ports(state).dashboard})`,
  );
  console.log(
    `file-system     ${processState(state.pids.fileSystem)} (:${ports(state).fileSystemMount} mounts, :${ports(state).fileSystemAdmin} admin)`,
  );

  const health = await probeHttp(
    `http://127.0.0.1:${ports(state).edge}/healthz`,
  );
  console.log(`healthz   ${health ?? "unreachable"}`);

  const rss = processRssMb([state.pids.core, state.pids.gateway]);
  if (rss.size > 0) {
    const coreRss = state.pids.core ? rss.get(state.pids.core) : undefined;
    const gatewayRss = state.pids.gateway
      ? rss.get(state.pids.gateway)
      : undefined;
    console.log(
      `memory    core ${coreRss ?? "?"} MB, gateway ${gatewayRss ?? "?"} MB, convex ${containerMemory(containerName(instanceId)) ?? "?"}`,
    );
  }

  for (const line of lastPerfSummaries(instanceId)) {
    console.log(`perf      ${line}`);
  }
}

async function up(
  fresh: boolean,
  perfMode: boolean,
  withDashboard: boolean,
  resetFileSystem: boolean,
): Promise<void> {
  const startedAt = Date.now();
  const perf: PerfStep[] = [];
  if (fresh) {
    await down(true);
  }
  const fileSystemBin = process.env.FILE_SYSTEM_BIN ?? Bun.which("file-system");
  if (!fileSystemBin) {
    console.error(
      "local:up needs the workspace file server: set FILE_SYSTEM_BIN to a file-system binary or put one on PATH (cargo build --release in beeblastco/file-system)",
    );
    process.exit(1);
  }
  const state = loadOrCreateState();
  const { size, mtimeMs } = statSync(fileSystemBin);
  const fileSystemBuild = `${size}-${mtimeMs}`;
  // A new build serves the data the old one left; only --reset-file-system deletes it. Core caches
  // the disks it made, so it restarts with the file server.
  if (
    resetFileSystem ||
    state.fileSystemBin !== fileSystemBin ||
    state.fileSystemBuild !== fileSystemBuild
  ) {
    await Promise.all([
      stopProcess(state.pids.core, "core"),
      stopProcess(state.pids.fileSystem, "file-system"),
    ]);
    state.pids.core = undefined;
    state.pids.fileSystem = undefined;
  }
  if (resetFileSystem) {
    const dir = join(instanceDir(state.instanceId), "file-system");
    for (const sub of ["data", "store"])
      rmSync(join(dir, sub), { recursive: true, force: true });
    console.log(`reset ${state.instanceId}'s file system data`);
  }
  state.fileSystemBin = fileSystemBin;
  state.fileSystemBuild = fileSystemBuild;
  const dashboard = withDashboard ? dashboardUrl(state) : undefined;
  const traefikImage = pullImage(TRAEFIK_IMAGE);
  const minioImage = pullImage(MINIO_IMAGE);
  console.log(
    `[${state.instanceId}] edge :${ports(state).edge} gateway :${ports(state).gateway} core :${ports(state).core} convex :${ports(state).convexApi}/${ports(state).convexSite}`,
  );

  await measureStep(perf, "convex container", async () => {
    ensureConvexContainer(state);
    await waitForHttp(
      `http://127.0.0.1:${ports(state).convexApi}/version`,
      "convex backend",
    );
  });

  if (!state.adminKey) {
    await measureStep(perf, "admin key", () => {
      state.adminKey = generateConvexAdminKey(state);
      saveState(state);
    });
  }

  await minioImage;
  await ensureMinioContainer(state);
  const deploymentEnv = deploymentEnvEntries(state);
  const deploymentEnvHash = createHash("sha256")
    .update(JSON.stringify(deploymentEnv))
    .digest("hex");
  if (state.deploymentEnvHash !== deploymentEnvHash) {
    await measureStep(perf, "deployment env", () => {
      configureDeploymentEnv(state, deploymentEnv);
      state.deploymentEnvHash = deploymentEnvHash;
      // auth.config.ts reads this env at deploy time.
      state.convexSourceHash = undefined;
      saveState(state);
    });
  }

  const sourceHash = await measureStep(
    perf,
    "convex source hash",
    convexSourceHash,
  );
  if (state.convexSourceHash !== sourceHash) {
    console.log("deploying convex functions (packages/convex changed)...");
    await measureStep(perf, "convex deploy", () => {
      runConvexCli(state, ["deploy", "-y"]);
      state.convexSourceHash = sourceHash;
      saveState(state);
    });
  } else {
    console.log("convex functions unchanged, skipping deploy");
  }

  if (state.perf !== perfMode && isProcessAlive(state.pids.core)) {
    await stopProcess(state.pids.core, "core");
    state.pids.core = undefined;
  }
  state.perf = perfMode;
  await measureStep(perf, "start core + gateway + edge", async () => {
    startFileSystem(state);
    startCore(state);
    startGateway(state);
    await traefikImage;
    ensureTraefikContainer(state);
    saveState(state);
  });

  const edgeUrl = `http://127.0.0.1:${ports(state).edge}`;
  await measureStep(perf, "health checks", async () => {
    // Only the config plane answers 401; Traefik gives 404/502 until routes and upstreams are up.
    await Promise.all([
      waitForHttp(`${edgeUrl}/healthz`, "gateway via edge"),
      waitForHttp(`http://127.0.0.1:${ports(state).core}/healthz`, "core"),
      waitForHttp(`${edgeUrl}/v1/agents`, "config plane via edge", 401),
      waitForHttp(
        `${fileSystemUrl(state, "127.0.0.1")}/healthz`,
        "file-system",
      ).catch((error: unknown): never => {
        console.error(
          `file-system did not start; see ${join(instanceDir(state.instanceId), "logs")}. If its data is from another file system build, delete this stack's file system data with: bun run local:up -- --reset-file-system`,
        );
        throw error;
      }),
    ]);
  });

  if (dashboard) {
    await measureStep(perf, "dashboard", async () => {
      await startDashboard(state, perfMode);
      saveState(state);
      await waitForHttp(`${dashboard}/healthz`, "dashboard");
    });
  }

  const totalMs = Date.now() - startedAt;
  recordPerf(state.instanceId, "up", perf, totalMs);
  printPerfBreakdown(perf, totalMs);
  console.log(`\nstack up in ${(totalMs / 1000).toFixed(1)}s`);
  console.log(`  edge      ${edgeUrl}`);
  if (dashboard) {
    console.log(`  dashboard ${dashboard}`);
    console.log(`  e2e       E2E_BASE_URL=${dashboard}`);
  }
  console.log("  admin key bun run local:status -- --key");
  console.log(`  logs      ${join(instanceDir(state.instanceId), "logs")}`);
  console.log(
    `  perf      ${join(instanceDir(state.instanceId), "perf.jsonl")}`,
  );
  console.log(
    `\nnext: bun scripts/local-stack.ts ${perfMode ? "perf" : "verify"}`,
  );
}

async function perf(record: boolean): Promise<void> {
  const { context, state } = await perfStack("perf");
  const passed = await runPerf(context, {
    record: record,
    tracePath: convexTracePath(state.instanceId),
  });
  if (!passed) process.exit(1);
}

// `crash [--cases resume,read,child] [--trials 20] [--wait-min 25] [--out file.json]`
async function crash(args: string[]): Promise<void> {
  const value = (name: string): string | undefined =>
    args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  const { context, state } = await perfStack("crash");
  const waitMin = value("--wait-min");
  const cases = (value("--cases")?.split(",") ?? CRASH_CASES).map(
    (kind): CrashCase => {
      const known = CRASH_CASES.find((name) => name === kind);
      if (!known) throw new Error(`unknown crash case ${kind}`);

      return known;
    },
  );
  const trials = await runCrashRecovery(context, {
    cases: cases,
    restartCore: async (): Promise<void> => {
      if (state.pids.core) process.kill(state.pids.core, "SIGKILL");
      await pollUntil(
        { initialIntervalMs: 20, maxIntervalMs: 100, timeoutMs: 5_000 },
        async () => (isProcessAlive(state.pids.core) ? null : true),
      );
      startCore(state);
      saveState(state);
      await waitForHttp(
        `http://127.0.0.1:${ports(state).core}/healthz`,
        "core",
      );
    },
    tracePath: convexTracePath(state.instanceId),
    trials: Number(value("--trials") ?? 20),
    ...(waitMin ? { waitMs: Number(waitMin) * 60_000 } : {}),
  });
  const out = value("--out");
  if (out) writeFileSync(out, JSON.stringify(trials, null, 2));
  for (const [kind, ofCase] of Object.entries(
    Object.groupBy(trials, (trial) => trial.case),
  )) {
    const told = Object.entries(
      Object.groupBy(
        ofCase ?? [],
        (trial) => `${trial.told} ${trial.handback}`,
      ),
    );
    console.log(
      `${kind} told: ${told.map(([times, of]) => `${of?.length}×${times}`).join(", ")}`,
    );
  }
  if (!trials.every((trial) => trial.told === 1 && trial.handback === "stored"))
    process.exit(1);
}

async function perfStack(
  name: string,
): Promise<{ context: VerifyContext; state: InstanceState }> {
  const state = loadState(currentInstanceId());
  if (!state?.perf || !isProcessAlive(state.pids.core)) {
    console.error("core is not running in perf mode. Run `up --perf` first");
    process.exit(1);
  }
  const edgeUrl = `http://127.0.0.1:${ports(state).edge}`;
  const runId = Date.now().toString(36);
  const accountSecret = await createAccount(
    edgeUrl,
    state.secrets.adminAccount,
    `${name}-${runId}`,
  );
  const context = verifyContext(
    state,
    accountSecret,
    runId,
    <T>(_step: string, fn: () => Promise<T>): Promise<T> => fn(),
  );

  return { context: context, state: state };
}

// `verify --shard=2/3` runs every third case, in order, so a case that must run last still does.
function shardOf(args: readonly string[]): { index: number; total: number } {
  const value = args.find((arg) => arg.startsWith("--shard="))?.slice(8);
  if (value === undefined) return { index: 1, total: 1 };
  const [index = 0, total = 0] = value.split("/").map(Number);
  if (![index, total].every(Number.isInteger) || index < 1 || index > total) {
    console.error(`--shard takes 1/3, 2/3 or 3/3, not ${value}`);
    process.exit(2);
  }

  return { index: index, total: total };
}

async function verify(shard: { index: number; total: number }): Promise<void> {
  const state = loadState(currentInstanceId());
  if (!state) {
    console.error("no local stack for this worktree. Run `up` first");
    process.exit(1);
  }

  const startedAt = Date.now();
  const perf: PerfStep[] = [];
  const edgeUrl = `http://127.0.0.1:${ports(state).edge}`;
  let currentCase = "";
  let currentStep = "";
  const measure = async <T>(step: string, fn: () => Promise<T>): Promise<T> => {
    currentStep = step;
    const result = await measureStep(perf, step, fn);
    currentStep = currentCase;

    return result;
  };
  let failedStep: string | undefined;
  try {
    await measure("gateway healthz", async (): Promise<void> => {
      const health = await probeHttp(`${edgeUrl}/healthz`);
      assertStep("gateway healthz", health === 200, `status ${health}`);
    });
    const runId = `${Date.now().toString(36)}-${randomBytes(8).toString("hex")}`;
    await measure("create account", (): Promise<string> =>
      createAccount(edgeUrl, state.secrets.adminAccount, `smoke-${runId}`),
    );
    const accountSecret = await measure(
      "create manifest account",
      async (): Promise<string> => createManifestAccount(state, runId),
    );
    const context = verifyContext(state, accountSecret, runId, measure);
    const cases = verifyCases.filter(
      (_, position) => position % shard.total === shard.index - 1,
    );
    for (const verifyCase of cases) {
      currentCase = verifyCase.name;
      currentStep = currentCase;
      console.log(`\n${verifyCase.name}`);
      await verifyCase(context);
    }
  } catch (error) {
    failedStep = error instanceof VerifyFailure ? error.step : currentStep;
    console.error(`  FAIL ${failedStep}`);
    console.error(
      error instanceof VerifyFailure ? `       ${error.detail}` : error,
    );
  }

  const totalMs = Date.now() - startedAt;
  recordPerf(state.instanceId, "verify", perf, totalMs, failedStep);
  printPerfBreakdown(perf, totalMs);
  const modelTime = modelTimeReport(
    join(instanceDir(state.instanceId), "logs", "core.log"),
    startedAt,
  );
  console.log(modelTime.join("\n"));
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath && modelTime.length > 0) {
    writeFileSync(summaryPath, `${modelTime.join("\n")}\n`, { flag: "a" });
  }
  if (failedStep !== undefined) process.exit(1);
  console.log(`\nverify passed in ${(totalMs / 1000).toFixed(1)}s`);
}

function configureDeploymentEnv(
  state: InstanceState,
  entries: Record<string, string>,
): void {
  console.log("configuring convex deployment env...");
  const envFile = join(instanceDir(state.instanceId), "deployment.env");
  writeFileSync(
    envFile,
    Object.entries(entries)
      .map(([name, value]) => `${name}=${value}`)
      .join("\n"),
    { mode: 0o600 },
  );
  try {
    runConvexCli(state, ["env", "set", "--from-file", envFile, "--force"]);
  } finally {
    rmSync(envFile, { force: true });
  }
}

function convexSourceHash(): string {
  const listed = execFileSync(
    "git",
    ["ls-files", "-co", "--exclude-standard", "--", "packages/convex"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  const hash = createHash("sha256");
  for (const file of listed.split("\n").filter(Boolean).sort()) {
    const path = join(repoRoot, file);
    if (!existsSync(path)) continue;
    hash.update(file);
    hash.update(readFileSync(path));
  }

  return hash.digest("hex");
}

// Admin API accounts have synthetic org bindings; the verify cases need a real org row.
function createManifestAccount(state: InstanceState, runId: string): string {
  const slug = `smoke-${runId}`;
  const path = join(instanceDir(state.instanceId), `verify-org-${runId}.jsonl`);
  writeFileSync(
    path,
    JSON.stringify({
      name: slug,
      slug: slug,
      ownerAuthId: `local-${runId}`,
      plan: "free",
      createdAt: Date.now(),
    }) + "\n",
  );
  runConvexCli(state, ["import", "--append", "--table", "orgs", path]);
  const orgs: Doc<"orgs">[] = JSON.parse(
    runConvexCli(state, ["data", "orgs", "--format", "json"], true),
  );
  const org = orgs.find((entry): boolean => entry.slug === slug);
  if (!org) throw new Error("Verify org was not found in the local backend");
  const secret = createAccountSecret();
  const secretHash = createHash("sha256").update(secret).digest("hex");
  runConvexCli(
    state,
    [
      "run",
      "account/accounts:create",
      JSON.stringify({
        orgId: org._id,
        username: slug,
        secretHash: secretHash,
      }),
    ],
    true,
  );

  return secret;
}

// self-host auth trusts the dashboard's session JWKS instead of WorkOS, so no WORKOS_*.
function deploymentEnvEntries(state: InstanceState): Record<string, string> {
  const signingKey: { d?: string } = JSON.parse(
    state.secrets.sessionSigningKey,
  );

  return {
    ACCOUNT_CONFIG_ENCRYPTION_SECRET: state.secrets.accountConfigEncryption,
    ADMIN_ACCOUNT_SECRET: state.secrets.adminAccount,
    BROODS_ACCOUNT_MANAGE_URL: `http://host.docker.internal:${ports(state).core}`,
    BROODS_AUTH_PROVIDER: "self-host",
    BROODS_SESSION_JWKS: JSON.stringify({ keys: [publicJwk(signingKey)] }),
    ...storageEnv(state),
    FILE_SYSTEM_ADMIN_SECRET: state.secrets.fileSystemAdmin ?? "",
    FILE_SYSTEM_URL: fileSystemUrl(state, "host.docker.internal"),
    SERVICE_AUTH_SECRET: state.secrets.serviceAuth,
    STAGE_TICKET_SECRET: state.secrets.stageTicket,
  };
}

// The backend binds the host's port numbers, not the image's 3210/3211: Node actions call
// back at CONVEX_CLOUD_ORIGIN from inside the container.
function ensureConvexContainer(state: InstanceState): void {
  const name = containerName(state.instanceId);
  const { convexApi, convexSite, minio } = ports(state);
  const containerState = dockerContainerState(name);
  // HostConfig, not `docker port`, which lists only a running container's bindings.
  if (
    containerState &&
    !docker(
      ["inspect", "--format", "{{json .HostConfig.PortBindings}}", name],
      { allowFailure: true },
    ).includes(`"${minio}/tcp"`)
  ) {
    throw new Error(
      "this stack predates minio in Convex's network; run `bun run local:up -- --fresh` to recreate it",
    );
  }
  if (containerState === "running") return;
  if (containerState) {
    docker(["start", name]);

    return;
  }

  console.log(`creating convex container ${name}...`);
  docker([
    "run",
    "-d",
    "--name",
    name,
    "-p",
    `${convexApi}:${convexApi}`,
    "-p",
    `${convexSite}:${convexSite}`,
    "-p",
    `127.0.0.1:${minio}:${minio}`,
    "-v",
    `${dataVolumeName(state.instanceId)}:/convex/data`,
    "--add-host",
    "host.docker.internal:host-gateway",
    "-e",
    `INSTANCE_NAME=${state.instanceId}`,
    "-e",
    `INSTANCE_SECRET=${state.instanceSecret}`,
    "-e",
    `CONVEX_CLOUD_ORIGIN=http://127.0.0.1:${ports(state).convexApi}`,
    "-e",
    `CONVEX_SITE_ORIGIN=http://127.0.0.1:${ports(state).convexSite}`,
    "-e",
    "DISABLE_BEACON=true",
    "-e",
    "DO_NOT_REQUIRE_SSL=true",
    "--entrypoint",
    "bash",
    CONVEX_IMAGE,
    "-c",
    `sed -e 's/--port 3210/--port ${convexApi}/' -e 's/--site-proxy-port 3211/--site-proxy-port ${convexSite}/' run_backend.sh > /tmp/run_backend.sh && grep -q -- '--port ${convexApi} ' /tmp/run_backend.sh && grep -q -- '--site-proxy-port ${convexSite} ' /tmp/run_backend.sh && exec bash /tmp/run_backend.sh || { echo 'run_backend.sh no longer binds --port 3210; update the rewrite in scripts/local-stack.ts' >&2; exit 1; }`,
  ]);
}

// routes.yaml is rewritten on every `up` and watched, so a running Traefik picks up changes.
function ensureTraefikContainer(state: InstanceState): void {
  const dir = instanceDir(state.instanceId);
  const edgeDir = join(dir, "edge");
  const logDir = join(dir, "logs");
  mkdirSync(edgeDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  writeFileSync(
    join(edgeDir, "routes.yaml"),
    Bun.YAML.stringify(renderFileConfig(edgeUpstreams(state)), null, 2),
  );

  const name = traefikContainerName(state.instanceId);
  const containerState = dockerContainerState(name);
  if (containerState === "running") return;
  if (containerState) {
    docker(["start", name]);

    return;
  }

  console.log(`creating traefik container ${name}...`);
  docker([
    "run",
    "-d",
    "--name",
    name,
    "-p",
    `${ports(state).edge}:80`,
    "-v",
    `${edgeDir}:/etc/broods-edge:ro`,
    "-v",
    `${logDir}:/logs`,
    "--add-host",
    "host.docker.internal:host-gateway",
    TRAEFIK_IMAGE,
    "--entrypoints.web.address=:80",
    "--providers.file.directory=/etc/broods-edge",
    "--providers.file.watch=true",
    "--accesslog=true",
    "--accesslog.format=json",
    "--accesslog.filepath=/logs/traefik-access.log",
    "--log.filepath=/logs/traefik.log",
  ]);
}

function edgeUpstreams(state: InstanceState): Record<Upstream, string> {
  const upstream = (port: number): string =>
    `http://host.docker.internal:${port}`;

  return {
    config: upstream(ports(state).convexSite),
    core: upstream(ports(state).core),
    gateway: upstream(ports(state).gateway),
  };
}

function generateConvexAdminKey(state: InstanceState): string {
  const output = docker([
    "exec",
    containerName(state.instanceId),
    "./generate_admin_key.sh",
  ]);
  const key = output
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line.includes("|"));
  if (!key) throw new Error(`could not parse admin key from:\n${output}`);

  return key;
}

function runConvexCli(
  state: InstanceState,
  args: string[],
  capture = false,
): string {
  const output = execFileSync("bunx", ["convex", ...args], {
    cwd: join(repoRoot, "packages", "convex"),
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    env: convexCliEnv(state),
  });

  return output ?? "";
}

function tryConvexCli(
  state: InstanceState,
  [program = "", ...args]: readonly string[],
): { ok: boolean; output: string; stdout: string; stderr: string } {
  const result = spawnSync(program, args, {
    cwd: join(repoRoot, "packages", "convex"),
    encoding: "utf8",
    env: convexCliEnv(state),
  });

  return {
    ok: result.status === 0,
    output: result.stdout + result.stderr,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

/** `tryConvexCli` without blocking, so a server the case runs in process can answer the backend. */
async function tryConvexCliAsync(
  state: InstanceState,
  command: readonly string[],
): Promise<{ ok: boolean; output: string }> {
  const child = Bun.spawn([...command], {
    cwd: join(repoRoot, "packages", "convex"),
    env: convexCliEnv(state),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  return { ok: code === 0, output: stdout + stderr };
}

function convexCliEnv(state: InstanceState): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CONVEX_DEPLOY_KEY: undefined,
    // Empty, not unset: a cloud deployment in packages/convex/.env.local must not win.
    CONVEX_DEPLOYMENT: "",
    CONVEX_SELF_HOSTED_ADMIN_KEY: state.adminKey,
    CONVEX_SELF_HOSTED_URL: `http://127.0.0.1:${ports(state).convexApi}`,
  };
}

function isProcessAlive(pid: number | undefined): pid is number {
  if (!pid) return false;
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
}

function processState(pid: number | undefined): string {
  return isProcessAlive(pid) ? `running (pid ${pid})` : "stopped";
}

function spawnDetached(options: {
  args: string[];
  command?: string;
  cwd: string;
  env: Record<string, string>;
  instanceId: string;
  logName: string;
}): number {
  const logDir = join(instanceDir(options.instanceId), "logs");
  mkdirSync(logDir, { recursive: true });
  const log = openSync(join(logDir, `${options.logName}.log`), "a");
  const child = spawn(options.command ?? "bun", options.args, {
    cwd: options.cwd,
    detached: true,
    stdio: ["ignore", log, log],
    env: { ...process.env, ...options.env },
  });
  child.unref();
  if (!child.pid) throw new Error(`failed to spawn ${options.logName}`);
  console.log(`${options.logName} started (pid ${child.pid})`);

  return child.pid;
}

// The admin API binds every interface: Convex calls it from inside its container. The file server
// wants TLS off loopback; this dev stack takes plain HTTP with `--insecure` instead.
function startFileSystem(state: InstanceState): void {
  if (!state.fileSystemBin || isProcessAlive(state.pids.fileSystem)) return;
  const dir = join(instanceDir(state.instanceId), "file-system");
  mkdirSync(join(dir, "store"), { recursive: true });
  state.pids.fileSystem = spawnDetached({
    args: [
      "serve",
      "--listen",
      `127.0.0.1:${ports(state).fileSystemMount}`,
      "--admin",
      `0.0.0.0:${ports(state).fileSystemAdmin}`,
      "--data-dir",
      join(dir, "data"),
      "--store",
      `file://${join(dir, "store")}`,
      "--insecure",
      // Own buckets and the old managed bucket are the stack's MinIO, on loopback.
      "--allow-private-endpoints",
    ],
    command: state.fileSystemBin,
    cwd: dir,
    env: {
      FILE_SYSTEM_ADMIN_SECRET: state.secrets.fileSystemAdmin ?? "",
      FILE_SYSTEM_TOKEN_SECRET: state.secrets.fileSystemToken ?? "",
    },
    instanceId: state.instanceId,
    logName: "file-system",
  });
}

// Mirrors apps/core `serve` plus --watch (keep in sync), which restarts only server.ts.
function startCore(state: InstanceState): void {
  if (isProcessAlive(state.pids.core)) {
    console.log("core already running");

    return;
  }

  const coreDir = join(repoRoot, "apps", "core");
  execFileSync("bun", ["run", "scripts/compaction-prompt.ts"], {
    cwd: coreDir,
    stdio: "inherit",
  });
  state.pids.core = spawnDetached({
    args: [
      "--preload",
      join(repoRoot, "scripts", "local-verify", "fake-model.ts"),
      "--watch",
      "src/server.ts",
    ],
    cwd: coreDir,
    env: {
      ...(state.perf
        ? { BROODS_LOCAL_CONVEX_TRACE: convexTracePath(state.instanceId) }
        : {}),
      ACCOUNT_CONFIG_ENCRYPTION_SECRET: state.secrets.accountConfigEncryption,
      ADMIN_ACCOUNT_SECRET: state.secrets.adminAccount,
      // Pinned over the shell's: the perf fake answers only this host; a gateway would bill.
      ANTHROPIC_BASE_URL: "https://api.anthropic.com/v1",
      ...storageEnv(state),
      // The host `workdir-sandbox` and `closed-lambda-workspace` serve in turn.
      AWS_ENDPOINT_URL_LAMBDA_MICROVMS: `http://127.0.0.1:${ports(state).workdir}`,
      FILE_SYSTEM_CLOSED_MOUNT_ADDRESS: `[::1]:${LOCAL_MICROVM.mountPort}`,
      FILE_SYSTEM_ADMIN_SECRET: state.secrets.fileSystemAdmin ?? "",
      FILE_SYSTEM_MOUNT_ADDRESS: `127.0.0.1:${ports(state).fileSystemMount}`,
      // A deployment exposes its mount port only by choice; the local one is this host's own.
      FILE_SYSTEM_PUBLIC_MOUNT_ADDRESS: `127.0.0.1:${ports(state).fileSystemMount}`,
      FILE_SYSTEM_TOKEN_SECRET: state.secrets.fileSystemToken ?? "",
      FILE_SYSTEM_URL: fileSystemUrl(state, "127.0.0.1"),
      CONVEX_DEPLOY_KEY: state.adminKey ?? "",
      CONVEX_URL: `http://127.0.0.1:${ports(state).convexApi}`,
      IDLE_COMPACTION_MAX_DELAY_MS: "2000",
      MEDIA_TICKET_SECRET: state.secrets.mediaTicket,
      MICROVM_EGRESS_NETWORK_CONNECTOR_ARN: LOCAL_MICROVM.closedConnector,
      MICROVM_IMAGE_IDENTIFIER: LOCAL_MICROVM.image,
      MICROVM_FILE_SYSTEM_NETWORK_CONNECTOR_ARN:
        LOCAL_MICROVM.workspaceConnector,
      PORT: String(ports(state).core),
      PUBLIC_BASE_URL: `http://127.0.0.1:${ports(state).edge}`,
      SERVICE_AUTH_SECRET: state.secrets.serviceAuth,
      SERVICE_NAME: `local-${state.instanceId}-core`,
      STAGE_TICKET_SECRET: state.secrets.stageTicket,
      TERMINAL_TICKET_SECRET: state.secrets.terminalTicket,
      WORKDIR_API_KEY: process.env.WORKDIR_API_KEY ?? "local",
      WORKDIR_URL:
        process.env.WORKDIR_URL ?? `http://127.0.0.1:${ports(state).workdir}`,
    },
    instanceId: state.instanceId,
    logName: "core",
  });
}

// Mirrors apps/dashboard `dev` (run by node), or serves the standalone build the image ships;
// this env wins over .env.local.
async function startDashboard(
  state: InstanceState,
  production: boolean,
): Promise<void> {
  const url = dashboardUrl(state);
  // A next dev server must not answer a perf run, nor a build a dev run.
  if (
    isProcessAlive(state.pids.dashboard) &&
    Boolean(state.dashboardProduction) !== production
  ) {
    await stopProcess(state.pids.dashboard, "dashboard");
    state.pids.dashboard = undefined;
  }
  state.dashboardProduction = production;
  if (isProcessAlive(state.pids.dashboard)) {
    console.log("dashboard already running");

    return;
  }
  if ((await probeHttp(`${url}/healthz`)) !== null) {
    throw new Error(
      `${url} is already serving another app; stop it and run up again`,
    );
  }

  const edgeUrl = `http://127.0.0.1:${ports(state).edge}`;
  // Empty WORKOS_* so the stack proves sign-in works without WorkOS.
  const env = {
    ADMIN_ACCOUNT_SECRET: state.secrets.adminAccount,
    BROODS_BASE_URL: edgeUrl,
    BROODS_SESSION_SIGNING_KEY: state.secrets.sessionSigningKey,
    NEXT_PUBLIC_BROODS_BASE_URL: edgeUrl,
    NEXT_PUBLIC_CONVEX_URL: `http://127.0.0.1:${ports(state).convexApi}`,
    WORKOS_API_KEY: "",
    WORKOS_CLIENT_ID: "",
    WORKOS_COOKIE_PASSWORD: "",
  };
  const port = String(ports(state).dashboard);
  if (!production) {
    state.pids.dashboard = spawnDetached({
      args: [
        join(dashboardDir, "node_modules", ".bin", "next"),
        "dev",
        "--port",
        port,
      ],
      command: "node",
      cwd: dashboardDir,
      env: env,
      instanceId: state.instanceId,
      logName: "dashboard",
    });

    return;
  }

  execFileSync("bun", ["run", "build"], {
    cwd: dashboardDir,
    env: { ...process.env, ...env },
    stdio: "inherit",
  });
  const standalone = join(
    dashboardDir,
    ".next",
    "standalone",
    "apps",
    "dashboard",
  );
  cpSync(
    join(dashboardDir, ".next", "static"),
    join(standalone, ".next", "static"),
    {
      recursive: true,
    },
  );
  cpSync(join(dashboardDir, "public"), join(standalone, "public"), {
    recursive: true,
  });
  state.pids.dashboard = spawnDetached({
    args: ["server.js"],
    cwd: standalone,
    env: { ...env, HOSTNAME: "127.0.0.1", NODE_ENV: "production", PORT: port },
    instanceId: state.instanceId,
    logName: "dashboard",
  });
}

// Mirrors apps/gateway `dev` (keep in sync); no `bun run`, so the pid is the server's.
function startGateway(state: InstanceState): void {
  if (isProcessAlive(state.pids.gateway)) {
    console.log("gateway already running");

    return;
  }

  state.pids.gateway = spawnDetached({
    args: ["--watch", "src/main.ts"],
    cwd: join(repoRoot, "apps", "gateway"),
    env: {
      BROODS_CORE_URL: `http://127.0.0.1:${ports(state).core}`,
      PORT: String(ports(state).gateway),
      TERMINAL_TICKET_SECRET: state.secrets.terminalTicket,
    },
    instanceId: state.instanceId,
    logName: "gateway",
  });
}

// Waits for the exit so the next `up` never races a dying process for its port.
async function stopProcess(
  pid: number | undefined,
  name: string,
): Promise<void> {
  if (!isProcessAlive(pid)) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const exited = await pollUntil(
    { initialIntervalMs: 50, maxIntervalMs: 100, timeoutMs: 5_000 },
    async () => (isProcessAlive(pid) ? null : true),
  );
  if (exited) {
    console.log(`stopped ${name} (pid ${pid})`);

    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
  const reaped = await pollUntil(
    { initialIntervalMs: 20, maxIntervalMs: 50, timeoutMs: 300 },
    async () => (isProcessAlive(pid) ? null : true),
  );
  if (!reaped) {
    throw new Error(`${name} (pid ${pid}) survived SIGKILL`);
  }
  console.log(`stopped ${name} (pid ${pid}, forced)`);
}

function containerMemory(name: string): string | null {
  const output = docker(
    ["stats", "--no-stream", "--format", "{{.MemUsage}}", name],
    { allowFailure: true },
  ).trim();

  return output || null;
}

function containerName(instanceId: string): string {
  return `broods-convex-${instanceId}`;
}

function traefikContainerName(instanceId: string): string {
  return `broods-traefik-${instanceId}`;
}

function dataVolumeName(instanceId: string): string {
  return `${containerName(instanceId)}-data`;
}

function docker(
  args: string[],
  options: { allowFailure?: boolean } = {},
): string {
  try {
    return execFileSync("docker", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", options.allowFailure ? "ignore" : "inherit"],
    });
  } catch (error) {
    if (options.allowFailure) return "";
    throw error;
  }
}

function dockerContainerState(name: string): string | null {
  const output = docker(["inspect", "--format", "{{.State.Status}}", name], {
    allowFailure: true,
  }).trim();

  return output || null;
}

function pullImage(image: string): Promise<void> {
  if (docker(["image", "inspect", image], { allowFailure: true })) {
    return Promise.resolve();
  }

  return new Promise((resolvePull, rejectPull): void => {
    const child = spawn("docker", ["pull", "--quiet", image], {
      stdio: "ignore",
    });
    child.on("error", rejectPull);
    child.on("exit", (code): void => {
      if (code === 0) resolvePull();
      else rejectPull(new Error(`docker pull ${image} exited with ${code}`));
    });
  });
}

async function createAccount(
  edgeUrl: string,
  adminSecret: string,
  username: string,
): Promise<string> {
  const response = await fetch(`${edgeUrl}/v1/accounts`, {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
    headers: {
      Authorization: `Bearer ${adminSecret}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ username: username }),
  });
  const body = (await response.json()) as { error?: string; secret?: string };
  assertStep(
    "create account (core, admin bearer)",
    response.status === 201 && typeof body.secret === "string",
    `status ${response.status}: ${body.error ?? "no account key in response"}`,
  );

  return body.secret;
}

// The command behind a verify case's `convex <args>`: the CLI, except that `run` skips its startup.
function verifyCommand([command = "", ...args]: readonly string[]): string[] {
  return command === "run"
    ? ["bun", CONVEX_RUN, ...args]
    : ["bunx", "convex", command, ...args];
}

function verifyContext(
  state: InstanceState,
  accountSecret: string,
  runId: string,
  measure: VerifyContext["measure"],
): VerifyContext {
  const edgeUrl = `http://127.0.0.1:${ports(state).edge}`;

  return {
    ...smokeModel(),
    account: new BroodsAccountClient({
      accountSecret: accountSecret,
      baseUrl: edgeUrl,
    }),
    accountSecret: accountSecret,
    fileSystem: {
      adminSecret: state.secrets.fileSystemAdmin ?? "",
      bin: state.fileSystemBin ?? "file-system",
      mountAddress: `127.0.0.1:${ports(state).fileSystemMount}`,
      tokenSecret: state.secrets.fileSystemToken ?? "",
      url: fileSystemUrl(state, "127.0.0.1"),
    },
    client: new BroodsClient({ apiKey: accountSecret, baseUrl: edgeUrl }),
    configPlaneUrl: `http://127.0.0.1:${ports(state).convexSite}`,
    convex: (args) => tryConvexCli(state, verifyCommand(args)),
    convexAsync: (args) => tryConvexCliAsync(state, verifyCommand(args)),
    coreLogPath: join(instanceDir(state.instanceId), "logs", "core.log"),
    edgeUrl: edgeUrl,
    measure: measure,
    runId: runId,
    github: {
      ...LOCAL_GITHUB_APP,
      port: ports(state).github,
      privateKey: state.secrets.githubAppKey ?? "",
      webhookSecret: state.secrets.githubWebhook ?? "",
    },
    s3: minioStore(state),
    serviceSecret: state.secrets.serviceAuth,
    startLimitedEdge: () =>
      startLimitedEdge(TRAEFIK_IMAGE, edgeUpstreams(state)),
    stageTicketSecret: state.secrets.stageTicket,
    workdirPort: ports(state).workdir,
  };
}

async function waitForHttp(
  url: string,
  what: string,
  expectedStatus?: number,
): Promise<void> {
  const ready = await pollUntil(
    {
      initialIntervalMs: 100,
      maxIntervalMs: 500,
      timeoutMs: HEALTH_TIMEOUT_MS,
    },
    async () => {
      const statusCode = await probeHttp(url);
      const ok =
        expectedStatus === undefined
          ? statusCode !== null && statusCode < 400
          : statusCode === expectedStatus;

      return ok ? statusCode : null;
    },
  );
  if (ready === null) {
    throw new Error(
      `${what} did not become ready within ${HEALTH_TIMEOUT_MS}ms (${url})`,
    );
  }
  console.log(`${what} ready`);
}

function lastPerfSummaries(instanceId: string): string[] {
  const path = perfLogPath(instanceId);

  return ["up", "verify"].flatMap((command) => {
    const record = lastJsonLine<PerfRecord>(
      path,
      (candidate) => candidate.command === command,
    );

    return record
      ? [
          `last ${command} ${(record.totalMs / 1000).toFixed(1)}s (${record.at})`,
        ]
      : [];
  });
}

async function measureStep<T>(
  perf: PerfStep[],
  step: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  const start = Date.now();
  try {
    return await fn();
  } finally {
    perf.push({ ms: Date.now() - start, step: step });
  }
}

function convexTracePath(instanceId: string): string {
  return join(instanceDir(instanceId), "convex-calls.jsonl");
}

function perfLogPath(instanceId: string): string {
  return join(instanceDir(instanceId), "perf.jsonl");
}

function printPerfBreakdown(perf: PerfStep[], totalMs: number): void {
  console.log("\ntiming:");
  for (const entry of perf) {
    console.log(
      `  ${(entry.ms / 1000).toFixed(2).padStart(7)}s  ${entry.step}`,
    );
  }
  console.log(`  ${(totalMs / 1000).toFixed(2).padStart(7)}s  total`);
}

function processRssMb(pids: (number | undefined)[]): Map<number, number> {
  const alive = pids.filter((pid) => isProcessAlive(pid));
  const rss = new Map<number, number>();
  if (alive.length === 0) return rss;
  try {
    const output = execFileSync(
      "ps",
      ["-o", "pid=,rss=", "-p", alive.join(",")],
      { encoding: "utf8" },
    );
    for (const line of output.trim().split("\n")) {
      const [pid, kb] = line.trim().split(/\s+/);
      if (pid && kb) rss.set(Number(pid), Math.round(Number(kb) / 1024));
    }
  } catch {}

  return rss;
}

function recordPerf(
  instanceId: string,
  command: string,
  steps: PerfStep[],
  totalMs: number,
  failed?: string,
): void {
  const record: PerfRecord = {
    at: new Date().toISOString(),
    command: command,
    failed: failed,
    steps: steps,
    totalMs: totalMs,
  };
  mkdirSync(instanceDir(instanceId), { recursive: true });
  writeFileSync(perfLogPath(instanceId), `${JSON.stringify(record)}\n`, {
    flag: "a",
  });

  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  const rows = steps.map(
    (entry) => `| ${entry.step} | ${(entry.ms / 1000).toFixed(2)}s |`,
  );
  const verdict = failed ? `failed at ${failed}` : "passed";
  writeFileSync(
    summaryPath,
    [
      `### local-stack ${command}: ${verdict} in ${(totalMs / 1000).toFixed(1)}s`,
      "",
      "| step | time |",
      "| --- | --- |",
      ...rows,
      "",
    ].join("\n"),
    { flag: "a" },
  );
}

function currentInstanceId(): string {
  const digest = createHash("sha1").update(repoRoot).digest("hex").slice(0, 8);
  const basename = repoRoot.split("/").findLast(Boolean) ?? "broods";

  return `${basename}-${digest}`;
}

// Convex, core and the file server all read the legacy store, and the file server keeps its
// address, so it has to be one the host and the Convex container both reach: see
// `ensureMinioContainer`.
function storageEnv(state: InstanceState): Record<string, string> {
  return {
    ALLOW_PRIVATE_STORAGE_ENDPOINTS: "true",
    AWS_ACCESS_KEY_ID: MINIO_KEYS.id,
    AWS_ENDPOINT_URL_S3: minioUrl(state),
    AWS_REGION: "us-east-1",
    AWS_SECRET_ACCESS_KEY: MINIO_KEYS.secret,
    LEGACY_WORKSPACE_BUCKET: LEGACY_BUCKET,
    LEGACY_WORKSPACE_BUCKET_ACCESS_KEY_ID: MINIO_KEYS.id,
    LEGACY_WORKSPACE_BUCKET_ENDPOINT: minioUrl(state),
    LEGACY_WORKSPACE_BUCKET_SECRET_ACCESS_KEY: MINIO_KEYS.secret,
    SKILLS_BUCKET_NAME: SKILLS_BUCKET,
  };
}

function minioStore(state: InstanceState): VerifyContext["s3"] {
  return {
    endpoint: minioUrl(state),
    accessKeyId: MINIO_KEYS.id,
    secretAccessKey: MINIO_KEYS.secret,
    legacyBucket: LEGACY_BUCKET,
  };
}

function minioUrl(state: InstanceState): string {
  return `http://127.0.0.1:${ports(state).minio}`;
}

function minioContainerName(instanceId: string): string {
  return `broods-minio-${instanceId}`;
}

// In the Convex container's network, which publishes its port: a Mac's host has no route to a
// container's own address, and 127.0.0.1 with that port is minio on both sides.
async function ensureMinioContainer(state: InstanceState): Promise<void> {
  const name = minioContainerName(state.instanceId);
  const containerState = dockerContainerState(name);
  if (containerState !== "running") {
    if (containerState) docker(["start", name]);
    else
      docker([
        "run",
        "-d",
        "--name",
        name,
        "--network",
        `container:${containerName(state.instanceId)}`,
        "-e",
        `MINIO_ROOT_USER=${MINIO_KEYS.id}`,
        "-e",
        `MINIO_ROOT_PASSWORD=${MINIO_KEYS.secret}`,
        MINIO_IMAGE,
        "server",
        "/data",
        "--address",
        `:${ports(state).minio}`,
      ]);
  }
  await waitForHttp(`${minioUrl(state)}/minio/health/ready`, "minio");
  for (const bucket of [SKILLS_BUCKET, LEGACY_BUCKET])
    await ensureBucket(minioStore(state), bucket);
}

function fileSystemUrl(state: InstanceState, host: string): string {
  return `http://${host}:${ports(state).fileSystemAdmin}`;
}

function dashboardUrl(state: InstanceState): string {
  return `http://localhost:${ports(state).dashboard}`;
}

function instanceDir(instanceId: string): string {
  return join(STATE_ROOT, instanceId);
}

function loadOrCreateState(): InstanceState {
  const instanceId = currentInstanceId();
  const existing = loadState(instanceId);
  if (existing && !existing.secrets.stageTicket) {
    throw new Error(
      "this stack predates the per-purpose secrets; run `up --fresh` to recreate it",
    );
  }
  if (existing && existing.portBase === undefined) {
    throw new Error(
      "this stack predates the Traefik edge; run `bun run local:up -- --fresh` to recreate it",
    );
  }
  if (existing && !existing.secrets.sessionSigningKey) {
    throw new Error(
      "this stack predates the self-hosted sign-in; run `bun run local:up -- --fresh` to recreate it",
    );
  }
  if (existing && !existing.secrets.githubAppKey) {
    existing.secrets.githubAppKey = newGitHubAppKey();
    existing.secrets.githubWebhook = randomBytes(24).toString("hex");
    saveState(existing);
  }
  if (existing && !existing.secrets.fileSystemAdmin) {
    existing.secrets.fileSystemAdmin = randomBytes(24).toString("hex");
    existing.secrets.fileSystemToken = randomBytes(24).toString("hex");
    saveState(existing);
  }
  if (existing) return existing;

  return reservePortBase(STATE_ROOT, (portBase): InstanceState => {
    const state: InstanceState = {
      instanceId: instanceId,
      instanceSecret: randomBytes(32).toString("hex"),
      pids: {},
      portBase: portBase,
      secrets: {
        accountConfigEncryption: randomBytes(24).toString("hex"),
        adminAccount: `local_admin_${randomBytes(18).toString("hex")}`,
        fileSystemAdmin: randomBytes(24).toString("hex"),
        fileSystemToken: randomBytes(24).toString("hex"),
        githubAppKey: newGitHubAppKey(),
        githubWebhook: randomBytes(24).toString("hex"),
        mediaTicket: randomBytes(24).toString("hex"),
        serviceAuth: randomBytes(24).toString("hex"),
        sessionSigningKey: newSessionSigningKey(),
        stageTicket: randomBytes(24).toString("hex"),
        terminalTicket: randomBytes(24).toString("hex"),
      },
    };
    saveState(state);

    return state;
  });
}

function loadState(instanceId: string): InstanceState | null {
  const path = join(instanceDir(instanceId), "state.json");
  if (!existsSync(path)) return null;

  return JSON.parse(readFileSync(path, "utf8")) as InstanceState;
}

// An RSA key in the PKCS#1 PEM GitHub hands an App.
function newGitHubAppKey(): string {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

  return privateKey.export({ format: "pem", type: "pkcs1" }).toString();
}

// A P-256 key as a private JWK, the form BROODS_SESSION_SIGNING_KEY takes.
function newSessionSigningKey(): string {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });

  return JSON.stringify({
    ...privateKey.export({ format: "jwk" }),
    alg: SELF_HOST_ALGORITHM,
    kid: SELF_HOST_KEY_ID,
    use: "sig",
  });
}

function ports(state: InstanceState): InstancePorts {
  const base = state.portBase;

  return {
    minio: sidePort(base),
    fileSystemAdmin: base + 8,
    fileSystemMount: base + 7,
    convexApi: base + 2,
    convexSite: base + 3,
    core: base + 1,
    dashboard: base + 5,
    edge: base,
    gateway: base + 4,
    github: base + 6,
    workdir: base + 9,
  };
}

// Owner-only: state.json holds the admin and encryption secrets.
function saveState(state: InstanceState): void {
  const dir = instanceDir(state.instanceId);
  const path = join(dir, "state.json");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  writeFileSync(path, JSON.stringify(state, null, 2), { mode: 0o600 });
  chmodSync(path, 0o600);
}
