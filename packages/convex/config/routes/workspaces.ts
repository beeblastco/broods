import { type ActionCtx } from "../../_generated/server";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { RolePrincipal } from "../../model/apiAuthorization";
import { auditDetailsJson, type AuditActor } from "../../model/auditEvents";
import { byeolDisk } from "../../model/byeol";
import { toPublicWorkspaceConfigResponse } from "../../model/responses";
import {
  normalizeCreateWorkspaceConfigInput,
  normalizeUpdateWorkspaceConfigInput,
  normalizeWorkspaceConfig,
  workspaceNamespace,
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
    const disk = await byeolDisk(
      await workspaceNamespace(accountId, record._id),
    );

    const sources = await ctx.runQuery(internal.workspace.sources.statuses, {
      workspaceId: record._id,
    });

    return json({
      ...toPublicWorkspaceConfigResponse(record),
      status: await disk.summary(),
      ...(sources.length > 0
        ? {
            sources: sources.map((source) => ({
              name: source.name,
              ...(source.syncedAt !== undefined
                ? { syncedAt: new Date(source.syncedAt).toISOString() }
                : {}),
              ...(source.files !== undefined ? { files: source.files } : {}),
              ...(source.error !== undefined ? { error: source.error } : {}),
            })),
          }
        : {}),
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
        ? { description: patch.description ?? undefined }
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

// To the trash, where the record reads as gone and Byeol keeps the disks for 7 days, or with
// `purge` gone for good now, a workspace already in the trash too. An own bucket's files stay
// the customer's either way. A failed disk delete fails the DELETE, so the record is never
// removed while its disks linger.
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
  if (live) {
    // Sandboxes first: Byeol refuses to delete a disk a mount still writes.
    const namespace = await workspaceNamespace(accountId, existing._id);
    await terminateReservedInstances(
      ctx,
      accountId,
      (instance) =>
        instance.reservationKey === namespace ||
        instance.reservationKey.startsWith(`${namespace}/`),
    ).catch(() => undefined);
  }
  await ctx.runAction(internal.aws.workspaceFiles.purge, {
    accountId: accountId,
    workspaceId: existing._id,
    purge: purge,
  });
  await ctx.runMutation(
    purge
      ? internal.workspace.configs.remove
      : internal.workspace.configs.trash,
    { accountId: accountId, workspaceId: existing._id },
  );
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

  return json({ deleted: true });
}

// The record first, which refuses a name taken meanwhile; then the disks, putting the record
// back in the trash when Byeol fails.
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
    await ctx.runAction(internal.aws.workspaceFiles.undelete, ref);
  } catch (error) {
    await ctx.runMutation(internal.workspace.configs.trash, ref);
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
