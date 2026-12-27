import { getConvexSize, type Infer, v, type Value } from "convex/values";
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { sha256Hex } from "./model/accountSecrets";
import {
  asyncToolDeliveryValidator,
  jobWatchValidator,
  reservedSandboxValidator,
  runtimeAsyncAgentResultsFields,
  runtimeAsyncToolResultsFields,
  runtimeConversationEventsFields,
  sandboxProviderValidator,
  sandboxSnapshotScopeValidator,
  subagentTaskValidator,
} from "./schema";
import { principalLinkValidator } from "./model/principal";
import { SANDBOX_PROVIDERS } from "./model/sandboxProviders";
import {
  accountIdFromKey,
  requireActiveAccount,
  requireActiveKeyAccount,
} from "./model/activeAccount";
import { takeHarnessEntryBatch } from "./model/harnessSessionEntries";
import {
  handbackMoveValidator,
  parseHandbackDedupeKey,
  sweptHandbackValidator,
} from "./model/subagentResults";

const CONVERSATION_CLEAR_BATCH_SIZE = 100;
// The per-query read limit counts bytes, and one tool result can outweigh 1000 text rows.
const CONVERSATION_EVENT_PAGE_BYTES = 4 * 1_024 * 1_024;
const CONVERSATION_EVENT_PAGE_SIZE = 512;
const DAY_SECONDS = 24 * 60 * 60;
// One recovery sweep's page of late subagent or async tool results.
const OWED_RESULT_PAGE_SIZE = 100;

// Three missed checkpoints: a pod that died hands its jobs over within a minute.
const JOB_WATCH_LEASE_MS = 60_000;

const REPLACED_SANDBOX_ERROR =
  "Background job ran on a sandbox that has since been replaced";

const RUNTIME_DELETE_BATCH_SIZE = 100;

// Only core's sandbox sweeper may expire a reservation: the row is the sole copy of
// `externalId`, so deleting it before the sandbox strands the machine.
export const SANDBOX_RESERVATION_TTL_SECONDS = 7 * DAY_SECONDS;

export const conversationEventsValidator = v.array(
  v.object({
    cursor: v.string(),
    dedupeKey: runtimeConversationEventsFields.dedupeKey,
    event: v.any(),
    toolResultIds: v.optional(v.array(v.string())),
  }),
);

/** A late result a history write stored, by the field a resume envelope names it by. */
export type ResultFence = { resultEventId: string } | { toolResultId: string };

/** How an async run ended, or what it waits on, as its polling row records it. */
export const asyncAgentOutcomeValidator = v.object({
  status: runtimeAsyncAgentResultsFields.status,
  response: runtimeAsyncAgentResultsFields.response,
  error: runtimeAsyncAgentResultsFields.error,
  approvals: runtimeAsyncAgentResultsFields.approvals,
  questions: runtimeAsyncAgentResultsFields.questions,
  question: runtimeAsyncAgentResultsFields.question,
  sensitive: runtimeAsyncAgentResultsFields.sensitive,
});

const asyncAgentDoc = v.object({
  ...runtimeAsyncAgentResultsFields,
  _id: v.id("runtimeAsyncAgentResults"),
  _creationTime: v.number(),
});

const {
  completionTokenHash: _completionTokenHash,
  ...runtimeAsyncToolPublicFields
} = runtimeAsyncToolResultsFields;

const asyncToolDoc = v.object({
  ...runtimeAsyncToolPublicFields,
  _id: v.id("runtimeAsyncToolResults"),
  _creationTime: v.number(),
});

const sandboxReservationSummary = v.object({
  ...reservedSandboxValidator.fields,
  accountId: v.id("accounts"),
  ttlSeconds: v.optional(v.number()),
  mountRoot: v.optional(v.string()),
  mountSub: v.optional(v.string()),
  unsavedSince: v.optional(v.number()),
});

const sandboxReleaseTarget = v.object({
  externalId: v.union(v.string(), v.null()),
  mountRoot: v.optional(v.string()),
  mountSub: v.optional(v.string()),
  instance: v.union(
    v.object({
      ownCredentials: v.boolean(),
      sandboxConfigId: v.optional(v.id("sandboxConfigs")),
    }),
    v.null(),
  ),
});

interface SandboxReservationPage {
  page: Infer<typeof sandboxReservationSummary>[];
  cursor: string | null;
  isDone: boolean;
}

export const claimEvent = internalMutation({
  args: {
    accountId: v.id("accounts"),
    key: v.string(),
    ttlSeconds: v.number(),
    limit: v.optional(v.number()),
  },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    await requireActiveAccount(ctx, args.accountId);
    const key = claimKeyForAccount(args.accountId, args.key);
    const existing = await ctx.db
      .query("runtimeClaims")
      .withIndex("by_key", (q) => q.eq("key", key))
      .unique();
    if (existing && existing.accountId !== args.accountId) {
      throw new Error("Runtime claim does not belong to accountId");
    }
    const now = Math.floor(Date.now() / 1000);
    if (existing && existing.expiresAt >= now) {
      const count = existing.count ?? 1;
      if (count >= (args.limit ?? 1)) return false;
      await ctx.db.patch(existing._id, { count: count + 1 });

      return true;
    }
    if (existing) await ctx.db.delete(existing._id);
    await ctx.db.insert("runtimeClaims", {
      accountId: args.accountId,
      key: key,
      kind: "event",
      expiresAt: now + args.ttlSeconds,
    });

    return true;
  },
});

export const releaseClaim = internalMutation({
  args: { accountId: v.id("accounts"), key: v.string() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    await requireActiveAccount(ctx, args.accountId);
    const key = claimKeyForAccount(args.accountId, args.key);
    const row = await ctx.db
      .query("runtimeClaims")
      .withIndex("by_key", (q) => q.eq("key", key))
      .unique();
    if (row && row.accountId !== args.accountId) {
      throw new Error("Runtime claim does not belong to accountId");
    }
    if (!row) return null;
    // A claim taken up to a limit gives back one use.
    const count = row.count ?? 1;
    if (count > 1) {
      await ctx.db.patch(row._id, { count: count - 1 });
    } else {
      await ctx.db.delete(row._id);
    }

    return null;
  },
});

export const appendConversationEvent = internalMutation({
  args: { conversationKey: v.string(), events: conversationEventsValidator },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const accountId = await requireActiveKeyAccount(ctx, args.conversationKey);
    // A delayed channel batch must advance the cursor even if a reply or summary landed first.
    if (args.events[0]?.cursor.endsWith("#context")) {
      const latest = await ctx.db
        .query("runtimeConversationEvents")
        .withIndex("by_conversationKey_and_cursor", (q) =>
          q.eq("conversationKey", args.conversationKey),
        )
        .order("desc")
        .first();
      if (latest && args.events[0].cursor <= latest.cursor) {
        for (const row of args.events)
          row.cursor = `${latest.cursor}#${row.cursor}`;
      }
    }
    await insertConversationEvents(
      ctx,
      accountId,
      args.conversationKey,
      args.events,
    );

    return null;
  },
});

