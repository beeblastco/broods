import { v, type Infer } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { internalQuery, query, type QueryCtx } from "./_generated/server";
import { activeDeployment } from "./agent/deployments";
import { authKit } from "./auth";
import { getCallerActiveOrgId, listProjects } from "./dashboardReads";
import { estimateModelTokenCost, priceLookupIds } from "./model/modelPricing";
import { forecastAmount, monthPace } from "./model/monthForecast";
import { getProjectStage } from "./model/ownership/stage";
import { resolveProjectStage } from "./model/projectScope";
import { projectEndpoints, type UsageEndpoint } from "./model/usageEndpoints";
import { modelPricesFields } from "./schema";
import { taskIdParts, type UsageGrain } from "./usage";

const RUN_WINDOW_MS = 24 * 60 * 60 * 1000;

const usageRange = v.union(
  v.literal("1h"),
  v.literal("3h"),
  v.literal("1d"),
  v.literal("7d"),
  v.literal("30d"),
  v.literal("1y"),
);

const usageBucket = v.object({
  bucketStart: v.number(),
  modelProvider: v.string(),
  modelId: v.string(),
  inputTokens: v.number(),
  outputTokens: v.number(),
  reasoningTokens: v.number(),
  cachedInputTokens: v.number(),
  cacheWriteTokens: v.number(),
  totalTokens: v.number(),
  invocations: v.number(),
  modelCalls: v.number(),
  runtimeWallMs: v.number(),
  agentSandboxCpuUsec: v.number(),
  toolSandboxCpuUsec: v.number(),
});

const runHour = v.object({
  start: v.number(),
  completed: v.number(),
  failed: v.number(),
});

type RunHour = Infer<typeof runHour>;

const modelRef = v.object({ modelProvider: v.string(), modelId: v.string() });

const usageModelRates = v.object({
  ...modelPricesFields.models.element.fields,
  modelProvider: v.string(),
});

const usageStats = v.object({
  range: usageRange,
  binSeconds: v.number(),
  startTimeMs: v.number(),
  endTimeMs: v.number(),
  buckets: v.array(usageBucket),
  rates: v.array(usageModelRates),
  totals: v.object({
    inputTokens: v.number(),
    outputTokens: v.number(),
    reasoningTokens: v.number(),
    cachedInputTokens: v.number(),
    cacheWriteTokens: v.number(),
    totalTokens: v.number(),
    invocations: v.number(),
    modelCalls: v.number(),
    runtimeWallMs: v.number(),
    agentSandboxCpuUsec: v.number(),
    toolSandboxCpuUsec: v.number(),
  }),
});

export const monthCost = v.object({
  month: v.string(),
  days: v.array(v.object({ day: v.string(), usd: v.number() })),
  soFarUsd: v.number(),
  forecastUsd: v.number(),
  unpricedModels: v.array(v.string()),
});

const DAY_SECONDS = 24 * 60 * 60;

const RANGE_CONFIG: Record<
  "1h" | "3h" | "1d" | "7d" | "30d" | "1y",
  { lookbackMs: number; binSeconds: number }
> = {
  "1h": { lookbackMs: 60 * 60 * 1000, binSeconds: 5 * 60 },
  "3h": { lookbackMs: 3 * 60 * 60 * 1000, binSeconds: 15 * 60 },
  "1d": { lookbackMs: 24 * 60 * 60 * 1000, binSeconds: 60 * 60 },
  "7d": { lookbackMs: 7 * 24 * 60 * 60 * 1000, binSeconds: 6 * 60 * 60 },
  "30d": { lookbackMs: 30 * 24 * 60 * 60 * 1000, binSeconds: 24 * 60 * 60 },
  "1y": { lookbackMs: 365 * 24 * 60 * 60 * 1000, binSeconds: 7 * 24 * 60 * 60 },
};

const USAGE_TASK_SCAN_TOTAL = 2000;
const USAGE_TASK_RETURN_LIMIT = 100;

