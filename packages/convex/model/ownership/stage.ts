import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { ClientError } from "../clientError";
import { defaultStage } from "../defaultStage";
import type { OrgRole } from "./org";
import { getProjectForRole, getProjectForWrite } from "./project";

const PRODUCTION_ADMIN_REQUIRED =
  "Only an org owner or admin can change Production. Ask one, or use another stage.";

export async function getOwnedStage(
  ctx: QueryCtx | MutationCtx,
  authId: string,
  stageId: Id<"stages">,
  requiredRole?: OrgRole,
): Promise<Doc<"stages"> | null> {
  const stage = await ctx.db.get(stageId);
  if (!stage) return null;

  const project = await getProjectForRole(
    ctx,
    authId,
    stage.projectId,
    requiredRole,
  );
  if (!project) return null;

  return stage;
}

// Production takes an owner or admin whatever `requiredRole` says; a member who can see it is told.
export async function getStageForWrite(
  ctx: QueryCtx | MutationCtx,
  authId: string,
  stageId: Id<"stages">,
  requiredRole?: OrgRole,
): Promise<Doc<"stages"> | null> {
  const stage = await ctx.db.get(stageId);
  if (!stage) return null;

  const { kind, projectId } = stage;
  if (!(await getProjectForWrite(ctx, authId, projectId, requiredRole))) {
    return null;
  }
  if (
    kind === "production" &&
    !(await getProjectForRole(ctx, authId, projectId, "admin"))
  ) {
    throw new ClientError(PRODUCTION_ADMIN_REQUIRED, "forbidden");
  }

  return stage;
}

// Null on any miss: a subscriber holding a just-deleted project or stage must not throw.
export async function getProjectStage(
  ctx: QueryCtx | MutationCtx,
  authId: string,
  projectId: Id<"projects">,
  stageId: Id<"stages"> | undefined,
): Promise<Doc<"stages"> | null> {
  if (stageId) {
    const stage = await getOwnedStage(ctx, authId, stageId);

    return stage?.projectId === projectId ? stage : null;
  }
  if (!(await getProjectForRole(ctx, authId, projectId))) return null;
  const stages = await ctx.db
    .query("stages")
    .withIndex("by_projectId", (q) => q.eq("projectId", projectId))
    .collect();

  return defaultStage(stages) ?? null;
}
