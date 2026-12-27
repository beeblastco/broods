import { type ActionCtx } from "../../_generated/server";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { RolePrincipal } from "../../model/apiAuthorization";
import { auditDetailsJson, type AuditActor } from "../../model/auditEvents";
import {
  fileSystemDisk,
  type FileSystemDiskSummary,
} from "../../model/fileSystem";
import { reservedBy } from "../../model/cliSyncResources";
import { ClientError } from "../../model/clientError";
import { toPublicWorkspaceConfigResponse } from "../../model/responses";
import { RETIRED_DISK_FILES } from "../../model/sandboxProviders";
import {
  normalizeCreateWorkspaceConfigInput,
  normalizeUpdateWorkspaceConfigInput,
  normalizeWorkspaceConfig,
  workspaceNamespace,
  isRetiredDisk,
} from "../../model/workspaceRules";
import {
  assertRoleMayReadEnv,
  json,
  jsonError,
  methodNotAllowed,
  collectionPage,
  terminateReservedInstances,
  writeAudit,
} from "./shared";

// Long enough for a busy file server, short enough that a dead one does not hold up the record.
const DISK_STATUS_MS = 5_000;

/** `POST /v1/workspaces/{id}/<action>`. */
export type WorkspaceAction = "undelete" | "relist";

export async function handleWorkspaceConfigRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  actor: AuditActor,
  role: RolePrincipal | undefined,
  workspaceId?: string,
  action?: WorkspaceAction,
): Promise<Response> {
  if (!workspaceId) {
    if (req.method === "GET") {
      // `?deleted=1` lists the trash instead.
      const deleted = new URL(req.url).searchParams.get("deleted") === "1";

      return collectionPage("workspaces", req, {
        all: () =>
          ctx.runQuery(internal.workspace.configs.list, {
            accountId: accountId,
            deleted: deleted,
          }),
        item: (record) => toPublicWorkspaceConfigResponse(record),
        page: (options) =>
          ctx.runQuery(internal.workspace.configs.listPage, {
            accountId: accountId,
            deleted: deleted,
            paginationOpts: options,
          }),
      });
    }
    if (req.method === "POST") {
      const input = normalizeCreateWorkspaceConfigInput(await req.json());
      // Core signs R2 requests with the account env vars the storage names.
      assertRoleMayReadEnv(role, undefined, input.config);
      const createdId: Id<"workspaceConfigs"> = await ctx.runMutation(
        internal.workspace.configs.create,
        {
          accountId: accountId,
          name: input.name,
          description: input.description,
          config: input.config,
        },
      );
      const created: Doc<"workspaceConfigs"> | null = await ctx.runQuery(
        internal.runtimeLookups.workspaceConfigById,
        {
          accountId: accountId,
          workspaceId: createdId,
        },
      );
      if (!created) throw new Error("Failed to fetch created workspace config");
      await writeAudit(ctx, {
        accountId: accountId,
        projectId: created.projectId,
        stageId: created.stageId,
        actor: actor,
        action: "created",
        resource: { kind: "workspace", id: created._id, name: created.name },
        summary: "Workspace created",
        detailsJson: auditDetailsJson({ workspaceId: created._id }),
      });

      return json(toPublicWorkspaceConfigResponse(created), 201);
    }

    return methodNotAllowed(["GET", "POST"]);
  }
  if (action) {
    if (req.method !== "POST") return methodNotAllowed(["POST"]);

    return action === "undelete"
      ? await undeleteWorkspace(ctx, accountId, actor, workspaceId)
      : await relistWorkspace(ctx, accountId, workspaceId);
  }

  if (req.method === "GET") {
    const record: Doc<"workspaceConfigs"> | null = await ctx.runQuery(
      internal.runtimeLookups.workspaceConfigById,
      {
        accountId: accountId,
        workspaceId: workspaceId,
      },
    );

    if (!record) return jsonError(404, "Workspace not found");

    return json({
      ...toPublicWorkspaceConfigResponse(record),
      ...(await diskStatus(accountId, record._id)),
    });
  }
  if (req.method === "PATCH") {
    const existing: Doc<"workspaceConfigs"> | null = await ctx.runQuery(
      internal.runtimeLookups.workspaceConfigById,
      {
        accountId: accountId,
        workspaceId: workspaceId,
      },
    );
    if (!existing) return jsonError(404, "Workspace not found");
    const patch = normalizeUpdateWorkspaceConfigInput(
      existing.config ?? { storage: { provider: "s3" } },
      await req.json(),
    );
    assertRoleMayReadEnv(role, existing.config, patch.config);
    await ctx.runMutation(internal.workspace.configs.update, {
      accountId: accountId,
      workspaceId: workspaceId,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined
        ? { description: patch.description ?? "" }
        : {}),
      config: patch.config,
    });
    const updated: Doc<"workspaceConfigs"> | null = await ctx.runQuery(
      internal.runtimeLookups.workspaceConfigById,
      {
        accountId: accountId,
        workspaceId: workspaceId,
      },
    );
    if (updated) {
      await writeAudit(ctx, {
        accountId: accountId,
        projectId: updated.projectId,
        stageId: updated.stageId,
        actor: actor,
        action: "updated",
        resource: { kind: "workspace", id: updated._id, name: updated.name },
        summary: "Workspace updated",
        detailsJson: auditDetailsJson({ workspaceId: updated._id }),
      });
    }

    return updated
      ? json(toPublicWorkspaceConfigResponse(updated))
      : jsonError(404, "Workspace not found");
  }
  if (req.method === "DELETE")
    return await deleteWorkspace(
      ctx,
      accountId,
      actor,
      workspaceId,
      new URL(req.url).searchParams.get("purge") === "1",
    );

  return methodNotAllowed(["GET", "PATCH", "DELETE"]);
}

