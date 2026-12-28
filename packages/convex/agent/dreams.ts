// Dreaming: each night core rereads an agent's recent chats and corrects its memory. This file
// starts the nights and keeps their history; the reading and writing is core's `harness/dream.ts`.

import { v, type Infer } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  query,
  type ActionCtx,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { authKit } from "../auth";
import { modelRates } from "../logs";
import {
  accountIdForProject,
  appendAuditEvent,
  auditDetailsJson,
  dashboardAuditActor,
  type AuditActor,
} from "../model/auditEvents";
import { ClientError } from "../model/clientError";
import { deleteDream, deleteDreamFiles } from "../model/dreamRecords";
import { estimateModelTokenCost } from "../model/modelPricing";
import {
  getProjectForRole,
  getProjectForWrite,
} from "../model/ownership/project";
import { serviceEnv, serviceHeaders } from "../model/serviceBridge";
import {
  auditEventsFields,
  dreamChangeValidator,
  dreamFilesFields,
  dreamsFields,
  dreamStatusValidator,
} from "../schema";

const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_DREAM_WINDOW_MS = 14 * DAY_MS;
const DREAM_RETENTION_MS = 30 * DAY_MS;
// What core gives a dream; one still running after an hour died with its pod.
const DREAM_TIMEOUT_MS = 30 * 60 * 1000;
const DEAD_DREAM_MS = 60 * 60 * 1000;
const DEAD_DREAM_ERROR = "The dream stopped before it finished.";
const MAX_CHATS = 100;
const USAGE_ROW_SCAN = 2_000;
const LIST_LIMIT = 30;
const PRUNE_BATCH = 20;
const SWEEP_BATCH = 200;
const SWEEP_SPACING_MS = 1_000;
// Core runs few dreams at once and refuses the rest, which then ask again until the night is over.
const BUSY_STATUS = 503;
const BUSY_RETRY_MS = 2 * 60 * 1000;
const NIGHT_MS = 12 * 60 * 60 * 1000;
// Chats that broke this many paid dreams are given up, so they are not paid for every night.
const MAX_PAID_FAILURES = 3;
// These may act for one user while their folder is shared: a child run, and a scheduled job that
// inherits a conversation, whose key ends in its run's id. A dream's own usage row is no chat.
const UNREAD_KEYS =
  /^acct:[^:]+:agent:[^:]+:(?:api:subagent-|api:cron:[^:-]+-|dream:)/;

const NOT_UNDOABLE: Refusal = {
  status: 409,
  message: "Only the newest dream that changed memory can be undone, once",
};

const dreamFile = v.object(dreamFilesFields).omit("accountId", "dreamId");

const dreamResponseValidator = v.object({
  dreamId: v.id("dreams"),
  agentId: v.id("agents"),
  status: dreamStatusValidator,
  startedAt: v.string(),
  finishedAt: v.optional(v.string()),
  chatsRead: v.number(),
  subject: v.optional(v.string()),
  traceId: v.optional(v.string()),
  changes: v.array(dreamChangeValidator),
  costUsd: v.optional(v.number()),
  error: v.optional(v.string()),
  undoneAt: v.optional(v.string()),
  canUndo: v.boolean(),
});
type DreamResponse = Infer<typeof dreamResponseValidator>;

const dispatchResult = v.object({
  started: v.boolean(),
  refusal: v.optional(v.object({ status: v.number(), message: v.string() })),
});
type DispatchResult = Infer<typeof dispatchResult>;
type Refusal = NonNullable<DispatchResult["refusal"]>;

