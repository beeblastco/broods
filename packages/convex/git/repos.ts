import { paginationOptsValidator } from "convex/server";
import { v, type Infer } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { appendAuditEvent, auditDetailsJson } from "../model/auditEvents";
import { ClientError } from "../model/clientError";

// Live tokens per repo; a revoked or expired one no longer counts.
const MAX_LIVE_TOKENS = 100;
const LIST_LIMIT = 500;

const repoView = v.object({
  repoId: v.id("gitRepos"),
  name: v.string(),
  defaultBranch: v.string(),
  diskId: v.string(),
  createdAt: v.number(),
  forkOf: v.optional(v.id("gitRepos")),
});

const tokenView = v.object({
  tokenId: v.id("gitRepoTokens"),
  name: v.string(),
  write: v.boolean(),
  status: v.union(
    v.literal("active"),
    v.literal("expired"),
    v.literal("revoked"),
  ),
  expiresAt: v.number(),
  createdAt: v.number(),
  revokedAt: v.optional(v.number()),
});

export const gitActor = v.object({
  kind: v.union(v.literal("apiAccountSecret"), v.literal("role")),
  id: v.optional(v.string()),
});

export type RepoView = Infer<typeof repoView>;
export type RepoTokenView = Infer<typeof tokenView>;

export const create = internalMutation({
  args: {
    accountId: v.id("accounts"),
    name: v.string(),
    defaultBranch: v.string(),
    diskId: v.string(),
    forkOf: v.optional(v.id("gitRepos")),
    now: v.number(),
    actor: gitActor,
  },
  returns: repoView,
  handler: async (ctx, args): Promise<RepoView> => {
    const { actor, now, ...fields } = args;
    if (await repoByName(ctx, args.accountId, args.name))
      throw new ClientError(
        `A repo named ${args.name} already exists`,
        "conflict",
      );
    const repoId = await ctx.db.insert("gitRepos", {
      ...fields,
      createdAt: now,
    });
    await appendAuditEvent(ctx.db, {
      accountId: args.accountId,
      actor: actor,
      action: args.forkOf ? "repo-forked" : "repo-created",
      resource: { kind: "repo", id: repoId, name: args.name },
      summary: args.forkOf ? "Repo forked" : "Repo created",
      detailsJson: auditDetailsJson({ forkOf: args.forkOf }),
    });
    const row = await ctx.db.get(repoId);
    if (!row) throw new Error("repo row was not written");

    return view(row);
  },
});

/** A repo by id or name; null when the account has none such. */
export const get = internalQuery({
  args: { accountId: v.id("accounts"), repo: v.string() },
  returns: v.union(repoView, v.null()),
  handler: async (ctx, args): Promise<RepoView | null> => {
    const row = await findRepo(ctx, args.accountId, args.repo);

    return row ? view(row) : null;
  },
});

export const list = internalQuery({
  args: { accountId: v.id("accounts") },
  returns: v.array(repoView),
  handler: async (ctx, args): Promise<RepoView[]> => {
    const rows = await ctx.db
      .query("gitRepos")
      .withIndex("by_accountId_and_name", (q) =>
        q.eq("accountId", args.accountId),
      )
      .take(LIST_LIMIT);

    return rows.map(view);
  },
});

