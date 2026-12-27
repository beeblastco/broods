// Moves account-wide hooks, from before hooks had a stage, onto the stages that use them.

import { v, type Infer } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { accountCipher } from "../model/accountKeys";
import { accountIdForProject } from "../model/auditEvents";
import { ENVELOPE_COLUMNS } from "../model/envelope";
import { hookRefIds, remapHookRefs } from "../model/hookRefs";
import { stableJson } from "../model/objects";
import { paginationCursorFields } from "../schema";

const AGENT_PAGE = 50;
const HOOK_PAGE = 500;
const MAX_HOOK_NAME = 64;
const STAGE_PAGE = 100;

const AGENT_BLOBS = ENVELOPE_COLUMNS.filter(
  (column) => column.table === "agents",
);

const stageResult = v.object({
  copies: v.number(),
  hookIds: v.array(v.id("accountHooks")),
});

const runResult = v.object({
  applied: v.boolean(),
  /** Active account-wide hooks. */
  hooks: v.number(),
  /** Stages that use one of them. */
  stages: v.number(),
  /** Stage rows made, or to make. */
  copies: v.number(),
  /** Account-wide hooks nothing uses. */
  unused: v.number(),
  /** Agents that use one and belong to no stage, so no copy reaches them. */
  agentsWithoutStage: v.number(),
});

type StageResult = Infer<typeof stageResult>;

interface PlannedCopy {
  source: Doc<"accountHooks">;
  name: string;
  /** The stage's own identical hook, used instead of a copy. */
  reuse?: Id<"accountHooks">;
}

interface StagePlan {
  configs: Doc<"agentConfigs">[];
  copies: PlannedCopy[];
  records: Doc<"cliExternalResources">[];
}

/**
 * Counts by default and writes only with `{ apply: true }`:
 * `bunx convex run account/hookCopies:run '{}'`. Safe to run again after it stopped part way:
 * each stage moves in one transaction, and a stage already done has nothing left to copy.
 */
export const run = internalAction({
  args: { apply: v.optional(v.boolean()) },
  returns: runResult,
  handler: async (ctx, args): Promise<Infer<typeof runResult>> => {
    const applied = args.apply === true;
    const used = new Set<string>();
    let stages = 0;
    let copies = 0;
    let agentsWithoutStage = 0;

    let cursor: string | null = null;
    for (let isDone = false; !isDone;) {
      const page: {
        page: Id<"stages">[];
        isDone: boolean;
        continueCursor: string;
      } = await ctx.runQuery(internal.account.hookCopies.stagePage, {
        paginationOpts: { numItems: STAGE_PAGE, cursor: cursor },
      });
      for (const stageId of page.page) {
        const args = { stageId: stageId };
        const result: StageResult = applied
          ? await ctx.runMutation(internal.account.hookCopies.copyStage, args)
          : await ctx.runQuery(internal.account.hookCopies.countStage, args);
        if (result.hookIds.length > 0) stages += 1;
        copies += result.copies;
        for (const hookId of result.hookIds) used.add(hookId);
      }
      ({ isDone, continueCursor: cursor } = page);
    }

    cursor = null;
    for (let isDone = false; !isDone;) {
      const page: {
        page: Id<"accountHooks">[][];
        isDone: boolean;
        continueCursor: string;
      } = await ctx.runQuery(internal.account.hookCopies.strayAgentPage, {
        paginationOpts: { numItems: AGENT_PAGE, cursor: cursor },
      });
      agentsWithoutStage += page.page.length;
      for (const hookId of page.page.flat()) used.add(hookId);
      ({ isDone, continueCursor: cursor } = page);
    }

    let hooks = 0;
    let unused = 0;
    cursor = null;
    for (let isDone = false; !isDone;) {
      const page: {
        page: Id<"accountHooks">[];
        isDone: boolean;
        continueCursor: string;
      } = await ctx.runQuery(internal.account.hookCopies.accountWidePage, {
        paginationOpts: { numItems: HOOK_PAGE, cursor: cursor },
      });
      hooks += page.page.length;
      unused += page.page.filter((hookId) => !used.has(hookId)).length;
      ({ isDone, continueCursor: cursor } = page);
    }

    return {
      applied: applied,
      hooks: hooks,
      stages: stages,
      copies: copies,
      unused: unused,
      agentsWithoutStage: agentsWithoutStage,
    };
  },
});

