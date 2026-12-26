import { v } from "convex/values";
import { paginationOptsValidator, type PaginationResult } from "convex/server";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, internalQuery } from "../_generated/server";
import { deleteMachineKeys } from "../account/machineKeys";
import { endMachineMounts } from "./machineMounts";
import { paginationCursorFields } from "../schema";
import { assertSealedUnderCurrentKey } from "../model/accountKeys";
import { ClientError } from "../model/clientError";
import { assertComputerNameFree } from "../model/registeredComputers";
import { sandboxConfigDoc } from "../model/sandboxConfigDoc";

export const list = internalQuery({
  args: { accountId: v.id("accounts") },
  returns: v.array(sandboxConfigDoc),
  handler: async (ctx, args): Promise<Doc<"sandboxConfigs">[]> => {
    return await ctx.db
      .query("sandboxConfigs")
      .withIndex("by_accountId_and_name", (q) =>
        q.eq("accountId", args.accountId),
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
    page: v.array(sandboxConfigDoc),
    ...paginationCursorFields,
  }),
  handler: async (
    ctx,
    args,
  ): Promise<PaginationResult<Doc<"sandboxConfigs">>> => {
    return await ctx.db
      .query("sandboxConfigs")
      .withIndex("by_accountId_and_name", (q) =>
        q.eq("accountId", args.accountId),
      )
      .paginate(args.paginationOpts);
  },
});

export const create = internalMutation({
  args: {
    accountId: v.id("accounts"),
    name: v.string(),
    description: v.optional(v.string()),
    encryptedConfig: v.optional(v.string()),
    encryptionIv: v.optional(v.string()),
    encryptionTag: v.optional(v.string()),
  },
  returns: v.id("sandboxConfigs"),
  handler: async (ctx, args): Promise<Id<"sandboxConfigs">> => {
    const account = await ctx.db.get(args.accountId);
    if (!account) {
      throw new Error(`Account not found: ${args.accountId}`);
    }
    await assertSealedUnderCurrentKey(ctx, args.accountId, [
      args.encryptedConfig,
    ]);
    await assertComputerNameFree(ctx, args.accountId, args.name);

    const now = Date.now();

    return await ctx.db.insert("sandboxConfigs", {
      accountId: args.accountId,
      name: args.name,
      description: args.description,
      encryptedConfig: args.encryptedConfig,
      encryptionIv: args.encryptionIv,
      encryptionTag: args.encryptionTag,
      createdAt: now,
      updatedAt: now,
    });
  },
});

export const update = internalMutation({
  args: {
    accountId: v.id("accounts"),
    sandboxId: v.string(),
    name: v.optional(v.string()),
    description: v.optional(v.string()),
    encryptedConfig: v.optional(v.string()),
    encryptionIv: v.optional(v.string()),
    encryptionTag: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const { accountId, sandboxId, ...patch } = args;
    const normalized = ctx.db.normalizeId("sandboxConfigs", sandboxId);
    if (!normalized) {
      throw new ClientError(
        "Sandbox config does not belong to the supplied accountId",
      );
    }
    const doc = await ctx.db.get(normalized);
    if (!doc || doc.accountId !== accountId) {
      throw new ClientError(
        "Sandbox config does not belong to the supplied accountId",
      );
    }
    await assertSealedUnderCurrentKey(ctx, accountId, [patch.encryptedConfig]);
    if (patch.name !== undefined && patch.name !== doc.name) {
      await assertComputerNameFree(ctx, accountId, patch.name, normalized);
    }

    await ctx.db.patch(normalized, {
      ...(patch.name !== undefined && { name: patch.name }),
      // Routes clear with an empty string: an undefined argument never arrives.
      ...(patch.description !== undefined && {
        description: patch.description || undefined,
      }),
      ...(patch.encryptedConfig !== undefined && {
        encryptedConfig: patch.encryptedConfig,
      }),
      ...(patch.encryptionIv !== undefined && {
        encryptionIv: patch.encryptionIv,
      }),
      ...(patch.encryptionTag !== undefined && {
        encryptionTag: patch.encryptionTag,
      }),
      updatedAt: Date.now(),
    });

    return null;
  },
});

export const remove = internalMutation({
  args: {
    accountId: v.id("accounts"),
    sandboxId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const normalized = ctx.db.normalizeId("sandboxConfigs", args.sandboxId);
    if (!normalized) {
      throw new ClientError(
        "Sandbox config does not belong to the supplied accountId",
      );
    }
    const doc = await ctx.db.get(normalized);
    if (!doc || doc.accountId !== args.accountId) {
      throw new ClientError(
        "Sandbox config does not belong to the supplied accountId",
      );
    }

    await deleteMachineKeys(
      ctx,
      await ctx.db
        .query("machineKeys")
        .withIndex("by_sandboxConfigId", (q) =>
          q.eq("sandboxConfigId", normalized),
        )
        .collect(),
    );
    await endMachineMounts(ctx, normalized);
    await ctx.db.delete(normalized);

    return null;
  },
});
