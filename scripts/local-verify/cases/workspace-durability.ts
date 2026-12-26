import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  close,
  fsyncSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { workspaceNamespace } from "../../../packages/convex/model/workspaceRules.ts";
import {
  assertStep,
  pollUntil,
  unmountWorkspace,
  type VerifyContext,
} from "../harness.ts";
import { mountDisk } from "./workspace-sharing.ts";

// Lanes run side by side, each on its own workspace: a read after a killed mount waits out
// that mount's lease, so one workspace alone would take 20 such waits.
const LANES = 4;
const TRIALS_PER_LANE = 5;

// What a sandbox fsynced is on the file server when fsync returns: the mount is killed the
// moment it does, and another reader finds every byte, 20 times out of 20.
export async function workspaceDurability(
  context: VerifyContext,
): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), "broods-durable-"));
  try {
    const lanes = await context.measure(
      "20 fsyncs, each mount killed after",
      () =>
        Promise.all(
          Array.from({ length: LANES }, (_, lane) =>
            durabilityLane(context, join(scratch, `lane${lane}`)),
          ),
        ),
    );
    const kept = lanes.reduce((sum, lane) => sum + lane.kept, 0);
    assertStep(
      `fsynced writes survive a killed mount, ${LANES * TRIALS_PER_LANE} of ${LANES * TRIALS_PER_LANE}`,
      kept === LANES * TRIALS_PER_LANE,
      `${kept} kept; lost ${lanes.flatMap((lane) => lane.lost).join("; ")}`,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  await savesFollowTheConfig(context);
}

async function durabilityLane(
  context: VerifyContext,
  scratch: string,
): Promise<{ kept: number; lost: string[] }> {
  const account = context.account;
  const { accountId } = await account.getAccount();
  const { workspaceId } = await account.createWorkspace({
    name: `durability-${context.runId}-${scratch.slice(-5)}`,
  });
  await account.writeWorkspaceFile(workspaceId, "made.txt", "made");
  const disk = await workspaceNamespace(accountId, workspaceId);
  let kept = 0;
  const lost: string[] = [];
  try {
    for (let trial = 0; trial < TRIALS_PER_LANE; trial += 1) {
      const mountPath = `${scratch}-m${trial}`;
      const mounted = mountDisk(context.fileSystem, disk, mountPath);
      const bytes = randomBytes(4096);
      if (mounted.ok) {
        const fd = openSync(join(mountPath, `trial-${trial}.bin`), "w");
        writeSync(fd, bytes);
        fsyncSync(fd);
        // No close, no unmount: the sandbox is gone the instant fsync returned.
        spawnSync("sh", ["-c", `kill -9 "$(cat "$1.pid")"`, "sh", mountPath]);
        // A dead mount fails the close; only the fd matters, so the unmount is not busy.
        await new Promise((resolve): void => {
          close(fd, resolve);
        });
      }
      unmountWorkspace(mountPath);
      const read = await account.readWorkspaceFile(
        workspaceId,
        `trial-${trial}.bin`,
      );
      const got = read ? Buffer.from(await read.arrayBuffer()) : null;
      if (mounted.ok && got?.equals(bytes)) kept++;
      else
        lost.push(`${trial}: ${mounted.detail} ${got?.byteLength ?? "none"}`);
    }
  } finally {
    await account.deleteWorkspace(workspaceId, { purge: true });
  }

  return { kept: kept, lost: lost };
}

// A managed disk answers a save once it is in the bucket. `storage.saves: "fast"` changes that on
// the live disk, and back, with no use of the workspace in between; a fork takes it over.
async function savesFollowTheConfig(context: VerifyContext): Promise<void> {
  const account = context.account;
  const { accountId } = await account.getAccount();
  const { adminSecret, url } = context.fileSystem;
  const ackOf = async (id: string): Promise<string | undefined> => {
    const disk = await workspaceNamespace(accountId, id);
    const status = await fetch(`${url}/v1/disks/${disk}`, {
      headers: { Authorization: `Bearer ${adminSecret}` },
    });

    return ((await status.json()) as { ack?: string }).ack;
  };
  const { workspaceId } = await account.createWorkspace({
    name: `saves-${context.runId}`,
  });
  const made = [workspaceId];
  try {
    await account.writeWorkspaceFile(workspaceId, "a.txt", "a");
    const first = await ackOf(workspaceId);
    const after: (string | undefined)[] = [];
    for (const [saves, ack] of [
      ["fast", "local"],
      ["safe", "store"],
      ["fast", "local"],
    ] as const) {
      await account.updateWorkspace(workspaceId, {
        config: { storage: { provider: "s3", saves: saves } },
      });
      after.push(
        (await pollUntil(
          { initialIntervalMs: 200, maxIntervalMs: 1_000, timeoutMs: 15_000 },
          async () => ((await ackOf(workspaceId)) === ack ? ack : null),
        )) ?? (await ackOf(workspaceId)),
      );
    }
    await account.createWorkspaceCheckpoint(workspaceId, "one");
    const { workspace: fork } = await account.forkWorkspaceCheckpoint(
      workspaceId,
      "one",
    );
    made.push(fork.workspaceId);
    after.push(await ackOf(fork.workspaceId));
    assertStep(
      "a save counts in the bucket, or with fast saves on the file server, on the live disk and a fork",
      first === "store" && after.join() === "local,store,local,local",
      `${first}; ${after.join()}`,
    );
  } finally {
    // The fork first: it reads files of the one it came from.
    for (const id of made.toReversed())
      await account.deleteWorkspace(id, { purge: true });
  }
}
