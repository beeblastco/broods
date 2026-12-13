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

export async function handleWorkspaceConfigRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  actor: AuditActor,
  role: RolePrincipal | undefined,
  workspaceId?: string,
): Promise<Response> {
  if (!workspaceId) {
    if (req.method === "GET") {
      return collectionPage("workspaces", req, {
        all: () =>
          ctx.runQuery(internal.workspace.configs.list, {
            accountId: accountId,
          }),
        item: (record) => toPublicWorkspaceConfigResponse(record),
        page: (options) =>
          ctx.runQuery(internal.workspace.configs.listPage, {
            accountId: accountId,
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

    return json({
      ...toPublicWorkspaceConfigResponse(record),
      status: await disk.summary(),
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
  if (req.method === "DELETE") {
    const existing: Doc<"workspaceConfigs"> | null = await ctx.runQuery(
      internal.workspace.configs.getById,
      {
        accountId: accountId,
        workspaceId: workspaceId,
      },
    );
    if (!existing) return jsonError(404, "Workspace not found");
    // Sandboxes first: Byeol refuses to delete a disk a mount still writes.
    const namespace = await workspaceNamespace(accountId, existing._id);
    await terminateReservedInstances(
      ctx,
      accountId,
      (instance) =>
        instance.reservationKey === namespace ||
        instance.reservationKey.startsWith(`${namespace}/`),
    ).catch(() => undefined);
    // A failed purge fails the DELETE, so the record is never removed while its disks linger.
    // The disks go to Byeol's trash for 7 days unless `?purge=1`; an own bucket's files stay
    // the customer's either way.
    const purge = new URL(req.url).searchParams.get("purge") === "1";
    await ctx.runAction(internal.aws.workspaceFiles.purge, {
      accountId: accountId,
      workspaceId: existing._id,
      purge: purge,
    });
    await ctx.runMutation(internal.workspace.configs.remove, {
      accountId: accountId,
      workspaceId: workspaceId,
    });
    await writeAudit(ctx, {
      accountId: accountId,
      projectId: existing.projectId,
      stageId: existing.stageId,
      actor: actor,
      action: "deleted",
      resource: { kind: "workspace", id: existing._id, name: existing.name },
      summary: purge
        ? "Workspace deleted and its files purged"
        : "Workspace deleted",
      detailsJson: auditDetailsJson({
        workspaceId: existing._id,
        ...(purge ? { purged: true } : {}),
      }),
    });

    return json({ deleted: true });
  }

  return methodNotAllowed(["GET", "PATCH", "DELETE"]);
}
