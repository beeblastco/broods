import { type ActionCtx } from "../../_generated/server";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import { normalizeAccountHookUpload } from "../../model/accountHooks";
import { auditDetailsJson, type AuditActor } from "../../model/auditEvents";
import { putHookBundle } from "../../model/bundles";
import {
  json,
  jsonError,
  methodNotAllowed,
  collectionPage,
  resolveStageScope,
  writeAudit,
} from "./shared";

export async function handleHookRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  actor: AuditActor,
  hookId?: string,
): Promise<Response> {
  if (!hookId)
    return await handleHookCollectionRoute(ctx, req, accountId, actor);

  if (req.method === "GET") {
    const record = await ctx.runQuery(internal.account.hooks.getById, {
      accountId: accountId,
      hookId: hookId,
    });

    return record && record.status === "active"
      ? json(toPublicAccountHook(record))
      : jsonError(404, "Hook not found");
  }
  if (req.method === "PATCH") {
    return await patchHookRoute(ctx, req, accountId, actor, hookId);
  }
  if (req.method === "DELETE") {
    const existing = await ctx.runQuery(internal.account.hooks.getById, {
      accountId: accountId,
      hookId: hookId,
    });
    if (!existing || existing.status !== "active")
      return jsonError(404, "Hook not found");
    await ctx.runMutation(internal.account.hooks.remove, {
      accountId: accountId,
      hookId: hookId,
    });
    await writeAudit(ctx, {
      accountId: accountId,
      projectId: existing.projectId,
      stageId: existing.stageId,
      actor: actor,
      action: "deleted",
      resource: { kind: "hook", id: existing._id, name: existing.name },
      summary: "Hook deleted",
      detailsJson: auditDetailsJson({ hookId: existing._id }),
    });

    return json({ deleted: true });
  }

  return methodNotAllowed(["GET", "PATCH", "DELETE"]);
}

async function handleHookCollectionRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  actor: AuditActor,
): Promise<Response> {
  const params = new URL(req.url).searchParams;
  if (req.method === "GET" && !params.has("project") && !params.has("stage")) {
    return collectionPage("hooks", req, {
      all: () =>
        ctx.runQuery(internal.account.hooks.list, { accountId: accountId }),
      item: (record) => toPublicAccountHook(record),
      page: (options) =>
        ctx.runQuery(internal.account.hooks.listPage, {
          accountId: accountId,
          paginationOpts: options,
        }),
    });
  }
  const scope = await resolveStageScope(ctx, req, accountId, "Hooks");
  if (scope instanceof Response) return scope;

  if (req.method === "GET") {
    const stageId = scope.stageId;

    return collectionPage("hooks", req, {
      all: () =>
        ctx.runQuery(internal.account.hooks.listForStage, {
          stageId: stageId,
        }),
      item: (record) => toPublicAccountHook(record),
      page: (options) =>
        ctx.runQuery(internal.account.hooks.listForStagePage, {
          stageId: stageId,
          paginationOpts: options,
        }),
    });
  }
  if (req.method === "POST") {
    const upload = await normalizeAccountHookUpload(await req.json(), {
      requireBundle: true,
    });
    const bundleStorageKey = await putHookBundle(ctx, {
      accountId: accountId,
      sha256: upload.sha256,
      bundle: upload.bundle,
    });
    const createdId = await ctx.runMutation(internal.account.hooks.create, {
      accountId: accountId,
      projectId: scope.projectId,
      stageId: scope.stageId,
      name: upload.name,
      ...(upload.description !== undefined
        ? { description: upload.description }
        : {}),
      events: upload.events,
      bundleStorageKey: bundleStorageKey,
      sha256: upload.sha256,
    });
    const created = await ctx.runQuery(internal.account.hooks.getById, {
      accountId: accountId,
      hookId: createdId,
    });
    if (created) {
      await writeAudit(ctx, {
        accountId: accountId,
        projectId: created.projectId,
        stageId: created.stageId,
        actor: actor,
        action: "created",
        resource: { kind: "hook", id: created._id, name: created.name },
        summary: "Hook created",
        detailsJson: auditDetailsJson({
          hookId: created._id,
          sha256: created.sha256,
        }),
      });
    }

    return json(toPublicAccountHook(created!), 201);
  }

  return methodNotAllowed(["GET", "POST"]);
}

async function patchHookRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  actor: AuditActor,
  hookId: string,
): Promise<Response> {
  const existing = await ctx.runQuery(internal.account.hooks.getById, {
    accountId: accountId,
    hookId: hookId,
  });
  if (!existing || existing.status !== "active")
    return jsonError(404, "Hook not found");
  const upload = await normalizeAccountHookUpload(await req.json(), {
    requireBundle: false,
  });
  // The key is content-addressed by sha, so an unchanged bundle skips the S3 write.
  const bundleStorageKey =
    upload.bundle !== undefined && upload.sha256 !== undefined
      ? upload.sha256 === existing.sha256
        ? existing.bundleStorageKey
        : await putHookBundle(ctx, {
            accountId: accountId,
            sha256: upload.sha256,
            bundle: upload.bundle,
          })
      : undefined;
  await ctx.runMutation(internal.account.hooks.update, {
    accountId: accountId,
    hookId: hookId,
    ...(upload.name !== undefined ? { name: upload.name } : {}),
    ...(upload.description !== undefined
      ? { description: upload.description }
      : {}),
    ...(upload.events !== undefined ? { events: upload.events } : {}),
    ...(bundleStorageKey !== undefined
      ? { bundleStorageKey: bundleStorageKey, sha256: upload.sha256 }
      : {}),
  });
  const updated = await ctx.runQuery(internal.account.hooks.getById, {
    accountId: accountId,
    hookId: hookId,
  });
  if (updated) {
    await writeAudit(ctx, {
      accountId: accountId,
      projectId: updated.projectId,
      stageId: updated.stageId,
      actor: actor,
      action: "updated",
      resource: { kind: "hook", id: updated._id, name: updated.name },
      summary: "Hook updated",
      detailsJson: auditDetailsJson({
        hookId: updated._id,
        sha256: updated.sha256,
      }),
    });
  }

  return updated
    ? json(toPublicAccountHook(updated))
    : jsonError(404, "Hook not found");
}

function toPublicAccountHook(
  record: Doc<"accountHooks">,
): Record<string, unknown> {
  return {
    accountId: record.accountId,
    hookId: record._id,
    projectId: record.projectId,
    stageId: record.stageId,
    name: record.name,
    ...(record.description !== undefined
      ? { description: record.description }
      : {}),
    events: record.events,
    sha256: record.sha256,
    status: record.status,
    createdAt: new Date(record.createdAt).toISOString(),
    updatedAt: new Date(record.updatedAt).toISOString(),
    ...(record.deletedAt
      ? { deletedAt: new Date(record.deletedAt).toISOString() }
      : {}),
  };
}
