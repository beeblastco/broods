/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  FREE_MONTHLY_BUDGET_EUR,
  PLAN_LIMITS,
  type Plan,
  PRO_MONTHLY_BUDGET_EUR,
} from "../model/planLimits";
import {
  EMPTY_USAGE,
  HOSTED_MCP_MEMORY_GB,
  meterCostByCategoryEur,
  meterCostEur,
} from "../model/pricing";
import { DEFAULT_SANDBOX_IDLE_MS } from "../model/sandboxIdle";
import {
  budgetUsage,
  burstUsage,
  ephemeralSandboxMaxMs,
  sandboxAccrual,
} from "../model/usageMeter";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const HOUR_MS = 60 * 60 * 1000;
const MONTH_SECONDS = 30 * 24 * 60 * 60;
const NOW = Date.UTC(2026, 8, 23, 12);

const meterTest = () => convexTest(schema, modules);

type T = ReturnType<typeof meterTest>;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("sandboxAccrual", () => {
  const microvm = {
    provider: "lambda" as const,
    specs: { vcpu: 0.25, memoryMb: 512, storageGb: 8 },
    status: "running" as const,
  };

  test("bills a MicroVM in use at its 1 vCPU / 2 GB baseline", () => {
    const accrual = sandboxAccrual(
      { ...microvm, lastUsedAt: NOW, meteredUntil: NOW - HOUR_MS },
      NOW,
    );

    expect(accrual.usage).toEqual({
      sandboxVcpuSeconds: 3600,
      sandboxGbSeconds: 7200,
    });
    expect(accrual.meteredUntil).toBe(NOW);
  });

  test("bills an idle MicroVM running until its idle timeout, then its stored snapshot", () => {
    const lastUsedAt = NOW - HOUR_MS;
    const accrual = sandboxAccrual(
      { ...microvm, lastUsedAt: lastUsedAt, meteredUntil: lastUsedAt },
      NOW,
    );
    const storedSeconds = (HOUR_MS - DEFAULT_SANDBOX_IDLE_MS) / 1000;

    expect(accrual.usage.sandboxVcpuSeconds).toBe(
      DEFAULT_SANDBOX_IDLE_MS / 1000,
    );
    expect(accrual.usage.sandboxSnapshotGbMonths).toBeCloseTo(
      (storedSeconds * 2) / MONTH_SECONDS,
      12,
    );
    expect(accrual.meteredUntil).toBe(NOW);
  });

  test("runs to the sandbox's own idle timeout, not the default", () => {
    const lastUsedAt = NOW - HOUR_MS;
    const accrual = sandboxAccrual(
      {
        ...microvm,
        lastUsedAt: lastUsedAt,
        meteredUntil: lastUsedAt,
        idleTimeoutSeconds: 40 * 60,
      },
      NOW,
    );

    expect(accrual.usage.sandboxVcpuSeconds).toBe(40 * 60);
  });

  test("stops billing a MicroVM 8 hours after its last use", () => {
    const accrual = sandboxAccrual(
      {
        ...microvm,
        status: "suspended",
        lastUsedAt: NOW - 20 * HOUR_MS,
        meteredUntil: NOW - 13 * HOUR_MS,
      },
      NOW,
    );

    expect(accrual.usage).toEqual({
      sandboxSnapshotGbMonths: (3600 * 2) / MONTH_SECONDS,
    });
    expect(accrual.meteredUntil).toBe(NOW - 12 * HOUR_MS);
  });

  test("bills a suspended MicroVM only for storing its snapshot", () => {
    const accrual = sandboxAccrual(
      {
        ...microvm,
        status: "suspended",
        lastUsedAt: NOW - 2 * HOUR_MS,
        meteredUntil: NOW - HOUR_MS,
      },
      NOW,
    );

    expect(accrual.usage).toEqual({
      sandboxSnapshotGbMonths: (3600 * 2) / MONTH_SECONDS,
    });
  });

  test("bills nothing the platform does not pay for", () => {
    const base = { ...microvm, lastUsedAt: NOW, meteredUntil: NOW - HOUR_MS };
    const daytona = {
      ...base,
      provider: "daytona" as const,
      specs: { vcpu: 2, memoryMb: 4096, storageGb: 16 },
    };

    expect(
      sandboxAccrual({ ...daytona, status: "suspended" }, NOW).usage,
    ).toEqual({});
    expect(sandboxAccrual({ ...base, provider: "machine" }, NOW).usage).toEqual(
      {},
    );
    // An isolate's commands are metered as they end; its row never bills.
    expect(sandboxAccrual({ ...base, provider: "worker" }, NOW).usage).toEqual(
      {},
    );
    expect(
      sandboxAccrual({ ...daytona, ownCredentials: true }, NOW).usage,
    ).toEqual({});
    expect(sandboxAccrual(daytona, NOW).usage).toEqual({
      sandboxVcpuSeconds: 7200,
      sandboxGbSeconds: 14400,
    });
  });

  test("stops billing an ephemeral MicroVM whose removal was lost at its longest call", () => {
    const lastUsedAt = NOW - HOUR_MS;
    const accrual = sandboxAccrual(
      {
        ...microvm,
        ephemeral: true,
        lastUsedAt: lastUsedAt,
        meteredUntil: lastUsedAt,
      },
      NOW,
    );
    const maxMs = ephemeralSandboxMaxMs("lambda");

    expect(maxMs).toBe((600 + 120) * 1000);
    expect(accrual.usage).toEqual({
      sandboxVcpuSeconds: maxMs / 1000,
      sandboxGbSeconds: (maxMs / 1000) * 2,
    });
    expect(accrual.meteredUntil).toBe(lastUsedAt + maxMs);
  });
});

