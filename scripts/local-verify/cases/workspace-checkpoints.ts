import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BroodsAccountApiError } from "../../../packages/broods/src/account.ts";
import { CHECKPOINTS_UNAVAILABLE } from "../../../packages/convex/model/workspaceCheckpoints.ts";
import { workspaceNamespace } from "../../../packages/convex/model/workspaceRules.ts";
import {
  assertStep,
  unmountWorkspace,
  type VerifyContext,
} from "../harness.ts";
import {
  fileSystemMountTable,
  mountDisk,
  readText,
  seenIn,
} from "./workspace-sharing.ts";

const KEPT = "kept as it was\n";
const BEFORE = "before the change\n";
const AFTER = "edited on the mount\n";
const DROPPED = "deleted through the api\n";

// #64: a checkpoint of a workspace's file system disk lists what changed since and restores it,
// seen the same through the files API and a live mount.
export async function workspaceCheckpoints(
  context: VerifyContext,
): Promise<void> {
  const key = `checkpoints-${context.runId}`;
  const account = context.account;
  const { accountId } = await account.getAccount();
  const { workspaceId } = await account.createWorkspace({ name: key });
  const disk = await workspaceNamespace(accountId, workspaceId);
  const upload = (path: string, text: string): Promise<unknown> =>
    account.uploadWorkspaceFile(workspaceId, {
      path: path,
      contentBase64: btoa(text),
    });
  // A path that is not there answers 400, so it reads as null.
  const download = async (path: string): Promise<string | null> => {
    const url = await account
      .getWorkspaceFileUrl(workspaceId, path)
      .catch((): null => null);
    const response = url ? await fetch(url) : null;

    return response?.ok ? await response.text() : null;
  };
  const changeLines = async (from: string, to?: string): Promise<string[]> =>
    (
      await account.listWorkspaceChanges(
        workspaceId,
        from,
        to ? { to: to } : {},
      )
    ).changes
      .filter((entry): boolean => entry.kind !== "dir")
      .map(
        (entry): string =>
          `${entry.change} ${entry.from ? `${entry.from} > ` : ""}${entry.path}`,
      );

  await upload("notes/kept.txt", KEPT);
  await upload("notes/edit.txt", BEFORE);
  await upload("notes/drop.txt", DROPPED);
  await upload("notes/move.txt", KEPT);
  const created = await context.measure("create a checkpoint", () =>
    account.createWorkspaceCheckpoint(workspaceId, "before-change"),
  );
  const listed = await account.listWorkspaceCheckpoints(workspaceId);
  assertStep(
    "a checkpoint created through the API lists with no writers",
    created.name === "before-change" &&
      listed.checkpoints.map((entry) => entry.name).join() ===
        "before-change" &&
      listed.writers === 0,
    JSON.stringify(listed),
  );

  const scratch = mkdtempSync(join(tmpdir(), "broods-checkpoints-"));
  const mountPath = join(scratch, "mount");
  try {
    const mount = mountDisk(context.fileSystem, disk, mountPath);
    await upload("notes/new.txt", "added through the api\n");
    await account.deleteWorkspaceFile(workspaceId, "notes/drop.txt");
    await account.renameWorkspaceFile(
      workspaceId,
      "notes/move.txt",
      "moved/here.txt",
    );
    writeFileSync(join(mountPath, "notes/edit.txt"), AFTER);
    writeFileSync(join(mountPath, "from-mount.txt"), "added on the mount\n");
    const sharedMs = await seenIn(
      async () => (await download("notes/edit.txt")) === AFTER,
    );
    const changes = await context.measure("list changes since it", () =>
      changeLines("before-change"),
    );
    assertStep(
      `changes since the checkpoint list API and mount writes as added, changed, removed and renamed (mount write shared in ${sharedMs} ms)`,
      mount.ok &&
        sharedMs >= 0 &&
        changes.join("|") ===
          [
            "added from-mount.txt",
            "renamed notes/move.txt > moved/here.txt",
            "removed notes/drop.txt",
            "changed notes/edit.txt",
            "added notes/new.txt",
          ].join("|"),
      JSON.stringify({ mount: mount.detail, changes: changes }),
    );

    const live = await account.listWorkspaceCheckpoints(workspaceId);
    const restored = await context.measure("restore while a mount writes", () =>
      account.restoreWorkspaceCheckpoint(workspaceId, "before-change"),
    );
    const files = {
      kept: await download("notes/kept.txt"),
      edit: await download("notes/edit.txt"),
      drop: await download("notes/drop.txt"),
      added: await download("notes/new.txt"),
      fromMount: await download("from-mount.txt"),
    };
    const reloadMs = await seenIn(
      async () =>
        readText(join(mountPath, "notes/edit.txt")) === BEFORE &&
        readText(join(mountPath, "notes/drop.txt")) === DROPPED &&
        readText(join(mountPath, "from-mount.txt")) === null,
    );
    const saved = (await account.listWorkspaceCheckpoints(workspaceId))
      .checkpoints;
    assertStep(
      `a restore while a mount writes saves live in the same step, and the files API and the live mount read the checkpointed files (mount reloaded in ${reloadMs} ms)`,
      live.writers >= 1 &&
        restored.restored === "before-change" &&
        /^before-restore-\d{8}-\d{6}-[0-9a-f]{6}$/.test(restored.savedAs) &&
        saved.some((entry) => entry.name === restored.savedAs) &&
        files.kept === KEPT &&
        files.edit === BEFORE &&
        files.drop === DROPPED &&
        files.added === null &&
        files.fromMount === null &&
        reloadMs >= 0,
      JSON.stringify({
        writers: live.writers,
        restored: restored,
        files: files,
        reloadMs: reloadMs,
      }),
    );
    unmountWorkspace(mountPath);

    // A fork starts as the checkpoint holds the files, then changes apart from its source.
    const forked = await context.measure("fork a checkpoint", () =>
      account.forkWorkspaceCheckpoint(workspaceId, restored.savedAs, {
        name: `${key}-fork`,
      }),
    );
    const forkId = forked.workspace.workspaceId;
    const forkUrl = await account.getWorkspaceFileUrl(forkId, "from-mount.txt");
    const forkRead = forkUrl ? await (await fetch(forkUrl)).text() : null;
    await account.uploadWorkspaceFile(forkId, {
      path: "fork-only.txt",
      contentBase64: btoa("only in the fork\n"),
    });
    const sourceHasIt = await download("fork-only.txt");
    assertStep(
      "a fork of a checkpoint reads its files and takes writes the source never sees",
      forked.workspace.name === `${key}-fork` &&
        forked.forkedFrom.checkpoint === restored.savedAs &&
        forkRead === "added on the mount\n" &&
        sourceHasIt === null,
      JSON.stringify({ forked: forked, forkRead: forkRead }),
    );
    await account.deleteWorkspace(forkId);

    const undone = await changeLines("before-change", restored.savedAs);
    const deleted = await account.deleteWorkspaceCheckpoint(
      workspaceId,
      "before-change",
    );
    const again = await account.deleteWorkspaceCheckpoint(
      workspaceId,
      "before-change",
    );
    await account.deleteWorkspaceCheckpoint(workspaceId, restored.savedAs);
    const left = await account.listWorkspaceCheckpoints(workspaceId);
    assertStep(
      "two checkpoints compare through the API, and a deleted checkpoint is gone",
      undone.length === 5 && deleted && !again && left.checkpoints.length === 0,
      JSON.stringify({ undone: undone, left: left }),
    );
  } finally {
    unmountWorkspace(mountPath);
    rmSync(scratch, { recursive: true, force: true });
  }
  const stale = fileSystemMountTable().filter((line) =>
    line.includes(mountPath),
  );
  assertStep(
    "no checkpoint mount is left behind",
    stale.length === 0,
    stale.join("\n"),
  );

  const own = await account.createWorkspace({
    name: `${key}-byo`,
    config: {
      storage: {
        provider: "s3",
        bucket: `${key}-bucket`,
        prefix: "agents/",
        auth: {
          type: "assumeRole",
          roleArn: "arn:aws:iam::123456789012:role/broods-mount",
        },
      },
    },
  });
  const ownBucket = await account
    .createWorkspaceCheckpoint(own.workspaceId, "never")
    .catch((error: unknown): unknown => error);
  assertStep(
    "a workspace in its own bucket answers 409: no checkpoints",
    ownBucket instanceof BroodsAccountApiError &&
      ownBucket.status === 409 &&
      ownBucket.message.includes(CHECKPOINTS_UNAVAILABLE),
    String(ownBucket),
  );
  await account.deleteWorkspace(own.workspaceId);
  await account.deleteWorkspace(workspaceId);
}