const usageTask = v.object({
  traceId: v.union(v.string(), v.null()),
  agentId: v.string(),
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
  stepCount: v.number(),
  inputPreview: v.union(v.string(), v.null()),
});

type UsageBucketRow = {
  bucketStart: number;
  modelProvider: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  invocations: number;
  modelCalls: number;
  runtimeWallMs: number;
  agentSandboxCpuUsec: number;
  toolSandboxCpuUsec: number;
};

type UsageTotals = Omit<
  UsageBucketRow,
  "bucketStart" | "modelProvider" | "modelId"
>;

// For models the Usage tab sees running live, which have no usage row yet.
export const fetchModelRates = query({
  args: { models: v.array(modelRef) },
  returns: v.array(usageModelRates),
  handler: async (ctx, args) => {
    const authUser = await authKit.getAuthUser(ctx);
    if (!authUser) {
      throw new Error("User not found or not authenticated");
    }

    return await modelRates(ctx, args.models);
  },
});

/** The name of each deployed agent of a stage, by the agent id its runs carry. */
export const fetchAgentNames = query({
  args: {
    projectId: v.id("projects"),
    stageId: v.optional(v.id("stages")),
  },
  returns: v.array(v.object({ agentId: v.string(), name: v.string() })),
  handler: async (ctx, { projectId, stageId }) => {
    const authUser = await authKit.getAuthUser(ctx);
    if (!authUser) {
      throw new Error("User not found or not authenticated");
    }

    const stage = await getProjectStage(ctx, authUser.id, projectId, stageId);
    if (!stage) return [];

    const configs = await ctx.db
      .query("agentConfigs")
      .withIndex("by_projectId_and_stageId", (q) =>
        q.eq("projectId", projectId).eq("stageId", stage._id),
      )
      .collect();

    return configs.flatMap((config) =>
      config.agentId ? [{ agentId: config.agentId, name: config.name }] : [],
    );
  },
});

/** Finished runs per hour for each agent of a stage, for 24 hours from the hour `since`. */
export const fetchAgentRuns = query({
  args: {
    projectId: v.id("projects"),
    stageId: v.optional(v.id("stages")),
    since: v.number(),
  },
  returns: v.array(
    v.object({
      agentConfigId: v.id("agentConfigs"),
      agentId: v.union(v.string(), v.null()),
      name: v.string(),
      hours: v.array(runHour),
      lastFinishedAt: v.union(v.number(), v.null()),
    }),
  ),
  handler: async (ctx, { projectId, stageId, since }) => {
    const authUser = await authKit.getAuthUser(ctx);
    if (!authUser) {
      throw new Error("User not found or not authenticated");
    }

    const stage = await getProjectStage(ctx, authUser.id, projectId, stageId);
    if (!stage) return [];

    const configs = await ctx.db
      .query("agentConfigs")
      .withIndex("by_projectId_and_stageId", (q) =>
        q.eq("projectId", projectId).eq("stageId", stage._id),
      )
      .collect();
    const deployment = await activeDeployment(ctx, projectId, stage._id);
    const rows = deployment
      ? await collectAgentRunHours(ctx, deployment, since)
      : [];

    return configs.map((config) => {
      const own = rows.filter((row) => row.agentId === config.agentId);

      return {
        agentConfigId: config._id,
        agentId: config.agentId ?? null,
        name: config.name,
        hours: sumRunHours(own),
        lastFinishedAt:
          own.length > 0
            ? Math.max(...own.map((row) => row.lastFinishedAt))
            : null,
      };
    });
  },
});

/** Finished runs per hour for each project of the caller's organization, all stages together. */
export const fetchProjectRuns = query({
  args: { since: v.number() },
  returns: v.array(
    v.object({ projectId: v.id("projects"), hours: v.array(runHour) }),
  ),
  handler: async (ctx, { since }) => {
    const authUser = await authKit.getAuthUser(ctx);
    if (!authUser) {
      throw new Error("User not found or not authenticated");
    }

    const projects = await listProjects(
      ctx,
      await getCallerActiveOrgId(ctx, authUser.id),
    );

    return await Promise.all(
      projects.map(async (project) => {
        const endpoints = await projectEndpoints(ctx, authUser.id, project._id);
        const rows = await Promise.all(
          endpoints.map((endpoint) =>
            collectAgentRunHours(ctx, endpoint, since),
          ),
        );

        return { projectId: project._id, hours: sumRunHours(rows.flat()) };
      }),
    );
  },
});

