import { type ActionCtx } from "../../_generated/server";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { RolePrincipal } from "../../model/apiAuthorization";
import { auditDetailsJson, type AuditActor } from "../../model/auditEvents";
import {
  fileSystemDisk,
  type FileSystemDiskSummary,
} from "../../model/file-system";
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
        internal.workspace.configs.getById,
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
      internal.workspace.configs.getById,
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
      internal.workspace.configs.getById,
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
      internal.workspace.configs.getById,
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
// own bucket's files stay the customer's. The record goes first, so no new run makes a disk, and
// comes back when a disk delete fails, unless a purge may have deleted one: a live workspace would
// get that again, over its old files.
async function deleteWorkspace(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  actor: AuditActor,
  workspaceId: string,
  purge: boolean,
): Promise<Response> {
  const lookup = (deleted: boolean): Promise<Doc<"workspaceConfigs"> | null> =>
    ctx.runQuery(internal.workspace.configs.getById, {
      accountId: accountId,
      workspaceId: workspaceId,
      deleted: deleted,
    });
  const live = await lookup(false);
  const existing = live ?? (purge ? await lookup(true) : null);
  if (!existing) return jsonError(404, "Workspace not found");
  if (!purge && isRetiredDisk(existing.config))
    throw new ClientError(RETIRED_DISK_FILES, "conflict");
  const ref = { accountId: accountId, workspaceId: existing._id };
  if (purge) {
    const forks = await ctx.runQuery(internal.workspace.configs.forks, ref);
    if (forks.length > 0)
      throw new ClientError(
        `Forks of this workspace still read its files: ${forks.join(", ")}. Purge them first`,
        "conflict",
      );
  }
  if (live)
    await ctx.runMutation(internal.workspace.configs.trash, {
      ...ref,
      purge: purge,
    });
  try {
    if (live) {
      // Sandboxes first: the file server refuses to delete a disk a mount still writes. One kept
      // for unsaved writes stops a delete that can be undone; a purge deletes those writes too.
      const namespace = await workspaceNamespace(accountId, existing._id);
      await terminateReservedInstances(ctx, accountId, (instance) =>
        reservedBy(instance, { namespace: namespace }),
      ).catch((error: unknown): void => {
        if (!purge) throw error;
      });
    }
    const disks = await ctx.runAction(internal.aws.workspaceFiles.purge, {
      ...ref,
      purge: purge,
    });
    if (purge) await ctx.runMutation(internal.workspace.configs.remove, ref);
    else
      await ctx.runMutation(internal.workspace.configs.countTrashedDisks, {
        ...ref,
        disks: disks,
      });
  } catch (error) {
    // The purge notes the number of disks just before it deletes the first.
    if (purge && (await lookup(true))?.trashedDisks !== undefined) {
      console.error(`purge of workspace ${existing._id} is unfinished`, error);
      throw new ClientError(
        `The purge did not finish. The workspace stays in the trash, and some of its files may already be gone for good. Repeat the purge: broods workspace delete ${existing._id} --purge`,
        "service_unavailable",
      );
    }
    if (live) await putBack(ctx, ref, purge);
    throw error;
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

// Best effort, so the delete's own error is the one answered. A name taken meanwhile leaves the
// workspace in the trash, where a restore still finds it.
async function putBack(
  ctx: ActionCtx,
  ref: { accountId: Id<"accounts">; workspaceId: Id<"workspaceConfigs"> },
  purge: boolean,
): Promise<void> {
  try {
    await ctx.runMutation(internal.workspace.configs.untrash, {
      ...ref,
      undo: true,
    });
    if (!purge) await ctx.runAction(internal.aws.workspaceFiles.undelete, ref);
  } catch (error) {
    console.warn(`workspace ${ref.workspaceId} is not fully back`, error);
  }
}

// The record first, which refuses a name taken meanwhile; then the disks, putting the record
// back in the trash when the file server fails.
async function undeleteWorkspace(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  actor: AuditActor,
  workspaceId: string,
): Promise<Response> {
  const trashed: Doc<"workspaceConfigs"> | null = await ctx.runQuery(
    internal.workspace.configs.getById,
    { accountId: accountId, workspaceId: workspaceId, deleted: true },
  );
  if (!trashed) return jsonError(404, "Workspace is not in the trash");
  const ref = { accountId: accountId, workspaceId: trashed._id };
  await ctx.runMutation(internal.workspace.configs.untrash, ref);
  try {
    await ctx.runAction(internal.aws.workspaceFiles.undelete, {
      ...ref,
      // An own bucket still holds the files of a disk that is gone.
      ...(isManaged(trashed) ? { expected: trashed.trashedDisks } : {}),
    });
  } catch (error) {
    await ctx.runMutation(internal.workspace.configs.trash, {
      ...ref,
      disks: trashed.trashedDisks,
    });
    throw error;
  }
  const restored: Doc<"workspaceConfigs"> | null = await ctx.runQuery(
    internal.workspace.configs.getById,
    ref,
  );
  if (!restored) return jsonError(404, "Workspace not found");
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
