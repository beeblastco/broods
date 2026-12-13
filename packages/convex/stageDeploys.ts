import { v, type Infer } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalMutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { authKit } from "./auth";
import { accountIdForProject } from "./model/auditEvents";
import { canvasEdgeValidator, canvasNodeValidator } from "./model/canvasShapes";
import {
  handChangesForStage,
  handChangesValidator,
  type HandChanges,
} from "./model/handChanges";
import { getOwnedStage } from "./model/ownership/stage";
import {
  STAGE_DEPLOY_ERROR_CHARS,
  STAGE_DEPLOY_LIMIT,
  STAGE_DEPLOY_ORIGINS,
} from "./model/stageDeploy";
import { stageDeployChangeValidator } from "./model/stageDeployShapes";

const originValidator = v.union(
  ...STAGE_DEPLOY_ORIGINS.map((origin) => v.literal(origin)),
);

export const stageDeployValidator = v.object({
  id: v.id("stageDeploys"),
  number: v.number(),
  status: v.union(
    v.literal("live"),
    v.literal("replaced"),
    v.literal("failed"),
  ),
  origin: originValidator,
  by: v.string(),
  title: v.optional(v.string()),
  commitSha: v.optional(v.string()),
  branch: v.optional(v.string()),
  dirty: v.optional(v.boolean()),
  error: v.optional(v.string()),
  changes: v.array(stageDeployChangeValidator),
  createdAt: v.number(),
});

const canvasValidator = v.object({
  nodes: v.array(canvasNodeValidator),
  edges: v.array(canvasEdgeValidator),
});

export type StageDeploy = Infer<typeof stageDeployValidator>;

/** The canvas as one deploy left it; null for a failed deploy, which changed nothing. */
export const canvas = query({
  args: { deployId: v.id("stageDeploys") },
  returns: v.union(canvasValidator, v.null()),
  handler: async (
    ctx,
    { deployId },
  ): Promise<Infer<typeof canvasValidator> | null> => {
    const user = await authKit.getAuthUser(ctx);
    if (!user) throw new Error("User not found or not authenticated");
    const deploy = await ctx.db.get(deployId);
    if (!deploy || !(await getOwnedStage(ctx, user.id, deploy.stageId)))
      return null;
    const row = await ctx.db
      .query("stageDeployCanvases")
      .withIndex("by_deployId", (q) => q.eq("deployId", deployId))
      .unique();

    return row ? { nodes: row.nodes, edges: row.edges } : null;
  },
});

/** What people changed in the stage since its last sync; null when it never synced. */
export const handChanges = query({
  args: { stageId: v.id("stages") },
  returns: v.union(handChangesValidator, v.null()),
  handler: async (ctx, { stageId }): Promise<HandChanges | null> => {
    const user = await authKit.getAuthUser(ctx);
    if (!user) throw new Error("User not found or not authenticated");
    const stage = await getOwnedStage(ctx, user.id, stageId);
    const accountId = stage
      ? await accountIdForProject(ctx, stage.projectId)
      : null;

    return stage && accountId
      ? await handChangesForStage(ctx, {
          accountId: accountId,
          projectId: stage.projectId,
          stageId: stageId,
        })
      : null;
  },
});

/** A stage's deploys, newest first. */
export const list = query({
  args: { stageId: v.id("stages") },
  returns: v.array(stageDeployValidator),
  handler: async (ctx, { stageId }): Promise<StageDeploy[]> => {
    const user = await authKit.getAuthUser(ctx);
    if (!user) throw new Error("User not found or not authenticated");
    if (!(await getOwnedStage(ctx, user.id, stageId))) return [];

    return await listStageDeploys(ctx, stageId);
  },
});