export async function insertConversationEvents(
  ctx: MutationCtx,
  accountId: Id<"accounts">,
  conversationKey: string,
  events: Infer<typeof conversationEventsValidator>,
): Promise<ResultFence[]> {
  const stored: ResultFence[] = [];
  for (const { toolResultIds, ...entry } of events) {
    if (
      entry.dedupeKey !== undefined &&
      (await ctx.db
        .query("runtimeConversationEvents")
        .withIndex("by_conversationKey_and_dedupeKey", (q) =>
          q
            .eq("conversationKey", conversationKey)
            .eq("dedupeKey", entry.dedupeKey),
        )
        .first())
    ) {
      continue;
    }
    await ctx.db.insert("runtimeConversationEvents", {
      ...entry,
      accountId: accountId,
      conversationKey: conversationKey,
    });
    const handback =
      entry.dedupeKey === undefined
        ? undefined
        : parseHandbackDedupeKey(entry.dedupeKey);
    const rows = [
      handback?.kind === "subagent"
        ? await asyncAgentResultRow(ctx, handback.eventId)
        : null,
      await asyncToolResultRow(
        ctx,
        handback?.kind === "async-tool" ? handback.resultId : undefined,
      ),
      ...(await Promise.all(
        (toolResultIds ?? []).map((resultId) =>
          asyncToolResultRow(ctx, resultId),
        ),
      )),
    ];
    for (const row of rows) {
      if (
        row &&
        (await markResultStored(ctx, accountId, conversationKey, row))
      ) {
        stored.push(
          "resultId" in row
            ? { toolResultId: row.resultId }
            : { resultEventId: row.eventId },
        );
      }
    }
  }

  return stored;
}

