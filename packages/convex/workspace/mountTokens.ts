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
    const rows = await tokenRows(ctx, args.accountId, args.workspaceId);
    if (
      rows.filter((row) => statusOf(row, now) === "active").length >=
      MAX_LIVE_TOKENS
    )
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
    const rows = await tokenRows(ctx, args.accountId, args.workspaceId);

    return rows.map((row) => view(row, args.now));
  },
});

/** The session Byeol must revoke before `revoke`; null when the token is not this workspace's. */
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

// Called once Byeol refuses the session: the list must not say so any earlier.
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

/** Sets `revokedAt` on the workspace's tokens that have `from` there: its delete ends them all. */
export async function markMountTokensRevoked(
  ctx: MutationCtx,
  workspace: Pick<Doc<"workspaceMountTokens">, "accountId" | "workspaceId">,
  revokedAt: number | undefined,
  from?: number,
): Promise<void> {
  const { accountId, workspaceId } = workspace;
  for (const row of await tokenRows(ctx, accountId, workspaceId))
    if (row.revokedAt === from)
      await ctx.db.patch(row._id, { revokedAt: revokedAt });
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

async function tokenRows(
  ctx: Pick<QueryCtx, "db">,
  accountId: Doc<"workspaceMountTokens">["accountId"],
  workspaceId: Doc<"workspaceMountTokens">["workspaceId"],
): Promise<Doc<"workspaceMountTokens">[]> {
  return await ctx.db
    .query("workspaceMountTokens")
    .withIndex("by_accountId_and_workspaceId", (q) =>
      q.eq("accountId", accountId).eq("workspaceId", workspaceId),
    )
    .order("desc")
    .take(LIST_LIMIT);
}

function statusOf(
  row: Doc<"workspaceMountTokens">,
  now: number,
): MountTokenView["status"] {
  if (row.revokedAt !== undefined) return "revoked";

  return row.expiresAt <= now ? "expired" : "active";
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