test("an hour of the default MicroVM costs about €0.14", () => {
  const cost = meterCostEur({
    ...EMPTY_USAGE,
    sandboxVcpuSeconds: 3600,
    sandboxGbSeconds: 7200,
  });

  expect(cost).toBeCloseTo(0.1368, 4);
});

test("an hour of worker commands costs about €0.07 and counts as sandbox time", () => {
  const usage = {
    ...EMPTY_USAGE,
    workerMs: 3600 * 1000,
    workerRequests: 3600,
  };

  expect(meterCostEur(usage)).toBeCloseTo(0.07308, 4);
  expect(meterCostByCategoryEur(usage).sandboxes).toBeCloseTo(0.07308, 4);
});

test("maxing every cap costs no more than the plan's budget", () => {
  const capsCost = (plan: Plan): number => {
    const caps = PLAN_LIMITS[plan].caps;

    return meterCostEur({
      ...EMPTY_USAGE,
      sandboxVcpuSeconds: caps.sandboxHours * 3600,
      sandboxGbSeconds: caps.sandboxHours * 3600 * 2,
      hostedMcpGbSeconds: caps.hostedMcpHours * 3600 * HOSTED_MCP_MEMORY_GB,
      storageGbMonths: caps.storageGb,
      egressGb: caps.egressGb,
    });
  };

  expect(capsCost("free")).toBeLessThanOrEqual(FREE_MONTHLY_BUDGET_EUR);
  expect(capsCost("pro")).toBeLessThanOrEqual(PRO_MONTHLY_BUDGET_EUR);
});

test("a sandbox's launch and running time land on its account's meter", async () => {
  vi.useFakeTimers({ now: NOW - 1000 });
  const t = meterTest();
  const accountId = await seedAccount(t);
  const sandbox = {
    accountId: accountId,
    provider: "lambda" as const,
    reservationKey: "fs-abc",
    externalId: "vm-1",
    name: "default",
    specs: { vcpu: 1, memoryMb: 2048, storageGb: 8 },
  };

  await reserve(t, sandbox);
  vi.setSystemTime(NOW);
  await t.mutation(internal.sandbox.instances.upsert, sandbox);
  vi.setSystemTime(NOW + 10 * 60 * 1000);
  await t.mutation(internal.sandbox.instances.remove, {
    accountId: accountId,
    reservationKey: "fs-abc",
  });

  const meter = await t.run(async (ctx) =>
    ctx.db.query("usageMeters").unique(),
  );
  expect(meter).toMatchObject({
    month: "2026-09",
    sandboxVcpuSeconds: 600,
    sandboxGbSeconds: 1200,
    sandboxSnapshotGb: 2,
  });
});

