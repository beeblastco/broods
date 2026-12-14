// Raw counts only: the dashboard prices them at render from `modelPrices/crawl.ts` rates.

import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { appendAuditEvent, auditDetailsJson } from "./model/auditEvents";
import { principalLinkValidator } from "./model/principal";

const TASK_USAGE_PRUNE_BATCH_SIZE = 100;
const TASK_USAGE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const AGENT_RUN_HOURS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export const USAGE_BIN_MS = 5 * 60 * 1000;

export const USAGE_GRAIN_MS: Record<UsageGrain, number> = {
  "5m": USAGE_BIN_MS,
  hour: 60 * 60 * 1000,
  day: 24 * 60 * 60 * 1000,
};

export type UsageGrain = "5m" | "hour" | "day";

export function taskIdParts(taskId: string): {
  eventId: string;
  traceId: string | undefined;
} {
  const separator = taskId.lastIndexOf("#");
  if (separator === -1) return { eventId: taskId, traceId: undefined };

  return {
    eventId: taskId.slice(0, separator),
    traceId: taskId.slice(separator + 1) || undefined,
  };
}

type RollupCounters = {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  runtimeWallMs: number;
  agentSandboxCpuUsec: number;
  toolSandboxCpuUsec: number;
  invocations: number;
  modelCalls: number;
};

// Retry dedup plus the Usage tab's task list; counts also live in `usageRollups`.
export const pruneExpiredTaskUsage = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx): Promise<number> => {
    const cutoff = Date.now() - TASK_USAGE_RETENTION_MS;
    const rows = await ctx.db
      .query("taskUsage")
      .withIndex("by_creation_time", (q) => q.lt("_creationTime", cutoff))
      .take(TASK_USAGE_PRUNE_BATCH_SIZE);
    for (const row of rows) await ctx.db.delete(row._id);
    if (rows.length === TASK_USAGE_PRUNE_BATCH_SIZE) {
      await ctx.scheduler.runAfter(0, internal.usage.pruneExpiredTaskUsage, {});
    }

    return rows.length;
  },
});

export const pruneExpiredAgentRunHours = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx): Promise<number> => {
    const cutoff = Date.now() - AGENT_RUN_HOURS_RETENTION_MS;
    const rows = await ctx.db
      .query("agentRunHours")
      .withIndex("by_creation_time", (q) => q.lt("_creationTime", cutoff))
      .take(TASK_USAGE_PRUNE_BATCH_SIZE);
    for (const row of rows) await ctx.db.delete(row._id);
    if (rows.length === TASK_USAGE_PRUNE_BATCH_SIZE) {
      await ctx.scheduler.runAfter(
        0,
        internal.usage.pruneExpiredAgentRunHours,
        {},
      );
    }

    return rows.length;
  },
});

