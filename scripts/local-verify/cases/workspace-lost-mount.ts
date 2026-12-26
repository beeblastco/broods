import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  clearSessions,
  closeSandbox,
  endSessions,
  flushSessions,
  inSandbox,
  inWorkspace,
  type SessionEnd,
  WRITES_LOST_EXIT,
} from "../../../apps/core/src/harness/sandbox/file-system-session.ts";
import { toErrorMessage } from "../../../apps/core/src/shared/errors.ts";
import { shellQuote } from "../../../apps/core/src/harness/sandbox/utils.ts";
import { workspaceNamespace } from "../../../packages/convex/model/workspaceRules.ts";
import {
  assertStep,
  unmountWorkspace,
  type VerifyContext,
} from "../harness.ts";
import {
  adminClient,
  hostSessions,
  mountDisk,
  mounted,
} from "./workspace-sharing.ts";

const SECRET_BYTES = "bytes-of-this-workspace-only";

type Mount = (name: string, disk: string) => string;

// What a sandbox does with a mount that was cut off, killed, in use, or must not be in a snapshot.
// The functions are the executors' own, run here against the stack's server.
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
  // Each under a root of its own: a sandbox's sessions are the ones under its root.
  const mount: Mount = (name, disk) => {
    const path = join(scratch, name, "ws");
    mounts.push(path);
    const { ok, detail } = mountDisk(context.fileSystem, disk, path);
    assertStep(`${name} mounts`, ok, detail);

    return path;
  };
  try {
    await cutOffMountsRecover(context, disk, mount);
    await killedMountSaysSo(context, disk, mount);
    await releaseStopsWhatUsesTheMount(context, disk, mount);
    await snapshotDiskHoldsNothing(context, disk, mount);
    await commandsAndSnapshotsTakeTurns(context, disk, mount);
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
  const headers = { Authorization: `Bearer ${context.fileSystem.adminSecret}` };
  const url = `${context.fileSystem.url}/v1/disks/${second}`;
  await fetch(`${url}?mode=511`, { method: "PUT", headers: headers });
  try {
    const again = await cutOff(context, disk, mount, "again");
    const released = await cutOff(context, second, mount, "released");
    const first = mountDisk(context.fileSystem, disk, again);
    writeFileSync(join(again, "again.txt"), "again");
    await flushSessions(hostSessions(context.fileSystem, dirname(again)));
    const onServer = await adminClient(context.fileSystem).read(
      disk,
      "again.txt",
    );
    const unread = mountDisk(context.fileSystem, disk, again);
    const read = mountDisk(context.fileSystem, disk, again, {
      ack: first.notice?.id,
    });
    assertStep(
      "the next command on a cut off mount writes again, and hears what was lost until it is acknowledged",
      first.ok &&
        first.notice !== undefined &&
        onServer === "again" &&
        unread.notice?.id === first.notice.id &&
        read.ok &&
        read.notice === undefined,
      JSON.stringify({ first: first, unread: unread, read: read }),
    );

    // A MicroVM's drain runs in an exec with another TMPDIR than its mount.
    const elsewhere = { TMPDIR: dirname(released), XDG_RUNTIME_DIR: "/none" };
    const started = Date.now();
    const end = await endSessions(
      hostSessions(context.fileSystem, dirname(released), elsewhere),
    );
    assertStep(
      "the drain of a cut off mount ends at once and says its writes are lost",
      end.exitCode === WRITES_LOST_EXIT &&
        end.output.includes("unsent.txt") &&
        !mounted(released) &&
        Date.now() - started < 5_000,
      JSON.stringify(end),
    );
  } finally {
    await fetch(`${url}?purge=1`, { method: "DELETE", headers: headers });
  }
}

// A mount whose process does not answer while another one writes: the file server goes on without
// it.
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
  spawnSync("sync", [other]);
  process.kill(pid, "SIGCONT");

  return path;
}

async function killedMountSaysSo(
  context: VerifyContext,
  disk: string,
  mount: Mount,
): Promise<void> {
  const path = mount("killed", disk);
  const sessions = hostSessions(context.fileSystem, dirname(path));
  const kill = (): void => {
    writeFileSync(join(path, "late.txt"), String(Date.now()));
    killMount(path);
  };
  kill();
  const next = mountDisk(context.fileSystem, disk, path);
  const read = mountDisk(context.fileSystem, disk, path, {
    ack: next.notice?.id,
  });
  kill();
  const end = await endSessions(sessions);
  assertStep(
    "a killed mount is said by the next command, and by the drain",
    next.ok &&
      next.notice !== undefined &&
      read.ok &&
      read.notice === undefined &&
      end.exitCode === WRITES_LOST_EXIT &&
      end.output.includes("may be lost"),
    JSON.stringify({ next: next, read: read, end: end }),
  );

  // A sandbox its provider restarted: the process is gone and so is the mount itself.
  const restart = async (unsent: boolean): Promise<SessionEnd> => {
    mountDisk(context.fileSystem, disk, path);
    await flushSessions(sessions);
    if (unsent) writeFileSync(join(path, "late.txt"), String(Date.now()));
    killMount(path);
    spawnSync("fusermount3", ["-uz", path]);

    return await endSessions(sessions);
  };
  await clearSessions(sessions).catch((): void => {});
  const clean = await restart(false);
  const dirty = await restart(true);
  assertStep(
    "a restarted sandbox's dead mount fails no release, unless it held unsent writes",
    clean.exitCode === 0 && dirty.exitCode === WRITES_LOST_EXIT,
    JSON.stringify({ clean: clean, dirty: dirty }),
  );
}