test("a running sandbox's per-command refreshes bill once a minute, to the same total", async () => {
  vi.useFakeTimers({ now: NOW - 1000 });
  const t = meterTest();
  const accountId = await seedAccount(t);
  const sandbox = {
    accountId: accountId,
    provider: "cloudflare" as const,
    reservationKey: "cf-abc",
    externalId: "cf-1",
    name: "default",
    specs: { vcpu: 1, memoryMb: 2048, storageGb: 8 },
  };
  await reserve(t, sandbox);
  const refresh = (atSeconds: number) => {
    vi.setSystemTime(NOW + atSeconds * 1000);

    return t.mutation(internal.sandbox.instances.upsert, sandbox);
  };
  const billed = () =>
    t.run(async (ctx) => ({
      meter: await ctx.db.query("usageMeters").unique(),
      pools: await ctx.db.query("usagePools").collect(),
      row: await ctx.db.query("sandboxInstances").unique(),
    }));

  await refresh(0);
  const launched = await billed();
  for (const atSeconds of [10, 20, 30, 59]) await refresh(atSeconds);
  const refreshed = await billed();
  expect(refreshed.meter).toEqual(launched.meter);
  expect(refreshed.pools).toEqual(launched.pools);
  expect(refreshed.row).toMatchObject({
    lastUsedAt: NOW + 59_000,
    meteredUntil: NOW,
  });

  await refresh(70);
  expect((await billed()).meter).toMatchObject({ sandboxVcpuSeconds: 70 });
  vi.setSystemTime(NOW + 100_000);
  await t.mutation(internal.sandbox.instances.remove, {
    accountId: accountId,
    reservationKey: "cf-abc",
  });
  expect((await billed()).meter).toMatchObject({
    sandboxVcpuSeconds: 100,
    sandboxGbSeconds: 200,
  });
});

test.each([
  ["resumed after a suspend", {}, "suspend"],
  ["was replaced by a new machine", { externalId: "cf-2" }, undefined],
  ["switched to its own credentials", { ownCredentials: true }, undefined],
  ["moved to a project", {}, "project"],
] as const)(
  "a refresh inside the minute still bills when the machine %s",
  async (_case, change, step) => {
    vi.useFakeTimers({ now: NOW - 1000 });
    const t = meterTest();
    const accountId = await seedAccount(t);
    const sandbox = {
      accountId: accountId,
      provider: "cloudflare" as const,
      reservationKey: "cf-abc",
      externalId: "cf-1",
      name: "default",
      specs: { vcpu: 1, memoryMb: 2048, storageGb: 8 },
    };
    await reserve(t, sandbox);
    vi.setSystemTime(NOW);
    await t.mutation(internal.sandbox.instances.upsert, sandbox);
    vi.setSystemTime(NOW + 10_000);
    if (step === "suspend") {
      await t.mutation(internal.sandbox.instances.setStatus, {
        accountId: accountId,
        reservationKey: "cf-abc",
        status: "suspended",
      });
    }
    const projectId =
      step === "project"
        ? await t.run(async (ctx) => {
            const org = await ctx.db.query("orgs").unique();
            if (!org) throw new Error("no org seeded");

            return await ctx.db.insert("projects", {
              authId: "auth_owner",
              orgId: org._id,
              name: "demo-app",
              slug: "demo-app",
              updatedAt: NOW,
            });
          })
        : undefined;

    await reserve(t, { ...sandbox, ...change });
    vi.setSystemTime(NOW + 20_000);
    await t.mutation(internal.sandbox.instances.upsert, {
      ...sandbox,
      ...change,
      ...(projectId ? { projectId: projectId } : {}),
    });

    const billed = await t.run(async (ctx) => ({
      meter: await ctx.db.query("usageMeters").unique(),
      row: await ctx.db.query("sandboxInstances").unique(),
    }));
    expect(billed.row?.meteredUntil).toBe(NOW + 20_000);
    // Billed on the terms it ran under: a suspended machine stopped running at 10 s.
    expect(billed.meter).toMatchObject({
      sandboxVcpuSeconds: step === "suspend" ? 10 : 20,
    });
  },
);

