// Raw counts only: the dashboard prices them at render from `modelPrices/crawl.ts` rates.

import { v, type Infer } from "convex/values";
import type { FunctionReference } from "convex/server";
import type { Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { appendAuditEvent, auditDetailsJson } from "./model/auditEvents";
import { principalLinkValidator } from "./model/principal";

const TASK_USAGE_PRUNE_BATCH_SIZE = 100;
const TASK_USAGE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const AGENT_RUN_HOURS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const USAGE_GRAIN_MS: Record<UsageGrain, number> = {
  "5m": 5 * 60 * 1000,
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
  handler: async (ctx): Promise<number> =>
    await pruneBefore(
      ctx,
      "taskUsage",
      Date.now() - TASK_USAGE_RETENTION_MS,
      internal.usage.pruneExpiredTaskUsage,
    ),
});

export const pruneExpiredAgentRunHours = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx): Promise<number> =>
    await pruneBefore(
      ctx,
      "agentRunHours",
      Date.now() - AGENT_RUN_HOURS_RETENTION_MS,
      internal.usage.pruneExpiredAgentRunHours,
    ),
});

async function pruneBefore(
  ctx: MutationCtx,
  table: "taskUsage" | "agentRunHours",
  cutoff: number,
  self: FunctionReference<
    "mutation",
    "internal",
    Record<string, never>,
    number
  >,
): Promise<number> {
  const rows = await ctx.db
    .query(table)
    .withIndex("by_creation_time", (q) => q.lt("_creationTime", cutoff))
    .take(TASK_USAGE_PRUNE_BATCH_SIZE);
  for (const row of rows) await ctx.db.delete(row._id);
  if (rows.length === TASK_USAGE_PRUNE_BATCH_SIZE) {
    await ctx.scheduler.runAfter(0, self, {});
  }

  return rows.length;
}

const taskUsageItem = v.object({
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
});
type TaskUsageItem = Infer<typeof taskUsageItem>;

export const recordTaskUsageBatch = internalMutation({
  args: {
    accountId: v.id("accounts"),
    items: v.array(taskUsageItem),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    await recordAccountTaskUsageItems(ctx, args.accountId, args.items);

    return null;
  },
});

async function foldAgentRunHour(
  ctx: MutationCtx,
  run: {
    accountId: Id<"accounts">;
    endpointId: string;
    agentId: string;
    bucketStart: number;
    completed: number;
    failed: number;
    lastFinishedAt: number;
  },
): Promise<void> {
  const existing = await ctx.db
    .query("agentRunHours")
    .withIndex("by_accountId_endpointId_bucketStart_agentId", (q) =>
      q
        .eq("accountId", run.accountId)
        .eq("endpointId", run.endpointId)
        .eq("bucketStart", run.bucketStart)
        .eq("agentId", run.agentId),
    )
    .unique();

  if (existing) {
    await ctx.db.patch(existing._id, {
      completed: existing.completed + run.completed,
      failed: existing.failed + run.failed,
      lastFinishedAt: Math.max(existing.lastFinishedAt, run.lastFinishedAt),
    });
  } else {
    await ctx.db.insert("agentRunHours", {
      accountId: run.accountId,
      endpointId: run.endpointId,
      agentId: run.agentId,
      bucketStart: run.bucketStart,
      completed: run.completed,
      failed: run.failed,
      lastFinishedAt: run.lastFinishedAt,
    });
  }
}

const USAGE_GRAINS: readonly UsageGrain[] = ["5m", "hour", "day"];