export const fetchUsageStats = query({
  args: {
    projectId: v.id("projects"),
    stageId: v.optional(v.id("stages")),
    range: usageRange,
  },
  returns: usageStats,
  handler: async (ctx, args) => {
    const { projectId, stageId, range } = args;

    const authUser = await authKit.getAuthUser(ctx);
    if (!authUser) {
      throw new Error("User not found or not authenticated");
    }

    return await usageForEndpoints(
      ctx,
      await projectEndpoints(ctx, authUser.id, projectId, stageId),
      range,
    );
  },
});

/** `GET /v1/usage`: the route has already checked the caller against this account. */
export const usageForAccountStage = internalQuery({
  args: {
    accountId: v.id("accounts"),
    project: v.string(),
    stage: v.string(),
    range: usageRange,
  },
  returns: v.union(usageStats, v.null()),
  handler: async (ctx, { accountId, project, range, stage }) => {
    const account = await ctx.db.get(accountId);
    const scope = account
      ? await resolveProjectStage(ctx, account, project, stage)
      : null;
    const deployment = scope
      ? await activeDeployment(ctx, scope.projectDoc._id, scope.stageDoc._id)
      : null;

    return deployment
      ? await usageForEndpoints(ctx, [deployment], range)
      : null;
  },
});

// The Usage tab's "Cost this month": model tokens at public rates, carried to the month's end.
// Convex reruns a query on writes, not as time passes, so the client sends the hour.
export const fetchMonthCost = query({
  args: {
    projectId: v.id("projects"),
    stageId: v.optional(v.id("stages")),
    nowMs: v.number(),
  },
  returns: monthCost,
  handler: async (ctx, args) => {
    const authUser = await authKit.getAuthUser(ctx);
    if (!authUser) {
      throw new Error("User not found or not authenticated");
    }

    return await monthCostForEndpoints(
      ctx,
      await projectEndpoints(ctx, authUser.id, args.projectId, args.stageId),
      args.nowMs,
    );
  },
});

async function usageForEndpoints(
  ctx: QueryCtx,
  endpoints: UsageEndpoint[],
  range: Infer<typeof usageRange>,
): Promise<Infer<typeof usageStats>> {
  const cfg = RANGE_CONFIG[range];
  const nowMs = Date.now();
  const startMs = nowMs - cfg.lookbackMs;
  const base = {
    range: range,
    binSeconds: cfg.binSeconds,
    startTimeMs: startMs,
    endTimeMs: nowMs,
  };
  if (endpoints.length === 0) {
    return {
      ...base,
      buckets: [],
      rates: [],
      totals: {
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        invocations: 0,
        modelCalls: 0,
        runtimeWallMs: 0,
        agentSandboxCpuUsec: 0,
        toolSandboxCpuUsec: 0,
      },
    };
  }

  const grain = usageGrainForBinSeconds(cfg.binSeconds);
  const batches = await Promise.all(
    endpoints.map((endpoint) =>
      collectUsageRollups(ctx, endpoint, grain, startMs),
    ),
  );

  const { buckets, totals } = aggregateUsage(batches.flat(), cfg.binSeconds);
  const rates = await modelRates(ctx, buckets);

  return { ...base, buckets: buckets, rates: rates, totals: totals };
}