/** Opens a dream over the chats since the last finished one; null when there is nothing new. */
export const begin = internalMutation({
  args: { accountId: v.id("accounts"), agentId: v.id("agents") },
  returns: v.union(
    v.object({
      dreamId: v.id("dreams"),
      since: v.number(),
      conversationKeys: v.array(v.string()),
    }),
    v.null(),
  ),
  handler: async (
    ctx,
    { accountId, agentId },
  ): Promise<{
    dreamId: Id<"dreams">;
    since: number;
    conversationKeys: string[];
  } | null> => {
    const agent = await ctx.db.get(agentId);
    if (!agent || agent.accountId !== accountId) return null;

    const now = Date.now();
    const recent = await recentDreams(ctx, accountId, agentId);
    for (const dream of recent) {
      if (dream.status !== "running") continue;
      if (!isDead(dream)) return null;
      await ctx.db.patch(dream._id, {
        status: "failed",
        error: DEAD_DREAM_ERROR,
        finishedAt: now,
      });
    }

    const since = windowStart(recent);
    const conversationKeys = await chatsSince(ctx, agent, since);
    if (conversationKeys.length === 0) return null;

    const dreamId = await ctx.db.insert("dreams", {
      accountId: accountId,
      agentId: agentId,
      status: "running",
      startedAt: now,
      chatsRead: 0,
      changes: [],
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
    });

    return {
      dreamId: dreamId,
      since: since,
      conversationKeys: conversationKeys,
    };
  },
});

/** Asks core to dream now. Not started without a refusal: no new chat, or one is running. */
export const dispatch = internalAction({
  args: {
    accountId: v.id("accounts"),
    agentId: v.id("agents"),
    // Set by the sweep: a busy core is asked again until then.
    retryUntil: v.optional(v.number()),
  },
  returns: dispatchResult,
  handler: async (
    ctx,
    { accountId, agentId, retryUntil },
  ): Promise<DispatchResult> => {
    if (retryUntil !== undefined) {
      const due = await ctx.runQuery(internal.agent.dreams.isDue, {
        agentId: agentId,
      });
      if (!due) return { started: false };
    }
    const result = await callCore(accountId, { agentId: agentId });
    if (
      result.refusal?.status === BUSY_STATUS &&
      retryUntil !== undefined &&
      Date.now() < retryUntil
    ) {
      await ctx.scheduler.runAfter(
        BUSY_RETRY_MS,
        internal.agent.dreams.dispatch,
        { accountId: accountId, agentId: agentId, retryUntil: retryUntil },
      );
    }

    return result;
  },
});

export const finish = internalMutation({
  args: {
    ...v
      .object(dreamsFields)
      .omit("accountId", "agentId", "startedAt", "finishedAt", "undoneAt")
      .fields,
    dreamId: v.id("dreams"),
  },
  returns: v.null(),
  handler: async (ctx, { dreamId, ...outcome }): Promise<null> => {
    const dream = await ctx.db.get(dreamId);
    // Deleted with its agent while core was still reading.
    if (!dream) return null;
    await ctx.db.patch(dreamId, { ...outcome, finishedAt: Date.now() });
    if (outcome.changes.length === 0) {
      await deleteDreamFiles(ctx, dreamId);

      return null;
    }
    const recent = await recentDreams(ctx, dream.accountId, dream.agentId);
    for (const row of recent) {
      if (row._id !== dreamId) await deleteDreamFiles(ctx, row._id);
    }

    return null;
  },
});

/** Stores undo copies before core writes, so a dream that dies halfway can still be undone. */
export const saveFiles = internalMutation({
  args: { dreamId: v.id("dreams"), files: v.array(dreamFile) },
  returns: v.null(),
  handler: async (ctx, { dreamId, files }): Promise<null> => {
    const dream = await ctx.db.get(dreamId);
    if (!dream) throw new Error("The dream was deleted while it ran");
    for (const file of files) {
      await ctx.db.insert("dreamFiles", {
        ...file,
        accountId: dream.accountId,
        dreamId: dreamId,
      });
    }

    return null;
  },
});

/** The undo copies of a dream; null when it runs, is unknown, undone or no longer the newest. */
export const filesToUndo = internalQuery({
  args: { accountId: v.id("accounts"), dreamId: v.string() },
  returns: v.union(v.array(dreamFile), v.null()),
  handler: async (
    ctx,
    { accountId, dreamId },
  ): Promise<Infer<typeof dreamFile>[] | null> => {
    const id = ctx.db.normalizeId("dreams", dreamId);
    const dream = id ? await ctx.db.get(id) : null;
    if (dream?.accountId !== accountId || isRunning(dream)) return null;
    const files = await dreamFilesOf(ctx, dream._id);

    return files.length === 0
      ? null
      : files.map(
          ({
            _id,
            _creationTime,
            accountId: _accountId,
            dreamId: _dreamId,
            ...file
          }) => file,
        );
  },
});