async function releaseStopsWhatUsesTheMount(
  context: VerifyContext,
  disk: string,
  mount: Mount,
): Promise<void> {
  const path = mount("busy", disk);
  const sessions = hostSessions(context.fileSystem, dirname(path));
  const job = spawn(
    "bash",
    ["-c", 'trap "" TERM; while :; do echo x >>job.txt; sleep 0.05; done'],
    { cwd: path, stdio: "ignore" },
  );
  await Bun.sleep(300);
  const end = await endSessions(sessions);
  const saved = await adminClient(context.fileSystem).read(disk, "job.txt");
  const beside = await sessions.shell(
    inWorkspace(shellQuote(path), "echo beside >beside.txt"),
  );
  assertStep(
    "a release stops a job that ignores SIGTERM, saves what it wrote, and nothing runs on the bare folder after",
    end.exitCode === 0 &&
      job.signalCode === "SIGKILL" &&
      saved !== null &&
      !mounted(path) &&
      beside.exitCode === 125 &&
      readdirSync(path).length === 0,
    JSON.stringify({ end: end, saved: saved?.length, beside: beside }),
  );
}

async function snapshotDiskHoldsNothing(
  context: VerifyContext,
  disk: string,
  mount: Mount,
): Promise<void> {
  const live = mount("snapshot", disk);
  const root = dirname(live);
  const sessions = hostSessions(context.fileSystem, root);
  writeFileSync(join(live, "live.txt"), SECRET_BYTES);
  const flushed = await flushSessions(sessions);
  const holdsBefore = diskHolds(root);
  const state = join(root, ".ws.file-system");
  const kept = join(dirname(root), "old-snapshot");
  cpSync(state, kept, {
    recursive: true,
    filter: (path) => !path.endsWith("sock"),
  });

  const job = spawn("sleep", ["30"], { cwd: live });
  const refused = await clearSessions(sessions).catch(toErrorMessage);
  const stillMounted = mounted(live);
  job.kill();
  await new Promise((resolve) => job.once("close", resolve));
  const cleared = await clearSessions(sessions).catch(toErrorMessage);
  const saved = await adminClient(context.fileSystem).read(disk, "live.txt");
  assertStep(
    "a pause flushes every mount, and a snapshot is refused while a job uses one",
    flushed.exitCode === 0 &&
      String(refused).includes("in use by sleep") &&
      stillMounted,
    JSON.stringify({ flushed: flushed, refused: refused }),
  );
  assertStep(
    "the disk a snapshot copies holds no token, cached byte or file of the workspace",
    holdsBefore &&
      cleared === undefined &&
      readdirSync(root).length === 0 &&
      saved === SECRET_BYTES,
    JSON.stringify({ cleared: cleared, left: readdirSync(root) }),
  );

  // An image that holds the state of another sandbox's mount after all.
  cpSync(kept, state, { recursive: true });
  writeFileSync(join(state, "cache", "old"), SECRET_BYTES);
  const oldToken = readFileSync(join(state, "token"), "utf8");
  const booted = mountDisk(context.fileSystem, disk, live, { sub: "another" });
  assertStep(
    "a mount beside an old snapshot's leftovers uses neither its token nor its cache",
    booted.ok &&
      !existsSync(join(state, "cache", "old")) &&
      readFileSync(join(state, "token"), "utf8") !== oldToken,
    booted.detail,
  );
}

// Commands and snapshots of one sandbox at once, admitted as the executors do.
async function commandsAndSnapshotsTakeTurns(
  context: VerifyContext,
  disk: string,
  mount: Mount,
): Promise<void> {
  const path = mount("turns", disk);
  const root = dirname(path);
  const sessions = hostSessions(context.fileSystem, root);
  const ran = await Promise.all(
    Array.from({ length: 12 }, async (_, index): Promise<number | string> => {
      await Bun.sleep(index * 40);

      return await inSandbox(root, async () => {
        const up = mountDisk(context.fileSystem, disk, path);
        await Bun.sleep(20);
        const write = `echo ${index} >turn-${index}.txt`;
        const { exitCode } = await sessions.shell(
          inWorkspace(shellQuote(path), write),
        );

        return up.ok ? (exitCode ?? "killed") : up.detail;
      });
    }).concat(
      Array.from({ length: 3 }, async (_, index): Promise<number | string> => {
        await Bun.sleep(100 + index * 130);

        return await closeSandbox(root, async () => {
          await clearSessions(sessions);
          await Bun.sleep(100);

          return readdirSync(root).length;
        });
      }),
    ),
  );
  await endSessions(sessions);
  const files = adminClient(context.fileSystem);
  const saved = await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      files.read(disk, `turn-${index}.txt`),
    ),
  );
  assertStep(
    "commands and snapshots at once: every write is saved, and no copy holds anything of the workspace",
    ran.every((outcome) => outcome === 0) &&
      saved.every((text, index) => text === `${index}\n`),
    JSON.stringify({ ran: ran, saved: saved }),
  );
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

function killMount(path: string): void {
  process.kill(pidOf(path), "SIGKILL");
  spawnSync("sleep", ["0.3"]);
}

function pidOf(path: string): number {
  return Number(
    spawnSync("pgrep", ["-f", "--", `file-system mount .* ${path}$`], {
      encoding: "utf8",
    }).stdout.split("\n")[0],
  );
}