export async function monthCostForEndpoints(
  ctx: QueryCtx,
  endpoints: UsageEndpoint[],
  nowMs: number,
): Promise<Infer<typeof monthCost>> {
  const pace = monthPace(nowMs);
  const batches = await Promise.all(
    endpoints.map((endpoint) =>
      collectUsageRollups(ctx, endpoint, "day", pace.startMs, pace.endMs),
    ),
  );
  const { buckets } = aggregateUsage(batches.flat(), DAY_SECONDS);
  const rates = new Map(
    (await modelRates(ctx, buckets)).map((row) => [
      `${row.modelProvider}::${row.modelId}`,
      row,
    ]),
  );
  const byDay = new Map<string, number>();
  const unpriced = new Set<string>();
  for (const bucket of buckets) {
    const cost = estimateModelTokenCost(
      rates.get(`${bucket.modelProvider}::${bucket.modelId}`),
      bucket,
    );
    if (cost === null) {
      unpriced.add(bucket.modelId);
      continue;
    }
    const day = new Date(bucket.bucketStart).toISOString().slice(0, 10);
    byDay.set(day, (byDay.get(day) ?? 0) + cost.total);
  }
  const soFarUsd = [...byDay.values()].reduce((sum, usd) => sum + usd, 0);

  return {
    month: pace.month,
    days: [...byDay].map(([day, usd]) => ({ day: day, usd: usd })),
    soFarUsd: soFarUsd,
    forecastUsd: forecastAmount(soFarUsd, pace),
    unpricedModels: [...unpriced],
  };
}

