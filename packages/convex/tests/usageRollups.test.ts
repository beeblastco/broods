/// <reference types="vite/client" />
import type { FunctionArgs } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  collectAgentRunHours,
  collectUsageRollups,
  collectUsageTasks,
  monthCostForEndpoints,
  parseModelKeys,
  sumRunHours,
  usageGrainForBinSeconds,
} from "../logs";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const ENDPOINT_ID = "ep-usage-test";

// 2026-01-15T13:07:30Z, misaligned with every grain so the three floors differ.
const FINISHED_AT = Date.UTC(2026, 0, 15, 13, 7, 30);
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const t = () => convexTest(schema, modules);
type T = ReturnType<typeof t>;
type TaskUsageItem = FunctionArgs<
  typeof internal.usage.recordTaskUsageBatch
>["items"][number];

// fetchUsageStats needs the WorkOS component convex-test does not register, so the reader
// test hits the grain-selection and row-collection helpers it delegates to.

async function recordTask(
  tt: T,
  usage: TaskUsageItem & { accountId: Id<"accounts"> },
): Promise<null> {
  const { accountId, ...item } = usage;

  return await tt.mutation(internal.usage.recordTaskUsageBatch, {
    accountId: accountId,
    items: [item],
  });
}

async function seedAccount(tt: T): Promise<Id<"accounts">> {
  return await tt.run(async (ctx) => {
    const now = Date.now();

    return await ctx.db.insert("accounts", {
      orgId: "org-usage",
      username: "usage-test-account",
      secretHash: "hash",
      status: "active" as const,
      createdAt: now,
      updatedAt: now,
    });
  });
}

function taskUsageArgs(
  accountId: Id<"accounts">,
  taskId: string,
  finishedAt: number,
) {
  return {
    accountId: accountId,
    endpointId: ENDPOINT_ID,
    agentId: "agent-1",
    conversationKey: "conv-1",
    taskId: taskId,
    modelProvider: "anthropic",
    modelId: "claude-test",
    finishedAt: finishedAt,
    durationMs: 1000,
    status: "completed" as const,
    inputTokens: 100,
    outputTokens: 20,
    reasoningTokens: 5,
    cachedInputTokens: 10,
    cacheWriteTokens: 2,
    totalTokens: 137,
    runtimeKind: "microvm",
    runtimeWallMs: 1500,
    runtimeMemoryMb: 512,
    sandboxUsage: [],
    stepCount: 3,
    toolCallCount: 1,
  };
}

test("recordTaskUsageBatch folds each sample into 5m, hour, and day buckets", async () => {
  const tt = t();
  const accountId = await seedAccount(tt);

  await recordTask(tt, taskUsageArgs(accountId, "task-1", FINISHED_AT));
  // Same hour, new 5-minute window: a second 5m bucket, but the same hour and day buckets.
  await recordTask(
    tt,
    taskUsageArgs(accountId, "task-2", FINISHED_AT + 10 * 60 * 1000),
  );

  const rows = await tt.run(
    async (ctx) => await ctx.db.query("usageRollups").collect(),
  );
  const byGrain = (grain: "5m" | "hour" | "day"): Doc<"usageRollups">[] =>
    rows.filter((row) => row.grain === grain);

  expect(rows).toHaveLength(4);
  expect(
    byGrain("5m")
      .map((row) => row.bucketStart)
      .sort((a, b) => a - b),
  ).toEqual([Date.UTC(2026, 0, 15, 13, 5), Date.UTC(2026, 0, 15, 13, 15)]);
  expect(byGrain("hour")).toMatchObject([
    {
      bucketStart: Math.floor(FINISHED_AT / HOUR_MS) * HOUR_MS,
      inputTokens: 200,
      totalTokens: 274,
      invocations: 2,
      modelCalls: 6,
    },
  ]);
  expect(byGrain("day")).toMatchObject([
    {
      bucketStart: Math.floor(FINISHED_AT / DAY_MS) * DAY_MS,
      totalTokens: 274,
      invocations: 2,
    },
  ]);
});

test("a waiting pass bills usage and only the final outcome counts", async (): Promise<void> => {
  const tt = t();
  const accountId = await seedAccount(tt);
  const scope = { accountId: accountId, endpointId: ENDPOINT_ID };
  for (const status of ["completed", "failed"] as const) {
    await recordTask(tt, {
      ...taskUsageArgs(accountId, `${status}#waiting`, FINISHED_AT),
      waiting: true,
    });
    const final = {
      ...taskUsageArgs(accountId, `${status}#final`, FINISHED_AT + HOUR_MS),
      status: status,
    };
    await recordTask(tt, final);
    await recordTask(tt, final);
  }
  const rows = await tt.run(
    async (ctx) =>
      await collectAgentRunHours(ctx, scope, FINISHED_AT - HOUR_MS),
  );
  expect(sumRunHours(rows)).toEqual([
    {
      start: (Math.floor(FINISHED_AT / HOUR_MS) + 1) * HOUR_MS,
      completed: 1,
      failed: 1,
    },
  ]);
  expect(
    await tt.run(async (ctx) => await ctx.db.query("taskUsage").collect()),
  ).toHaveLength(4);
});