export const recordTaskUsage = internalMutation({
  args: {
    accountId: v.id("accounts"),
    endpointId: v.string(),
    agentId: v.string(),
    principalChain: v.optional(v.array(principalLinkValidator)),
    conversationKey: v.string(),
    taskId: v.string(),
    waiting: v.optional(v.boolean()),
    modelProvider: v.string(),
    modelId: v.string(),
    finishedAt: v.number(),
    durationMs: v.number(),
    status: v.union(v.literal("completed"), v.literal("failed")),
    inputTokens: v.number(),
    outputTokens: v.number(),
    reasoningTokens: v.number(),
    cachedInputTokens: v.number(),
    cacheWriteTokens: v.number(),
    totalTokens: v.number(),
    runtimeKind: v.string(),
    runtimeWallMs: v.number(),
    runtimeMemoryMb: v.number(),
    sandboxUsage: v.array(
      v.object({
        type: v.string(),
        role: v.union(v.literal("agent"), v.literal("tool")),
        toolName: v.optional(v.string()),
        cpuUsec: v.number(),
      }),
    ),
    stepCount: v.number(),
    toolCallCount: v.number(),
    inputPreview: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    // A retry after a lost reply must not double-fold the rollups. Keyed by account too,
    // so one tenant's taskId cannot suppress another's usage.
    const already = await ctx.db
      .query("taskUsage")
      .withIndex("by_accountId_and_taskId", (q) =>
        q.eq("accountId", args.accountId).eq("taskId", args.taskId),
      )
      .unique();
    if (already) {
      return null;
    }

    let agentSandboxCpuUsec = 0;
    let toolSandboxCpuUsec = 0;
    for (const s of args.sandboxUsage) {
      if (s.role === "tool") {
        toolSandboxCpuUsec += s.cpuUsec;
      } else {
        agentSandboxCpuUsec += s.cpuUsec;
      }
    }

    await ctx.db.insert("taskUsage", {
      accountId: args.accountId,
      endpointId: args.endpointId,
      agentId: args.agentId,
      conversationKey: args.conversationKey,
      taskId: args.taskId,
      modelProvider: args.modelProvider,
      modelId: args.modelId,
      finishedAt: args.finishedAt,
      durationMs: args.durationMs,
      status: args.status,
      inputTokens: args.inputTokens,
      outputTokens: args.outputTokens,
      reasoningTokens: args.reasoningTokens,
      cachedInputTokens: args.cachedInputTokens,
      cacheWriteTokens: args.cacheWriteTokens,
      totalTokens: args.totalTokens,
      runtimeKind: args.runtimeKind,
      runtimeWallMs: args.runtimeWallMs,
      runtimeMemoryMb: args.runtimeMemoryMb,
      sandboxUsage: args.sandboxUsage,
      stepCount: args.stepCount,
      toolCallCount: args.toolCallCount,
      inputPreview: args.inputPreview,
    });

    const counters: RollupCounters = {
      inputTokens: args.inputTokens,
      outputTokens: args.outputTokens,
      reasoningTokens: args.reasoningTokens,
      cachedInputTokens: args.cachedInputTokens,
      cacheWriteTokens: args.cacheWriteTokens,
      totalTokens: args.totalTokens,
      runtimeWallMs: args.runtimeWallMs,
      agentSandboxCpuUsec: agentSandboxCpuUsec,
      toolSandboxCpuUsec: toolSandboxCpuUsec,
      invocations: 1,
      modelCalls: args.stepCount,
    };
    const grains: UsageGrain[] = ["5m", "hour", "day"];
    for (const grain of grains) {
      const grainMs = USAGE_GRAIN_MS[grain];
      await foldRollupBucket(ctx, {
        accountId: args.accountId,
        endpointId: args.endpointId,
        grain: grain,
        bucketStart: Math.floor(args.finishedAt / grainMs) * grainMs,
        modelProvider: args.modelProvider,
        modelId: args.modelId,
        counters: counters,
      });
    }

    // A pass with no model step (/compact, a slash command) is not a run.
    if (!args.waiting && (args.status === "failed" || args.stepCount > 0)) {
      await foldAgentRunHour(ctx, args);
    }

    // Same transaction as the usage: one mutation per turn. Input and preview stay off it.
    const { eventId, traceId } = taskIdParts(args.taskId);
    await appendAuditEvent(ctx.db, {
      accountId: args.accountId,
      traceId: traceId,
      actor: {
        kind: "agent",
        agentId: args.agentId,
        chain: args.principalChain,
      },
      action: "run.completed",
      resource: { kind: "run", id: eventId },
      summary: `Run ${args.status} after ${args.durationMs}ms`,
      detailsJson: auditDetailsJson({
        status: args.status,
        startedAt: args.finishedAt - args.durationMs,
        durationMs: args.durationMs,
        modelProvider: args.modelProvider,
        modelId: args.modelId,
        stepCount: args.stepCount,
        toolCallCount: args.toolCallCount,
        inputTokens: args.inputTokens,
        outputTokens: args.outputTokens,
        totalTokens: args.totalTokens,
      }),
    });

    return null;
  },
});

