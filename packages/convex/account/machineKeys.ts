// Per-computer keys. Core checks a `bmac_` proof only at the machine socket, never as a bearer.

import { v, type Infer } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";

const resolvedKeyValidator = v.object({
  accountId: v.id("accounts"),
  sandboxConfigId: v.id("sandboxConfigs"),
  publicKey: v.string(),
  allowedAgents: v.array(v.string()),
});

const machineKeyValidator = v.object({
  sandboxConfigId: v.id("sandboxConfigs"),
  name: v.string(),
  keyId: v.string(),
  allowedAgents: v.array(v.string()),
  createdAt: v.number(),
  updatedAt: v.number(),
});

type ResolvedKey = Infer<typeof resolvedKeyValidator>;
type MachineKey = Infer<typeof machineKeyValidator>;
type IssuedMachine = {
  outcome: "created" | "rotated" | "exists" | "taken";
  machine: MachineKey | null;
};

export const resolve = internalQuery({
  args: { keyHash: v.string() },
  returns: v.union(resolvedKeyValidator, v.null()),
  handler: async (ctx, args): Promise<ResolvedKey | null> => {
    const token = await ctx.db
      .query("machineKeys")
      .withIndex("by_keyHash", (q) => q.eq("keyHash", args.keyHash))
      .unique();
    if (!token) return null;
    const account = await ctx.db.get(token.accountId);
    const sandbox = await ctx.db.get(token.sandboxConfigId);
    if (account?.status !== "active" || !sandbox) return null;

    return {
      accountId: token.accountId,
      sandboxConfigId: token.sandboxConfigId,
      publicKey: token.publicKey,
      allowedAgents: token.allowedAgents,
    };
  },
});

export const registered = internalQuery({
  args: { sandboxId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    const sandboxConfigId = ctx.db.normalizeId(
      "sandboxConfigs",
      args.sandboxId,
    );
    if (!sandboxConfigId) return false;
    const token = await ctx.db
      .query("machineKeys")
      .withIndex("by_sandboxConfigId", (q) =>
        q.eq("sandboxConfigId", sandboxConfigId),
      )
      .unique();

    return token !== null;
  },
});

export const list = internalQuery({
  args: { accountId: v.id("accounts") },
  returns: v.array(machineKeyValidator),
  handler: async (ctx, args): Promise<MachineKey[]> => {
    const tokens = await ctx.db
      .query("machineKeys")
      .withIndex("by_accountId", (q) => q.eq("accountId", args.accountId))
      .collect();
    const machines = await Promise.all(
      tokens.map((token) => machineKey(ctx, token._id)),
    );

    return machines.filter((machine) => machine !== null);
  },
});

// A registered record keeps its key unless `rotate` is set: the old key dies, the list stays.
export const issue = internalMutation({
  args: {
    accountId: v.id("accounts"),
    sandboxConfigId: v.id("sandboxConfigs"),
    publicKey: v.string(),
    keyHash: v.string(),
    rotate: v.boolean(),
    createdByAuthId: v.optional(v.string()),
  },
  returns: v.object({
    outcome: v.union(
      v.literal("created"),
      v.literal("rotated"),
      v.literal("exists"),
      v.literal("taken"),
    ),
    machine: v.union(machineKeyValidator, v.null()),
  }),
  handler: async (ctx, args): Promise<IssuedMachine> => {
    const now = Date.now();
    const existing = await ownedToken(ctx, args);
    const holder = await ctx.db
      .query("machineKeys")
      .withIndex("by_keyHash", (q) => q.eq("keyHash", args.keyHash))
      .unique();
    if (holder && holder._id !== existing?._id) {
      return { outcome: "taken", machine: null };
    }
    if (existing && !args.rotate) {
      return {
        outcome: "exists",
        machine: await machineKey(ctx, existing._id),
      };
    }
    if (existing) {
      await ctx.db.patch(existing._id, {
        publicKey: args.publicKey,
        keyHash: args.keyHash,
        createdByAuthId: args.createdByAuthId,
        updatedAt: now,
      });
      await scheduleRecheck(ctx, existing);

      return {
        outcome: "rotated",
        machine: await machineKey(ctx, existing._id),
      };
    }
    const id = await ctx.db.insert("machineKeys", {
      accountId: args.accountId,
      sandboxConfigId: args.sandboxConfigId,
      publicKey: args.publicKey,
      keyHash: args.keyHash,
      allowedAgents: [],
      ...(args.createdByAuthId
        ? { createdByAuthId: args.createdByAuthId }
        : {}),
      createdAt: now,
      updatedAt: now,
    });

    return { outcome: "created", machine: await machineKey(ctx, id) };
  },
});