export const accountWidePage = internalQuery({
  args: { paginationOpts: paginationOptsValidator },
  returns: v.object({
    page: v.array(v.id("accountHooks")),
    ...paginationCursorFields,
  }),
  handler: async (ctx, args) => {
    const result = await ctx.db
      .query("accountHooks")
      .withIndex("by_stageId_and_status_and_name", (q) =>
        q.eq("stageId", undefined).eq("status", "active"),
      )
      .paginate(args.paginationOpts);

    return { ...result, page: result.page.map((hook) => hook._id) };
  },
});

export const copyStage = internalMutation({
  args: { stageId: v.id("stages") },
  returns: stageResult,
  handler: async (ctx, args): Promise<StageResult> => {
    const stage = await ctx.db.get(args.stageId);

    return stage
      ? await copyAccountHooksToStage(ctx, stage)
      : { copies: 0, hookIds: [] };
  },
});

export const countStage = internalQuery({
  args: { stageId: v.id("stages") },
  returns: stageResult,
  handler: async (ctx, args): Promise<StageResult> => {
    const stage = await ctx.db.get(args.stageId);

    return planResult(stage ? (await planStage(ctx, stage)).copies : []);
  },
});

export const stagePage = internalQuery({
  args: { paginationOpts: paginationOptsValidator },
  returns: v.object({
    page: v.array(v.id("stages")),
    ...paginationCursorFields,
  }),
  handler: async (ctx, args) => {
    const result = await ctx.db.query("stages").paginate(args.paginationOpts);

    return { ...result, page: result.page.map((stage) => stage._id) };
  },
});

export const strayAgentPage = internalQuery({
  args: { paginationOpts: paginationOptsValidator },
  returns: v.object({
    page: v.array(v.array(v.id("accountHooks"))),
    ...paginationCursorFields,
  }),
  handler: async (ctx, args) => {
    const result = await ctx.db.query("agents").paginate(args.paginationOpts);
    const page: Id<"accountHooks">[][] = [];
    for (const agent of result.page) {
      const config = await ctx.db
        .query("agentConfigs")
        .withIndex("by_agentId", (q) => q.eq("agentId", agent._id))
        .first();
      if (config) continue;
      const hooks = await accountWideHooks(
        ctx,
        agent.accountId,
        await agentHookIds(ctx, agent),
      );
      if (hooks.length > 0) page.push(hooks.map((hook) => hook._id));
    }

    return { ...result, page: page };
  },
});

/** Gives a stage its own row of every account-wide hook it uses, and points its agents at them. */
export async function copyAccountHooksToStage(
  ctx: MutationCtx,
  stage: Pick<Doc<"stages">, "_id" | "projectId">,
): Promise<StageResult> {
  const { configs, copies, records } = await planStage(ctx, stage);
  if (copies.length === 0) return planResult(copies);
  const now = Date.now();
  const ids: Record<string, Id<"accountHooks">> = {};
  for (const { name, reuse, source } of copies) {
    ids[source._id] =
      reuse ??
      (await ctx.db.insert("accountHooks", {
        accountId: source.accountId,
        projectId: stage.projectId,
        stageId: stage._id,
        name: name,
        description: source.description,
        events: source.events,
        bundleStorageKey: source.bundleStorageKey,
        sha256: source.sha256,
        status: "active",
        createdAt: now,
        updatedAt: now,
      }));
  }
  const listed = (config: { hooks?: unknown }): boolean =>
    hookRefIds(config).some((hookId) => ids[hookId] !== undefined);

  for (const record of records) {
    const hookId = ids[record.externalId];
    if (hookId) await ctx.db.patch(record._id, { externalId: hookId });
  }
  for (const config of configs) {
    if (config.extraConfig && listed(config.extraConfig)) {
      await ctx.db.patch(config._id, {
        extraConfig: remapHookRefs(config.extraConfig, ids),
        updatedAt: now,
      });
    }
    const agent = await agentOf(ctx, config);
    if (!agent) continue;
    // Resealed in place: an API agent's config row holds its secrets masked.
    const cipher = await accountCipher(ctx, agent.accountId);
    for (const { column, value } of await openAgentBlobs(ctx, agent)) {
      if (!listed(value)) continue;
      const sealed = await cipher.encrypt(
        column.scope,
        remapHookRefs(value, ids),
      );
      await ctx.db.patch(agent._id, {
        [column.ciphertext]: sealed.ciphertext,
        [column.iv]: sealed.iv,
        [column.tag]: sealed.tag,
        updatedAt: now,
      });
    }
  }

  return planResult(copies);
}