describe("a failed suspend's status writes", () => {
  const seedMicrovm = async (): Promise<{
    t: T;
    meters: () => Promise<unknown>;
    row: () => Promise<Doc<"sandboxInstances"> | null>;
    set: (
      status: "running" | "suspending" | "suspended",
      onlyFrom?: "running" | "suspending",
    ) => Promise<boolean>;
  }> => {
    vi.useFakeTimers({ now: NOW });
    const t = meterTest();
    const accountId = await seedAccount(t);
    const sandbox = {
      accountId: accountId,
      provider: "lambda" as const,
      reservationKey: "vm",
      externalId: "vm-1",
    };
    await reserve(t, sandbox);
    await t.mutation(internal.sandbox.instances.upsert, {
      ...sandbox,
      name: "default",
      specs: { vcpu: 1, memoryMb: 2048, storageGb: 8 },
    });

    return {
      t: t,
      meters: () =>
        t.run(async (ctx) => await ctx.db.query("usageMeters").collect()),
      row: () =>
        t.run(async (ctx) => await ctx.db.query("sandboxInstances").unique()),
      set: (status, onlyFrom) =>
        t.mutation(internal.sandbox.instances.setStatus, {
          accountId: accountId,
          reservationKey: "vm",
          status: status,
          onlyFrom: onlyFrom,
          observed: status === "running",
        }),
    };
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  test("a rollback that lost the race to suspended changes and bills nothing", async () => {
    const { meters, row, set } = await seedMicrovm();
    await set("suspended");
    const billed = await meters();

    expect(await set("running", "suspending")).toBe(false);

    expect((await row())?.status).toBe("suspended");
    expect(await meters()).toEqual(billed);
  });

  test("the marker leaves a row that is not running alone", async () => {
    const { row, set } = await seedMicrovm();
    await set("suspended");

    expect(await set("suspending", "running")).toBe(false);

    expect((await row())?.status).toBe("suspended");
  });

  test("a rollback from suspending applies without counting as a use", async () => {
    const { row, set } = await seedMicrovm();
    await set("suspending", "running");
    const lastUsedAt = (await row())?.lastUsedAt;
    vi.setSystemTime(NOW + 60_000);

    expect(await set("running", "suspending")).toBe(true);

    expect(await row()).toMatchObject({
      status: "running",
      lastUsedAt: lastUsedAt,
    });
  });
});

test("a refresh at a new size bills the time before it at the old size", async () => {
  vi.useFakeTimers({ now: NOW - 1000 });
  const t = meterTest();
  const accountId = await seedAccount(t);
  const sandbox = {
    accountId: accountId,
    provider: "cloudflare" as const,
    reservationKey: "cf-abc",
    externalId: "cf-1",
    name: "default",
  };
  await reserve(t, sandbox);
  const refresh = (atSeconds: number, vcpu: number) => {
    vi.setSystemTime(NOW + atSeconds * 1000);

    return t.mutation(internal.sandbox.instances.upsert, {
      ...sandbox,
      specs: { vcpu: vcpu, memoryMb: 2048, storageGb: 8 },
    });
  };

  await refresh(0, 1);
  await refresh(20, 2);
  vi.setSystemTime(NOW + 30_000);
  await t.mutation(internal.sandbox.instances.remove, {
    accountId: accountId,
    reservationKey: "cf-abc",
  });

  const meter = await t.run(async (ctx) =>
    ctx.db.query("usageMeters").unique(),
  );
  expect(meter).toMatchObject({ sandboxVcpuSeconds: 20 + 10 * 2 });
});

test("burst bills the growth of the guest's totals and nothing for a late report", () => {
  const billed = { vcpuSeconds: 10, gbSeconds: 40 };

  expect(burstUsage(billed, { vcpuSeconds: 12, gbSeconds: 50 })).toEqual({
    usage: { sandboxVcpuSeconds: 2, sandboxGbSeconds: 10 },
    billed: { vcpuSeconds: 12, gbSeconds: 50 },
  });
  expect(burstUsage(billed, { vcpuSeconds: 3, gbSeconds: 45 })).toEqual({
    usage: { sandboxVcpuSeconds: 0, sandboxGbSeconds: 5 },
    billed: { vcpuSeconds: 10, gbSeconds: 45 },
  });
});

test("a MicroVM's burst lands on its account's meter once per report", async () => {
  vi.useFakeTimers({ now: NOW });
  const t = meterTest();
  const accountId = await seedAccount(t);
  const sandbox = {
    accountId: accountId,
    provider: "lambda" as const,
    reservationKey: "fs-abc",
    externalId: "vm-1",
    name: "default",
    specs: { vcpu: 1, memoryMb: 2048, storageGb: 8 },
  };
  await reserve(t, sandbox);
  await t.mutation(internal.sandbox.instances.upsert, sandbox);
  const before = await t.run(async (ctx) =>
    ctx.db.query("usageMeters").unique(),
  );

  for (const [vcpuSeconds, gbSeconds] of [
    [30, 60],
    [30, 60],
    [50, 100],
    [40, 80],
  ]) {
    await t.mutation(internal.sandbox.instances.recordBurst, {
      accountId: accountId,
      externalId: "vm-1",
      vcpuSeconds: vcpuSeconds,
      gbSeconds: gbSeconds,
    });
  }

  const meter = await t.run(async (ctx) =>
    ctx.db.query("usageMeters").unique(),
  );
  expect(
    (meter?.sandboxVcpuSeconds ?? 0) - (before?.sandboxVcpuSeconds ?? 0),
  ).toBe(50);
  expect((meter?.sandboxGbSeconds ?? 0) - (before?.sandboxGbSeconds ?? 0)).toBe(
    100,
  );
});

test("a sandbox on the account's own credentials never reaches the meter", async () => {
  vi.useFakeTimers({ now: NOW });
  const t = meterTest();
  const accountId = await seedAccount(t);
  const sandbox = {
    accountId: accountId,
    provider: "daytona" as const,
    reservationKey: "fs-own",
    externalId: "dt-1",
    name: "own-daytona",
    specs: { vcpu: 2, memoryMb: 4096, storageGb: 16 },
    ownCredentials: true,
  };

  await reserve(t, sandbox);
  await t.mutation(internal.sandbox.instances.upsert, sandbox);
  expect(
    await t.run(async (ctx) => ctx.db.query("sandboxInstances").unique()),
  ).toMatchObject({ ownCredentials: true });
  vi.setSystemTime(NOW + 10 * 60 * 1000);
  await t.mutation(internal.sandbox.instances.remove, {
    accountId: accountId,
    reservationKey: "fs-own",
  });

  expect(
    await t.run(async (ctx) => ctx.db.query("usageMeters").collect()),
  ).toEqual([]);
});

test("the hourly accrual pages through every recent sandbox", async () => {
  vi.useFakeTimers({ now: NOW });
  const t = meterTest();
  const accountId = await seedAccount(t);
  await t.run(async (ctx) => {
    for (let index = 0; index < 150; index += 1) {
      await ctx.db.insert("sandboxInstances", {
        accountId: accountId,
        provider: "sandbox",
        reservationKey: `fs-${index}`,
        externalId: `sbx-${index}`,
        name: "default",
        status: "running",
        specs: { vcpu: 1, memoryMb: 1024, storageGb: 8 },
        createdAt: NOW - HOUR_MS,
        lastUsedAt: NOW,
        meteredUntil: NOW - 60_000,
      });
    }
  });

  // Pinned: each commit moves the next transaction's clock past it.
  await t.mutation(internal.sandbox.instances.accrueRecent, { now: NOW });
  await t.finishAllScheduledFunctions(vi.runAllTimers);

  const meter = await t.run(async (ctx) =>
    ctx.db.query("usageMeters").unique(),
  );
  // 150 sandboxes × 60 s each, across two pages.
  expect(meter?.sandboxVcpuSeconds).toBe(150 * 60);
});

test("the hourly accrual bills and deletes ephemeral rows whose call is over", async () => {
  vi.useFakeTimers({ now: NOW });
  const t = meterTest();
  const accountId = await seedAccount(t);
  await t.run(async (ctx) => {
    for (const [key, lastUsedAt] of [
      ["vm-stale", NOW - HOUR_MS],
      ["vm-live", NOW - 60_000],
    ] as const) {
      await ctx.db.insert("sandboxInstances", {
        accountId: accountId,
        provider: "sandbox",
        reservationKey: key,
        externalId: key,
        name: "default",
        status: "running",
        specs: { vcpu: 1, memoryMb: 1024, storageGb: 8 },
        createdAt: lastUsedAt,
        lastUsedAt: lastUsedAt,
        meteredUntil: lastUsedAt,
        ephemeral: true,
      });
    }
  });

  // Pinned: each commit moves the next transaction's clock past it.
  await t.mutation(internal.sandbox.instances.accrueRecent, { now: NOW });
  await t.finishAllScheduledFunctions(vi.runAllTimers);

  const rows = await t.run(async (ctx) =>
    ctx.db.query("sandboxInstances").collect(),
  );
  expect(rows.map((row) => row.reservationKey)).toEqual(["vm-live"]);
  const meter = await t.run(async (ctx) =>
    ctx.db.query("usageMeters").unique(),
  );
  // The stale row is billed up to its longest call, the live one up to now.
  expect(meter?.sandboxVcpuSeconds).toBe(
    ephemeralSandboxMaxMs("sandbox") / 1000 + 60,
  );
});

test("a storage snapshot lands in the month it was taken", async () => {
  vi.useFakeTimers({ now: Date.UTC(2026, 9, 1, 0, 5) });
  const t = meterTest();
  const accountId = await seedAccount(t);

  await t.mutation(internal.account.budget.record, {
    accountId: accountId,
    usage: { storageGbMonths: 1 },
    at: Date.UTC(2026, 8, 30, 23, 59),
  });

  const meter = await t.run(async (ctx) =>
    ctx.db.query("usageMeters").unique(),
  );
  expect(meter).toMatchObject({ month: "2026-09", storageGbMonths: 1 });
});

test("a write for a deleted account leaves no meter behind", async () => {
  const t = meterTest();
  const accountId = await seedAccount(t);
  await t.run(async (ctx) => ctx.db.delete(accountId));

  await t.mutation(internal.account.budget.record, {
    accountId: accountId,
    usage: { storageGbMonths: 0 },
  });

  const meters = await t.run(async (ctx) =>
    ctx.db.query("usageMeters").collect(),
  );
  expect(meters).toEqual([]);
});

test("a retried usage write with the same id counts once", async () => {
  const t = meterTest();
  const accountId = await seedAccount(t);
  const write = {
    accountId: accountId,
    usage: { egressGb: 1 },
    writeId: "write-1",
  };

  await t.mutation(internal.account.budget.record, write);
  await t.mutation(internal.account.budget.record, write);

  const meter = await t.run(async (ctx) =>
    ctx.db.query("usageMeters").unique(),
  );
  expect(meter?.egressGb).toBe(1);
});

describe("budget", () => {
  test("is not enforced unless this is the managed service", async () => {
    const t = meterTest();
    const accountId = await seedAccount(t);

    const budget = await t.query(internal.account.budget.get, {
      accountId: accountId,
    });

    expect(budget).toMatchObject({
      enforced: false,
      usedPercent: 0,
    });
  });

  test("measures the closest cap and warns once at 80%", async () => {
    vi.stubEnv("BROODS_MANAGED_SERVICE", "true");
    vi.useFakeTimers({ now: NOW });
    const t = meterTest();
    const accountId = await seedAccount(t);
    await t.mutation(internal.account.budget.record, {
      accountId: accountId,
      usage: { egressGb: 12, storageGbMonths: 1 / 30 },
    });

    const budget = await t.query(internal.account.budget.get, {
      accountId: accountId,
    });
    const claims = [
      await t.mutation(internal.account.budget.claimWarning, {
        accountId: accountId,
      }),
      await t.mutation(internal.account.budget.claimWarning, {
        accountId: accountId,
      }),
    ];

    expect(budget).toMatchObject({
      enforced: true,
      plan: "free",
      shares: {
        sandboxHours: 0,
        hostedMcpHours: 0,
        storageGb: 10,
        egressGb: 80,
      },
    });
    expect(budget?.usedPercent).toBe(80);
    expect(claims).toEqual([true, false]);
  });

  test("stops a free account at 10 GB of workspaces and files, not a Pro one", async () => {
    vi.stubEnv("BROODS_MANAGED_SERVICE", "true");
    vi.useFakeTimers({ now: NOW });
    const t = meterTest();
    const [free, pro] = await Promise.all(
      (["free", "pro"] as const).map(async (plan) => {
        const accountId = await seedAccount(t, plan);
        await t.mutation(internal.account.budget.record, {
          accountId: accountId,
          usage: { storageGbMonths: 10 / 30 },
        });

        return {
          budget: await t.query(internal.account.budget.get, {
            accountId: accountId,
          }),
          usage: await t.run(async (ctx) => budgetUsage(ctx, accountId, NOW)),
        };
      }),
    );

    expect(free.usage).toMatchObject({ usedPercent: 100, level: "exhausted" });
    expect(free.budget?.shares.storageGb).toBe(100);
    expect(pro.usage).toMatchObject({
      usedPercent: (10 / PLAN_LIMITS.pro.caps.storageGb) * 100,
      level: "ok",
    });
  });

  test("reaches the dashboard as amounts and percentages with no euro figures", async () => {
    vi.stubEnv("BROODS_MANAGED_SERVICE", "true");
    vi.useFakeTimers({ now: NOW });
    const t = meterTest();
    const accountId = await seedAccount(t);
    await t.mutation(internal.account.budget.record, {
      accountId: accountId,
      usage: { egressGb: 16.5, storageGbMonths: 0.1, ingressGb: 2 },
    });

    const usage = await t.run(async (ctx) => budgetUsage(ctx, accountId, NOW));

    const amounts = {
      sandboxHours: 0,
      hostedMcpHours: 0,
      storageGb: 3,
      egressGb: 16.5,
      ingressGb: 2,
    };
    const shares = {
      sandboxHours: 0,
      hostedMcpHours: 0,
      storageGb: 30,
      egressGb: 110,
    };
    expect(usage).toEqual({
      enforced: true,
      plan: "free",
      month: "2026-09",
      months: ["2026-09"],
      usedPercent: 110,
      caps: PLAN_LIMITS.free.caps,
      shares: shares,
      // The owner's one org is its own pool.
      orgShares: shares,
      level: "exhausted",
      counted: amounts,
      totals: amounts,
      days: [{ day: "2026-09-23", ...amounts }],
      pool: { orgs: 1, shared: false, totals: amounts },
    });
  });

  test("shows the latest storage snapshot, even an empty one", async () => {
    vi.useFakeTimers({ now: NOW });
    const t = meterTest();
    const accountId = await seedAccount(t);
    // Two snapshots on the 21st (a rescheduled cron), then an empty one.
    for (const [day, hour, storageGbMonths] of [
      [21, 1, 0.1],
      [21, 20, 0.1],
      [22, 1, 0],
    ] as const) {
      await t.mutation(internal.account.budget.record, {
        accountId: accountId,
        usage: { storageGbMonths: storageGbMonths },
        at: Date.UTC(2026, 8, day, hour),
      });
    }

    const usage = await t.run(async (ctx) => budgetUsage(ctx, accountId, NOW));

    expect(usage.totals.storageGb).toBe(0);
    expect(usage.days).toMatchObject([
      { day: "2026-09-21", storageGb: 3 },
      { day: "2026-09-22", storageGb: 0 },
    ]);
  });

  test("keeps last month's storage until this month's first snapshot", async () => {
    vi.stubEnv("BROODS_MANAGED_SERVICE", "true");
    const october = Date.UTC(2026, 9, 1, 0, 30);
    vi.useFakeTimers({ now: october });
    const t = meterTest();
    const accountId = await seedAccount(t);
    await t.mutation(internal.account.budget.record, {
      accountId: accountId,
      usage: { storageGbMonths: 10 / 30 },
      at: Date.UTC(2026, 8, 30, 12),
    });

    const budget = await t.query(internal.account.budget.get, {
      accountId: accountId,
    });
    const usage = await t.run(async (ctx) =>
      budgetUsage(ctx, accountId, october),
    );

    expect(budget).toMatchObject({ month: "2026-10", usedPercent: 100 });
    expect(budget?.shares.storageGb).toBe(100);
    expect(usage.totals.storageGb).toBe(10);
  });

  test("reads an empty account's first snapshot as 0 GB, not unknown", async () => {
    vi.useFakeTimers({ now: NOW });
    const t = meterTest();
    const accountId = await seedAccount(t);
    await t.mutation(internal.account.budget.record, {
      accountId: accountId,
      usage: { storageGbMonths: 0 },
    });

    const usage = await t.run(async (ctx) => budgetUsage(ctx, accountId, NOW));

    expect(usage.totals.storageGb).toBe(0);
    expect(usage.days).toMatchObject([{ storageGb: 0 }]);
  });

  test("reads a past month from the picker, and nothing outside it", async () => {
    vi.stubEnv("BROODS_MANAGED_SERVICE", "true");
    vi.useFakeTimers({ now: NOW });
    const t = meterTest();
    const accountId = await seedAccount(t);
    await t.mutation(internal.account.budget.record, {
      accountId: accountId,
      usage: { egressGb: 24 },
      at: Date.UTC(2026, 7, 10),
    });

    const [august, unknown] = await t.run(async (ctx) =>
      Promise.all([
        budgetUsage(ctx, accountId, NOW, "2026-08"),
        budgetUsage(ctx, accountId, NOW, "x"),
      ]),
    );

    expect(august).toMatchObject({
      month: "2026-08",
      months: ["2026-09", "2026-08"],
      usedPercent: 160,
      totals: { storageGb: null },
    });
    expect(august.days.map((day) => day.day)).toEqual(["2026-08-10"]);
    expect(unknown.month).toBe("2026-09");
  });

  test("splits all usage on a self-hosted install, with no limit", async () => {
    vi.useFakeTimers({ now: NOW });
    const t = meterTest();
    const accountId = await seedAccount(t);
    await t.mutation(internal.account.budget.record, {
      accountId: accountId,
      usage: { egressGb: 1, storageGbMonths: 1 },
    });

    const usage = await t.run(async (ctx) => budgetUsage(ctx, accountId, NOW));

    expect(usage.usedPercent).toBeNull();
    expect(usage.level).toBe("ok");
    expect(usage.caps).toBeNull();
    expect(usage.shares.egressGb + usage.shares.storageGb).toBeCloseTo(100, 0);
  });
});

async function seedAccount(t: T, plan: Plan = "free"): Promise<Id<"accounts">> {
  return await t.run(async (ctx) => {
    const orgId = await ctx.db.insert("orgs", {
      name: "beeblast",
      slug: "beeblast",
      ownerAuthId: `auth_owner_${plan}`,
      plan: plan,
      createdAt: Date.now(),
    });

    return await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "beeblast",
      secretHash: "hash",
      status: "active" as const,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  });
}

async function reserve(
  t: T,
  sandbox: Pick<
    Doc<"sandboxReservations">,
    "accountId" | "provider" | "reservationKey" | "externalId"
  >,
): Promise<void> {
  await t.run(async (ctx) => {
    const held = await ctx.db
      .query("sandboxReservations")
      .withIndex("by_provider_and_reservationKey", (q) =>
        q
          .eq("provider", sandbox.provider)
          .eq("reservationKey", sandbox.reservationKey),
      )
      .unique();
    if (held) await ctx.db.delete(held._id);
    await ctx.db.insert("sandboxReservations", {
      accountId: sandbox.accountId,
      provider: sandbox.provider,
      reservationKey: sandbox.reservationKey,
      externalId: sandbox.externalId,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
  });
}