test("recordTaskUsageBatch counts finished runs per agent per hour, once per task", async () => {
  const tt = t();
  const accountId = await seedAccount(tt);
  const record = async (
    taskId: string,
    finishedAt: number,
    fields: {
      agentId?: string;
      status?: "completed" | "failed";
      stepCount?: number;
    } = {},
  ): Promise<null> =>
    await recordTask(tt, {
      ...taskUsageArgs(accountId, taskId, finishedAt),
      ...fields,
    });

  await record("task-1", FINISHED_AT);
  await record("task-1", FINISHED_AT);
  await record("task-2", FINISHED_AT + 60_000, { status: "failed" });
  await record("task-3", FINISHED_AT + HOUR_MS);
  await record("task-4", FINISHED_AT, { agentId: "agent-2" });
  await record("compact", FINISHED_AT, { stepCount: 0 });
  await record("old", FINISHED_AT - 25 * HOUR_MS);

  const hour = Math.floor(FINISHED_AT / HOUR_MS) * HOUR_MS;
  const endpoint = { accountId: accountId, endpointId: ENDPOINT_ID };
  const rows = await tt.run(
    async (ctx) => await collectAgentRunHours(ctx, endpoint, hour),
  );
  expect(
    await tt.run(
      async (ctx) =>
        await collectAgentRunHours(ctx, endpoint, hour - 25 * HOUR_MS),
    ),
  ).toHaveLength(1);
  const own = rows.filter((row) => row.agentId === "agent-1");

  expect(sumRunHours(own)).toEqual([
    { start: hour, completed: 1, failed: 1 },
    { start: hour + HOUR_MS, completed: 1, failed: 0 },
  ]);
  expect(sumRunHours(rows)[0]).toEqual({
    start: hour,
    completed: 2,
    failed: 1,
  });
  expect(
    await tt.run(
      async (ctx) => await collectAgentRunHours(ctx, endpoint, hour + HOUR_MS),
    ),
  ).toHaveLength(1);
});

test("each range reads only its own grain", async () => {
  const tt = t();
  const accountId = await seedAccount(tt);

  await tt.run(async (ctx) => {
    const base = {
      accountId: accountId,
      endpointId: ENDPOINT_ID,
      modelProvider: "anthropic",
      modelId: "claude-test",
      inputTokens: 1,
      outputTokens: 1,
      reasoningTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 2,
      invocations: 1,
      modelCalls: 1,
      runtimeWallMs: 10,
      agentSandboxCpuUsec: 0,
      toolSandboxCpuUsec: 0,
      updatedAt: FINISHED_AT,
    };
    await ctx.db.insert("usageRollups", {
      ...base,
      grain: "day" as const,
      bucketStart: Math.floor(FINISHED_AT / DAY_MS) * DAY_MS,
    });
    await ctx.db.insert("usageRollups", {
      ...base,
      grain: "hour" as const,
      bucketStart: Math.floor(FINISHED_AT / HOUR_MS) * HOUR_MS,
    });
    await ctx.db.insert("usageRollups", {
      ...base,
      grain: "5m" as const,
      bucketStart: Date.UTC(2026, 0, 15, 13, 5),
    });
  });

  const december = await tt.run(
    async (ctx) =>
      await monthCostForEndpoints(
        ctx,
        [{ accountId: accountId, endpointId: ENDPOINT_ID }],
        Date.UTC(2025, 11, 31),
      ),
  );
  expect(december.unpricedModels).toEqual([]);
  expect(december.days).toEqual([]);

  // The 30d range displays 24h bins, so it must select the day grain.
  const grain = usageGrainForBinSeconds(24 * 60 * 60);
  expect(grain).toBe("day");

  const startMs = FINISHED_AT - 30 * DAY_MS;
  const dayRows = await tt.run(
    async (ctx) =>
      await collectUsageRollups(
        ctx,
        { accountId: accountId, endpointId: ENDPOINT_ID },
        grain,
        startMs,
      ),
  );
  expect(dayRows.map((row) => row.grain)).toEqual(["day"]);

  const fiveMinuteRows = await tt.run(
    async (ctx) =>
      await collectUsageRollups(
        ctx,
        { accountId: accountId, endpointId: ENDPOINT_ID },
        "5m",
        startMs,
      ),
  );
  expect(fiveMinuteRows.map((row) => row.grain)).toEqual(["5m"]);
});

