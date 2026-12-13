// Workspace sources: one state row and one tick chain per source a workspace's config names.
// The sync itself runs in `sourceSync.ts`, on the Node runtime the workspace disk needs.

import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { loadValuesForAccount } from "../account/envVars";
import { ClientError } from "../model/clientError";
import { ACCOUNT_ENV_REF_PATTERN } from "../model/envRefs";
import { loadEnvironmentVariableValues } from "../model/environmentValues";
import {
  normalizeWorkspaceConfig,
  type WorkspaceConfig,
} from "../model/workspaceRules";
import { workspaceSourceStatesFields } from "../schema";

const MINUTE_MS = 60_000;

const sourceState = v.object({
  ...workspaceSourceStatesFields,
  _id: v.id("workspaceSourceStates"),
  _creationTime: v.number(),
});

/** After a workspace config write: syncs each source now and forgets the ones it dropped. */
export async function scheduleWorkspaceSources(
  ctx: MutationCtx,
  accountId: Id<"accounts">,
  workspaceId: Id<"workspaceConfigs">,
  config: WorkspaceConfig | undefined,
): Promise<void> {
  const names = new Set((config?.sources ?? []).map((source) => source.name));
  const states = await statesOf(ctx, workspaceId);
  for (const state of states)
    if (!names.has(state.name)) {
      if (state.tick) await cancelPending(ctx, state.tick);
      await ctx.db.delete(state._id);
    }
  for (const name of names) {
    const state = states.find((row) => row.name === name);
    if (state?.tick && !(await cancelPending(ctx, state.tick))) continue;
    const tick = await ctx.scheduler.runAfter(
      0,
      internal.workspace.sourceSync.sync,
      { workspaceId: workspaceId, name: name },
    );
    if (state) await ctx.db.patch(state._id, { tick: tick });
    else
      await ctx.db.insert("workspaceSourceStates", {
        accountId: accountId,
        workspaceId: workspaceId,
        name: name,
        tick: tick,
      });
  }
}

/** What a workspace read shows of its sources. */
export const statuses = internalQuery({
  args: { workspaceId: v.id("workspaceConfigs") },
  returns: v.array(sourceState),
  handler: async (ctx, args): Promise<Array<Doc<"workspaceSourceStates">>> => {
    return await statesOf(ctx, args.workspaceId);
  },
});

/** A source's state and its workspace's config; `config` is null once the workspace is gone. */
export const target = internalQuery({
  args: { workspaceId: v.id("workspaceConfigs"), name: v.string() },
  returns: v.union(
    v.null(),
    v.object({ config: v.union(v.null(), v.any()), state: sourceState }),
  ),
  handler: async (
    ctx,
    args,
  ): Promise<{
    config: unknown;
    state: Doc<"workspaceSourceStates">;
  } | null> => {
    const state = (await statesOf(ctx, args.workspaceId)).find(
      (row) => row.name === args.name,
    );
    if (!state) return null;
    const workspace = await ctx.db.get(args.workspaceId);

    return {
      config:
        workspace && workspace.deletedAt === undefined
          ? workspace.config
          : null,
      state: state,
    };
  },
});

/** A source token's `${NAME}` value: the stage's env for a stage workspace, else the account's. */
export const token = internalQuery({
  args: { workspaceId: v.id("workspaceConfigs"), reference: v.string() },
  returns: v.string(),
  handler: async (ctx, args): Promise<string> => {
    const workspace = await ctx.db.get(args.workspaceId);
    const name = ACCOUNT_ENV_REF_PATTERN.exec(args.reference)?.[1];
    if (!workspace || !name)
      throw new Error("Source token is not an env reference");
    const { projectId, stageId } = workspace;
    const values =
      projectId && stageId
        ? await loadEnvironmentVariableValues(ctx, projectId, stageId, [name])
        : await loadValuesForAccount(ctx, workspace.accountId, [name]);
    const value = values[name];
    if (!value) throw new ClientError(`Source token \${${name}} has no value`);

    return value;
  },
});

/** Records a sync and schedules the next, unless the source was dropped meanwhile. */
export const finish = internalMutation({
  args: {
    workspaceId: v.id("workspaceConfigs"),
    name: v.string(),
    etag: v.optional(v.string()),
    files: v.optional(v.number()),
    error: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const state = (await statesOf(ctx, args.workspaceId)).find(
      (row) => row.name === args.name,
    );
    const workspace = await ctx.db.get(args.workspaceId);
    const source = workspace
      ? normalizeWorkspaceConfig(workspace.config).sources?.find(
          (entry) => entry.name === args.name,
        )
      : undefined;
    if (!state || !source) return null;
    const tick = await ctx.scheduler.runAfter(
      source.everyMinutes * MINUTE_MS,
      internal.workspace.sourceSync.sync,
      { workspaceId: args.workspaceId, name: args.name },
    );
    await ctx.db.patch(state._id, {
      ...(args.error === undefined ? { syncedAt: Date.now() } : {}),
      error: args.error,
      tick: tick,
      ...(args.etag !== undefined ? { etag: args.etag } : {}),
      ...(args.files !== undefined ? { files: args.files } : {}),
    });

    return null;
  },
});

export const drop = internalMutation({
  args: { workspaceId: v.id("workspaceConfigs"), name: v.string() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    for (const state of await statesOf(ctx, args.workspaceId))
      if (state.name === args.name) await ctx.db.delete(state._id);

    return null;
  },
});

// True when the tick was still waiting and is cancelled now; false while it runs or is done.
async function cancelPending(
  ctx: MutationCtx,
  tick: Id<"_scheduled_functions">,
): Promise<boolean> {
  const scheduled = await ctx.db.system.get(tick);
  if (scheduled?.state.kind === "inProgress") return false;
  if (scheduled?.state.kind === "pending") await ctx.scheduler.cancel(tick);

  return true;
}

async function statesOf(
  ctx: { db: QueryCtx["db"] },
  workspaceId: Id<"workspaceConfigs">,
): Promise<Array<Doc<"workspaceSourceStates">>> {
  return await ctx.db
    .query("workspaceSourceStates")
    .withIndex("by_workspaceId_and_name", (q) =>
      q.eq("workspaceId", workspaceId),
    )
    .collect();
}