export const listConversationEvents = internalQuery({
  args: {
    conversationKey: v.string(),
    afterCursor: v.optional(v.string()),
    beforeCursor: v.optional(v.string()),
    fromSystemPrefix: v.optional(v.string()),
    // Backward reads only: also stop at the newest row of this role, or read only that role.
    stopAtRole: v.optional(v.union(v.literal("assistant"), v.literal("user"))),
    role: v.optional(v.literal("system")),
  },
  returns: v.object({
    page: v.array(v.object({ cursor: v.string(), event: v.any() })),
    isDone: v.boolean(),
    continueCursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, args) => {
    if (args.fromSystemPrefix !== undefined) {
      // Backward to the newest system row with the prefix (core's compaction summary);
      // `continueCursor` is then the next `beforeCursor`.
      const { beforeCursor, conversationKey, role } = args;
      const prefix = args.fromSystemPrefix;
      const newest: { cursor: string; event: Value }[] = [];
      let newestBytes = 0;
      let isDone = true;
      const rows = role
        ? ctx.db
            .query("runtimeConversationEvents")
            .withIndex("by_conversationKey_and_role_and_cursor", (q) => {
              const ofRole = q
                .eq("conversationKey", conversationKey)
                .eq("event.message.role", role);

              return beforeCursor ? ofRole.lt("cursor", beforeCursor) : ofRole;
            })
        : ctx.db
            .query("runtimeConversationEvents")
            .withIndex("by_conversationKey_and_cursor", (q) =>
              beforeCursor
                ? q
                    .eq("conversationKey", conversationKey)
                    .lt("cursor", beforeCursor)
                : q.eq("conversationKey", conversationKey),
            );
      for await (const row of rows.order("desc")) {
        if (
          newest.length >= CONVERSATION_EVENT_PAGE_SIZE ||
          newestBytes >= CONVERSATION_EVENT_PAGE_BYTES
        ) {
          isDone = false;
          break;
        }
        newest.push({ cursor: row.cursor, event: row.event });
        newestBytes += getConvexSize(row.event);
        if (endsBackwardRead(row.event, prefix, args.stopAtRole)) break;
      }

      return {
        page: newest.reverse(),
        isDone: isDone,
        continueCursor: isDone ? null : (newest[0]?.cursor ?? null),
      };
    }
    const query = ctx.db
      .query("runtimeConversationEvents")
      .withIndex("by_conversationKey_and_cursor", (q) =>
        args.afterCursor
          ? q
              .eq("conversationKey", args.conversationKey)
              .gt("cursor", args.afterCursor)
          : q.eq("conversationKey", args.conversationKey),
      );
    const page: { cursor: string; event: Value }[] = [];
    let pageBytes = 0;
    let isDone = true;
    for await (const row of query) {
      // Checked before the push, so a row over budget still lands and the cursor moves.
      if (
        page.length >= CONVERSATION_EVENT_PAGE_SIZE ||
        pageBytes >= CONVERSATION_EVENT_PAGE_BYTES
      ) {
        isDone = false;
        break;
      }
      page.push({ cursor: row.cursor, event: row.event });
      pageBytes += getConvexSize(row.event);
    }

    return {
      page: page,
      isDone: isDone,
      continueCursor: isDone ? null : (page.at(-1)?.cursor ?? null),
    };
  },
});

function endsBackwardRead(
  event: unknown,
  prefix: string,
  stopAtRole: string | undefined,
): boolean {
  if (typeof event !== "object" || event === null || !("message" in event)) {
    return false;
  }
  const message = event.message;
  if (typeof message !== "object" || message === null || !("role" in message)) {
    return false;
  }

  return (
    message.role === stopAtRole ||
    (message.role === "system" &&
      "content" in message &&
      typeof message.content === "string" &&
      message.content.startsWith(prefix))
  );
}

export const getHarnessSession = internalQuery({
  args: { conversationKey: v.string() },
  returns: v.union(
    v.object({
      harnessType: v.union(
        v.literal("claude-code"),
        v.literal("codex"),
        v.literal("deepagents"),
        v.literal("opencode"),
        v.literal("pi"),
      ),
      sessionId: v.string(),
      resumeState: v.optional(v.any()),
      checkpointId: v.optional(v.id("_storage")),
      reservationKey: v.optional(v.string()),
      machine: v.optional(v.string()),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("runtimeHarnessSessions")
      .withIndex("by_conversationKey", (q) =>
        q.eq("conversationKey", args.conversationKey),
      )
      .unique();
    if (!row) {
      return null;
    }
    if (row.accountId !== accountIdFromKey(args.conversationKey)) {
      throw new Error(
        "Harness session does not belong to conversation account",
      );
    }

    return {
      harnessType: row.harnessType,
      sessionId: row.sessionId,
      resumeState: row.resumeState,
      checkpointId: row.checkpointId,
      reservationKey: row.reservationKey,
      machine: row.machine,
    };
  },
});

// Deletes entries of every session but the one the checkpoint names when this runs.
export const pruneHarnessSessionEntries = internalMutation({
  args: { conversationKey: v.string() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const current = await ctx.db
      .query("runtimeHarnessSessions")
      .withIndex("by_conversationKey", (q) =>
        q.eq("conversationKey", args.conversationKey),
      )
      .unique();
    if (!current) return null;
    let full = false;
    for (const range of ["before", "after"] as const) {
      const taken = await takeHarnessEntryBatch(
        ctx.db
          .query("runtimeHarnessSessionEntries")
          .withIndex("by_conversationKey_and_sessionId_and_sequence", (q) =>
            range === "before"
              ? q
                  .eq("conversationKey", args.conversationKey)
                  .lt("sessionId", current.sessionId)
              : q
                  .eq("conversationKey", args.conversationKey)
                  .gt("sessionId", current.sessionId),
          ),
      );
      for (const row of taken.batch) await ctx.db.delete(row._id);
      full = taken.full;
      if (full) break;
    }
    if (full) {
      await ctx.scheduler.runAfter(
        0,
        internal.runtime.pruneHarnessSessionEntries,
        args,
      );
    }

    return null;
  },
});

export const clearConversation = internalMutation({
  args: { conversationKey: v.string() },
  returns: v.object({
    deleted: v.number(),
    hasMore: v.boolean(),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{ deleted: number; hasMore: boolean }> => {
    await requireActiveKeyAccount(ctx, args.conversationKey);
    const rows = await ctx.db
      .query("runtimeConversationEvents")
      .withIndex("by_conversationKey_and_cursor", (q) =>
        q.eq("conversationKey", args.conversationKey),
      )
      .take(CONVERSATION_CLEAR_BATCH_SIZE + 1);
    const batch = rows.slice(0, CONVERSATION_CLEAR_BATCH_SIZE);
    for (const row of batch) await ctx.db.delete(row._id);
    const harnessSession = await ctx.db
      .query("runtimeHarnessSessions")
      .withIndex("by_conversationKey", (q) =>
        q.eq("conversationKey", args.conversationKey),
      )
      .unique();
    if (harnessSession) await deleteHarnessSession(ctx, harnessSession);
    const entriesLeft = await deleteHarnessSessionEntries(
      ctx,
      args.conversationKey,
    );

    return {
      deleted: batch.length,
      hasMore: rows.length > CONVERSATION_CLEAR_BATCH_SIZE || entriesLeft,
    };
  },
});

export const createAsyncAgentResult = internalMutation({
  args: {
    eventId: v.string(),
    conversationKey: v.string(),
    subagent: v.optional(subagentTaskValidator),
  },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    const accountId = await requireActiveKeyAccount(ctx, args.conversationKey);
    const existing = await ctx.db
      .query("runtimeAsyncAgentResults")
      .withIndex("by_eventId", (q) => q.eq("eventId", args.eventId))
      .unique();
    if (existing) {
      return false;
    }
    const now = new Date().toISOString();
    await ctx.db.insert("runtimeAsyncAgentResults", {
      accountId: accountId,
      ...args,
      // Pending from the start: a child orphaned before any detach still reaches the sweep.
      ...(args.subagent ? { handback: "pending" as const } : {}),
      status: "processing",
      createdAt: now,
      updatedAt: now,
      expiresAt: Math.floor(Date.now() / 1000) + 7 * DAY_SECONDS,
    });

    return true;
  },
});

export const getAsyncAgentResult = internalQuery({
  args: { eventId: v.string() },
  returns: v.union(asyncAgentDoc, v.null()),
  handler: async (ctx, args): Promise<Doc<"runtimeAsyncAgentResults"> | null> =>
    await asyncAgentResultRow(ctx, args.eventId),
});

export const listOwedAsyncAgentResults = internalQuery({
  args: {
    handback: sweptHandbackValidator,
    status: runtimeAsyncAgentResultsFields.status,
    updatedAfter: v.string(),
    updatedBefore: v.string(),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.object({
    page: v.array(asyncAgentDoc),
    cursor: v.string(),
    isDone: v.boolean(),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{
    page: Doc<"runtimeAsyncAgentResults">[];
    cursor: string;
    isDone: boolean;
  }> => {
    const result = await ctx.db
      .query("runtimeAsyncAgentResults")
      .withIndex("by_handback_and_status_and_updatedAt", (q) =>
        q
          .eq("handback", args.handback)
          .eq("status", args.status)
          .gt("updatedAt", args.updatedAfter)
          .lt("updatedAt", args.updatedBefore),
      )
      .paginate({ cursor: args.cursor, numItems: OWED_RESULT_PAGE_SIZE });
    const page = await activeAccountRows(ctx, result.page);

    return {
      page: page,
      cursor: result.continueCursor,
      isDone: result.isDone,
    };
  },
});

// True when a queued resume already carries the result: the caller must not hand it over.
export const markAsyncAgentHandback = internalMutation({
  args: {
    eventId: v.string(),
    handback: handbackMoveValidator,
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const row = await asyncAgentResultRow(ctx, args.eventId);
    if (
      !row ||
      row.handback === "stored" ||
      (args.handback === "stored" && row.status === "processing")
    ) {
      return null;
    }
    await requireActiveAccount(ctx, row.accountId);
    await ctx.db.patch(row._id, { handback: args.handback });

    return null;
  },
});

export const updateAsyncAgentResult = internalMutation({
  args: {
    eventId: v.string(),
    ...asyncAgentOutcomeValidator.fields,
    onlyWhileProcessing: v.optional(v.boolean()),
    handback: v.optional(v.literal("detached")),
    // The async tool results a run that saves no history read: its answer holds them.
    toolResultIds: v.optional(v.array(v.string())),
  },
  returns: v.null(),
  handler: async (
    ctx,
    { onlyWhileProcessing, handback, toolResultIds, ...args },
  ): Promise<null> => {
    const row = await asyncAgentResultRow(ctx, args.eventId);
    if (onlyWhileProcessing && row?.status !== "processing") {
      return null;
    }
    if (
      !row ||
      !(await writeAsyncAgentResult(ctx, args.eventId, args, handback))
    ) {
      throw new Error("Async agent result not found");
    }
    for (const resultId of toolResultIds ?? []) {
      await markResultStored(
        ctx,
        row.accountId,
        row.conversationKey,
        await asyncToolResultRow(ctx, resultId),
      );
    }

    return null;
  },
});

export async function asyncAgentResultRow(
  ctx: QueryCtx,
  eventId: string | undefined,
): Promise<Doc<"runtimeAsyncAgentResults"> | null> {
  if (eventId === undefined) return null;

  return await ctx.db
    .query("runtimeAsyncAgentResults")
    .withIndex("by_eventId", (q) => q.eq("eventId", eventId))
    .unique();
}

// Call in the transaction that delivers the result, so row and flag never disagree.
export async function markResultStored(
  ctx: MutationCtx,
  accountId: Id<"accounts">,
  conversationKey: string,
  row: Doc<"runtimeAsyncAgentResults"> | Doc<"runtimeAsyncToolResults"> | null,
): Promise<boolean> {
  const told =
    row !== null && "resultId" in row
      ? row.conversationKey
      : row?.subagent?.parentConversationKey;
  if (row?.accountId !== accountId || told !== conversationKey) return false;
  if (row.handback !== "stored") {
    await ctx.db.patch(row._id, { handback: "stored" });
  }

  return true;
}

export async function asyncToolResultRow(
  ctx: QueryCtx,
  resultId: string | undefined,
): Promise<Doc<"runtimeAsyncToolResults"> | null> {
  if (resultId === undefined) return null;

  return await ctx.db
    .query("runtimeAsyncToolResults")
    .withIndex("by_resultId", (q) => q.eq("resultId", resultId))
    .unique();
}

export async function writeAsyncAgentResult(
  ctx: MutationCtx,
  eventId: string,
  outcome: Infer<typeof asyncAgentOutcomeValidator>,
  handback?: "detached",
): Promise<boolean> {
  const row = await asyncAgentResultRow(ctx, eventId);
  if (!row) return false;
  await requireActiveAccount(ctx, row.accountId);
  await ctx.db.patch(row._id, {
    status: outcome.status,
    response: outcome.response,
    error: outcome.error,
    approvals: outcome.approvals,
    questions: outcome.questions,
    question: outcome.question,
    sensitive:
      row.sensitive === "hash-only"
        ? row.sensitive
        : (outcome.sensitive ?? row.sensitive),
    ...(handback === "detached" && row.handback !== "stored"
      ? { handback: handback }
      : {}),
    updatedAt: new Date().toISOString(),
    expiresAt: Math.floor(Date.now() / 1000) + 7 * DAY_SECONDS,
  });

  return true;
}

export const createAsyncToolResult = internalMutation({
  args: {
    resultId: v.string(),
    parentEventId: v.string(),
    conversationKey: v.string(),
    toolName: v.string(),
    toolCallId: v.string(),
    input: v.any(),
    delivery: v.optional(asyncToolDeliveryValidator),
    principalChain: v.optional(v.array(principalLinkValidator)),
    completionToken: v.optional(v.string()),
  },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    const accountId = await requireActiveKeyAccount(ctx, args.conversationKey);
    const existing = await ctx.db
      .query("runtimeAsyncToolResults")
      .withIndex("by_resultId", (q) => q.eq("resultId", args.resultId))
      .unique();
    if (existing) {
      return false;
    }
    const now = new Date().toISOString();
    const { completionToken, ...persistedArgs } = args;
    await ctx.db.insert("runtimeAsyncToolResults", {
      accountId: accountId,
      ...persistedArgs,
      ...(completionToken
        ? { completionTokenHash: await sha256Hex(completionToken) }
        : {}),
      status: "processing",
      createdAt: now,
      updatedAt: now,
      expiresAt: Math.floor(Date.now() / 1000) + 7 * DAY_SECONDS,
    });

    return true;
  },
});

// A row that settled first keeps its result; a job watch still binds, to ship what it printed.
export const bindAsyncToolResultSandbox = internalMutation({
  args: {
    resultId: v.string(),
    sandbox: reservedSandboxValidator,
    jobWatch: v.optional(
      jobWatchValidator.omit(
        "droppingLine",
        "isRunClean",
        "leaseExpiresAt",
        "restingReservedUntil",
        "shippedBytes",
      ),
    ),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const row = await ctx.db
      .query("runtimeAsyncToolResults")
      .withIndex("by_resultId", (q) => q.eq("resultId", args.resultId))
      .unique();
    if (!row || (row.status !== "processing" && !args.jobWatch)) return null;
    await requireActiveAccount(ctx, row.accountId);
    await ctx.db.patch(row._id, {
      sandbox: args.sandbox,
      ...(args.jobWatch
        ? {
            jobWatch: {
              ...args.jobWatch,
              leaseExpiresAt: Date.now() + JOB_WATCH_LEASE_MS,
              shippedBytes: 0,
            },
          }
        : {}),
    });

    return null;
  },
});

/** Takes over background jobs whose watcher died or handed them back. */
export const claimJobWatches = internalMutation({
  args: { owner: v.string(), limit: v.number() },
  returns: v.array(asyncToolDoc),
  handler: async (ctx, args) => {
    const now = Date.now();
    const lapsed = await ctx.db
      .query("runtimeAsyncToolResults")
      .withIndex("by_jobWatch_leaseExpiresAt", (q) =>
        q.gt("jobWatch.leaseExpiresAt", 0).lt("jobWatch.leaseExpiresAt", now),
      )
      .take(args.limit);
    const claimed: Infer<typeof asyncToolDoc>[] = [];
    for (const row of lapsed) {
      if (!row.jobWatch) continue;
      if (!(await isAccountActive(ctx, row.accountId))) {
        await ctx.db.patch(row._id, { jobWatch: undefined });
        continue;
      }
      const jobWatch = {
        ...row.jobWatch,
        owner: args.owner,
        leaseExpiresAt: now + JOB_WATCH_LEASE_MS,
      };
      await ctx.db.patch(row._id, { jobWatch: jobWatch });
      claimed.push(hideCompletionTokenHash({ ...row, jobWatch: jobWatch }));
    }

    return claimed;
  },
});

/**
 * Renews the caller's watches, keeps their machines reserved and returns the ones it still holds.
 * `ended` watches are dropped; `handOver` lapses the lease so the next pod takes them at once.
 * A `resting` watch does not renew the reservation, so `reservedUntil` moves only on real use.
 */
export const checkpointJobWatches = internalMutation({
  args: {
    owner: v.string(),
    watches: v.array(
      v.object({
        resultId: v.string(),
        shippedBytes: v.number(),
        droppingLine: v.optional(v.boolean()),
        ended: v.optional(v.boolean()),
        resting: v.optional(v.boolean()),
        isRunClean: v.optional(v.boolean()),
      }),
    ),
    handOver: v.optional(v.boolean()),
  },
  returns: v.array(
    v.object({ resultId: v.string(), reservedUntil: v.optional(v.number()) }),
  ),
  handler: async (
    ctx,
    args,
  ): Promise<{ resultId: string; reservedUntil?: number }[]> => {
    const held: { resultId: string; reservedUntil?: number }[] = [];
    for (const watch of args.watches) {
      const row = await asyncToolResultRow(ctx, watch.resultId);
      if (!row?.jobWatch || row.jobWatch.owner !== args.owner) continue;
      if (watch.ended || !(await isAccountActive(ctx, row.accountId))) {
        await ctx.db.patch(row._id, { jobWatch: undefined });
        continue;
      }
      const expiresAt =
        row.sandbox &&
        (await reservedUntil(ctx, row.sandbox, watch.resting !== true));
      // The pod handing over never reads this answer, so only what it saw before may stand.
      const lastSeen = args.handOver
        ? row.jobWatch.restingReservedUntil
        : expiresAt;
      await ctx.db.patch(row._id, {
        jobWatch: {
          ...row.jobWatch,
          shippedBytes: watch.shippedBytes,
          droppingLine: watch.droppingLine,
          isRunClean: watch.isRunClean,
          restingReservedUntil: watch.resting ? lastSeen : undefined,
          leaseExpiresAt: args.handOver ? 1 : Date.now() + JOB_WATCH_LEASE_MS,
        },
      });
      held.push({
        resultId: watch.resultId,
        reservedUntil: expiresAt,
      });
    }

    return held;
  },
});

export const getAsyncToolResult = internalQuery({
  args: { resultId: v.string() },
  returns: v.union(asyncToolDoc, v.null()),
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("runtimeAsyncToolResults")
      .withIndex("by_resultId", (q) => q.eq("resultId", args.resultId))
      .unique();

    return row ? hideCompletionTokenHash(row) : null;
  },
});

export const getAsyncToolToken = internalQuery({
  args: { resultId: v.string(), completionToken: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    const row = await ctx.db
      .query("runtimeAsyncToolResults")
      .withIndex("by_resultId", (q) => q.eq("resultId", args.resultId))
      .unique();
    if (!row?.completionTokenHash) {
      return false;
    }

    return constantTimeDigestEqual(
      row.completionTokenHash,
      await sha256Hex(args.completionToken),
    );
  },
});

export const listPendingAsyncToolResults = internalQuery({
  args: { conversationKey: v.string(), toolName: v.string() },
  returns: v.array(asyncToolDoc),
  handler: async (ctx, args) =>
    (
      await ctx.db
        .query("runtimeAsyncToolResults")
        .withIndex("by_conversationKey_and_toolName_and_status", (q) =>
          q
            .eq("conversationKey", args.conversationKey)
            .eq("toolName", args.toolName)
            .eq("status", "processing"),
        )
        .take(100)
    ).map(hideCompletionTokenHash),
});

export const listOwedAsyncToolResults = internalQuery({
  args: {
    handback: sweptHandbackValidator,
    status: runtimeAsyncToolResultsFields.status,
    updatedAfter: v.string(),
    updatedBefore: v.string(),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.object({
    page: v.array(asyncToolDoc),
    cursor: v.string(),
    isDone: v.boolean(),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{
    page: Infer<typeof asyncToolDoc>[];
    cursor: string;
    isDone: boolean;
  }> => {
    const result = await ctx.db
      .query("runtimeAsyncToolResults")
      .withIndex("by_handback_and_status_and_updatedAt", (q) =>
        q
          .eq("handback", args.handback)
          .eq("status", args.status)
          .gt("updatedAt", args.updatedAfter)
          .lt("updatedAt", args.updatedBefore),
      )
      .paginate({ cursor: args.cursor, numItems: OWED_RESULT_PAGE_SIZE });
    const page = (await activeAccountRows(ctx, result.page)).map(
      hideCompletionTokenHash,
    );

    return {
      page: page,
      cursor: result.continueCursor,
      isDone: result.isDone,
    };
  },
});

export const updateAsyncToolResult = internalMutation({
  args: {
    resultId: v.string(),
    status: runtimeAsyncToolResultsFields.status,
    response: v.optional(v.any()),
    error: v.optional(v.string()),
    onlyWhenProcessing: v.optional(v.boolean()),
  },
  returns: v.union(asyncToolDoc, v.null()),
  handler: async (ctx, args) => {
    const row = await asyncToolResultRow(ctx, args.resultId);
    if (row) await requireActiveAccount(ctx, row.accountId);
    if (!row || (args.onlyWhenProcessing && row.status !== "processing")) {
      return null;
    }
    // A job whose sandbox was since replaced fails whatever it reported: its writes are unowned.
    const outcome =
      row.status === "processing" &&
      row.sandbox !== undefined &&
      !(await sandboxStillReserved(ctx, row.sandbox))
        ? {
            status: "failed" as const,
            response: undefined,
            error: REPLACED_SANDBOX_ERROR,
          }
        : { status: args.status, response: args.response, error: args.error };
    const patch = {
      ...outcome,
      ...(outcome.status !== "processing" && row.handback === undefined
        ? { handback: "pending" as const }
        : {}),
      updatedAt: new Date().toISOString(),
      expiresAt: Math.floor(Date.now() / 1000) + 7 * DAY_SECONDS,
    };
    await ctx.db.patch(row._id, patch);

    return hideCompletionTokenHash({ ...row, ...patch });
  },
});

// True when a queued continuation already carries the result: the caller must not hand it over.
export const markAsyncToolHandback = internalMutation({
  args: {
    resultId: v.string(),
    handback: handbackMoveValidator,
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const row = await asyncToolResultRow(ctx, args.resultId);
    if (!row || row.status === "processing" || row.handback === "stored") {
      return null;
    }
    await requireActiveAccount(ctx, row.accountId);
    await ctx.db.patch(row._id, {
      handback: args.handback,
      updatedAt: new Date().toISOString(),
      expiresAt: Math.floor(Date.now() / 1000) + 7 * DAY_SECONDS,
    });

    return null;
  },
});

export const getSandboxReservation = internalQuery({
  args: { provider: sandboxProviderValidator, reservationKey: v.string() },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, args): Promise<string | null> =>
    (
      await ctx.db
        .query("sandboxReservations")
        .withIndex("by_provider_and_reservationKey", (q) =>
          q
            .eq("provider", args.provider)
            .eq("reservationKey", args.reservationKey),
        )
        .unique()
    )?.externalId ?? null,
});

// `sandboxInstances` is a best-effort mirror: its row counts only while it names the target.
export const getSandboxReleaseTarget = internalQuery({
  args: {
    accountId: v.id("accounts"),
    provider: sandboxProviderValidator,
    reservationKey: v.string(),
    externalId: v.optional(v.string()),
  },
  returns: sandboxReleaseTarget,
  handler: async (ctx, args): Promise<Infer<typeof sandboxReleaseTarget>> => {
    const reservation = await ctx.db
      .query("sandboxReservations")
      .withIndex("by_provider_and_reservationKey", (q) =>
        q
          .eq("provider", args.provider)
          .eq("reservationKey", args.reservationKey),
      )
      .unique();
    const instances = (
      await ctx.db
        .query("sandboxInstances")
        .withIndex("by_reservationKey", (q) =>
          q.eq("reservationKey", args.reservationKey),
        )
        .collect()
    ).filter(
      (row) =>
        row.accountId === args.accountId && row.provider === args.provider,
    );
    // A mirror row a failed teardown left behind still names its machine.
    const externalId =
      args.externalId ??
      (reservation?.accountId === args.accountId
        ? reservation.externalId
        : instances[0]?.externalId) ??
      null;
    if (!externalId) return { externalId: null, instance: null };
    // A machine kept for the sweeper under another key keeps the row it was started under.
    const instance =
      instances.find((row) => row.externalId === externalId) ??
      (
        await ctx.db
          .query("sandboxInstances")
          .withIndex("by_externalId", (q) => q.eq("externalId", externalId))
          .collect()
      ).find(
        (row) =>
          row.accountId === args.accountId && row.provider === args.provider,
      );

    const reserved =
      reservation?.externalId === externalId ? reservation : undefined;

    return {
      externalId: externalId,
      mountRoot: reserved?.mountRoot,
      mountSub: reserved?.mountSub,
      instance: instance
        ? {
            ownCredentials: instance.ownCredentials === true,
            sandboxConfigId: instance.sandboxConfigId,
          }
        : null,
    };
  },
});

export const getSandboxReservationRecord = internalQuery({
  args: { provider: sandboxProviderValidator, reservationKey: v.string() },
  returns: v.union(
    v.object({
      externalId: v.string(),
      mountRoot: v.optional(v.string()),
      mountSub: v.optional(v.string()),
      claimedAt: v.number(),
      expiresAt: v.number(),
    }),
    v.null(),
  ),
  handler: async (
    ctx,
    args,
  ): Promise<{
    externalId: string;
    mountRoot?: string;
    mountSub?: string;
    claimedAt: number;
    expiresAt: number;
  } | null> => {
    const reservation = await ctx.db
      .query("sandboxReservations")
      .withIndex("by_provider_and_reservationKey", (q) =>
        q
          .eq("provider", args.provider)
          .eq("reservationKey", args.reservationKey),
      )
      .unique();
    if (!reservation) return null;

    return {
      externalId: reservation.externalId,
      mountRoot: reservation.mountRoot,
      mountSub: reservation.mountSub,
      // A reconnect only patches the row and a replacement re-inserts it: this is machine age.
      claimedAt: reservation._creationTime,
      expiresAt: reservation.expiresAt,
    };
  },
});

export const listExpiredSandboxReservations = internalQuery({
  args: { limit: v.number() },
  returns: v.array(sandboxReservationSummary),
  handler: async (
    ctx,
    args,
  ): Promise<Infer<typeof sandboxReservationSummary>[]> => {
    const now = Math.floor(Date.now() / 1000);
    const rows = await ctx.db
      .query("sandboxReservations")
      .withIndex("by_expiresAt", (q) => q.lt("expiresAt", now))
      .take(args.limit);

    return rows.map((row) => ({
      accountId: row.accountId,
      provider: row.provider,
      reservationKey: row.reservationKey,
      externalId: row.externalId,
      ttlSeconds: row.ttlSeconds,
      mountRoot: row.mountRoot,
      mountSub: row.mountSub,
      unsavedSince: row.unsavedSince,
    }));
  },
});

// Uncapped: builds last minutes, and a capped page would let stuck builds starve the rest.
export const listBuildingSandboxSnapshots = internalQuery({
  args: {},
  returns: v.array(
    v.object({
      accountId: v.id("accounts"),
      scope: sandboxSnapshotScopeValidator,
      name: v.string(),
      provider: sandboxProviderValidator,
      baseImage: v.string(),
      externalImageId: v.string(),
    }),
  ),
  handler: async (
    ctx,
  ): Promise<
    Array<
      Required<
        Pick<
          Doc<"sandboxSnapshots">,
          | "accountId"
          | "scope"
          | "name"
          | "provider"
          | "baseImage"
          | "externalImageId"
        >
      >
    >
  > => {
    const rows = await ctx.db
      .query("sandboxSnapshots")
      .withIndex("by_status", (q) => q.eq("status", "building"))
      .collect();

    return rows.flatMap((row) =>
      row.scope
        ? [
            {
              accountId: row.accountId,
              scope: row.scope,
              name: row.name,
              provider: row.provider,
              baseImage: row.baseImage,
              externalImageId: row.externalImageId,
            },
          ]
        : [],
    );
  },
});

export const listAccountSandboxReservations = internalQuery({
  args: {
    accountId: v.id("accounts"),
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  returns: v.object({
    page: v.array(sandboxReservationSummary),
    cursor: v.union(v.string(), v.null()),
    isDone: v.boolean(),
  }),
  handler: async (ctx, args): Promise<SandboxReservationPage> => {
    const result = await ctx.db
      .query("sandboxReservations")
      .withIndex("by_accountId", (q) => q.eq("accountId", args.accountId))
      .paginate({ cursor: args.cursor ?? null, numItems: 1_000 });

    return {
      page: result.page.map((row) => ({
        accountId: row.accountId,
        provider: row.provider,
        reservationKey: row.reservationKey,
        externalId: row.externalId,
      })),
      cursor: result.continueCursor,
      isDone: result.isDone,
    };
  },
});

// The keys of one workspace folder: its own, from before a key named the sandbox config, and
// `<namespace>@<sandboxConfigId>`. Read by range, as a closed conversation asks on every close.
export const listFolderReservationKeys = internalQuery({
  args: { accountId: v.id("accounts"), namespace: v.string() },
  returns: v.array(v.string()),
  handler: async (ctx, args): Promise<string[]> => {
    const keys = new Set<string>();
    for (const provider of SANDBOX_PROVIDERS) {
      const rows = [
        ...(await ctx.db
          .query("sandboxReservations")
          .withIndex("by_provider_and_reservationKey", (q) =>
            q.eq("provider", provider).eq("reservationKey", args.namespace),
          )
          .collect()),
        ...(await ctx.db
          .query("sandboxReservations")
          .withIndex("by_provider_and_reservationKey", (q) =>
            q
              .eq("provider", provider)
              .gte("reservationKey", `${args.namespace}@`)
              // "A" is the character after "@".
              .lt("reservationKey", `${args.namespace}A`),
          )
          .collect()),
      ];
      for (const row of rows)
        if (row.accountId === args.accountId) keys.add(row.reservationKey);
    }

    return [...keys];
  },
});

// Paged since deferred reservations keep their age and can fill any prefix; the idle cut is
// per row so one pass's cursor fits the next. Ephemeral rows are skipped: no reservation
// names them and the hourly accrual deletes them.
export const listOrphanedSandboxInstances = internalQuery({
  args: {
    cursor: v.union(v.string(), v.null()),
    limit: v.number(),
  },
  returns: v.object({
    page: v.array(sandboxReservationSummary),
    cursor: v.union(v.string(), v.null()),
    isDone: v.boolean(),
  }),
  handler: async (ctx, args): Promise<SandboxReservationPage> => {
    const idleBefore = Date.now() - SANDBOX_RESERVATION_TTL_SECONDS * 1000;
    const result = await ctx.db
      .query("sandboxInstances")
      .withIndex("by_ephemeral_and_lastUsedAt", (q) =>
        q.eq("ephemeral", undefined),
      )
      .paginate({ cursor: args.cursor, numItems: args.limit });

    const orphans: Infer<typeof sandboxReservationSummary>[] = [];
    for (const row of result.page) {
      if (row.lastUsedAt >= idleBefore) {
        return { page: orphans, cursor: null, isDone: true };
      }
      const reservation = await ctx.db
        .query("sandboxReservations")
        .withIndex("by_provider_and_reservationKey", (q) =>
          q
            .eq("provider", row.provider)
            .eq("reservationKey", row.reservationKey),
        )
        .unique();
      if (reservation) continue;
      orphans.push({
        accountId: row.accountId,
        provider: row.provider,
        reservationKey: row.reservationKey,
        externalId: row.externalId,
      });
    }

    return {
      page: orphans,
      cursor: result.continueCursor,
      isDone: result.isDone,
    };
  },
});

/**
 * Claims a new persistent sandbox reservation if it is still unmapped.
 * @returns whether the reservation was created
 */
export const claimSandboxReservation = internalMutation({
  args: {
    provider: sandboxProviderValidator,
    reservationKey: v.string(),
    externalId: v.string(),
    accountId: v.id("accounts"),
    ttlSeconds: v.optional(v.number()),
    mountRoot: v.optional(v.string()),
    mountSub: v.optional(v.string()),
    unsavedSince: v.optional(v.number()),
  },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    // The key is a hashed workspace namespace, so the account can't be parsed from it.
    await requireActiveAccount(ctx, args.accountId);
    const row = await ctx.db
      .query("sandboxReservations")
      .withIndex("by_provider_and_reservationKey", (q) =>
        q
          .eq("provider", args.provider)
          .eq("reservationKey", args.reservationKey),
      )
      .unique();
    if (row) {
      return false;
    }
    await ctx.db.insert("sandboxReservations", {
      accountId: args.accountId,
      provider: args.provider,
      reservationKey: args.reservationKey,
      externalId: args.externalId,
      expiresAt: reservationExpiresAt(args.ttlSeconds, args.unsavedSince),
      ttlSeconds: args.ttlSeconds,
      mountRoot: args.mountRoot,
      mountSub: args.mountSub,
      unsavedSince: args.unsavedSince,
    });

    return true;
  },
});

// A release kept the machine for its unsaved writes: the next sweep tries again. Answers when
// that first happened; a run that uses the machine since clears it.
export const markSandboxUnsaved = internalMutation({
  args: {
    provider: sandboxProviderValidator,
    reservationKey: v.string(),
    externalId: v.string(),
  },
  returns: v.number(),
  handler: async (ctx, args): Promise<number> => {
    const now = Date.now();
    const row = await ctx.db
      .query("sandboxReservations")
      .withIndex("by_provider_and_reservationKey", (q) =>
        q
          .eq("provider", args.provider)
          .eq("reservationKey", args.reservationKey),
      )
      .unique();
    if (row?.externalId !== args.externalId) return now;
    const since = row.unsavedSince ?? now;
    await ctx.db.patch(row._id, {
      expiresAt: reservationExpiresAt(row.ttlSeconds, since),
      unsavedSince: since,
    });

    return since;
  },
});

export const saveSandboxReservation = internalMutation({
  args: {
    provider: sandboxProviderValidator,
    reservationKey: v.string(),
    externalId: v.string(),
    accountId: v.id("accounts"),
    ttlSeconds: v.optional(v.number()),
    mountRoot: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    await requireActiveAccount(ctx, args.accountId);
    const row = await ctx.db
      .query("sandboxReservations")
      .withIndex("by_provider_and_reservationKey", (q) =>
        q
          .eq("provider", args.provider)
          .eq("reservationKey", args.reservationKey),
      )
      .unique();
    if (
      !row ||
      row.accountId !== args.accountId ||
      row.externalId !== args.externalId
    ) {
      return null;
    }
    await ctx.db.patch(row._id, {
      expiresAt: reservationExpiresAt(args.ttlSeconds ?? row.ttlSeconds),
      unsavedSince: undefined,
      mountRoot: row.mountRoot ?? args.mountRoot,
    });

    return null;
  },
});

// Unclearable rows must not hold the head of the `by_expiresAt` page. No active-account
// guard: a suspended account's rows are exactly the ones that would block it forever.
export const deferSandboxReservations = internalMutation({
  args: {
    accountId: v.id("accounts"),
    reservations: v.array(
      v.object({
        provider: sandboxProviderValidator,
        reservationKey: v.string(),
      }),
    ),
  },
  returns: v.number(),
  handler: async (ctx, args): Promise<number> => {
    let deferred = 0;
    for (const reservation of args.reservations) {
      const row = await ctx.db
        .query("sandboxReservations")
        .withIndex("by_provider_and_reservationKey", (q) =>
          q
            .eq("provider", reservation.provider)
            .eq("reservationKey", reservation.reservationKey),
        )
        .unique();
      if (!row || row.accountId !== args.accountId) continue;
      await ctx.db.patch(row._id, {
        expiresAt: reservationExpiresAt(row.ttlSeconds, row.unsavedSince),
      });
      deferred += 1;
    }

    return deferred;
  },
});

// True hands the caller the machine's teardown; a key no row names is unreachable by any run.
export const deleteSandboxReservation = internalMutation({
  args: {
    provider: sandboxProviderValidator,
    reservationKey: v.string(),
    expectedExternalId: v.optional(v.string()),
    onlyExpired: v.optional(v.boolean()),
    accountId: v.id("accounts"),
  },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    await requireActiveAccount(ctx, args.accountId);
    const row = await ctx.db
      .query("sandboxReservations")
      .withIndex("by_provider_and_reservationKey", (q) =>
        q
          .eq("provider", args.provider)
          .eq("reservationKey", args.reservationKey),
      )
      .unique();
    if (!row) return true;
    if (
      row.accountId !== args.accountId ||
      (args.expectedExternalId !== undefined &&
        row.externalId !== args.expectedExternalId) ||
      (args.onlyExpired === true &&
        row.expiresAt >= Math.floor(Date.now() / 1000))
    ) {
      return false;
    }
    await ctx.db.delete(row._id);

    return true;
  },
});

// Claims and sandbox reservations carry no agent, so only deleteAccountRuntimeData drops them.
export const deleteAgentRuntimeData = internalMutation({
  args: {
    accountId: v.id("accounts"),
    agentId: v.string(),
  },
  returns: v.object({
    conversationsDeleted: v.number(),
    coordinatorDeleted: v.number(),
    ingressDeleted: v.number(),
    applicationDeleted: v.number(),
    harnessSessionDeleted: v.number(),
    asyncAgentResultDeleted: v.number(),
    asyncToolResultDeleted: v.number(),
    totalDeleted: v.number(),
  }),
  handler: async (ctx, args) => {
    const prefix = `acct:${args.accountId}:agent:${args.agentId}:`;
    const prefixEnd = `${prefix}\uffff`;
    const conversationRows = await ctx.db
      .query("runtimeConversationEvents")
      .withIndex("by_conversationKey_and_cursor", (q) =>
        q.gte("conversationKey", prefix).lt("conversationKey", prefixEnd),
      )
      .take(RUNTIME_DELETE_BATCH_SIZE);
    const coordinatorRows = await ctx.db
      .query("runtimeConversationCoordinators")
      .withIndex("by_conversationKey", (q) =>
        q.gte("conversationKey", prefix).lt("conversationKey", prefixEnd),
      )
      .take(RUNTIME_DELETE_BATCH_SIZE);
    const ingressRows = await ctx.db
      .query("runtimeIngressEnvelopes")
      .withIndex("by_conversationKey_and_status_and_sequence", (q) =>
        q.gte("conversationKey", prefix).lt("conversationKey", prefixEnd),
      )
      .take(RUNTIME_DELETE_BATCH_SIZE);
    const applicationRows = await ctx.db
      .query("runtimeIngressApplications")
      .withIndex("by_conversationKey_and_createdAt", (q) =>
        q.gte("conversationKey", prefix).lt("conversationKey", prefixEnd),
      )
      .take(RUNTIME_DELETE_BATCH_SIZE);
    const harnessSessionRows = await ctx.db
      .query("runtimeHarnessSessions")
      .withIndex("by_conversationKey", (q) =>
        q.gte("conversationKey", prefix).lt("conversationKey", prefixEnd),
      )
      .take(RUNTIME_DELETE_BATCH_SIZE);
    const harnessEntries = await takeHarnessEntryBatch(
      ctx.db
        .query("runtimeHarnessSessionEntries")
        .withIndex("by_conversationKey_and_sessionId_and_sequence", (q) =>
          q.gte("conversationKey", prefix).lt("conversationKey", prefixEnd),
        ),
    );
    const harnessEntryRows = harnessEntries.batch;
    const asyncAgentRows = await ctx.db
      .query("runtimeAsyncAgentResults")
      .withIndex("by_conversationKey", (q) =>
        q.gte("conversationKey", prefix).lt("conversationKey", prefixEnd),
      )
      .take(RUNTIME_DELETE_BATCH_SIZE);
    const asyncToolRows = await ctx.db
      .query("runtimeAsyncToolResults")
      .withIndex("by_conversationKey_and_toolName_and_status", (q) =>
        q.gte("conversationKey", prefix).lt("conversationKey", prefixEnd),
      )
      .take(RUNTIME_DELETE_BATCH_SIZE);
    for (const row of [
      ...conversationRows,
      ...coordinatorRows,
      ...ingressRows,
      ...applicationRows,
      ...harnessEntryRows,
      ...asyncAgentRows,
      ...asyncToolRows,
    ])
      await ctx.db.delete(row._id);
    for (const row of harnessSessionRows) await deleteHarnessSession(ctx, row);
    if (
      [
        conversationRows,
        coordinatorRows,
        ingressRows,
        applicationRows,
        harnessSessionRows,
        asyncAgentRows,
        asyncToolRows,
      ].some((batch) => batch.length === RUNTIME_DELETE_BATCH_SIZE) ||
      harnessEntries.full
    ) {
      await ctx.scheduler.runAfter(
        0,
        internal.runtime.deleteAgentRuntimeData,
        args,
      );
    }

    return {
      conversationsDeleted: conversationRows.length,
      coordinatorDeleted: coordinatorRows.length,
      ingressDeleted: ingressRows.length,
      applicationDeleted: applicationRows.length,
      harnessSessionDeleted:
        harnessSessionRows.length + harnessEntryRows.length,
      asyncAgentResultDeleted: asyncAgentRows.length,
      asyncToolResultDeleted: asyncToolRows.length,
      totalDeleted:
        conversationRows.length +
        coordinatorRows.length +
        ingressRows.length +
        applicationRows.length +
        harnessSessionRows.length +
        harnessEntryRows.length +
        asyncAgentRows.length +
        asyncToolRows.length,
    };
  },
});

// No active-account guard: disabled and already-removed accounts are purged too.
export const deleteAccountRuntimeData = internalMutation({
  args: { accountId: v.id("accounts") },
  returns: v.object({
    conversationsDeleted: v.number(),
    processedEventsDeleted: v.number(),
    asyncAgentResultDeleted: v.number(),
    asyncToolResultDeleted: v.number(),
    harnessSessionDeleted: v.number(),
    sandboxReservationDeleted: v.number(),
    totalDeleted: v.number(),
  }),
  handler: async (ctx, args) => {
    const conversationRows = await ctx.db
      .query("runtimeConversationEvents")
      .withIndex("by_accountId", (q) => q.eq("accountId", args.accountId))
      .take(100);
    const claimRows = await ctx.db
      .query("runtimeClaims")
      .withIndex("by_accountId", (q) => q.eq("accountId", args.accountId))
      .take(100);
    const coordinatorRows = await ctx.db
      .query("runtimeConversationCoordinators")
      .withIndex("by_accountId", (q) => q.eq("accountId", args.accountId))
      .take(100);
    const ingressRows = await ctx.db
      .query("runtimeIngressEnvelopes")
      .withIndex("by_accountId_and_runId", (q) =>
        q.eq("accountId", args.accountId),
      )
      .take(100);
    const applicationRows = await ctx.db
      .query("runtimeIngressApplications")
      .withIndex("by_accountId", (q) => q.eq("accountId", args.accountId))
      .take(100);
    const agentRows = await ctx.db
      .query("runtimeAsyncAgentResults")
      .withIndex("by_accountId", (q) => q.eq("accountId", args.accountId))
      .take(100);
    const harnessSessionRows = await ctx.db
      .query("runtimeHarnessSessions")
      .withIndex("by_accountId", (q) => q.eq("accountId", args.accountId))
      .take(100);
    const { batch: harnessEntryRows } = await takeHarnessEntryBatch(
      ctx.db
        .query("runtimeHarnessSessionEntries")
        .withIndex("by_accountId", (q) => q.eq("accountId", args.accountId)),
    );
    const toolRows = await ctx.db
      .query("runtimeAsyncToolResults")
      .withIndex("by_accountId", (q) => q.eq("accountId", args.accountId))
      .take(100);
    const reservationRows = await ctx.db
      .query("sandboxReservations")
      .withIndex("by_accountId", (q) => q.eq("accountId", args.accountId))
      .take(100);
    for (const row of [
      ...conversationRows,
      ...claimRows,
      ...coordinatorRows,
      ...ingressRows,
      ...applicationRows,
      ...harnessEntryRows,
      ...agentRows,
      ...toolRows,
      ...reservationRows,
    ])
      await ctx.db.delete(row._id);
    for (const row of harnessSessionRows) await deleteHarnessSession(ctx, row);

    return {
      conversationsDeleted: conversationRows.length,
      processedEventsDeleted:
        claimRows.length +
        coordinatorRows.length +
        ingressRows.length +
        applicationRows.length,
      asyncAgentResultDeleted: agentRows.length,
      asyncToolResultDeleted: toolRows.length,
      harnessSessionDeleted:
        harnessSessionRows.length + harnessEntryRows.length,
      sandboxReservationDeleted: reservationRows.length,
      totalDeleted:
        conversationRows.length +
        claimRows.length +
        coordinatorRows.length +
        ingressRows.length +
        applicationRows.length +
        harnessSessionRows.length +
        harnessEntryRows.length +
        agentRows.length +
        toolRows.length +
        reservationRows.length,
    };
  },
});

// No active-account guard. `sandboxReservations` is core's sweeper's: provider first, row second.
export const pruneExpired = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx): Promise<number> => {
    const now = Math.floor(Date.now() / 1000);
    const claims = await ctx.db
      .query("runtimeClaims")
      .withIndex("by_expiresAt", (q) => q.lt("expiresAt", now))
      .take(100);
    const agentResults = await ctx.db
      .query("runtimeAsyncAgentResults")
      .withIndex("by_expiresAt", (q) => q.lt("expiresAt", now))
      .take(100);
    const toolResults = await ctx.db
      .query("runtimeAsyncToolResults")
      .withIndex("by_expiresAt", (q) => q.lt("expiresAt", now))
      .take(100);
    const rows = [...claims, ...agentResults, ...toolResults];
    for (const row of rows) await ctx.db.delete(row._id);
    if (
      [claims, agentResults, toolResults].some((batch) => batch.length === 100)
    ) {
      await ctx.scheduler.runAfter(0, internal.runtime.pruneExpired, {});
    }

    return rows.length;
  },
});

export async function deleteHarnessSession(
  ctx: MutationCtx,
  row: Doc<"runtimeHarnessSessions">,
): Promise<void> {
  if (row.checkpointId) await ctx.storage.delete(row.checkpointId);
  await ctx.db.delete(row._id);
}

// Deletes one batch of a conversation's harness entries; true when more may remain.
export async function deleteHarnessSessionEntries(
  ctx: MutationCtx,
  conversationKey: string,
): Promise<boolean> {
  const { batch, full } = await takeHarnessEntryBatch(
    ctx.db
      .query("runtimeHarnessSessionEntries")
      .withIndex("by_conversationKey_and_sessionId_and_sequence", (q) =>
        q.eq("conversationKey", conversationKey),
      ),
  );
  for (const row of batch) await ctx.db.delete(row._id);

  return full;
}

function claimKeyForAccount(accountId: string, key: string): string {
  if (!key.startsWith("acct:")) {
    return `acct:${accountId}:claim:${key}`;
  }
  if (accountIdFromKey(key) !== accountId) {
    throw new Error("Runtime claim key does not belong to accountId");
  }

  return key;
}

function constantTimeDigestEqual(actual: string, expected: string): boolean {
  let difference = actual.length ^ expected.length;
  for (let index = 0; index < expected.length; index += 1) {
    difference |= (actual.charCodeAt(index) || 0) ^ expected.charCodeAt(index);
  }

  return difference === 0;
}

function hideCompletionTokenHash<T extends { completionTokenHash?: string }>(
  row: T,
): Omit<T, "completionTokenHash"> {
  const { completionTokenHash: _hidden, ...publicRow } = row;

  return publicRow;
}

// Reading a job keeps its machine up, so `renew` stops the sweeper from releasing it as idle.
async function reservedUntil(
  ctx: MutationCtx,
  sandbox: Infer<typeof reservedSandboxValidator>,
  renew: boolean,
): Promise<number | undefined> {
  const row = await reservationRow(ctx, sandbox);
  if (row?.externalId !== sandbox.externalId) return undefined;
  if (!renew) return row.expiresAt;
  const expiresAt = reservationExpiresAt(row.ttlSeconds, row.unsavedSince);
  await ctx.db.patch(row._id, { expiresAt: expiresAt });

  return expiresAt;
}

// A machine kept for unsaved writes gets the least, so each sweep tries it again.
function reservationExpiresAt(
  ttlSeconds: number | undefined,
  unsavedSince?: number,
): number {
  if (unsavedSince) return reservationExpiresAt(0);
  const ttl = Math.min(
    Math.max(ttlSeconds ?? SANDBOX_RESERVATION_TTL_SECONDS, 60),
    SANDBOX_RESERVATION_TTL_SECONDS,
  );

  return Math.floor(Date.now() / 1000) + ttl;
}

export async function sandboxStillReserved(
  ctx: MutationCtx,
  sandbox: Infer<typeof reservedSandboxValidator>,
): Promise<boolean> {
  const row = await reservationRow(ctx, sandbox);

  return row?.externalId === sandbox.externalId;
}

function reservationRow(
  ctx: QueryCtx,
  sandbox: Infer<typeof reservedSandboxValidator>,
): Promise<Doc<"sandboxReservations"> | null> {
  return ctx.db
    .query("sandboxReservations")
    .withIndex("by_provider_and_reservationKey", (q) =>
      q
        .eq("provider", sandbox.provider)
        .eq("reservationKey", sandbox.reservationKey),
    )
    .unique();
}

// No resume of an inactive account can be admitted, so recovery sweeps skip its rows.
async function activeAccountRows<T extends { accountId: Id<"accounts"> }>(
  ctx: QueryCtx,
  rows: T[],
): Promise<T[]> {
  const page: T[] = [];
  for (const row of rows) {
    if (await isAccountActive(ctx, row.accountId)) page.push(row);
  }

  return page;
}

async function isAccountActive(
  ctx: QueryCtx,
  accountId: Id<"accounts">,
): Promise<boolean> {
  return (await ctx.db.get(accountId))?.status === "active";
}
