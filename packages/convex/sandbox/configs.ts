import { v } from "convex/values";
import {
  paginationOptsValidator,
  type NamedTableInfo,
  type PaginationResult,
  type Query,
} from "convex/server";
import type { DataModel, Doc, Id } from "../_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  type QueryCtx,
} from "../_generated/server";
import { deleteMachineKeys } from "../account/machineKeys";
import { paginationCursorFields } from "../schema";
import { assertSealedUnderCurrentKey } from "../model/accountKeys";
import { ClientError } from "../model/clientError";
import { assertComputerNameFree } from "../model/registeredComputers";
import { sandboxConfigDoc } from "../model/sandboxConfigDoc";

const listFilter = {
  name: v.optional(v.string()),
  namePrefix: v.optional(v.string()),
  labels: v.optional(v.record(v.string(), v.string())),
};

export const list = internalQuery({
  args: { accountId: v.id("accounts"), ...listFilter },
  returns: v.array(sandboxConfigDoc),
  handler: async (ctx, args): Promise<Doc<"sandboxConfigs">[]> => {
    return await filteredSandboxes(ctx, args).collect();
  },
});

export const listPage = internalQuery({
  args: {
    accountId: v.id("accounts"),
    ...listFilter,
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
    return await filteredSandboxes(ctx, args).paginate(args.paginationOpts);
  },
});

// Names an account holds more than once, from before names had to be unique there.
export const listNameDuplicates = internalQuery({
  args: { accountId: v.id("accounts") },
  returns: v.array(
    v.object({ name: v.string(), sandboxIds: v.array(v.id("sandboxConfigs")) }),
  ),
  handler: async (
    ctx,
    args,
  ): Promise<{ name: string; sandboxIds: Id<"sandboxConfigs">[] }[]> => {
    const byName = new Map<string, Id<"sandboxConfigs">[]>();
    for (const row of await filteredSandboxes(ctx, args).collect())
      byName.set(row.name, [...(byName.get(row.name) ?? []), row._id]);

    return [...byName]
      .filter(([, ids]): boolean => ids.length > 1)
      .map(([name, ids]) => ({ name: name, sandboxIds: ids }));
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
    labels: v.optional(v.record(v.string(), v.string())),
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
    await assertSandboxNameFree(ctx, args.accountId, args.name);

    const now = Date.now();

    return await ctx.db.insert("sandboxConfigs", {
      accountId: args.accountId,
      name: args.name,
      description: args.description,
      encryptedConfig: args.encryptedConfig,
      encryptionIv: args.encryptionIv,
      encryptionTag: args.encryptionTag,
      ...(args.labels ? { labels: args.labels } : {}),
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
    labels: v.optional(v.union(v.record(v.string(), v.string()), v.null())),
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
      await assertSandboxNameFree(ctx, accountId, patch.name);
    }

    await ctx.db.patch(normalized, {
      ...(patch.name !== undefined && { name: patch.name }),
      ...(patch.description !== undefined && {
        description: patch.description,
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
      ...(patch.labels !== undefined && {
        labels: patch.labels ?? undefined,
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
    await ctx.db.delete(normalized);

    return null;
  },
});

// A new or changed name only: names stored before this rule may repeat, and keep doing so.
async function assertSandboxNameFree(
  ctx: QueryCtx,
  accountId: Id<"accounts">,
  name: string,
): Promise<void> {
  const taken = await ctx.db
    .query("sandboxConfigs")
    .withIndex("by_accountId_and_name", (q) =>
      q.eq("accountId", accountId).eq("name", name),
    )
    .first();
  if (taken)
    throw new ClientError(
      `A sandbox of this account is already named "${name}"`,
      "conflict",
    );
}

// The name range comes from the index; labels, which no index holds, filter the rows it reads.
function filteredSandboxes(
  ctx: QueryCtx,
  args: {
    accountId: Id<"accounts">;
    name?: string;
    namePrefix?: string;
    labels?: Record<string, string>;
  },
): Query<NamedTableInfo<DataModel, "sandboxConfigs">> {
  const { name, namePrefix } = args;
  const ranged = ctx.db
    .query("sandboxConfigs")
    .withIndex("by_accountId_and_name", (q) => {
      const account = q.eq("accountId", args.accountId);
      if (name !== undefined) return account.eq("name", name);
      if (namePrefix !== undefined)
        return account
          .gte("name", namePrefix)
          .lt("name", `${namePrefix}\uffff`);

      return account;
    });
  const labels = Object.entries(args.labels ?? {});
  const prefixMiss =
    name !== undefined &&
    namePrefix !== undefined &&
    !name.startsWith(namePrefix);

  return prefixMiss || labels.length > 0
    ? ranged.filter((q) =>
        prefixMiss
          ? q.eq(true, false)
          : q.and(
              ...labels.map(([key, value]) =>
                q.eq(q.field(`labels.${key}`), value),
              ),
            ),
      )
    : ranged;
}