/** Whether tonight has work: the account active, dreaming still on, and a chat nobody read yet. */
export const isDue = internalQuery({
  args: { agentId: v.id("agents") },
  returns: v.boolean(),
  handler: async (ctx, { agentId }): Promise<boolean> => {
    const agent = await ctx.db.get(agentId);
    if (!agent?.dreaming) return false;
    const account = await ctx.db.get(agent.accountId);
    if (account?.status !== "active") return false;
    const recent = await recentDreams(ctx, agent.accountId, agentId);

    return (await chatsSince(ctx, agent, windowStart(recent))).length > 0;
  },
});

export const list = internalQuery({
  args: { accountId: v.id("accounts"), agentId: v.string() },
  returns: v.array(dreamResponseValidator),
  handler: async (ctx, { accountId, agentId }): Promise<DreamResponse[]> => {
    const id = ctx.db.normalizeId("agents", agentId);
    if (!id) return [];
    const dreams = await recentDreams(ctx, accountId, id);

    return await Promise.all(dreams.map((dream) => toResponse(ctx, dream)));
  },
});

/** A dashboard agent's last dreams, newest first. */
export const recent = query({
  args: { configId: v.id("agentConfigs") },
  returns: v.array(dreamResponseValidator),
  handler: async (ctx, { configId }): Promise<DreamResponse[]> => {
    const agent = await dashboardAgent(ctx, configId);
    if (!agent) return [];
    const dreams = await recentDreams(ctx, agent.accountId, agent._id);

    return await Promise.all(dreams.map((dream) => toResponse(ctx, dream)));
  },
});

export const markUndone = internalMutation({
  args: { dreamId: v.id("dreams"), actor: auditEventsFields.actor },
  returns: v.null(),
  handler: async (ctx, { dreamId, actor }): Promise<null> => {
    const dream = await ctx.db.get(dreamId);
    const agent = dream ? await ctx.db.get(dream.agentId) : null;
    if (!dream || !agent) return null;
    await deleteDreamFiles(ctx, dreamId);
    await ctx.db.patch(dreamId, { undoneAt: Date.now() });
    await appendAuditEvent(ctx.db, {
      accountId: agent.accountId,
      actor: actor,
      action: "dream-undone",
      resource: { kind: "agent", id: agent._id, name: agent.name },
      summary: "Undid the last dream's memory changes",
      detailsJson: auditDetailsJson({ dreamId: dreamId }),
    });

    return null;
  },
});

export const pruneExpired = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    const expired = await ctx.db
      .query("dreams")
      .withIndex("by_creation_time", (q) =>
        q.lt("_creationTime", Date.now() - DREAM_RETENTION_MS),
      )
      .take(PRUNE_BATCH);
    for (const dream of expired) await deleteDream(ctx, dream._id);
    if (expired.length === PRUNE_BATCH)
      await ctx.scheduler.runAfter(0, internal.agent.dreams.pruneExpired, {});

    return null;
  },
});

/** Runs nightly: starts a dream for every agent that has dreaming on. */
export const sweep = internalMutation({
  args: { cursor: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { cursor }): Promise<null> => {
    const agents = await ctx.db
      .query("agents")
      .withIndex("by_dreaming", (q) => q.eq("dreaming", true))
      .paginate({ cursor: cursor ?? null, numItems: SWEEP_BATCH });
    for (const [index, agent] of agents.page.entries()) {
      await ctx.scheduler.runAfter(
        index * SWEEP_SPACING_MS,
        internal.agent.dreams.dispatch,
        {
          accountId: agent.accountId,
          agentId: agent._id,
          retryUntil: Date.now() + NIGHT_MS,
        },
      );
    }
    if (!agents.isDone) {
      await ctx.scheduler.runAfter(
        agents.page.length * SWEEP_SPACING_MS,
        internal.agent.dreams.sweep,
        { cursor: agents.continueCursor },
      );
    }

    return null;
  },
});