async function recordAccountTaskUsageItems(
  ctx: MutationCtx,
  accountId: Id<"accounts">,
  items: readonly TaskUsageItem[],
): Promise<void> {
  const seen = new Set<string>();
  const uniqueItems: TaskUsageItem[] = [];
  for (const item of items) {
    if (seen.has(item.taskId)) continue;
    seen.add(item.taskId);
    uniqueItems.push(item);
  }
  const existingRows = await Promise.all(
    uniqueItems.map((item) =>
      ctx.db
        .query("taskUsage")
        .withIndex("by_accountId_and_taskId", (q) =>
          q.eq("accountId", accountId).eq("taskId", item.taskId),
        )
        .unique(),
    ),
  );
  const freshItems = uniqueItems.filter(
    (_item, index): boolean => existingRows[index] === null,
  );
  if (freshItems.length === 0) return;

  const rollupTargets = new Map<
    string,
    {
      endpointId: string;
      grain: UsageGrain;
      bucketStart: number;
      modelProvider: string;
      modelId: string;
      counters: RollupCounters;
    }
  >();
  const runHourTargets = new Map<
    string,
    {
      endpointId: string;
      agentId: string;
      bucketStart: number;
      completed: number;
      failed: number;
      lastFinishedAt: number;
    }
  >();

  await Promise.all(
    freshItems.map((item) => {
      let agentSandboxCpuUsec = 0;
      let toolSandboxCpuUsec = 0;
      for (const s of item.sandboxUsage) {
        if (s.role === "tool") {
          toolSandboxCpuUsec += s.cpuUsec;
        } else {
          agentSandboxCpuUsec += s.cpuUsec;
        }
      }
      for (const grain of USAGE_GRAINS) {
        const grainMs = USAGE_GRAIN_MS[grain];
        const bucketStart = Math.floor(item.finishedAt / grainMs) * grainMs;
        const key = `${item.endpointId}\0${grain}\0${bucketStart}\0${item.modelProvider}\0${item.modelId}`;
        const counters = {
          inputTokens: item.inputTokens,
          outputTokens: item.outputTokens,
          reasoningTokens: item.reasoningTokens,
          cachedInputTokens: item.cachedInputTokens,
          cacheWriteTokens: item.cacheWriteTokens,
          totalTokens: item.totalTokens,
          runtimeWallMs: item.runtimeWallMs,
          agentSandboxCpuUsec: agentSandboxCpuUsec,
          toolSandboxCpuUsec: toolSandboxCpuUsec,
          invocations: 1,
          modelCalls: item.stepCount,
        };
        const existing = rollupTargets.get(key);
        if (existing) {
          existing.counters = addCounters(existing.counters, counters);
        } else {
          rollupTargets.set(key, {
            endpointId: item.endpointId,
            grain: grain,
            bucketStart: bucketStart,
            modelProvider: item.modelProvider,
            modelId: item.modelId,
            counters: counters,
          });
        }
      }

      // A pass with no model step (/compact, a slash command) is not a run.
      if (!item.waiting && (item.status === "failed" || item.stepCount > 0)) {
        const hourStart =
          Math.floor(item.finishedAt / USAGE_GRAIN_MS.hour) *
          USAGE_GRAIN_MS.hour;
        const runKey = `${item.endpointId}\0${hourStart}\0${item.agentId}`;
        const existingRun = runHourTargets.get(runKey);
        const completed = item.status === "completed" ? 1 : 0;
        const failed = item.status === "failed" ? 1 : 0;
        if (existingRun) {
          existingRun.completed += completed;
          existingRun.failed += failed;
          existingRun.lastFinishedAt = Math.max(
            existingRun.lastFinishedAt,
            item.finishedAt,
          );
        } else {
          runHourTargets.set(runKey, {
            endpointId: item.endpointId,
            agentId: item.agentId,
            bucketStart: hourStart,
            completed: completed,
            failed: failed,
            lastFinishedAt: item.finishedAt,
          });
        }
      }

      return ctx.db.insert("taskUsage", {
        accountId: accountId,
        endpointId: item.endpointId,
        agentId: item.agentId,
        conversationKey: item.conversationKey,
        taskId: item.taskId,
        modelProvider: item.modelProvider,
        modelId: item.modelId,
        finishedAt: item.finishedAt,
        durationMs: item.durationMs,
        status: item.status,
        inputTokens: item.inputTokens,
        outputTokens: item.outputTokens,
        reasoningTokens: item.reasoningTokens,
        cachedInputTokens: item.cachedInputTokens,
        cacheWriteTokens: item.cacheWriteTokens,
        totalTokens: item.totalTokens,
        runtimeKind: item.runtimeKind,
        runtimeWallMs: item.runtimeWallMs,
        runtimeMemoryMb: item.runtimeMemoryMb,
        sandboxUsage: item.sandboxUsage,
        stepCount: item.stepCount,
        toolCallCount: item.toolCallCount,
        inputPreview: item.inputPreview,
      });
    }),
  );

  await Promise.all([
    ...[...rollupTargets.values()].map((target) =>
      foldRollupBucket(ctx, { accountId: accountId, ...target }),
    ),
    ...[...runHourTargets.values()].map((run) =>
      foldAgentRunHour(ctx, { accountId: accountId, ...run }),
    ),
  ]);

  // Audit chain is strictly sequential by hash head, so append in order.
  for (const item of freshItems) {
    const { eventId, traceId } = taskIdParts(item.taskId);
    await appendAuditEvent(ctx.db, {
      accountId: accountId,
      traceId: traceId,
      actor: {
        kind: "agent",
        agentId: item.agentId,
        chain: item.principalChain,
      },
      action: "run.completed",
      resource: { kind: "run", id: eventId },
      summary: `Run ${item.status} after ${item.durationMs}ms`,
      detailsJson: auditDetailsJson({
        status: item.status,
        startedAt: item.finishedAt - item.durationMs,
        durationMs: item.durationMs,
        modelProvider: item.modelProvider,
        modelId: item.modelId,
        stepCount: item.stepCount,
        toolCallCount: item.toolCallCount,
        inputTokens: item.inputTokens,
        outputTokens: item.outputTokens,
        totalTokens: item.totalTokens,
      }),
    });
  }
}

async function foldRollupBucket(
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
      ...addCounters(existing, target.counters),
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
      ...target.counters,
      updatedAt: Date.now(),
    });
  }
}

function addCounters(a: RollupCounters, b: RollupCounters): RollupCounters {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    runtimeWallMs: a.runtimeWallMs + b.runtimeWallMs,
    agentSandboxCpuUsec: a.agentSandboxCpuUsec + b.agentSandboxCpuUsec,
    toolSandboxCpuUsec: a.toolSandboxCpuUsec + b.toolSandboxCpuUsec,
    invocations: a.invocations + b.invocations,
    modelCalls: a.modelCalls + b.modelCalls,
  };
}