test("collectUsageTasks reads only tasks that finished inside the bin", async () => {
  const tt = t();
  const accountId = await seedAccount(tt);
  const binStart = Date.UTC(2026, 0, 15, 13, 0);
  const binEnd = binStart + HOUR_MS;
  for (const [taskId, finishedAt] of [
    ["before#t0", binStart - 1],
    ["first#t1", binStart],
    ["last#t2", binEnd - 1],
    ["after#t3", binEnd],
  ] as const) {
    await recordTask(tt, {
      ...taskUsageArgs(accountId, taskId, finishedAt),
      inputPreview: `prompt for ${taskId}`,
    });
  }

  const rows = await tt.run(
    async (ctx) =>
      await collectUsageTasks(
        ctx,
        { accountId: accountId, endpointId: ENDPOINT_ID },
        binStart,
        binEnd,
        10,
      ),
  );
  expect(rows.map((row) => row.taskId)).toEqual(["first#t1", "last#t2"]);
  expect(rows[0].inputPreview).toBe("prompt for first#t1");
});

test("collectUsageTasks for one model skips other models before the limit", async () => {
  const tt = t();
  const accountId = await seedAccount(tt);
  const binStart = Date.UTC(2026, 0, 15, 13, 0);
  for (const [taskId, modelId] of [
    ["other#t0", "other-model"],
    ["other#t1", "other-model"],
    ["kept#t2", "claude-test"],
  ] as const) {
    await recordTask(tt, {
      ...taskUsageArgs(accountId, taskId, binStart + 1),
      modelId: modelId,
    });
  }

  const rows = await tt.run(
    async (ctx) =>
      await collectUsageTasks(
        ctx,
        { accountId: accountId, endpointId: ENDPOINT_ID },
        binStart,
        binStart + HOUR_MS,
        1,
        {
          modelProvider: "anthropic",
          modelId: "claude-test",
        },
      ),
  );
  expect(rows.map((row) => row.taskId)).toEqual(["kept#t2"]);
});

test("parseModelKeys scans each model once and skips keys without a provider", () => {
  expect(
    parseModelKeys([
      "anthropic::claude-sonnet-5",
      "anthropic::claude-sonnet-5",
      "no-separator",
      "::orphan",
      "vercel::openai/gpt-5.4",
    ]),
  ).toEqual([
    { modelProvider: "anthropic", modelId: "claude-sonnet-5" },
    { modelProvider: "vercel", modelId: "openai/gpt-5.4" },
  ]);
});

test("recordTaskUsageBatch aggregates rollups and deduplicates repeated taskIds", async () => {
  const tt = t();
  const accountId = await seedAccount(tt);
  const { accountId: _a1, ...item1 } = taskUsageArgs(
    accountId,
    "batch-1",
    FINISHED_AT,
  );
  const { accountId: _a2, ...item2 } = taskUsageArgs(
    accountId,
    "batch-2",
    FINISHED_AT + 10 * 60 * 1000,
  );
  const nextHourAt = FINISHED_AT + HOUR_MS;
  const { accountId: _a3, ...item3 } = taskUsageArgs(
    accountId,
    "batch-3",
    nextHourAt,
  );

  await tt.mutation(internal.usage.recordTaskUsageBatch, {
    accountId: accountId,
    items: [item1, item1, item2, item3],
  });
  await tt.mutation(internal.usage.recordTaskUsageBatch, {
    accountId: accountId,
    items: [item2],
  });

  const tasks = await tt.run(
    async (ctx) => await ctx.db.query("taskUsage").collect(),
  );
  const rollups = await tt.run(
    async (ctx) => await ctx.db.query("usageRollups").collect(),
  );
  const agentRunHours = await tt.run(
    async (ctx) => await ctx.db.query("agentRunHours").collect(),
  );
  expect(tasks.map((row) => row.taskId).sort()).toEqual([
    "batch-1",
    "batch-2",
    "batch-3",
  ]);
  expect(
    rollups
      .filter((row) => row.grain === "hour")
      .sort((a, b) => a.bucketStart - b.bucketStart),
  ).toMatchObject([
    {
      bucketStart: Math.floor(FINISHED_AT / HOUR_MS) * HOUR_MS,
      inputTokens: 200,
      totalTokens: 274,
      invocations: 2,
      modelCalls: 6,
    },
    {
      bucketStart: Math.floor(nextHourAt / HOUR_MS) * HOUR_MS,
      inputTokens: 100,
      totalTokens: 137,
      invocations: 1,
      modelCalls: 3,
    },
  ]);
  expect(
    agentRunHours.sort((a, b) => a.bucketStart - b.bucketStart),
  ).toMatchObject([
    {
      bucketStart: Math.floor(FINISHED_AT / HOUR_MS) * HOUR_MS,
      completed: 2,
      failed: 0,
    },
    {
      bucketStart: Math.floor(nextHourAt / HOUR_MS) * HOUR_MS,
      completed: 1,
      failed: 0,
    },
  ]);
});