async function foldAgentRunHour(
  ctx: MutationCtx,
  run: {
    accountId: Id<"accounts">;
    endpointId: string;
    agentId: string;
    finishedAt: number;
    status: "completed" | "failed";
  },
): Promise<void> {
  const bucketStart =
    Math.floor(run.finishedAt / USAGE_GRAIN_MS.hour) * USAGE_GRAIN_MS.hour;
  const existing = await ctx.db
    .query("agentRunHours")
    .withIndex("by_accountId_endpointId_bucketStart_agentId", (q) =>
      q
        .eq("accountId", run.accountId)
        .eq("endpointId", run.endpointId)
        .eq("bucketStart", bucketStart)
        .eq("agentId", run.agentId),
    )
    .unique();
  const completed = run.status === "completed" ? 1 : 0;
  const failed = run.status === "failed" ? 1 : 0;

  if (existing) {
    await ctx.db.patch(existing._id, {
      completed: existing.completed + completed,
      failed: existing.failed + failed,
      lastFinishedAt: Math.max(existing.lastFinishedAt, run.finishedAt),
    });
  } else {
    await ctx.db.insert("agentRunHours", {
      accountId: run.accountId,
      endpointId: run.endpointId,
      agentId: run.agentId,
      bucketStart: bucketStart,
      completed: completed,
      failed: failed,
      lastFinishedAt: run.finishedAt,
    });
  }
}

export async function foldRollupBucket(
  ctx: MutationCtx,
  target: {
    accountId: Id<"accounts">;
    endpointId: string;
    grain: UsageGrain;
    bucketStart: number;
    modelProvider: string;
    modelId: string;
    counters: RollupCounters;
  },
): Promise<void> {
  const existing = await ctx.db
    .query("usageRollups")
    .withIndex(
      "by_accountId_endpointId_grain_bucketStart_modelProvider_modelId",
      (q) =>
        q
          .eq("accountId", target.accountId)
          .eq("endpointId", target.endpointId)
          .eq("grain", target.grain)
          .eq("bucketStart", target.bucketStart)
          .eq("modelProvider", target.modelProvider)
          .eq("modelId", target.modelId),
    )
    .unique();

  if (existing) {
    await ctx.db.patch(existing._id, {
      inputTokens: existing.inputTokens + target.counters.inputTokens,
      outputTokens: existing.outputTokens + target.counters.outputTokens,
      reasoningTokens:
        existing.reasoningTokens + target.counters.reasoningTokens,
      cachedInputTokens:
        existing.cachedInputTokens + target.counters.cachedInputTokens,
      cacheWriteTokens:
        existing.cacheWriteTokens + target.counters.cacheWriteTokens,
      totalTokens: existing.totalTokens + target.counters.totalTokens,
      runtimeWallMs: existing.runtimeWallMs + target.counters.runtimeWallMs,
      agentSandboxCpuUsec:
        existing.agentSandboxCpuUsec + target.counters.agentSandboxCpuUsec,
      toolSandboxCpuUsec:
        existing.toolSandboxCpuUsec + target.counters.toolSandboxCpuUsec,
      invocations: existing.invocations + target.counters.invocations,
      modelCalls: existing.modelCalls + target.counters.modelCalls,
      updatedAt: Date.now(),
    });
  } else {
    await ctx.db.insert("usageRollups", {
      accountId: target.accountId,
      endpointId: target.endpointId,
      grain: target.grain,
      bucketStart: target.bucketStart,
      modelProvider: target.modelProvider,
      modelId: target.modelId,
      inputTokens: target.counters.inputTokens,
      outputTokens: target.counters.outputTokens,
      reasoningTokens: target.counters.reasoningTokens,
      cachedInputTokens: target.counters.cachedInputTokens,
      cacheWriteTokens: target.counters.cacheWriteTokens,
      totalTokens: target.counters.totalTokens,
      runtimeWallMs: target.counters.runtimeWallMs,
      agentSandboxCpuUsec: target.counters.agentSandboxCpuUsec,
      toolSandboxCpuUsec: target.counters.toolSandboxCpuUsec,
      invocations: target.counters.invocations,
      modelCalls: target.counters.modelCalls,
      updatedAt: Date.now(),
    });
  }
}