/** Records one deploy, with the canvas it left when it worked, and drops the oldest. */
export const record = internalMutation({
  args: {
    stageId: v.id("stages"),
    origin: originValidator,
    authId: v.optional(v.string()),
    deployKeyId: v.optional(v.id("deployKeys")),
    title: v.optional(v.string()),
    commitSha: v.optional(v.string()),
    branch: v.optional(v.string()),
    dirty: v.optional(v.boolean()),
    error: v.optional(v.string()),
    changes: v.array(stageDeployChangeValidator),
    manifestHash: v.optional(v.string()),
  },
  returns: v.number(),
  handler: async (ctx, args): Promise<number> => {
    const { stageId, authId, deployKeyId, error, ...rest } = args;
    const stage = await ctx.db.get(stageId);
    if (!stage) throw new Error("Stage not found");
    const newest = await ctx.db
      .query("stageDeploys")
      .withIndex("by_stageId_and_number", (q) => q.eq("stageId", stageId))
      .order("desc")
      .first();
    const number = (newest?.number ?? 0) + 1;
    const deployId = await ctx.db.insert("stageDeploys", {
      ...rest,
      stageId: stageId,
      number: number,
      status: error === undefined ? "ok" : "failed",
      by: await deployedBy(ctx, authId, deployKeyId),
      ...(error === undefined
        ? {}
        : { error: error.slice(0, STAGE_DEPLOY_ERROR_CHARS) }),
      createdAt: Date.now(),
    });
    const layout =
      error === undefined
        ? await ctx.db
            .query("canvasLayouts")
            .withIndex("by_projectId_and_stageId", (q) =>
              q.eq("projectId", stage.projectId).eq("stageId", stageId),
            )
            .unique()
        : null;
    if (layout)
      await ctx.db.insert("stageDeployCanvases", {
        deployId: deployId,
        nodes: layout.nodes,
        edges: layout.edges,
      });
    await pruneDeploys(ctx, stageId, number - STAGE_DEPLOY_LIMIT);

    return number;
  },
});

/** Every recorded deploy of a stage and its canvases go with the stage. */
export async function deleteStageDeploys(
  ctx: MutationCtx,
  stageId: Id<"stages">,
): Promise<void> {
  await pruneDeploys(ctx, stageId, Number.POSITIVE_INFINITY);
}

/** Newest first; the newest deploy that worked is the live one. */
export async function listStageDeploys(
  ctx: QueryCtx,
  stageId: Id<"stages">,
): Promise<StageDeploy[]> {
  const rows = await ctx.db
    .query("stageDeploys")
    .withIndex("by_stageId_and_number", (q) => q.eq("stageId", stageId))
    .order("desc")
    .take(STAGE_DEPLOY_LIMIT);
  const live = rows.find((row) => row.status === "ok")?._id;

  return rows.map((row): StageDeploy => ({
    id: row._id,
    number: row.number,
    status:
      row.status === "failed"
        ? "failed"
        : row._id === live
          ? "live"
          : "replaced",
    origin: row.origin,
    by: row.by,
    ...(row.title ? { title: row.title } : {}),
    ...(row.commitSha ? { commitSha: row.commitSha } : {}),
    ...(row.branch ? { branch: row.branch } : {}),
    ...(row.dirty ? { dirty: row.dirty } : {}),
    ...(row.error ? { error: row.error } : {}),
    changes: row.changes,
    createdAt: row.createdAt,
  }));
}

async function deployedBy(
  ctx: QueryCtx,
  authId: string | undefined,
  deployKeyId: Id<"deployKeys"> | undefined,
): Promise<string> {
  const key = deployKeyId ? await ctx.db.get(deployKeyId) : null;
  if (key) return key.name;
  const user = authId
    ? await ctx.db
        .query("users")
        .withIndex("by_authId", (q) => q.eq("authId", authId))
        .unique()
    : null;

  return user?.name || user?.email || "account key";
}

async function pruneDeploys(
  ctx: MutationCtx,
  stageId: Id<"stages">,
  belowOrAt: number,
): Promise<void> {
  const stale: Doc<"stageDeploys">[] = await ctx.db
    .query("stageDeploys")
    .withIndex("by_stageId_and_number", (q) =>
      q.eq("stageId", stageId).lte("number", belowOrAt),
    )
    .take(100);
  for (const row of stale) {
    const canvases = await ctx.db
      .query("stageDeployCanvases")
      .withIndex("by_deployId", (q) => q.eq("deployId", row._id))
      .collect();
    for (const entry of canvases) await ctx.db.delete(entry._id);
    await ctx.db.delete(row._id);
  }
}