/** The dashboard's "Undo last dream". Files changed since that night keep their newer text. */
export const undo = action({
  args: { configId: v.id("agentConfigs"), dreamId: v.id("dreams") },
  returns: v.null(),
  handler: async (ctx, { configId, dreamId }): Promise<null> => {
    const { accountId, actor } = await ctx.runQuery(
      internal.agent.dreams.authorizeUndo,
      { configId: configId, dreamId: dreamId },
    );
    const refusal = await undoDream(ctx, accountId, dreamId, actor);
    if (refusal) throw new ClientError(refusal.message, "conflict");

    return null;
  },
});

/** Checks that the signed-in user may change this agent. */
export const authorizeUndo = internalQuery({
  args: { configId: v.id("agentConfigs"), dreamId: v.id("dreams") },
  returns: v.object({
    accountId: v.id("accounts"),
    actor: auditEventsFields.actor,
  }),
  handler: async (
    ctx,
    { configId, dreamId },
  ): Promise<{ accountId: Id<"accounts">; actor: AuditActor }> => {
    const user = await authKit.getAuthUser(ctx);
    if (!user) throw new Error("User not found or not authenticated");
    const agent = await dashboardAgent(ctx, configId, "admin");
    const dream = await ctx.db.get(dreamId);
    if (!agent || dream?.agentId !== agent._id)
      throw new ClientError("Dream not found.", "not_found");

    return { accountId: agent.accountId, actor: dashboardAuditActor(user) };
  },
});

/** Restores what a dream changed, through core, which holds the storage access. Null: undone. */
export async function undoDream(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  dreamId: string,
  actor: AuditActor,
): Promise<Refusal | null> {
  const files = await ctx.runQuery(internal.agent.dreams.filesToUndo, {
    accountId: accountId,
    dreamId: dreamId,
  });
  if (!files) return NOT_UNDOABLE;
  // Core passes its folders over, and the copies would go with the undo.
  for (const workspaceId of new Set(files.map((file) => file.workspaceId))) {
    const trashed: Doc<"workspaceConfigs"> | null = await ctx.runQuery(
      internal.workspace.configs.getById,
      { accountId: accountId, workspaceId: workspaceId, deleted: true },
    );
    if (trashed)
      return {
        status: 409,
        message: `Workspace ${trashed.name} is in the trash: restore it first, or wait until it is gone`,
      };
  }
  const { refusal } = await callCore(accountId, { undo: files });
  if (refusal) return refusal;
  await ctx.runMutation(internal.agent.dreams.markUndone, {
    dreamId: dreamId as Id<"dreams">,
    actor: actor,
  });

  return null;
}

// Posts to core's in-cluster leaf: the gateway 404s /v1/dreams.
async function callCore(
  accountId: Id<"accounts">,
  body: { agentId: Id<"agents"> } | { undo: Infer<typeof dreamFile>[] },
): Promise<DispatchResult> {
  const service = serviceEnv();
  const response = await fetch(`${service.url}/v1/dreams`, {
    method: "POST",
    headers: serviceHeaders(accountId, service.secret),
    body: JSON.stringify({ ...body, accountId: accountId }),
  }).catch((): null => null);
  if (!response)
    return {
      started: false,
      refusal: { status: BUSY_STATUS, message: "The runtime is not reachable" },
    };
  // A proxy in between may answer without JSON.
  const answer: { started?: boolean; error?: { message: string } } =
    await response.json().catch((): object => ({}));

  return {
    started: answer.started === true,
    ...(response.ok
      ? {}
      : {
          refusal: {
            status: response.status,
            message: answer.error?.message ?? "Dream request failed",
          },
        }),
  };
}

// Newest first, so a busy agent's cap keeps the chats that matter most.
async function chatsSince(
  ctx: QueryCtx,
  agent: Doc<"agents">,
  since: number,
): Promise<string[]> {
  const rows = await ctx.db
    .query("taskUsage")
    .withIndex("by_accountId_and_agentId_and_finishedAt", (q) =>
      q
        .eq("accountId", agent.accountId)
        .eq("agentId", agent._id)
        .gte("finishedAt", since),
    )
    .order("desc")
    .take(USAGE_ROW_SCAN);
  const keys = new Set(
    rows
      .map((row) => row.conversationKey)
      .filter((key) => !UNREAD_KEYS.test(key)),
  );

  return [...keys].slice(0, MAX_CHATS);
}