// `taskUsage` is pruned after 90 days, so older bins list no tasks.
export const fetchUsageTasks = query({
  args: {
    projectId: v.id("projects"),
    stageId: v.optional(v.id("stages")),
    startMs: v.number(),
    endMs: v.number(),
    models: v.optional(v.array(v.string())),
  },
  returns: v.object({
    tasks: v.array(usageTask),
    truncated: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const authUser = await authKit.getAuthUser(ctx);
    if (!authUser) {
      throw new Error("User not found or not authenticated");
    }

    const endpoints = await projectEndpoints(
      ctx,
      authUser.id,
      args.projectId,
      args.stageId,
    );
    const models = args.models ? parseModelKeys(args.models) : undefined;
    // A range per endpoint and model keeps filtered-out models off Convex's read budget,
    // which is split across ranges; the one extra row read marks a range cut short.
    const scans = endpoints.flatMap((endpoint) =>
      (models ?? [undefined]).map((model) => ({
        endpoint: endpoint,
        model: model,
      })),
    );
    const perScan = Math.max(
      1,
      Math.floor(USAGE_TASK_SCAN_TOTAL / Math.max(1, scans.length)),
    );
    const batches = await Promise.all(
      scans.map((scan) =>
        collectUsageTasks(
          ctx,
          scan.endpoint,
          args.startMs,
          args.endMs,
          perScan + 1,
          scan.model,
        ),
      ),
    );
    const rows = batches.flatMap((batch) => batch.slice(0, perScan));
    const truncated =
      rows.length > USAGE_TASK_RETURN_LIMIT ||
      batches.some((batch) => batch.length > perScan);
    const tasks = rows
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .slice(0, USAGE_TASK_RETURN_LIMIT)
      .map((row) => ({
        traceId: taskIdParts(row.taskId).traceId ?? null,
        agentId: row.agentId,
        modelProvider: row.modelProvider,
        modelId: row.modelId,
        finishedAt: row.finishedAt,
        durationMs: row.durationMs,
        status: row.status,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        reasoningTokens: row.reasoningTokens,
        cachedInputTokens: row.cachedInputTokens,
        cacheWriteTokens: row.cacheWriteTokens,
        totalTokens: row.totalTokens,
        stepCount: row.stepCount,
        inputPreview: row.inputPreview ?? null,
      }));

    return { tasks: tasks, truncated: truncated };
  },
});

export async function collectAgentRunHours(
  ctx: QueryCtx,
  endpoint: UsageEndpoint,
  since: number,
): Promise<Doc<"agentRunHours">[]> {
  return await ctx.db
    .query("agentRunHours")
    .withIndex("by_accountId_endpointId_bucketStart_agentId", (q) =>
      q
        .eq("accountId", endpoint.accountId)
        .eq("endpointId", endpoint.endpointId)
        .gte("bucketStart", since)
        .lt("bucketStart", since + RUN_WINDOW_MS),
    )
    .collect();
}

export function sumRunHours(rows: Doc<"agentRunHours">[]): RunHour[] {
  const byStart = new Map<number, RunHour>();
  for (const row of rows) {
    const hour = byStart.get(row.bucketStart) ?? {
      start: row.bucketStart,
      completed: 0,
      failed: 0,
    };
    hour.completed += row.completed;
    hour.failed += row.failed;
    byStart.set(row.bucketStart, hour);
  }

  return [...byStart.values()].sort((a, b) => a.start - b.start);
}

export async function collectUsageRollups(
  ctx: QueryCtx,
  endpoint: UsageEndpoint,
  grain: UsageGrain,
  startMs: number,
  endMs?: number,
): Promise<Doc<"usageRollups">[]> {
  return await ctx.db
    .query("usageRollups")
    .withIndex(
      "by_accountId_endpointId_grain_bucketStart_modelProvider_modelId",
      (q) => {
        const range = q
          .eq("accountId", endpoint.accountId)
          .eq("endpointId", endpoint.endpointId)
          .eq("grain", grain)
          .gte("bucketStart", startMs);

        return endMs === undefined ? range : range.lt("bucketStart", endMs);
      },
    )
    .collect();
}

export async function collectUsageTasks(
  ctx: QueryCtx,
  endpoint: UsageEndpoint,
  startMs: number,
  endMs: number,
  limit: number,
  model?: Pick<Doc<"taskUsage">, "modelProvider" | "modelId">,
): Promise<Doc<"taskUsage">[]> {
  if (model) {
    return await ctx.db
      .query("taskUsage")
      .withIndex(
        "by_accountId_endpointId_modelProvider_modelId_finishedAt",
        (q) =>
          q
            .eq("accountId", endpoint.accountId)
            .eq("endpointId", endpoint.endpointId)
            .eq("modelProvider", model.modelProvider)
            .eq("modelId", model.modelId)
            .gte("finishedAt", startMs)
            .lt("finishedAt", endMs),
      )
      .take(limit);
  }

  return await ctx.db
    .query("taskUsage")
    .withIndex("by_accountId_and_endpointId_and_finishedAt", (q) =>
      q
        .eq("accountId", endpoint.accountId)
        .eq("endpointId", endpoint.endpointId)
        .gte("finishedAt", startMs)
        .lt("finishedAt", endMs),
    )
    .take(limit);
}

export async function modelRates(
  ctx: QueryCtx,
  models: Array<Pick<UsageBucketRow, "modelProvider" | "modelId">>,
): Promise<Array<Infer<typeof usageModelRates>>> {
  const modelIds = new Map<string, Set<string>>();
  for (const { modelProvider, modelId } of models) {
    modelIds.set(
      modelProvider,
      (modelIds.get(modelProvider) ?? new Set()).add(modelId),
    );
  }
  const priced = await Promise.all(
    [...modelIds].map(async ([provider, ids]) => {
      const [catalogue, overrides] = await Promise.all([
        ctx.db
          .query("modelPrices")
          .withIndex("by_provider", (q) => q.eq("provider", provider))
          .unique(),
        ctx.db
          .query("modelPriceOverrides")
          .withIndex("by_provider", (q) => q.eq("provider", provider))
          .unique(),
      ]);
      const listed = new Map(
        catalogue?.models.map((row) => [row.modelId, row]),
      );
      const own = new Map(overrides?.models.map((row) => [row.modelId, row]));

      return [...ids].flatMap((modelId) => {
        const lookup = priceLookupIds(modelId);
        const base = firstMatch(lookup, listed);
        const override = firstMatch(lookup, own);
        const rates = override
          ? {
              input: override.input,
              output: override.output,
              cacheRead:
                override.cacheRead ?? base?.cacheRead ?? override.input,
              cacheWrite:
                override.cacheWrite ?? base?.cacheWrite ?? override.input,
            }
          : base;

        return rates
          ? [
              {
                modelId: modelId,
                input: rates.input,
                output: rates.output,
                cacheRead: rates.cacheRead,
                cacheWrite: rates.cacheWrite,
                modelProvider: provider,
              },
            ]
          : [];
      });
    }),
  );

  return priced.flat();
}

export function parseModelKeys(
  keys: string[],
): Array<{ modelProvider: string; modelId: string }> {
  return [...new Set(keys)].flatMap((key) => {
    const split = key.indexOf("::");

    return split > 0
      ? [{ modelProvider: key.slice(0, split), modelId: key.slice(split + 2) }]
      : [];
  });
}

export function usageGrainForBinSeconds(binSeconds: number): UsageGrain {
  if (binSeconds < 60 * 60) {
    return "5m";
  }
  if (binSeconds < 24 * 60 * 60) {
    return "hour";
  }

  return "day";
}

function aggregateUsage(
  rows: UsageBucketRow[],
  binSeconds: number,
): { buckets: UsageBucketRow[]; totals: UsageTotals } {
  const binMs = binSeconds * 1000;
  const byKey = new Map<string, UsageBucketRow>();
  for (const row of rows) {
    const bucketStart = Math.floor(row.bucketStart / binMs) * binMs;
    const key = `${bucketStart}|${row.modelProvider}|${row.modelId}`;
    const acc = byKey.get(key);
    if (acc) {
      acc.inputTokens += row.inputTokens;
      acc.outputTokens += row.outputTokens;
      acc.reasoningTokens += row.reasoningTokens;
      acc.cachedInputTokens += row.cachedInputTokens;
      acc.cacheWriteTokens += row.cacheWriteTokens;
      acc.totalTokens += row.totalTokens;
      acc.invocations += row.invocations;
      acc.modelCalls += row.modelCalls;
      acc.runtimeWallMs += row.runtimeWallMs;
      acc.agentSandboxCpuUsec += row.agentSandboxCpuUsec;
      acc.toolSandboxCpuUsec += row.toolSandboxCpuUsec;
    } else {
      byKey.set(key, {
        bucketStart: bucketStart,
        modelProvider: row.modelProvider,
        modelId: row.modelId,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        reasoningTokens: row.reasoningTokens,
        cachedInputTokens: row.cachedInputTokens,
        cacheWriteTokens: row.cacheWriteTokens,
        totalTokens: row.totalTokens,
        invocations: row.invocations,
        modelCalls: row.modelCalls,
        runtimeWallMs: row.runtimeWallMs,
        agentSandboxCpuUsec: row.agentSandboxCpuUsec,
        toolSandboxCpuUsec: row.toolSandboxCpuUsec,
      });
    }
  }

  const buckets = [...byKey.values()].sort(
    (a, b) => a.bucketStart - b.bucketStart,
  );
  const totals = buckets.reduce(
    (acc, b) => {
      acc.inputTokens += b.inputTokens;
      acc.outputTokens += b.outputTokens;
      acc.reasoningTokens += b.reasoningTokens;
      acc.cachedInputTokens += b.cachedInputTokens;
      acc.cacheWriteTokens += b.cacheWriteTokens;
      acc.totalTokens += b.totalTokens;
      acc.invocations += b.invocations;
      acc.modelCalls += b.modelCalls;
      acc.runtimeWallMs += b.runtimeWallMs;
      acc.agentSandboxCpuUsec += b.agentSandboxCpuUsec;
      acc.toolSandboxCpuUsec += b.toolSandboxCpuUsec;

      return acc;
    },
    {
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      invocations: 0,
      modelCalls: 0,
      runtimeWallMs: 0,
      agentSandboxCpuUsec: 0,
      toolSandboxCpuUsec: 0,
    },
  );

  return { buckets: buckets, totals: totals };
}

function firstMatch<Row>(
  ids: string[],
  rows: Map<string, Row>,
): Row | undefined {
  return ids.map((id) => rows.get(id)).find((row) => row !== undefined);
}
