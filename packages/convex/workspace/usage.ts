import { v } from "convex/values";
import { internalMutation, internalQuery } from "../_generated/server";

/** Daily snapshots are kept this long; older ones go as new ones land. */
export const SNAPSHOT_RETENTION_DAYS = 400;
const DAY_MS = 24 * 60 * 60 * 1000;
const PRUNE_BATCH = 200;

/** Called by the daily storage meter with the bytes each workspace's disks held. */
export const recordSnapshots = internalMutation({
  args: {
    accountId: v.id("accounts"),
    at: v.number(),
    workspaces: v.array(
      v.object({ workspaceId: v.id("workspaceConfigs"), bytes: v.number() }),
    ),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    for (const workspace of args.workspaces)
      await ctx.db.insert("workspaceStorageSnapshots", {
        accountId: args.accountId,
        workspaceId: workspace.workspaceId,
        at: args.at,
        bytes: workspace.bytes,
      });
    const stale = await ctx.db
      .query("workspaceStorageSnapshots")
      .withIndex("by_at", (q) =>
        q.lt("at", args.at - SNAPSHOT_RETENTION_DAYS * DAY_MS),
      )
      .take(PRUNE_BATCH);
    for (const row of stale) await ctx.db.delete(row._id);

    return null;
  },
});

/** Oldest first; null when the workspace is not this account's. */
export const forWorkspace = internalQuery({
  args: {
    accountId: v.id("accounts"),
    workspaceId: v.string(),
    since: v.number(),
  },
  returns: v.union(
    v.null(),
    v.array(v.object({ at: v.number(), bytes: v.number() })),
  ),
  handler: async (ctx, args) => {
    const workspaceId = ctx.db.normalizeId(
      "workspaceConfigs",
      args.workspaceId,
    );
    const workspace = workspaceId ? await ctx.db.get(workspaceId) : null;
    if (!workspaceId || workspace?.accountId !== args.accountId) return null;
    const rows = await ctx.db
      .query("workspaceStorageSnapshots")
      .withIndex("by_workspaceId_and_at", (q) =>
        q.eq("workspaceId", workspaceId).gte("at", args.since),
      )
      .take(SNAPSHOT_RETENTION_DAYS + 10);

    return rows.map((row) => ({ at: row.at, bytes: row.bytes }));
  },
});
