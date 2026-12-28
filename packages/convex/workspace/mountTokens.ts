import { v, type Infer } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { appendAuditEvent, auditDetailsJson } from "../model/auditEvents";
import { ClientError } from "../model/clientError";

// Live tokens per workspace; a revoked or expired one no longer counts.
const MAX_LIVE_TOKENS = 100;
const LIST_LIMIT = 500;

const mountTokenView = v.object({
  tokenId: v.id("workspaceMountTokens"),
  name: v.string(),
  readOnly: v.boolean(),
  status: v.union(
    v.literal("active"),
    v.literal("expired"),
    v.literal("revoked"),
  ),
  expiresAt: v.number(),
  createdAt: v.number(),
  revokedAt: v.optional(v.number()),
});

const tokenActor = v.object({
  kind: v.union(v.literal("apiAccountSecret"), v.literal("role")),
  id: v.optional(v.string()),
});

export type MountTokenView = Infer<typeof mountTokenView>;

// Core mints the token itself, so only its session and terms land here.
export const create = internalMutation({
  args: {
    accountId: v.id("accounts"),
    workspaceId: v.id("workspaceConfigs"),
    name: v.string(),
    sub: v.string(),
    readOnly: v.boolean(),
    expiresAt: v.number(),
    now: v.number(),
    actor: tokenActor,
  },
  returns: mountTokenView,
  handler: async (ctx, args): Promise<MountTokenView> => {
    const { actor, now, ...fields } = args;
    const workspace = await ctx.db.get(args.workspaceId);
    if (
      workspace?.accountId !== args.accountId ||
      workspace.deletedAt !== undefined
    )
      throw new ClientError("Workspace not found", "not_found");
    const live = await unexpiredRows(ctx, args, undefined, now);
    if (live.length >= MAX_LIVE_TOKENS)
      throw new ClientError(
        `At most ${MAX_LIVE_TOKENS} live mount tokens per workspace; revoke one first`,
        "conflict",
      );
    const tokenId = await ctx.db.insert("workspaceMountTokens", {
      ...fields,
      createdAt: now,
    });
    await appendAuditEvent(ctx.db, {
      accountId: args.accountId,
      actor: actor,
      action: "mount-token-created",
      resource: { kind: "workspace", id: args.workspaceId, name: args.name },
      summary: "Workspace mount token created",
      detailsJson: auditDetailsJson({
        tokenId: tokenId,
        readOnly: args.readOnly,
        expiresAt: args.expiresAt,
      }),
    });
    const row = await ctx.db.get(tokenId);
    if (!row) throw new Error("mount token row was not written");

    return view(row, now);
  },
});

export const list = internalQuery({
  args: {
    accountId: v.id("accounts"),
    workspaceId: v.id("workspaceConfigs"),
    now: v.number(),
  },
  returns: v.array(mountTokenView),
  handler: async (ctx, args): Promise<MountTokenView[]> => {
    const recent = await ctx.db
      .query("workspaceMountTokens")
      .withIndex("by_accountId_and_workspaceId", (q) =>
        q.eq("accountId", args.accountId).eq("workspaceId", args.workspaceId),
      )
      .order("desc")
      .take(LIST_LIMIT);
    const listed = new Set(recent.map((row) => row._id));
    const live = await unexpiredRows(ctx, args, undefined, args.now);

    return [...recent, ...live.filter((row) => !listed.has(row._id))].map(
      (row) => view(row, args.now),
    );
  },
});

/**
 * The session the file server must revoke before `revoke`; null when the token is not this
 * workspace's.
 */
export const session = internalQuery({
  args: {
    accountId: v.id("accounts"),
    workspaceId: v.id("workspaceConfigs"),
    tokenId: v.string(),
  },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, args): Promise<string | null> =>
    (await ownToken(ctx, args))?.sub ?? null,
});

// Called once the file server refuses the session: the list must not say so any earlier.
export const revoke = internalMutation({
  args: {
    accountId: v.id("accounts"),
    workspaceId: v.id("workspaceConfigs"),
    tokenId: v.string(),
    now: v.number(),
    actor: tokenActor,
  },
  returns: v.union(v.null(), mountTokenView),
  handler: async (ctx, args): Promise<MountTokenView | null> => {
    const row = await ownToken(ctx, args);
    if (!row) return null;
    if (row.revokedAt === undefined) {
      await ctx.db.patch(row._id, { revokedAt: args.now });
      await appendAuditEvent(ctx.db, {
        accountId: args.accountId,
        actor: args.actor,
        action: "mount-token-revoked",
        resource: { kind: "workspace", id: args.workspaceId, name: row.name },
        summary: "Workspace mount token revoked",
        detailsJson: auditDetailsJson({ tokenId: row._id }),
      });
    }

    return view({ ...row, revokedAt: row.revokedAt ?? args.now }, args.now);
  },
});

/** Lists every live token as revoked at `now`. Only for a delete, whose disks refuse them all. */
export async function markMountTokensRevoked(
  ctx: MutationCtx,
  workspace: Pick<Doc<"workspaceMountTokens">, "accountId" | "workspaceId">,
  now: number,
): Promise<void> {
  for (const row of await unexpiredRows(ctx, workspace, undefined, now))
    await ctx.db.patch(row._id, { revokedAt: now });
}

/**
 * The latest issue time a restore must end tokens up to, for all the delete at `deletedAt` listed
 * as revoked: core stamps them, and its clock may be ahead of Convex's.
 */
export async function endedTokensUpTo(
  ctx: Pick<QueryCtx, "db">,
  workspace: Pick<Doc<"workspaceMountTokens">, "accountId" | "workspaceId">,
  deletedAt: number,
): Promise<number> {
  const rows = await unexpiredRows(ctx, workspace, deletedAt, deletedAt);

  return Math.max(deletedAt, ...rows.map((row) => row.createdAt));
}

async function ownToken(
  ctx: Pick<QueryCtx, "db">,
  args: { accountId: string; workspaceId: string; tokenId: string },
): Promise<Doc<"workspaceMountTokens"> | null> {
  const tokenId = ctx.db.normalizeId("workspaceMountTokens", args.tokenId);
  const row = tokenId ? await ctx.db.get(tokenId) : null;

  return row?.accountId === args.accountId &&
    row.workspaceId === args.workspaceId
    ? row
    : null;
}

function statusOf(
  row: Doc<"workspaceMountTokens">,
  now: number,
): MountTokenView["status"] {
  if (row.revokedAt !== undefined) return "revoked";

  return row.expiresAt <= now ? "expired" : "active";
}

// At most MAX_LIVE_TOKENS: only live ones are ever marked revoked at one same time.
async function unexpiredRows(
  ctx: Pick<QueryCtx, "db">,
  workspace: Pick<Doc<"workspaceMountTokens">, "accountId" | "workspaceId">,
  revokedAt: number | undefined,
  now: number,
): Promise<Doc<"workspaceMountTokens">[]> {
  return await ctx.db
    .query("workspaceMountTokens")
    .withIndex(
      "by_accountId_and_workspaceId_and_revokedAt_and_expiresAt",
      (q) =>
        q
          .eq("accountId", workspace.accountId)
          .eq("workspaceId", workspace.workspaceId)
          .eq("revokedAt", revokedAt)
          .gt("expiresAt", now),
    )
    .collect();
}

function view(row: Doc<"workspaceMountTokens">, now: number): MountTokenView {
  return {
    tokenId: row._id,
    name: row.name,
    readOnly: row.readOnly,
    status: statusOf(row, now),
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    ...(row.revokedAt !== undefined ? { revokedAt: row.revokedAt } : {}),
  };
}
