import { v } from "convex/values";
import { paginationOptsValidator, type PaginationResult } from "convex/server";
import type { Doc, Id } from "../_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
} from "../_generated/server";
import {
  accountHookEventValidator,
  accountHooksFields,
  paginationCursorFields,
} from "../schema";
import { ClientError } from "../model/clientError";

const accountHookDoc = v.object({
  ...accountHooksFields,
  _id: v.id("accountHooks"),
  _creationTime: v.number(),
});

export const getById = internalQuery({
  args: {
    accountId: v.id("accounts"),
    hookId: v.string(),
  },
  returns: v.union(accountHookDoc, v.null()),
  handler: async (ctx, args): Promise<Doc<"accountHooks"> | null> => {
    const normalized = ctx.db.normalizeId("accountHooks", args.hookId);
    if (!normalized) return null;
    const doc = await ctx.db.get(normalized);
    if (!doc || doc.accountId !== args.accountId || doc.status !== "active")
      return null;

    return doc;
  },
});

export const list = internalQuery({
  args: { accountId: v.id("accounts") },
  returns: v.array(accountHookDoc),
  handler: async (ctx, args): Promise<Doc<"accountHooks">[]> => {
    return await ctx.db
      .query("accountHooks")
      .withIndex("by_accountId_and_status", (q) =>
        q.eq("accountId", args.accountId).eq("status", "active"),
      )
      .collect();
  },
});

export const listPage = internalQuery({
  args: {
    accountId: v.id("accounts"),
    paginationOpts: paginationOptsValidator,
  },
  returns: v.object({
    page: v.array(accountHookDoc),
    ...paginationCursorFields,
  }),
  handler: async (
    ctx,
    args,
  ): Promise<PaginationResult<Doc<"accountHooks">>> => {
    return await ctx.db
      .query("accountHooks")
      .withIndex("by_accountId_and_status", (q) =>
        q.eq("accountId", args.accountId).eq("status", "active"),
      )
      .paginate(args.paginationOpts);
  },
});

export const listForStage = internalQuery({
  args: { stageId: v.id("stages") },
  returns: v.array(accountHookDoc),
  handler: async (ctx, args): Promise<Doc<"accountHooks">[]> => {
    return await ctx.db
      .query("accountHooks")
      .withIndex("by_stageId_and_status_and_name", (q) =>
        q.eq("stageId", args.stageId).eq("status", "active"),
      )
      .collect();
  },
});

export const listForStagePage = internalQuery({
  args: {
    stageId: v.id("stages"),
    paginationOpts: paginationOptsValidator,
  },
  returns: v.object({
    page: v.array(accountHookDoc),
    ...paginationCursorFields,
  }),
  handler: async (
    ctx,
    args,
  ): Promise<PaginationResult<Doc<"accountHooks">>> => {
    return await ctx.db
      .query("accountHooks")
      .withIndex("by_stageId_and_status_and_name", (q) =>
        q.eq("stageId", args.stageId).eq("status", "active"),
      )
      .paginate(args.paginationOpts);
  },
});

export const create = internalMutation({
  args: {
    accountId: v.id("accounts"),
    projectId: v.id("projects"),
    stageId: v.id("stages"),
    name: v.string(),
    description: v.optional(v.string()),
    events: v.array(accountHookEventValidator),
    bundleStorageKey: v.string(),
    sha256: v.string(),
  },
  returns: v.id("accountHooks"),
  handler: async (ctx, args): Promise<Id<"accountHooks">> => {
    const account = await ctx.db.get(args.accountId);
    if (!account) {
      throw new Error(`Account not found: ${args.accountId}`);
    }
    // The project's org, not the caller's scope, is what ties a hook to this account.
    const project = await ctx.db.get(args.projectId);
    if (
      !project ||
      project.orgId !== ctx.db.normalizeId("orgs", account.orgId)
    ) {
      throw new Error(`Project not found: ${args.projectId}`);
    }
    const stage = await ctx.db.get(args.stageId);
    if (!stage || stage.projectId !== args.projectId) {
      throw new Error(`Stage not found: ${args.stageId}`);
    }
    await requireNameFree(ctx, args.stageId, args.name);

    const now = Date.now();

    return await ctx.db.insert("accountHooks", {
      accountId: args.accountId,
      projectId: args.projectId,
      stageId: args.stageId,
      name: args.name,
      description: args.description,
      events: args.events,
      bundleStorageKey: args.bundleStorageKey,
      sha256: args.sha256,
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
  },
});

export const update = internalMutation({
  args: {
    accountId: v.id("accounts"),
    hookId: v.string(),
    name: v.optional(v.string()),
    description: v.optional(v.union(v.string(), v.null())),
    events: v.optional(v.array(accountHookEventValidator)),
    bundleStorageKey: v.optional(v.string()),
    sha256: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const normalized = ctx.db.normalizeId("accountHooks", args.hookId);
    if (!normalized) {
      throw new ClientError("Hook does not belong to the supplied accountId");
    }
    const doc = await ctx.db.get(normalized);
    if (!doc || doc.accountId !== args.accountId || doc.status !== "active") {
      throw new ClientError("Hook does not belong to the supplied accountId");
    }
    if (doc.stageId && args.name !== undefined && args.name !== doc.name) {
      await requireNameFree(ctx, doc.stageId, args.name);
    }

    await ctx.db.patch(normalized, {
      ...(args.name !== undefined ? { name: args.name } : {}),
      ...(args.description !== undefined
        ? {
            description:
              args.description === null ? undefined : args.description,
          }
        : {}),
      ...(args.events !== undefined ? { events: args.events } : {}),
      ...(args.bundleStorageKey !== undefined
        ? { bundleStorageKey: args.bundleStorageKey }
        : {}),
      ...(args.sha256 !== undefined ? { sha256: args.sha256 } : {}),
      updatedAt: Date.now(),
    });

    return null;
  },
});

export const remove = internalMutation({
  args: {
    accountId: v.id("accounts"),
    hookId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const normalized = ctx.db.normalizeId("accountHooks", args.hookId);
    if (!normalized) {
      throw new ClientError("Hook does not belong to the supplied accountId");
    }
    const doc = await ctx.db.get(normalized);
    if (!doc || doc.accountId !== args.accountId) {
      throw new ClientError("Hook does not belong to the supplied accountId");
    }

    await ctx.db.patch(normalized, {
      status: "deleted",
      deletedAt: Date.now(),
      updatedAt: Date.now(),
    });

    return null;
  },
});

// A deploy finds the hook to update by its name, so names are unique per stage.
async function requireNameFree(
  ctx: MutationCtx,
  stageId: Id<"stages">,
  name: string,
): Promise<void> {
  const existing = await ctx.db
    .query("accountHooks")
    .withIndex("by_stageId_and_status_and_name", (q) =>
      q.eq("stageId", stageId).eq("status", "active").eq("name", name),
    )
    .first();
  if (existing) {
    throw new ClientError(`name must be unique per stage: ${name}`, "conflict");
  }
}