// Every repo's disk id, a page at a time, for the orphan disk sweep.
export const listDiskIdsPage = internalQuery({
  args: { paginationOpts: paginationOptsValidator },
  returns: v.object({
    page: v.array(v.string()),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{ page: string[]; isDone: boolean; continueCursor: string }> => {
    const result = await ctx.db.query("gitRepos").paginate(args.paginationOpts);

    return {
      page: result.page.map((row): string => row.diskId),
      isDone: result.isDone,
      continueCursor: result.continueCursor,
    };
  },
});

export const forks = internalQuery({
  args: { repoId: v.id("gitRepos") },
  returns: v.array(repoView),
  handler: async (ctx, args): Promise<RepoView[]> => {
    const rows = await ctx.db
      .query("gitRepos")
      .withIndex("by_forkOf", (q) => q.eq("forkOf", args.repoId))
      .take(LIST_LIMIT);

    return rows.map(view);
  },
});

// Its tokens and undelivered push events go with it; its disk is core's to delete.
export const remove = internalMutation({
  args: {
    accountId: v.id("accounts"),
    repoId: v.id("gitRepos"),
    actor: gitActor,
  },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    const row = await ctx.db.get(args.repoId);
    if (!row || row.accountId !== args.accountId) return false;
    const fork = await ctx.db
      .query("gitRepos")
      .withIndex("by_forkOf", (q) => q.eq("forkOf", args.repoId))
      .first();
    if (fork)
      throw new ClientError(
        `Repo ${row.name} has forks; delete them first or pass cascade`,
        "conflict",
      );
    for (const token of await ctx.db
      .query("gitRepoTokens")
      .withIndex("by_repoId", (q) => q.eq("repoId", args.repoId))
      .take(LIST_LIMIT))
      await ctx.db.delete(token._id);
    for (const event of await ctx.db
      .query("gitPushEvents")
      .withIndex("by_repoId", (q) => q.eq("repoId", args.repoId))
      .take(LIST_LIMIT))
      await ctx.db.delete(event._id);
    await ctx.db.delete(args.repoId);
    await appendAuditEvent(ctx.db, {
      accountId: args.accountId,
      actor: args.actor,
      action: "repo-deleted",
      resource: { kind: "repo", id: args.repoId, name: row.name },
      summary: "Repo deleted",
    });

    return true;
  },
});

// Core mints the token itself, so only its session and terms land here.
export const createToken = internalMutation({
  args: {
    accountId: v.id("accounts"),
    repoId: v.id("gitRepos"),
    name: v.string(),
    sub: v.string(),
    write: v.boolean(),
    expiresAt: v.number(),
    now: v.number(),
    actor: gitActor,
  },
  returns: tokenView,
  handler: async (ctx, args): Promise<RepoTokenView> => {
    const { actor, now, ...fields } = args;
    const rows = await tokenRows(ctx, args.repoId);
    if (
      rows.filter((row) => statusOf(row, now) === "active").length >=
      MAX_LIVE_TOKENS
    )
      throw new ClientError(
        `At most ${MAX_LIVE_TOKENS} live tokens per repo; revoke one first`,
        "conflict",
      );
    const tokenId = await ctx.db.insert("gitRepoTokens", {
      ...fields,
      createdAt: now,
    });
    await appendAuditEvent(ctx.db, {
      accountId: args.accountId,
      actor: actor,
      action: "repo-token-created",
      resource: { kind: "repo", id: args.repoId, name: args.name },
      summary: "Repo token created",
      detailsJson: auditDetailsJson({
        tokenId: tokenId,
        write: args.write,
        expiresAt: args.expiresAt,
      }),
    });
    const row = await ctx.db.get(tokenId);
    if (!row) throw new Error("repo token row was not written");

    return tokenViewOf(row, now);
  },
});

export const listTokens = internalQuery({
  args: { repoId: v.id("gitRepos"), now: v.number() },
  returns: v.array(tokenView),
  handler: async (ctx, args): Promise<RepoTokenView[]> => {
    return (await tokenRows(ctx, args.repoId)).map((row) =>
      tokenViewOf(row, args.now),
    );
  },
});

export const revokeToken = internalMutation({
  args: {
    accountId: v.id("accounts"),
    repoId: v.id("gitRepos"),
    tokenId: v.string(),
    now: v.number(),
    actor: gitActor,
  },
  returns: v.union(tokenView, v.null()),
  handler: async (ctx, args): Promise<RepoTokenView | null> => {
    const tokenId = ctx.db.normalizeId("gitRepoTokens", args.tokenId);
    const row = tokenId ? await ctx.db.get(tokenId) : null;
    if (!row || row.repoId !== args.repoId) return null;
    if (row.revokedAt === undefined) {
      await ctx.db.patch(row._id, { revokedAt: args.now });
      await appendAuditEvent(ctx.db, {
        accountId: args.accountId,
        actor: args.actor,
        action: "repo-token-revoked",
        resource: { kind: "repo", id: args.repoId, name: row.name },
        summary: "Repo token revoked",
        detailsJson: auditDetailsJson({ tokenId: row._id }),
      });
    }

    return tokenViewOf(
      { ...row, revokedAt: row.revokedAt ?? args.now },
      args.now,
    );
  },
});

/** Whether the token's session still opens its repo: not revoked, not expired, repo still there. */
export const tokenSession = internalQuery({
  args: { sub: v.string(), now: v.number() },
  returns: v.union(
    v.null(),
    v.object({ repoId: v.id("gitRepos"), write: v.boolean() }),
  ),
  handler: async (
    ctx,
    args,
  ): Promise<{ repoId: Id<"gitRepos">; write: boolean } | null> => {
    const row = await ctx.db
      .query("gitRepoTokens")
      .withIndex("by_sub", (q) => q.eq("sub", args.sub))
      .unique();
    if (!row || statusOf(row, args.now) !== "active") return null;

    return { repoId: row.repoId, write: row.write };
  },
});

async function findRepo(
  ctx: Pick<QueryCtx, "db">,
  accountId: Id<"accounts">,
  repo: string,
): Promise<Doc<"gitRepos"> | null> {
  const id = ctx.db.normalizeId("gitRepos", repo);
  const byId = id ? await ctx.db.get(id) : null;
  if (byId && byId.accountId === accountId) return byId;

  return await repoByName(ctx, accountId, repo);
}

async function repoByName(
  ctx: Pick<QueryCtx | MutationCtx, "db">,
  accountId: Id<"accounts">,
  name: string,
): Promise<Doc<"gitRepos"> | null> {
  return await ctx.db
    .query("gitRepos")
    .withIndex("by_accountId_and_name", (q) =>
      q.eq("accountId", accountId).eq("name", name),
    )
    .unique();
}

function statusOf(
  row: Doc<"gitRepoTokens">,
  now: number,
): RepoTokenView["status"] {
  if (row.revokedAt !== undefined) return "revoked";

  return row.expiresAt <= now ? "expired" : "active";
}

async function tokenRows(
  ctx: Pick<QueryCtx, "db">,
  repoId: Id<"gitRepos">,
): Promise<Doc<"gitRepoTokens">[]> {
  return await ctx.db
    .query("gitRepoTokens")
    .withIndex("by_repoId", (q) => q.eq("repoId", repoId))
    .order("desc")
    .take(LIST_LIMIT);
}

function tokenViewOf(row: Doc<"gitRepoTokens">, now: number): RepoTokenView {
  return {
    tokenId: row._id,
    name: row.name,
    write: row.write,
    status: statusOf(row, now),
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    ...(row.revokedAt !== undefined ? { revokedAt: row.revokedAt } : {}),
  };
}

function view(row: Doc<"gitRepos">): RepoView {
  return {
    repoId: row._id,
    name: row.name,
    defaultBranch: row.defaultBranch,
    diskId: row.diskId,
    createdAt: row.createdAt,
    ...(row.forkOf ? { forkOf: row.forkOf } : {}),
  };
}
