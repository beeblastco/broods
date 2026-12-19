import { v, type Infer } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import {
  appendAuditEvent,
  auditDetailsJson,
  type AuditActor,
} from "../model/auditEvents";
import { ClientError } from "../model/clientError";

const MAX_PORTS = 20;
const MAX_LIVE_TOKENS = 100;

const instanceKeys = {
  accountId: v.id("accounts"),
  sandboxConfigId: v.id("sandboxConfigs"),
  reservationKey: v.string(),
};

const portActor = v.object({
  kind: v.union(v.literal("apiAccountSecret"), v.literal("role")),
  id: v.optional(v.string()),
});

const portView = v.object({
  port: v.number(),
  public: v.boolean(),
  routeId: v.id("sandboxInstances"),
  createdAt: v.number(),
});

const portTokenView = v.object({
  tokenId: v.id("sandboxPortTokens"),
  name: v.string(),
  port: v.number(),
  expiresAt: v.number(),
  createdAt: v.number(),
});

export type SandboxPortView = Infer<typeof portView>;
export type SandboxPortTokenView = Infer<typeof portTokenView>;

// Exposes a port of the instance, private unless `public`; answers whether it is new.
export const expose = internalMutation({
  args: {
    ...instanceKeys,
    port: v.number(),
    public: v.boolean(),
    now: v.number(),
    actor: portActor,
  },
  returns: v.object({ created: v.boolean(), port: portView }),
  handler: async (
    ctx,
    args,
  ): Promise<{ created: boolean; port: SandboxPortView }> => {
    const instance = await ownInstance(ctx, args);
    const existing = await portRow(ctx, instance._id, args.port);
    if (existing && existing.public === args.public)
      return { created: false, port: view(existing) };
    if (existing) {
      await ctx.db.patch(existing._id, { public: args.public });
    } else {
      const count = await ctx.db
        .query("sandboxPorts")
        .withIndex("by_instanceId_and_port", (q) =>
          q.eq("instanceId", instance._id),
        )
        .take(MAX_PORTS);
      if (count.length >= MAX_PORTS)
        throw new ClientError(
          `At most ${MAX_PORTS} exposed ports per instance; unexpose one first`,
          "conflict",
        );
      await ctx.db.insert("sandboxPorts", {
        accountId: args.accountId,
        instanceId: instance._id,
        port: args.port,
        public: args.public,
        createdAt: args.now,
      });
    }
    await audit(ctx, args, instance, "sandbox-port-exposed", {
      port: args.port,
      public: args.public,
    });
    const row = await portRow(ctx, instance._id, args.port);
    if (!row) throw new Error("sandbox port row was not written");

    return { created: !existing, port: view(row) };
  },
});

export const list = internalQuery({
  args: instanceKeys,
  returns: v.array(portView),
  handler: async (ctx, args): Promise<SandboxPortView[]> => {
    const instance = await ownInstance(ctx, args);
    const rows = await ctx.db
      .query("sandboxPorts")
      .withIndex("by_instanceId_and_port", (q) =>
        q.eq("instanceId", instance._id),
      )
      .take(MAX_PORTS);

    return rows.map(view);
  },
});

// Drops the port and every token for it; false when it was not exposed.
export const unexpose = internalMutation({
  args: { ...instanceKeys, port: v.number(), actor: portActor },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    const instance = await ownInstance(ctx, args);
    const row = await portRow(ctx, instance._id, args.port);
    if (!row) return false;
    await ctx.db.delete(row._id);
    for (const token of await tokenRows(ctx, instance._id, args.port))
      await ctx.db.delete(token._id);
    await audit(ctx, args, instance, "sandbox-port-unexposed", {
      port: args.port,
    });

    return true;
  },
});