async function dashboardAgent(
  ctx: QueryCtx | MutationCtx,
  configId: Id<"agentConfigs">,
  role?: "admin",
): Promise<Doc<"agents"> | null> {
  const user = await authKit.getAuthUser(ctx);
  if (!user) throw new Error("User not found or not authenticated");
  const config = await ctx.db.get(configId);
  if (!config?.agentId) return null;
  const project = role
    ? await getProjectForWrite(ctx, user.id, config.projectId, role)
    : await getProjectForRole(ctx, user.id, config.projectId);
  if (!project) return null;
  const agentId = ctx.db.normalizeId("agents", config.agentId);
  const agent = agentId ? await ctx.db.get(agentId) : null;

  return agent?.accountId === (await accountIdForProject(ctx, config.projectId))
    ? agent
    : null;
}

async function dreamFilesOf(
  ctx: QueryCtx,
  dreamId: Id<"dreams">,
): Promise<Doc<"dreamFiles">[]> {
  return await ctx.db
    .query("dreamFiles")
    .withIndex("by_dreamId", (q) => q.eq("dreamId", dreamId))
    .collect();
}

function isDead(dream: Doc<"dreams">): boolean {
  return (
    dream.status === "running" && Date.now() - dream.startedAt >= DEAD_DREAM_MS
  );
}

function isRunning(dream: Doc<"dreams">): boolean {
  return dream.status === "running" && !isDead(dream);
}

// Where the next dream starts reading: past the last finished one, or past chats given up on.
function windowStart(recent: Doc<"dreams">[]): number {
  let paidFailures = 0;
  const read = recent.find(({ finishedAt, inputTokens, startedAt, status }) => {
    // One that died or ran out of time may have paid for calls it never got to report.
    const cutOff = (finishedAt ?? startedAt) - startedAt >= DREAM_TIMEOUT_MS;
    if (status === "failed" && (inputTokens > 0 || cutOff)) paidFailures += 1;

    return status === "completed" || paidFailures === MAX_PAID_FAILURES;
  });

  return read?.startedAt ?? Date.now() - FIRST_DREAM_WINDOW_MS;
}

async function recentDreams(
  ctx: QueryCtx,
  accountId: Id<"accounts">,
  agentId: Id<"agents">,
): Promise<Doc<"dreams">[]> {
  return await ctx.db
    .query("dreams")
    .withIndex("by_accountId_and_agentId_and_startedAt", (q) =>
      q.eq("accountId", accountId).eq("agentId", agentId),
    )
    .order("desc")
    .take(LIST_LIMIT);
}

async function toResponse(
  ctx: QueryCtx,
  dream: Doc<"dreams">,
): Promise<DreamResponse> {
  const { modelProvider, modelId } = dream;
  const [rates] =
    modelProvider && modelId
      ? await modelRates(ctx, [
          { modelProvider: modelProvider, modelId: modelId },
        ])
      : [];
  const cost = estimateModelTokenCost(rates, dream);
  const dead = isDead(dream);
  const undoFile = await ctx.db
    .query("dreamFiles")
    .withIndex("by_dreamId", (q) => q.eq("dreamId", dream._id))
    .first();

  return {
    dreamId: dream._id,
    agentId: dream.agentId,
    status: dead ? "failed" : dream.status,
    startedAt: new Date(dream.startedAt).toISOString(),
    ...(dream.finishedAt
      ? { finishedAt: new Date(dream.finishedAt).toISOString() }
      : {}),
    chatsRead: dream.chatsRead,
    ...(dream.subject ? { subject: dream.subject } : {}),
    ...(dream.traceId ? { traceId: dream.traceId } : {}),
    changes: dream.changes,
    ...(cost ? { costUsd: cost.total } : {}),
    ...(dream.error || dead ? { error: dream.error ?? DEAD_DREAM_ERROR } : {}),
    ...(dream.undoneAt
      ? { undoneAt: new Date(dream.undoneAt).toISOString() }
      : {}),
    canUndo: undoFile !== null && !isRunning(dream),
  };
}