// To the trash, with its disks for 7 days, or with `purge` gone for good, one in the trash too. An
// own bucket's files stay the customer's. Its sandboxes end first, as one kept for unsaved writes
// refuses a delete; a purge deletes those writes too. From the mutation on it is gone for the user:
// what the file server does not answer is left to the passes.
async function deleteWorkspace(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  actor: AuditActor,
  workspaceId: string,
  purge: boolean,
): Promise<Response> {
  const existing: Doc<"workspaceConfigs"> | null = await ctx.runQuery(
    internal.workspace.configs.getToDelete,
    { accountId: accountId, workspaceId: workspaceId, purge: purge },
  );
  if (!existing) return jsonError(404, "Workspace not found");
  if (!purge && isRetiredDisk(existing.config))
    throw new ClientError(RETIRED_DISK_FILES, "conflict");
  const ref = { accountId: accountId, workspaceId: existing._id };
  const namespace = await workspaceNamespace(accountId, existing._id);
  const endSandboxes = (): Promise<void> =>
    terminateReservedInstances(ctx, accountId, (instance) =>
      reservedBy(instance, { namespace: namespace }),
    );
  if (!purge) await endSandboxes();
  const fence: number = await ctx.runMutation(
    purge ? internal.workspace.configs.purge : internal.workspace.configs.trash,
    ref,
  );
  let filesPending = false;
  try {
    if (purge) await endSandboxes().catch((): void => {});
    const stands: boolean = await ctx.runAction(
      internal.aws.workspaceFiles.deleteDisks,
      { ...ref, fence: fence, purge: purge },
    );
    // A later delete or purge took over and may still be at it; after a restore nothing is pending.
    filesPending =
      !stands &&
      (await ctx.runQuery(internal.workspace.configs.getById, ref)) === null;
  } catch (error) {
    filesPending = true;
    console.warn(`disks of workspace ${existing._id} remain`, error);
  }
  await writeAudit(ctx, {
    accountId: accountId,
    projectId: existing.projectId,
    stageId: existing.stageId,
    actor: actor,
    action: "deleted",
    resource: { kind: "workspace", id: existing._id, name: existing.name },
    summary: purge
      ? "Workspace deleted and its files purged"
      : "Workspace moved to the trash",
    detailsJson: auditDetailsJson({
      workspaceId: existing._id,
      managedBy: existing.managedBy,
      ...(purge ? { purged: true } : {}),
    }),
  });

  // A purge deletes the file server's copy only: an operator deletes the bucket files lived in
  // before it.
  const oldFilesKept =
    purge && !!process.env.LEGACY_WORKSPACE_BUCKET && isManaged(existing);

  return json({
    deleted: true,
    ...(filesPending ? { filesPending: true } : {}),
    ...(oldFilesKept ? { oldFilesKept: true } : {}),
  });
}

function isManaged(workspace: Doc<"workspaceConfigs">): boolean {
  return !workspace.config?.storage?.bucket;
}

// Without `status` when the file server does not answer: the record itself is still worth reading.
async function diskStatus(
  accountId: Id<"accounts">,
  workspaceId: Id<"workspaceConfigs">,
): Promise<{ status?: FileSystemDiskSummary | null }> {
  const disk = await fileSystemDisk(
    await workspaceNamespace(accountId, workspaceId),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      disk.summary().then((status) => ({ status: status })),
      new Promise<Record<string, never>>((resolve): void => {
        timer = setTimeout((): void => resolve({}), DISK_STATUS_MS);
      }),
    ]);
  } catch (error) {
    console.warn(`workspace ${workspaceId} has no disk status`, error);

    return {};
  } finally {
    clearTimeout(timer);
  }
}

async function undeleteWorkspace(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  actor: AuditActor,
  workspaceId: string,
): Promise<Response> {
  const trashed: Doc<"workspaceConfigs"> | null = await ctx.runQuery(
    internal.workspace.configs.getToDelete,
    { accountId: accountId, workspaceId: workspaceId, purge: true },
  );
  if (!trashed) return jsonError(404, "Workspace is not in the trash");
  const restored: Doc<"workspaceConfigs"> = await ctx.runAction(
    internal.aws.workspaceFiles.restore,
    { accountId: accountId, workspaceId: trashed._id },
  );
  await writeAudit(ctx, {
    accountId: accountId,
    projectId: restored.projectId,
    stageId: restored.stageId,
    actor: actor,
    action: "restored",
    resource: { kind: "workspace", id: restored._id, name: restored.name },
    summary: "Workspace restored from the trash",
    detailsJson: auditDetailsJson({ workspaceId: restored._id }),
  });

  return json(toPublicWorkspaceConfigResponse(restored));
}

// An own bucket is listed every 5 minutes; this lists it now, with that bucket's keys.
async function relistWorkspace(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  workspaceId: string,
): Promise<Response> {
  const record: Doc<"workspaceConfigs"> | null = await ctx.runQuery(
    internal.workspace.configs.getById,
    { accountId: accountId, workspaceId: workspaceId },
  );
  if (!record) return jsonError(404, "Workspace not found");
  const config = normalizeWorkspaceConfig(record.config);
  if (!config.storage.bucket)
    return jsonError(
      409,
      "Only a workspace in your own bucket is listed again: the managed one holds every change already",
    );

  return json({
    ...toPublicWorkspaceConfigResponse(record),
    status: await ctx.runAction(internal.aws.workspaceFiles.relist, {
      accountId: accountId,
      workspaceId: record._id,
      storage: config.storage,
    }),
  });
}