export const setAllowedAgents = internalMutation({
  args: {
    accountId: v.id("accounts"),
    sandboxConfigId: v.id("sandboxConfigs"),
    allowedAgents: v.array(v.string()),
  },
  returns: v.union(machineKeyValidator, v.null()),
  handler: async (ctx, args): Promise<MachineKey | null> => {
    const existing = await ownedToken(ctx, args);
    if (!existing) return null;
    await ctx.db.patch(existing._id, {
      allowedAgents: [...new Set(args.allowedAgents)],
      updatedAt: Date.now(),
    });
    await scheduleRecheck(ctx, existing);

    return await machineKey(ctx, existing._id);
  },
});

export const revoke = internalMutation({
  args: {
    accountId: v.id("accounts"),
    sandboxConfigId: v.id("sandboxConfigs"),
  },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    const existing = await ownedToken(ctx, args);
    if (!existing) return false;
    await deleteMachineKeys(ctx, [existing]);

    return true;
  },
});

// Tells core to re-read the registration now; otherwise its own check runs within a minute.
export const recheck = internalAction({
  args: {
    accountId: v.id("accounts"),
    sandboxConfigId: v.id("sandboxConfigs"),
  },
  returns: v.null(),
  handler: async (_ctx, args): Promise<null> => {
    const url = process.env.BROODS_ACCOUNT_MANAGE_URL;
    const secret = process.env.SERVICE_AUTH_SECRET;
    if (!url || !secret) return null;
    await fetch(
      `${url.replace(/\/+$/, "")}/v1/sandboxes/${args.sandboxConfigId}/machine/recheck`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secret}`,
          "X-Account-Id": args.accountId,
        },
      },
    ).catch(() => undefined);

    return null;
  },
});

/** Deletes the registrations and has core drop the sockets they hold. */
export async function deleteMachineKeys(
  ctx: MutationCtx,
  tokens: Doc<"machineKeys">[],
): Promise<void> {
  for (const token of tokens) {
    await ctx.db.delete(token._id);
    await scheduleRecheck(ctx, token);
  }
}

/** A computer stays connected only while the person who registered it is in the org. */
export async function revokeMachineKeysIssuedBy(
  ctx: MutationCtx,
  orgId: Id<"orgs">,
  authId: string | undefined,
): Promise<void> {
  const account = await ctx.db
    .query("accounts")
    .withIndex("by_orgId", (q) => q.eq("orgId", orgId))
    .unique();
  if (!account || !authId) return;
  const tokens = await ctx.db
    .query("machineKeys")
    .withIndex("by_accountId", (q) => q.eq("accountId", account._id))
    .collect();
  await deleteMachineKeys(
    ctx,
    tokens.filter((token) => token.createdByAuthId === authId),
  );
}

// Null when the row or its sandbox is gone.
async function machineKey(
  ctx: QueryCtx,
  id: Id<"machineKeys">,
): Promise<MachineKey | null> {
  const token = await ctx.db.get(id);
  const sandbox = token ? await ctx.db.get(token.sandboxConfigId) : null;
  if (!token || !sandbox) return null;

  return {
    sandboxConfigId: token.sandboxConfigId,
    name: sandbox.name,
    keyId: token.keyHash,
    allowedAgents: token.allowedAgents,
    createdAt: token.createdAt,
    updatedAt: token.updatedAt,
  };
}

async function ownedToken(
  ctx: MutationCtx,
  args: { accountId: Id<"accounts">; sandboxConfigId: Id<"sandboxConfigs"> },
): Promise<Doc<"machineKeys"> | null> {
  const token = await ctx.db
    .query("machineKeys")
    .withIndex("by_sandboxConfigId", (q) =>
      q.eq("sandboxConfigId", args.sandboxConfigId),
    )
    .unique();

  return token?.accountId === args.accountId ? token : null;
}

async function scheduleRecheck(
  ctx: MutationCtx,
  token: Pick<Doc<"machineKeys">, "accountId" | "sandboxConfigId">,
): Promise<void> {
  await ctx.scheduler.runAfter(0, internal.account.machineKeys.recheck, {
    accountId: token.accountId,
    sandboxConfigId: token.sandboxConfigId,
  });
}
