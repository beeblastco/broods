// Per-computer `bmac_` tokens. Core resolves one only at the machine socket, never as a bearer.

import { v, type Infer } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
} from "../_generated/server";

const resolvedTokenValidator = v.object({
  accountId: v.id("accounts"),
  sandboxConfigId: v.id("sandboxConfigs"),
  allowedAgents: v.array(v.string()),
});

const machineTokenValidator = v.object({
  sandboxConfigId: v.id("sandboxConfigs"),
  tokenHint: v.string(),
  allowedAgents: v.array(v.string()),
  createdAt: v.number(),
  updatedAt: v.number(),
});

type ResolvedToken = Infer<typeof resolvedTokenValidator>;
type MachineToken = Infer<typeof machineTokenValidator>;

export const resolve = internalQuery({
  args: { tokenHash: v.string() },
  returns: v.union(resolvedTokenValidator, v.null()),
  handler: async (ctx, args): Promise<ResolvedToken | null> => {
    const token = await ctx.db
      .query("machineTokens")
      .withIndex("by_tokenHash", (q) => q.eq("tokenHash", args.tokenHash))
      .unique();
    if (!token) return null;
    const account = await ctx.db.get(token.accountId);
    const sandbox = await ctx.db.get(token.sandboxConfigId);
    if (account?.status !== "active" || !sandbox) return null;

    return {
      accountId: token.accountId,
      sandboxConfigId: token.sandboxConfigId,
      allowedAgents: token.allowedAgents,
    };
  },
});

export const list = internalQuery({
  args: { accountId: v.id("accounts") },
  returns: v.array(machineTokenValidator),
  handler: async (ctx, args): Promise<MachineToken[]> => {
    const tokens = await ctx.db
      .query("machineTokens")
      .withIndex("by_accountId", (q) => q.eq("accountId", args.accountId))
      .collect();

    return tokens.map((token): MachineToken => ({
      sandboxConfigId: token.sandboxConfigId,
      tokenHint: token.tokenHint,
      allowedAgents: token.allowedAgents,
      createdAt: token.createdAt,
      updatedAt: token.updatedAt,
    }));
  },
});

// A second issue for the same record rotates: the old token dies, the allow list stays.
export const issue = internalMutation({
  args: {
    accountId: v.id("accounts"),
    sandboxConfigId: v.id("sandboxConfigs"),
    tokenHash: v.string(),
    tokenHint: v.string(),
    createdByAuthId: v.optional(v.string()),
  },
  returns: v.object({ rotated: v.boolean() }),
  handler: async (ctx, args): Promise<{ rotated: boolean }> => {
    const now = Date.now();
    const existing = await ownedToken(ctx, args);
    if (existing) {
      await ctx.db.patch(existing._id, {
        tokenHash: args.tokenHash,
        tokenHint: args.tokenHint,
        createdByAuthId: args.createdByAuthId,
        updatedAt: now,
      });
      await scheduleRecheck(ctx, existing);

      return { rotated: true };
    }
    await ctx.db.insert("machineTokens", {
      accountId: args.accountId,
      sandboxConfigId: args.sandboxConfigId,
      tokenHash: args.tokenHash,
      tokenHint: args.tokenHint,
      allowedAgents: [],
      ...(args.createdByAuthId
        ? { createdByAuthId: args.createdByAuthId }
        : {}),
      createdAt: now,
      updatedAt: now,
    });

    return { rotated: false };
  },
});

export const setAllowedAgents = internalMutation({
  args: {
    accountId: v.id("accounts"),
    sandboxConfigId: v.id("sandboxConfigs"),
    allowedAgents: v.array(v.string()),
  },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    const existing = await ownedToken(ctx, args);
    if (!existing) return false;
    await ctx.db.patch(existing._id, {
      allowedAgents: [...new Set(args.allowedAgents)],
      updatedAt: Date.now(),
    });
    await scheduleRecheck(ctx, existing);

    return true;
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
    await deleteMachineTokens(ctx, [existing]);

    return true;
  },
});

// Tells core to re-read the token now; without it the socket's own check runs within a minute.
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

/** Deletes the tokens and has core drop the sockets they hold. */
export async function deleteMachineTokens(
  ctx: MutationCtx,
  tokens: Doc<"machineTokens">[],
): Promise<void> {
  for (const token of tokens) {
    await ctx.db.delete(token._id);
    await scheduleRecheck(ctx, token);
  }
}

/** A computer stays connected only while the person who holds its token is in the org. */
export async function revokeMachineTokensIssuedBy(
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
    .query("machineTokens")
    .withIndex("by_accountId", (q) => q.eq("accountId", account._id))
    .collect();
  await deleteMachineTokens(
    ctx,
    tokens.filter((token) => token.createdByAuthId === authId),
  );
}

async function ownedToken(
  ctx: MutationCtx,
  args: { accountId: Id<"accounts">; sandboxConfigId: Id<"sandboxConfigs"> },
): Promise<Doc<"machineTokens"> | null> {
  const token = await ctx.db
    .query("machineTokens")
    .withIndex("by_sandboxConfigId", (q) =>
      q.eq("sandboxConfigId", args.sandboxConfigId),
    )
    .unique();

  return token?.accountId === args.accountId ? token : null;
}

async function scheduleRecheck(
  ctx: MutationCtx,
  token: Pick<Doc<"machineTokens">, "accountId" | "sandboxConfigId">,
): Promise<void> {
  await ctx.scheduler.runAfter(0, internal.account.machineTokens.recheck, {
    accountId: token.accountId,
    sandboxConfigId: token.sandboxConfigId,
  });
}
