import { BroodsAccountApiError } from "../../../packages/broods/src/account.ts";
import { listByeolDisks } from "../../../packages/convex/model/byeol.ts";
import { workspaceNamespace } from "../../../packages/convex/model/workspaceRules.ts";
import { assertStep, type VerifyContext } from "../harness.ts";

const NOTE = "kept through the trash\n";

// A deleted workspace's disk sits in Byeol's trash, a restore brings the same workspace and its
// files back, and a purge deletes the disk, from the trash too.
export async function workspaceTrash(context: VerifyContext): Promise<void> {
  const key = `trash-${context.runId}`;
  const account = context.account;
  const server = { url: context.byeol.url, bearer: context.byeol.adminSecret };
  const { accountId } = await account.getAccount();
  const where = async (
    workspaceId: string,
  ): Promise<"live" | "trash" | "gone"> => {
    const disk = await workspaceNamespace(accountId, workspaceId);
    const { disks, trash } = await listByeolDisks(server);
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
    "a deleted workspace reads as gone and lists in the trash, and its disk is in Byeol's trash",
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
