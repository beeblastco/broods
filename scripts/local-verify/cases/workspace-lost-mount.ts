import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  byeolDrainAllScript,
  byeolDrainScript,
  byeolFlushAllScript,
  byeolUnmountAllScript,
  WRITES_LOST_EXIT,
} from "../../../apps/core/src/harness/sandbox/byeol-mount.ts";
import {
  REMOUNTED,
  shellQuote,
} from "../../../apps/core/src/harness/sandbox/utils.ts";
import { workspaceNamespace } from "../../../packages/convex/model/workspaceRules.ts";
import {
  assertStep,
  pollUntil,
  unmountWorkspace,
  type VerifyContext,
} from "../harness.ts";
import {
  adminClient,
  mountDisk,
  mounted,
  readText,
} from "./workspace-sharing.ts";

const SECRET_BYTES = "bytes-of-this-workspace-only";

type Mount = (name: string, disk: string) => string;

// What a sandbox does with a mount that was cut off, killed, or must not be in a snapshot. The
// scripts are the executors' own, run here against the stack's server.
export async function workspaceLostMount(
  context: VerifyContext,
): Promise<void> {
  const account = context.account;
  const { accountId } = await account.getAccount();
  const { workspaceId } = await account.createWorkspace({
    name: `lost-${context.runId}`,
  });
  await account.writeWorkspaceFile(workspaceId, "made.txt", "made");
  const disk = await workspaceNamespace(accountId, workspaceId);
  const scratch = mkdtempSync(join(tmpdir(), "broods-lost-"));
  const mounts: string[] = [];
  const mount: Mount = (name, disk) => {
    const path = join(scratch, name);
    mounts.push(path);
    const { ok, detail } = mountDisk(context.byeol, disk, path);
    assertStep(`${name} mounts`, ok, detail);

    return path;
  };
  try {
    await cutOffMountsRecover(context, disk, mount);
    killedMountSaysSo(context, disk, mount);
    await snapshotDiskHoldsNothing(context, disk, join(scratch, "vm"));
  } finally {
    for (const path of mounts) unmountWorkspace(path);
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function cutOffMountsRecover(
  context: VerifyContext,
  disk: string,
  mount: Mount,
): Promise<void> {
  // Each on a disk of its own: a mount holds writes back only while it is the disk's one writer.
  const second = `${disk.slice(0, 43)}-cut`;
  const headers = { Authorization: `Bearer ${context.byeol.adminSecret}` };
  const url = `${context.byeol.url}/v1/disks/${second}`;
  await fetch(`${url}?mode=511`, { method: "PUT", headers: headers });
  try {
    const again = await cutOff(context, disk, mount, "again");
    const released = await cutOff(context, second, mount, "released");
    await cutOffMountsEnd(context, disk, again, released);
  } finally {
    await fetch(`${url}?purge=1`, { method: "DELETE", headers: headers });
  }
}

// A mount whose process does not answer while another one writes: Byeol goes on without it.
async function cutOff(
  context: VerifyContext,
  disk: string,
  mount: Mount,
  name: string,
): Promise<string> {
  const path = mount(name, disk);
  const pid = pidOf(path);
  writeFileSync(join(path, "unsent.txt"), "unsent");
  process.kill(pid, "SIGSTOP");
  const other = mount(`${name}-other`, disk);
  writeFileSync(join(other, "other.txt"), "other");
  sh(context, `sync ${shellQuote(other)}`);
  process.kill(pid, "SIGCONT");
  const lost = await pollUntil(
    { initialIntervalMs: 250, maxIntervalMs: 500, timeoutMs: 30_000 },
    async (): Promise<true | null> => (isLost(context, path) ? true : null),
  );
  assertStep(
    `${name}: a mount with unsent writes is cut off when another one writes`,
    lost === true,
    readText(`${path}.log`) ?? "",
  );

  return path;
}

async function cutOffMountsEnd(
  context: VerifyContext,
  disk: string,
  again: string,
  released: string,
): Promise<void> {
  const first = mountDisk(context.byeol, disk, again);
  writeFileSync(join(again, "again.txt"), "again");
  const flushed = sh(context, `sync ${shellQuote(again)}`);
  const onServer = await adminClient(context.byeol).read(disk, "again.txt");
  const second = mountDisk(context.byeol, disk, again);
  assertStep(
    "the next command on a cut off mount writes again and is told once what was lost",
    first.ok &&
      first.detail.includes(REMOUNTED) &&
      flushed.status === 0 &&
      onServer === "again" &&
      second.ok &&
      !second.detail.includes(REMOUNTED),
    JSON.stringify({ first: first, second: second, onServer: onServer }),
  );

  const started = Date.now();
  const drain = sh(context, byeolDrainScript(shellQuote(released)));
  assertStep(
    "the drain of a cut off mount ends at once and says its writes are lost",
    drain.status === WRITES_LOST_EXIT &&
      drain.stderr.includes("is lost") &&
      !mounted(released) &&
      Date.now() - started < 5_000,
    `${drain.status} ${drain.stderr}`,
  );
}

function killedMountSaysSo(
  context: VerifyContext,
  disk: string,
  mount: Mount,
): void {
  const path = mount("killed", disk);
  const kill = (): void => {
    writeFileSync(join(path, "late.txt"), "late");
    process.kill(pidOf(path), "SIGKILL");
    spawnSync("sleep", ["0.3"]);
  };
  kill();
  const first = mountDisk(context.byeol, disk, path);
  const second = mountDisk(context.byeol, disk, path);
  kill();
  const drain = sh(context, byeolDrainScript(shellQuote(path)));
  assertStep(
    "a killed mount is said once by the next command, and by the drain",
    first.ok &&
      first.detail.includes(REMOUNTED) &&
      second.ok &&
      !second.detail.includes(REMOUNTED) &&
      drain.status === WRITES_LOST_EXIT &&
      drain.stderr.includes("may be lost"),
    JSON.stringify({ first: first, second: second, drain: drain }),
  );

  // A sandbox its provider restarted: the process is gone and so is the mount itself.
  const restart = mountDisk(context.byeol, disk, path);
  process.kill(pidOf(path), "SIGKILL");
  spawnSync("sleep", ["0.3"]);
  spawnSync("fusermount3", ["-uz", path]);
  const release = sh(context, byeolDrainScript(shellQuote(path)));
  assertStep(
    "a restarted sandbox's dead mount fails no release",
    restart.ok && release.status === 0,
    `${release.status} ${release.stderr}`,
  );
}

async function snapshotDiskHoldsNothing(
  context: VerifyContext,
  disk: string,
  root: string,
): Promise<void> {
  mkdirSync(root);
  const live = join(root, "live");
  const restarted = join(root, "restarted");
  try {
    for (const path of [live, restarted]) {
      mountDisk(context.byeol, disk, path);
      writeFileSync(join(path, `${path.slice(-4)}.txt`), SECRET_BYTES);
    }
    const flush = sh(context, under(root, byeolFlushAllScript()));
    process.kill(pidOf(restarted), "SIGKILL");
    spawnSync("sleep", ["0.3"]);
    spawnSync("fusermount3", ["-uz", restarted]);
    const holdsBefore = diskHolds(root);

    const job = spawn("sleep", ["30"], { cwd: live });
    const refused = sh(context, under(root, byeolUnmountAllScript(root)));
    const stillMounted = mounted(live);
    job.kill();
    await new Promise((resolve) => job.once("close", resolve));
    const cleared = sh(context, under(root, byeolUnmountAllScript(root)));
    const saved = await adminClient(context.byeol).read(disk, "live.txt");
    assertStep(
      "a pause flushes every mount, and a snapshot is refused while a job uses one",
      flush.status === 0 &&
        refused.status === 1 &&
        refused.stderr.includes("still uses the workspace") &&
        stillMounted,
      JSON.stringify({ flush: flush, refused: refused }),
    );
    assertStep(
      "the disk a snapshot copies holds no token, cached byte or file of the workspace",
      holdsBefore &&
        cleared.status === 0 &&
        !diskHolds(root) &&
        readdirSync(root).every((name) => name.endsWith(".lock")) &&
        saved === SECRET_BYTES,
      JSON.stringify({ cleared: cleared, left: readdirSync(root) }),
    );

    // An image made before this step existed: a stale token and cache beside the mount point.
    mkdirSync(`${live}.cache`);
    writeFileSync(`${live}.cache/old`, SECRET_BYTES);
    writeFileSync(`${live}.token`, "old-token\n");
    writeFileSync(`${live}.token-sub`, "the-old-sandbox\n");
    const booted = mountDisk(context.byeol, disk, live);
    assertStep(
      "a mount beside an old snapshot's leftovers uses neither its token nor its cache",
      booted.ok &&
        !existsSync(`${live}.cache/old`) &&
        readFileSync(`${live}.token`, "utf8") !== "old-token\n",
      booted.detail,
    );
    writeFileSync(join(live, "last.txt"), "last");
    const drained = sh(context, under(root, byeolDrainAllScript(root)));
    assertStep(
      "the release drain ships every mount",
      drained.status === 0 &&
        (await adminClient(context.byeol).read(disk, "last.txt")) === "last",
      `${drained.status} ${drained.stderr}`,
    );
  } finally {
    unmountWorkspace(live);
    unmountWorkspace(restarted);
  }
}

// Whether the disk under `root`, mounts left out, holds a token or a byte of the workspace.
function diskHolds(root: string): boolean {
  return (
    spawnSync("sh", [
      "-c",
      `find "$1" -xdev -type f -exec grep -laE '^v2\\.|${SECRET_BYTES}' {} + | grep -q .`,
      "sh",
      root,
    ]).status === 0
  );
}

function isLost(context: VerifyContext, path: string): boolean {
  return sh(context, `byeol status ${shellQuote(path)}`).stdout.includes(
    '"lost": true',
  );
}

function pidOf(path: string): number {
  return Number(readFileSync(`${path}.pid`, "utf8"));
}

function sh(
  context: VerifyContext,
  script: string,
): { status: number | null; stdout: string; stderr: string } {
  const { status, stdout, stderr } = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    timeout: 90_000,
    env: {
      ...process.env,
      PATH: `${dirname(context.byeol.bin)}:${process.env.PATH}`,
    },
  });

  return { status: status, stdout: stdout, stderr: stderr };
}

// A script for every mount of a sandbox, kept to the ones under `root`: this host has others.
function under(root: string, script: string): string {
  return script.replace(
    '$3 == "fuse.byeol" {',
    `$3 == "fuse.byeol" && index($2, "${root}/") == 1 {`,
  );
}
