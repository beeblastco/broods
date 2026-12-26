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
import type { CanvasEdge, CanvasNode } from "../model/canvasShapes";
import { endMachineMounts } from "../sandbox/machineMounts";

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
  outcome: "created" | "rotated" | "exists" | "taken" | "named";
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
  },
  returns: v.object({
    outcome: v.union(
      v.literal("created"),
      v.literal("rotated"),
      v.literal("exists"),
      v.literal("taken"),
      v.literal("named"),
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
    if (existing && (!args.rotate || existing.keyHash === args.keyHash)) {
      return {
        outcome: "exists",
        machine: await machineKey(ctx, existing._id),
      };
    }
    if (existing) {
      await ctx.db.patch(existing._id, {
        publicKey: args.publicKey,
        keyHash: args.keyHash,
        updatedAt: now,
      });
      await scheduleRecheck(ctx, existing);
      await endMachineMounts(ctx, existing.sandboxConfigId);

      return {
        outcome: "rotated",
        machine: await machineKey(ctx, existing._id),
      };
    }
    const sandbox = await ctx.db.get(args.sandboxConfigId);
    if (!sandbox) return { outcome: "created", machine: null };
    // A canvas shows a computer by name, so no other sandbox of the account may share it.
    const sameName = await ctx.db
      .query("sandboxConfigs")
      .withIndex("by_accountId_and_name", (q) =>
        q.eq("accountId", args.accountId).eq("name", sandbox.name),
      )
      .take(2);
    if (sameName.some((row): boolean => row._id !== sandbox._id)) {
      return { outcome: "named", machine: null };
    }
    const id = await ctx.db.insert("machineKeys", {
      accountId: args.accountId,
      sandboxConfigId: args.sandboxConfigId,
      publicKey: args.publicKey,
      keyHash: args.keyHash,
      allowedAgents: [],
      createdAt: now,
      updatedAt: now,
    });

    // A daemon already on this record with a login is dropped now, not at its next heartbeat.
    await scheduleRecheck(ctx, args);
    await endMachineMounts(ctx, args.sandboxConfigId);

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

// Takes a computer that is no longer registered off every canvas of the account. Without
// `projectId` it fans out, one run per project, so no run reads a whole org's canvases.
export const dropCards = internalMutation({
  args: {
    accountId: v.id("accounts"),
    sandboxConfigId: v.id("sandboxConfigs"),
    projectId: v.optional(v.id("projects")),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const projectId = args.projectId;
    if (!projectId) {
      const account = await ctx.db.get(args.accountId);
      const orgId = account ? ctx.db.normalizeId("orgs", account.orgId) : null;
      if (!orgId) return null;
      const projects = await ctx.db
        .query("projects")
        .withIndex("by_orgId_and_slug", (q) => q.eq("orgId", orgId))
        .collect();
      for (const project of projects) {
        await ctx.scheduler.runAfter(
          0,
          internal.account.machineKeys.dropCards,
          { ...args, projectId: project._id },
        );
      }

      return null;
    }
    const layouts = await ctx.db
      .query("canvasLayouts")
      .withIndex("by_projectId_and_stageId", (q) =>
        q.eq("projectId", projectId),
      )
      .collect();
    for (const layout of layouts) {
      const nodes = layout.nodes as CanvasNode[];
      const dropped = new Set(
        nodes
          .filter(
            (node): boolean => node.data.resourceId === args.sandboxConfigId,
          )
          .map((node): string => node.id),
      );
      if (dropped.size === 0) continue;
      await ctx.db.patch(layout._id, {
        nodes: nodes
          .filter((node): boolean => !dropped.has(node.id))
          .map((node): CanvasNode => {
            const order = node.data.sandboxOrder;
            if (!Array.isArray(order)) return node;

            return {
              ...node,
              data: {
                ...node.data,
                sandboxOrder: order.filter(
                  (id: unknown): boolean =>
                    typeof id !== "string" || !dropped.has(id),
                ),
              },
            };
          }),
        edges: (layout.edges as CanvasEdge[]).filter(
          (edge): boolean =>
            !dropped.has(edge.source) && !dropped.has(edge.target),
        ),
        updatedAt: Date.now(),
      });
    }

    return null;
  },
});

/** Deletes the registrations, has core drop their sockets and clears their canvas cards. */
export async function deleteMachineKeys(
  ctx: MutationCtx,
  tokens: Doc<"machineKeys">[],
): Promise<void> {
  for (const token of tokens) {
    await ctx.db.delete(token._id);
    await scheduleRecheck(ctx, token);
    await endMachineMounts(ctx, token.sandboxConfigId);
    await ctx.scheduler.runAfter(0, internal.account.machineKeys.dropCards, {
      accountId: token.accountId,
      sandboxConfigId: token.sandboxConfigId,
    });
  }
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