/** The active account-wide hooks of this account among `hookIds`, each once. */
async function accountWideHooks(
  ctx: QueryCtx | MutationCtx,
  accountId: Id<"accounts">,
  hookIds: string[],
): Promise<Doc<"accountHooks">[]> {
  const hooks: Doc<"accountHooks">[] = [];
  for (const hookId of new Set(hookIds)) {
    const normalized = ctx.db.normalizeId("accountHooks", hookId);
    const hook = normalized ? await ctx.db.get(normalized) : null;
    if (
      hook?.accountId === accountId &&
      hook.status === "active" &&
      !hook.stageId
    )
      hooks.push(hook);
  }

  return hooks;
}

async function agentHookIds(
  ctx: QueryCtx | MutationCtx,
  agent: Doc<"agents">,
): Promise<string[]> {
  return (await openAgentBlobs(ctx, agent)).flatMap(({ value }) =>
    hookRefIds(value),
  );
}

async function agentOf(
  ctx: QueryCtx | MutationCtx,
  config: Doc<"agentConfigs">,
): Promise<Doc<"agents"> | null> {
  const agentId = config.agentId
    ? ctx.db.normalizeId("agents", config.agentId)
    : null;

  return agentId ? await ctx.db.get(agentId) : null;
}

function freeName(taken: ReadonlySet<string>, name: string): string {
  let free = name;
  for (let count = 2; taken.has(free); count += 1) {
    const suffix = `-${count}`;
    free = `${name.slice(0, MAX_HOOK_NAME - suffix.length)}${suffix}`;
  }

  return free;
}

async function openAgentBlobs(
  ctx: QueryCtx | MutationCtx,
  agent: Doc<"agents">,
): Promise<
  Array<{
    column: (typeof AGENT_BLOBS)[number];
    value: Record<string, unknown>;
  }>
> {
  const opened = [];
  for (const column of AGENT_BLOBS) {
    const ciphertext = agent[column.ciphertext];
    const iv = agent[column.iv];
    const tag = agent[column.tag];
    if (!ciphertext || !iv || !tag) continue;
    const cipher = await accountCipher(ctx, agent.accountId);
    const value = await cipher.decrypt(column.scope, {
      ciphertext: ciphertext,
      iv: iv,
      tag: tag,
    });
    if (value) opened.push({ column: column, value: value });
  }

  return opened;
}

function planResult(copies: PlannedCopy[]): StageResult {
  return {
    copies: copies.filter((copy) => copy.reuse === undefined).length,
    hookIds: copies.map((copy) => copy.source._id),
  };
}

async function planStage(
  ctx: QueryCtx | MutationCtx,
  stage: Pick<Doc<"stages">, "_id" | "projectId">,
): Promise<StagePlan> {
  const accountId = await accountIdForProject(ctx, stage.projectId);
  if (!accountId) return { configs: [], copies: [], records: [] };
  const records = (
    await ctx.db
      .query("cliExternalResources")
      .withIndex("by_projectId_and_stageId", (q) =>
        q.eq("projectId", stage.projectId).eq("stageId", stage._id),
      )
      .collect()
  ).filter((record) => record.kind === "hook");
  const configs = await ctx.db
    .query("agentConfigs")
    .withIndex("by_projectId_and_stageId", (q) =>
      q.eq("projectId", stage.projectId).eq("stageId", stage._id),
    )
    .collect();
  // Deployed hooks first, so they keep the name the next deploy looks for.
  const hookIds = records.map((record): string => record.externalId);
  for (const config of configs) {
    const agent = await agentOf(ctx, config);
    hookIds.push(
      ...hookRefIds(config.extraConfig ?? {}),
      ...(agent ? await agentHookIds(ctx, agent) : []),
    );
  }
  const own = new Map(
    (
      await ctx.db
        .query("accountHooks")
        .withIndex("by_stageId_and_status_and_name", (q) =>
          q.eq("stageId", stage._id).eq("status", "active"),
        )
        .collect()
    ).map((hook) => [hook.name, hook]),
  );
  const taken = new Set(own.keys());
  const copies: PlannedCopy[] = [];
  for (const source of await accountWideHooks(ctx, accountId, hookIds)) {
    const namesake = own.get(source.name);
    if (namesake && sameHook(namesake, source)) {
      copies.push({ source: source, name: source.name, reuse: namesake._id });
      continue;
    }
    const name = freeName(taken, source.name);
    taken.add(name);
    copies.push({ source: source, name: name });
  }

  return { configs: configs, copies: copies, records: records };
}

function sameHook(
  left: Doc<"accountHooks">,
  right: Doc<"accountHooks">,
): boolean {
  return (
    left.sha256 === right.sha256 &&
    left.description === right.description &&
    stableJson(left.events) === stableJson(right.events)
  );
}