// Core mints the token itself, so only its session and terms land here.
export const createToken = internalMutation({
  args: {
    ...instanceKeys,
    port: v.number(),
    name: v.string(),
    sub: v.string(),
    expiresAt: v.number(),
    now: v.number(),
    actor: portActor,
  },
  returns: v.object({
    token: portTokenView,
    routeId: v.id("sandboxInstances"),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{
    token: SandboxPortTokenView;
    routeId: Id<"sandboxInstances">;
  }> => {
    const instance = await ownInstance(ctx, args);
    if (!(await portRow(ctx, instance._id, args.port)))
      throw new ClientError(
        `Port ${args.port} is not exposed; expose it first`,
        "not_found",
      );
    const live = (await tokenRows(ctx, instance._id, args.port)).filter(
      (row) => row.expiresAt > args.now,
    );
    if (live.length >= MAX_LIVE_TOKENS)
      throw new ClientError(
        `At most ${MAX_LIVE_TOKENS} live tokens per port; revoke one first`,
        "conflict",
      );
    const tokenId = await ctx.db.insert("sandboxPortTokens", {
      accountId: args.accountId,
      instanceId: instance._id,
      port: args.port,
      name: args.name,
      sub: args.sub,
      expiresAt: args.expiresAt,
      createdAt: args.now,
    });
    await audit(ctx, args, instance, "sandbox-port-token-created", {
      port: args.port,
      tokenId: tokenId,
      expiresAt: args.expiresAt,
    });
    const row = await ctx.db.get(tokenId);
    if (!row) throw new Error("port token row was not written");

    return { token: tokenView(row), routeId: instance._id };
  },
});

// Live tokens only: an expired one opens nothing and is not listed.
export const listTokens = internalQuery({
  args: { ...instanceKeys, port: v.number(), now: v.number() },
  returns: v.array(portTokenView),
  handler: async (ctx, args): Promise<SandboxPortTokenView[]> => {
    const instance = await ownInstance(ctx, args);

    return (await tokenRows(ctx, instance._id, args.port))
      .filter((row) => row.expiresAt > args.now)
      .map(tokenView);
  },
});

// A revoked token's row goes, so the next request with it finds no session.
export const revokeToken = internalMutation({
  args: {
    ...instanceKeys,
    port: v.number(),
    tokenId: v.string(),
    actor: portActor,
  },
  returns: v.union(v.null(), portTokenView),
  handler: async (ctx, args): Promise<SandboxPortTokenView | null> => {
    const instance = await ownInstance(ctx, args);
    const tokenId = ctx.db.normalizeId("sandboxPortTokens", args.tokenId);
    const row = tokenId ? await ctx.db.get(tokenId) : null;
    if (!row || row.instanceId !== instance._id || row.port !== args.port)
      return null;
    await ctx.db.delete(row._id);
    await audit(ctx, args, instance, "sandbox-port-token-revoked", {
      port: args.port,
      tokenId: row._id,
    });

    return tokenView(row);
  },
});

// A service with `ingress` keeps its port exposed, private, on every instance of its sandbox.
export async function exposeIngressPorts(
  ctx: Pick<MutationCtx, "db">,
  instanceId: Id<"sandboxInstances">,
  ports: number[] | undefined,
  now: number,
): Promise<void> {
  const instance = ports?.length ? await ctx.db.get(instanceId) : null;
  if (!instance || instance.ephemeral) return;
  for (const port of ports ?? []) {
    if (await portRow(ctx, instance._id, port)) continue;
    await ctx.db.insert("sandboxPorts", {
      accountId: instance.accountId,
      instanceId: instance._id,
      port: port,
      public: false,
      createdAt: now,
    });
    await audit(
      ctx,
      { accountId: instance.accountId, actor: { kind: "service" } },
      instance,
      "sandbox-port-exposed",
      { port: port, public: false, ingress: true },
    );
  }
}

// The instance's ports and port tokens go with it.
export async function deleteInstancePorts(
  ctx: Pick<MutationCtx, "db">,
  instanceId: Id<"sandboxInstances">,
): Promise<void> {
  for (const table of ["sandboxPorts", "sandboxPortTokens"] as const) {
    const rows = await ctx.db
      .query(table)
      .withIndex("by_instanceId_and_port", (q) =>
        q.eq("instanceId", instanceId),
      )
      .take(MAX_PORTS * MAX_LIVE_TOKENS);
    for (const row of rows) await ctx.db.delete(row._id);
  }
}

async function audit(
  ctx: Pick<MutationCtx, "db">,
  args: { accountId: Id<"accounts">; actor: AuditActor },
  instance: Doc<"sandboxInstances">,
  action: string,
  details: Record<string, unknown>,
): Promise<void> {
  await appendAuditEvent(ctx.db, {
    accountId: args.accountId,
    ...(instance.projectId ? { projectId: instance.projectId } : {}),
    ...(instance.stageId ? { stageId: instance.stageId } : {}),
    actor: args.actor,
    action: action,
    resource: {
      kind: "sandbox",
      id: instance.sandboxConfigId ?? instance._id,
      name: instance.name,
    },
    summary: `Sandbox ${action.replace("sandbox-", "").replaceAll("-", " ")}`,
    detailsJson: auditDetailsJson({
      reservationKey: instance.reservationKey,
      ...details,
    }),
  });
}

async function ownInstance(
  ctx: Pick<QueryCtx, "db">,
  args: {
    accountId: Id<"accounts">;
    sandboxConfigId: Id<"sandboxConfigs">;
    reservationKey: string;
  },
): Promise<Doc<"sandboxInstances">> {
  const instance = await ctx.db
    .query("sandboxInstances")
    .withIndex("by_reservationKey", (q) =>
      q.eq("reservationKey", args.reservationKey),
    )
    .unique();
  if (
    !instance ||
    instance.ephemeral === true ||
    instance.accountId !== args.accountId ||
    instance.sandboxConfigId !== args.sandboxConfigId
  )
    throw new ClientError("No live instance for this reservation", "not_found");

  return instance;
}

async function portRow(
  ctx: Pick<QueryCtx, "db">,
  instanceId: Id<"sandboxInstances">,
  port: number,
): Promise<Doc<"sandboxPorts"> | null> {
  return await ctx.db
    .query("sandboxPorts")
    .withIndex("by_instanceId_and_port", (q) =>
      q.eq("instanceId", instanceId).eq("port", port),
    )
    .unique();
}

async function tokenRows(
  ctx: Pick<QueryCtx, "db">,
  instanceId: Id<"sandboxInstances">,
  port: number,
): Promise<Doc<"sandboxPortTokens">[]> {
  return await ctx.db
    .query("sandboxPortTokens")
    .withIndex("by_instanceId_and_port", (q) =>
      q.eq("instanceId", instanceId).eq("port", port),
    )
    .take(MAX_LIVE_TOKENS * 2);
}

function tokenView(row: Doc<"sandboxPortTokens">): SandboxPortTokenView {
  return {
    tokenId: row._id,
    name: row.name,
    port: row.port,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  };
}

function view(row: Doc<"sandboxPorts">): SandboxPortView {
  return {
    port: row.port,
    public: row.public,
    routeId: row.instanceId,
    createdAt: row.createdAt,
  };
}
