import { BroodsAccountApiError } from "../../../packages/broods/src/account.ts";
import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import { listFileSystemDisks } from "../../../packages/convex/model/fileSystem.ts";
import { workspaceNamespace } from "../../../packages/convex/model/workspaceRules.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertStep,
  unmountWorkspace,
  type VerifyContext,
} from "../harness.ts";
import { adminClient, mountDisk, seenIn } from "./workspace-sharing.ts";

const NOTE = "kept through the trash\n";
// The file server ends a live connection whose token was revoked within its 5 s token grace.
const TOKEN_GRACE_MS = 5_000;

type DiskPlace = "live" | "trash" | "gone";

// A deleted workspace's disk sits in the file server's trash, a restore brings the same workspace
// and its files back, and a purge deletes the disk, from the trash too. A delete that comes late
// takes nothing, and a deploy that prunes a workspace is a delete like any other.
export async function workspaceTrash(context: VerifyContext): Promise<void> {
  const key = `trash-${context.runId}`;
  const account = context.account;
  const server = {
    url: context.fileSystem.url,
    bearer: context.fileSystem.adminSecret,
  };
  const { accountId } = await account.getAccount();
  const where = async (workspaceId: string): Promise<DiskPlace> => {
    const disk = await workspaceNamespace(accountId, workspaceId);
    const { disks, trash } = await listFileSystemDisks(server);
    if (disks.includes(disk)) return "live";

    return disk in trash ? "trash" : "gone";
  };
  const read = async (workspaceId: string): Promise<string | null> => {
    const url = await account
      .getWorkspaceFileUrl(workspaceId, "note.txt")
      .catch((): null => null);
    const response = url ? await fetch(url) : null;

    return response?.ok ? await response.text() : null;
  };
  const refusal = (error: unknown): number | string =>
    error instanceof BroodsAccountApiError ? error.status : String(error);

  const { workspaceId } = await account.createWorkspace({ name: key });
  await account.uploadWorkspaceFile(workspaceId, {
    path: "note.txt",
    contentBase64: btoa(NOTE),
  });
  await context.measure("delete a workspace to the trash", () =>
    account.deleteWorkspace(workspaceId),
  );
  const trashed = (await account.listDeletedWorkspaces()).find(
    (entry) => entry.workspaceId === workspaceId,
  );
  const deleted = {
    disk: await where(workspaceId),
    get: await account.getWorkspace(workspaceId),
    listed: (await account.listWorkspaces()).some(
      (entry) => entry.workspaceId === workspaceId,
    ),
    deletedAt: trashed?.deletedAt ?? null,
  };
  assertStep(
    "a deleted workspace reads as gone and lists in the trash, and its disk is in the file server's trash",
    deleted.disk === "trash" &&
      deleted.get === null &&
      !deleted.listed &&
      deleted.deletedAt !== null,
    JSON.stringify(deleted),
  );

  const taken = await account.createWorkspace({ name: key });
  const conflict = await account
    .undeleteWorkspace(workspaceId)
    .catch((error: unknown): unknown => error);
  await account.deleteWorkspace(taken.workspaceId, { purge: true });
  const restored = await context.measure("restore it from the trash", () =>
    account.undeleteWorkspace(workspaceId),
  );
  const back = {
    conflict: refusal(conflict),
    id: restored.workspaceId,
    deletedAt: restored.deletedAt ?? null,
    disk: await where(workspaceId),
    note: await read(workspaceId),
  };
  assertStep(
    "a restore answers 409 while a live workspace has the name, then brings back the same id with its disk and files",
    back.conflict === 409 &&
      back.id === workspaceId &&
      back.deletedAt === null &&
      back.disk === "live" &&
      back.note === NOTE,
    JSON.stringify(back),
  );

  // The delete took fence 1 and the restore 2: this is that delete's request, once more.
  const late = await fetch(
    `${server.url}/v1/disks/${await workspaceNamespace(accountId, workspaceId)}?fence=1`,
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${server.bearer}` },
    },
  );
  const kept = {
    status: late.status,
    disk: await where(workspaceId),
    note: await read(workspaceId),
  };
  assertStep(
    "a delete that reaches the file server after the restore is refused and takes nothing",
    kept.status === 409 && kept.disk === "live" && kept.note === NOTE,
    JSON.stringify(kept),
  );

  await mountSurvivesUndelete(context, workspaceId, accountId);
  await prunedGoesToTrash(context, where, read);

  await account.deleteWorkspace(workspaceId);
  await context.measure("purge a workspace in the trash", () =>
    account.deleteWorkspace(workspaceId, { purge: true }),
  );
  const fresh = await account.createWorkspace({ name: `${key}-purge` });
  await account.deleteWorkspace(fresh.workspaceId, { purge: true });
  const again = await account
    .undeleteWorkspace(workspaceId)
    .catch((error: unknown): unknown => error);
  const purged = {
    fromTrash: await where(workspaceId),
    direct: await where(fresh.workspaceId),
    listed: (await account.listDeletedWorkspaces()).some(
      (entry) =>
        entry.workspaceId === workspaceId ||
        entry.workspaceId === fresh.workspaceId,
    ),
    undelete: refusal(again),
  };
  assertStep(
    "a purge deletes the disk, a workspace in the trash too, and nothing is left to restore",
    purged.fromTrash === "gone" &&
      purged.direct === "gone" &&
      !purged.listed &&
      purged.undelete === 404,
    JSON.stringify(purged),
  );
}

async function prunedGoesToTrash(
  { account, accountSecret, edgeUrl, runId }: VerifyContext,
  where: (workspaceId: string) => Promise<DiskPlace>,
  read: (workspaceId: string) => Promise<string | null>,
): Promise<void> {
  const client = new BroodsSyncClient({
    baseUrl: edgeUrl,
    token: accountSecret,
  });
  const name = `pruned-${runId}`;
  const manifest = {
    version: 1 as const,
    project: name,
    stage: "development",
    resources: [{ kind: "workspace" as const, name: name, config: {} }],
  };
  await client.putManifest(manifest, false);
  const made = (await account.listWorkspaces()).find(
    (entry) => entry.name === name,
  );
  const workspaceId = made?.workspaceId ?? "";
  await account.uploadWorkspaceFile(workspaceId, {
    path: "note.txt",
    contentBase64: btoa(NOTE),
  });
  await client.putManifest({ ...manifest, resources: [] }, true);
  const trashedMs = await seenIn(
    async () => (await where(workspaceId)) === "trash",
  );
  await account.undeleteWorkspace(workspaceId);
  const back = {
    trashedMs: trashedMs,
    disk: await where(workspaceId),
    note: await read(workspaceId),
  };
  assertStep(
    "a workspace a deploy prunes goes to the trash with its disk and comes back with its files",
    back.trashedMs >= 0 && back.disk === "live" && back.note === NOTE,
    JSON.stringify(back),
  );
}

// The delete revoked the mount's token, and the mount stays on the sandbox: its next command must
// hand it one the restored disk takes.
async function mountSurvivesUndelete(
  context: VerifyContext,
  workspaceId: string,
  accountId: string,
): Promise<void> {
  const disk = await workspaceNamespace(accountId, workspaceId);
  const files = adminClient(context.fileSystem);
  const scratch = mkdtempSync(join(tmpdir(), "broods-undelete-"));
  const path = join(scratch, "live");
  try {
    const first = mountDisk(context.fileSystem, disk, path);
    await context.account.deleteWorkspace(workspaceId);
    await Bun.sleep(TOKEN_GRACE_MS + 1_000);
    await context.account.undeleteWorkspace(workspaceId);
    const again = mountDisk(context.fileSystem, disk, path);
    if (again.ok) writeFileSync(join(path, "after.txt"), "after\n");
    const shippedMs = await seenIn(
      async () => (await files.read(disk, "after.txt")) === "after\n",
    );
    assertStep(
      "a mount that lived through a delete and a restore writes again from its next command",
      first.ok && again.ok && shippedMs >= 0,
      JSON.stringify({ first: first, again: again, shippedMs: shippedMs }),
    );
  } finally {
    unmountWorkspace(path);
    rmSync(scratch, { recursive: true, force: true });
  }
}
