import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  FileSystemDisk,
  WORKSPACE_FULL,
} from "../../../packages/convex/model/file-system.ts";
import {
  assertStep,
  unmountWorkspace,
  type VerifyContext,
} from "../harness.ts";
import {
  adminClient,
  fileSystemMountTable,
  mountDisk,
  mounted,
  seenIn,
} from "./workspace-sharing.ts";

// The file server ends a live connection whose token was revoked within its 5 s token grace.
const TOKEN_GRACE_MS = 5_000;

// What an account disable does to each of its disks: a revoke ends the live mount holding an
// older token, refuses that token after, and a token issued since still mounts.
export async function workspaceRevoke(context: VerifyContext): Promise<void> {
  const disk = `verify-revoke-${context.runId}`;
  const admin = new FileSystemDisk(
    { url: context.fileSystem.url, bearer: context.fileSystem.adminSecret },
    disk,
  );
  const files = adminClient(context.fileSystem);
  await admin.create();
  const scratch = mkdtempSync(join(tmpdir(), "broods-revoke-"));
  const live = join(scratch, "live");
  const stale = join(scratch, "stale");
  const fresh = join(scratch, "fresh");
  try {
    const mount = mountDisk(context.fileSystem, disk, live);
    writeFileSync(join(live, "before.txt"), "before\n");
    const shippedMs = await seenIn(
      async () => (await files.read(disk, "before.txt")) === "before\n",
    );
    const before = Math.floor(Date.now() / 1000) + 1;
    await context.measure("revoke a disk's tokens", () => admin.revoke(before));
    await Bun.sleep(TOKEN_GRACE_MS + 1_000);
    writeFileSync(join(live, "after.txt"), "after\n");
    const lateMs = await seenIn(
      async () => (await files.read(disk, "after.txt")) !== null,
    );
    const old = mountDisk(context.fileSystem, disk, stale, {
      issuedAt: before - 1,
    });
    const renewed = mountDisk(context.fileSystem, disk, fresh, {
      issuedAt: before,
    });
    assertStep(
      `once the grace after a revoke passes, a live mount's writes no longer reach the disk and its token is refused, while a token issued since mounts (shipped before in ${shippedMs} ms)`,
      mount.ok &&
        shippedMs >= 0 &&
        lateMs === -1 &&
        !old.ok &&
        renewed.ok &&
        mounted(fresh),
      JSON.stringify({
        mount: mount.detail,
        lateMs: lateMs,
        old: old.detail,
        renewed: renewed.detail,
      }),
    );
  } finally {
    for (const path of [live, stale, fresh]) unmountWorkspace(path);
    rmSync(scratch, { recursive: true, force: true });
    await admin.destroy();
  }
  const left = fileSystemMountTable().filter((line) => line.includes(scratch));
  assertStep(
    "no revoke mount is left behind",
    left.length === 0,
    left.join("\n"),
  );
}

// A disk made with limits refuses a write past them, and Broods reads that as a full workspace.
export async function workspaceFull(context: VerifyContext): Promise<void> {
  const admin = new FileSystemDisk(
    { url: context.fileSystem.url, bearer: context.fileSystem.adminSecret },
    `verify-full-${context.runId}`,
    undefined,
    undefined,
    async () => ({ bytes: 64 * 1024 }),
  );
  await admin.create();
  try {
    await admin.write("small.txt", "fits\n");
    const refused = await admin
      .write("big.bin", new Uint8Array(128 * 1024))
      .then(
        (): string => "written",
        (error: unknown): string => String(error),
      );
    assertStep(
      "a write past a disk's byte limit fails as a full workspace and leaves the disk as it was",
      refused.includes(WORKSPACE_FULL) &&
        (await admin.read("big.bin")) === null &&
        (await admin.size("small.txt")) === 5,
      refused,
    );
  } finally {
    await admin.destroy();
  }
}
