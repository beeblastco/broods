/// <reference types="vite/client" />

import workosTest from "@convex-dev/workos-authkit/test";
import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api, components, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { deleteAccountContentsBatch } from "../model/cascade";
import type { ResourceUsage } from "../model/resourceUsage";
import { budgetUsage, projectUsage } from "../model/usageMeter";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const NOW = Date.UTC(2026, 9, 16, 12);
const DAY = "2026-10-16";
const MINUTE_MS = 60 * 1000;
const SPECS = { vcpu: 1, memoryMb: 2048, storageGb: 8 };

const meterTest = () => convexTest(schema, modules);

type T = ReturnType<typeof meterTest>;

interface Seeded {
  stageId: Id<"stages">;
  accountId: Id<"accounts">;
  projectId: Id<"projects">;
  agents: Id<"agents">[];
  sandboxId: Id<"sandboxConfigs">;
  mcpId: Id<"mcp">;
  workspaceId: Id<"workspaceConfigs">;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("a project's usage splits by agent and service", () => {
  test("the dashboard reads a month as the org's owner, and no one else does", async () => {
    vi.useFakeTimers({ now: NOW });
    const t = meterTest();
    workosTest.register(t);
    const seeded = await seed(t);
    await record(
      t,
      seeded,
      { hostedMcpGbSeconds: 1800, hostedMcpRequests: 12 },
      {
        projectId: seeded.projectId,
        agentId: seeded.agents[0],
        mcpServerId: seeded.mcpId,
      },
    );
    for (const id of ["auth_acme", "auth_stranger"]) await signUp(t, id);
    const args = { projectId: seeded.projectId, month: DAY.slice(0, 7) };

    const own = await t
      .withIdentity({ subject: "auth_acme" })
      .query(api.account.resourceUsage.forMonth, args);
    const other = await t
      .withIdentity({ subject: "auth_stranger" })
      .query(api.account.resourceUsage.forMonth, args);

    expect(own?.rows.map((row) => row.totals.hostedMcpRequests)).toEqual([12]);
    expect(other).toBeNull();
  });

  test("the rows add up to what the project was billed", async () => {
    vi.useFakeTimers({ now: NOW - 1000 });
    const t = meterTest();
    const seeded = await seed(t);
    const [agent] = seeded.agents;
    await useSandbox(t, seeded, "box-a", agent);
    vi.setSystemTime(NOW + 10 * MINUTE_MS);
    await t.mutation(internal.sandbox.instances.remove, {
      accountId: seeded.accountId,
      reservationKey: "box-a",
    });
    await record(
      t,
      seeded,
      { hostedMcpGbSeconds: 1800, hostedMcpRequests: 12 },
      {
        projectId: seeded.projectId,
        agentId: agent,
        mcpServerId: seeded.mcpId,
      },
    );
    await t.mutation(internal.account.budget.record, {
      accountId: seeded.accountId,
      usage: { egressGb: 2 },
      source: { workspaceId: seeded.workspaceId },
      others: [
        { usage: { egressGb: 1 }, source: { projectId: seeded.projectId } },
      ],
    });
    await t.mutation(internal.account.budget.record, {
      accountId: seeded.accountId,
      usage: { storageGbMonths: 5 / 30 },
      projectStorage: [
        { projectId: seeded.projectId, storageGbMonths: 5 / 30 },
      ],
      workspaceStorage: [
        {
          projectId: seeded.projectId,
          workspaceId: seeded.workspaceId,
          storageGbMonths: 5 / 30,
        },
      ],
    });

    const usage = await read(t, seeded);
    const billed = await t.run(async (ctx) => {
      const account = await ctx.db.get(seeded.accountId);
      if (!account) throw new Error("account missing");
      const [project] = await projectUsage(
        ctx,
        account,
        await budgetUsage(ctx, account._id, Date.now()),
      );

      return project?.totals;
    });

    expect(usage.rows.map(label)).toEqual([
      "- / files",
      "research / box",
      "research / browser",
      "- / -",
    ]);
    expect(usage.totals.sandboxHours).toBeCloseTo(billed?.sandboxHours ?? 0, 9);
    expect(usage.totals.hostedMcpHours).toBeCloseTo(
      billed?.hostedMcpHours ?? 0,
      9,
    );
    expect(usage.totals).toMatchObject({
      hostedMcpRequests: 12,
      storageGb: 5,
      egressGb: 3,
    });
    expect(row(usage, "research / box").totals.sandboxHours).toBeCloseTo(
      usage.totals.sandboxHours,
      9,
    );
    expect(row(usage, "research / browser").totals.hostedMcpRequests).toBe(12);
    expect(row(usage, "- / files").totals).toMatchObject({
      storageGb: 5,
      egressGb: 2,
    });
    expect(row(usage, "- / -").totals).toMatchObject({
      sandboxHours: 0,
      storageGb: 0,
      egressGb: 1,
    });
    expect(usage.trackedFrom).toBe(DAY);
  });

  test("a sandbox two agents use bills each for its own stretch", async () => {
    vi.useFakeTimers({ now: NOW - 1000 });
    const t = meterTest();
    const seeded = await seed(t);
    const [first, second] = seeded.agents;
    await useSandbox(t, seeded, "box-shared", first);
    vi.setSystemTime(NOW + 10 * MINUTE_MS);
    await useSandbox(t, seeded, "box-shared", second);
    vi.setSystemTime(NOW + 40 * MINUTE_MS);
    await t.mutation(internal.sandbox.instances.remove, {
      accountId: seeded.accountId,
      reservationKey: "box-shared",
    });

    const usage = await read(t, seeded);
    const hoursOf = (agent: string): number =>
      usage.rows.find((entry) => entry.agent?.id === agent)?.totals
        .sandboxHours ?? 0;

    expect(usage.rows).toHaveLength(2);
    expect(usage.rows.map((entry) => entry.shared)).toEqual([true, true]);
    expect(hoursOf(first)).toBeGreaterThan(0);
    expect(hoursOf(second)).toBeGreaterThan(hoursOf(first));
    expect(
      (await read(t, seeded, { agent: second })).rows.map(
        (entry) => entry.agent?.id,
      ),
    ).toEqual([second]);
  });

  test("an agent taking a sandbox over within a minute still leaves the first its stretch", async () => {
    vi.useFakeTimers({ now: NOW });
    const t = meterTest();
    const seeded = await seed(t);
    const [first, second] = seeded.agents;
    await useSandbox(t, seeded, "box-quick", first);
    vi.setSystemTime(NOW + MINUTE_MS / 2);
    await useSandbox(t, seeded, "box-quick", second);
    vi.setSystemTime(NOW + 2 * MINUTE_MS);
    await t.mutation(internal.sandbox.instances.remove, {
      accountId: seeded.accountId,
      reservationKey: "box-quick",
    });

    const usage = await read(t, seeded);
    const taken = usage.rows.find((entry) => entry.agent?.id === second);

    // 90 of the 120 seconds; the first 30 and the launch stay with the first agent.
    expect(taken?.totals.sandboxHours).toBeCloseTo(90 / 3600, 4);
  });

  test("a deleted server keeps its name, and filters narrow the rows", async () => {
    vi.useFakeTimers({ now: NOW });
    const t = meterTest();
    const seeded = await seed(t);
    const [agent] = seeded.agents;
    await record(
      t,
      seeded,
      { hostedMcpGbSeconds: 900, hostedMcpRequests: 3 },
      {
        projectId: seeded.projectId,
        agentId: agent,
        mcpServerId: seeded.mcpId,
      },
    );
    await record(t, seeded, { ingressGb: 1 }, { agentId: agent });
    await t.mutation(internal.account.mcp.remove, {
      accountId: seeded.accountId,
      serverId: seeded.mcpId,
    });
    vi.setSystemTime(NOW + 24 * 60 * MINUTE_MS);
    await record(
      t,
      seeded,
      { hostedMcpGbSeconds: 900, hostedMcpRequests: 1 },
      {
        projectId: seeded.projectId,
        agentId: agent,
        mcpServerId: seeded.mcpId,
      },
    );

    const all = await read(t, seeded);
    const mcpOnly = await read(t, seeded, { resource: "mcp" });
    const byService = await read(t, seeded, { service: "browser" });

    expect(row(all, "research / browser").service).toMatchObject({
      kind: "mcp",
      name: "browser",
      deleted: true,
    });
    expect(all.rows.map(label)).toEqual(["research / -", "research / browser"]);
    expect(mcpOnly.rows.map(label)).toEqual(["research / browser"]);
    expect(byService.totals).toMatchObject({
      hostedMcpRequests: 4,
      ingressGb: 0,
    });
  });

  test("rows older than a year are pruned; the project day stays", async () => {
    vi.useFakeTimers({ now: NOW });
    const t = meterTest();
    const seeded = await seed(t);
    await record(
      t,
      seeded,
      { egressGb: 1 },
      { workspaceId: seeded.workspaceId },
    );
    vi.setSystemTime(NOW + 400 * 24 * 60 * MINUTE_MS);
    await record(
      t,
      seeded,
      { egressGb: 1 },
      { workspaceId: seeded.workspaceId },
    );
    await t.mutation(internal.account.budget.pruneSourceDays, {});

    const { sources, projectDays } = await t.run(async (ctx) => ({
      sources: await ctx.db.query("usageSourceDays").collect(),
      projectDays: await ctx.db.query("usageProjectDays").collect(),
    }));

    expect(sources.map((entry) => entry.day)).toEqual(["2027-11-20"]);
    expect(projectDays).toHaveLength(2);
  });
});

function label(entry: ResourceUsage["rows"][number]): string {
  return `${entry.agent?.name ?? "-"} / ${entry.service?.name ?? "-"}`;
}

async function read(
  t: T,
  seeded: Seeded,
  filter: { resource?: "mcp"; service?: string; agent?: string } = {},
): Promise<ResourceUsage> {
  const usage = await t.query(internal.account.resourceUsage.forProject, {
    accountId: seeded.accountId,
    project: "support-bot",
    from: "2026-10-01",
    to: "2026-10-31",
    ...filter,
  });
  if (!usage) throw new Error("project missing");

  return usage;
}

async function record(
  t: T,
  seeded: Seeded,
  usage: {
    egressGb?: number;
    ingressGb?: number;
    hostedMcpGbSeconds?: number;
    hostedMcpRequests?: number;
  },
  source: {
    projectId?: string;
    agentId?: string;
    workspaceId?: string;
    mcpServerId?: string;
  },
): Promise<void> {
  await t.mutation(internal.account.budget.record, {
    accountId: seeded.accountId,
    usage: usage,
    source: source,
  });
}

function row(
  usage: ResourceUsage,
  name: string,
): ResourceUsage["rows"][number] {
  const found = usage.rows.find((entry) => label(entry) === name);
  if (!found) throw new Error(`no row ${name}`);

  return found;
}

async function signUp(t: T, authId: string): Promise<void> {
  const now = new Date(NOW).toISOString();
  await t.mutation(components.workOSAuthKit.lib.onWebhookEvent, {
    event: {
      id: `evt_${authId}`,
      event: "user.created",
      createdAt: now,
      data: {
        id: authId,
        email: `${authId}@example.invalid`,
        emailVerified: true,
        metadata: {},
        createdAt: now,
        updatedAt: now,
      },
    },
  });
}

async function seed(t: T): Promise<Seeded> {
  return await t.run(async (ctx) => {
    const orgId = await ctx.db.insert("orgs", {
      name: "acme",
      slug: "acme",
      ownerAuthId: "auth_acme",
      plan: "pro",
      createdAt: NOW,
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "acme",
      secretHash: "hash",
      status: "active" as const,
      createdAt: NOW,
      updatedAt: NOW,
    });
    const projectId = await ctx.db.insert("projects", {
      authId: "auth_acme",
      orgId: orgId,
      name: "Support bot",
      slug: "support-bot",
      updatedAt: NOW,
    });
    const stageId = await ctx.db.insert("stages", {
      authId: "auth_acme",
      projectId: projectId,
      name: "Development",
      kind: "development",
      isDefault: true,
      updatedAt: NOW,
    });
    const scope = {
      accountId: accountId,
      projectId: projectId,
      stageId: stageId,
      createdAt: NOW,
      updatedAt: NOW,
    };
    const agents: Id<"agents">[] = [];
    for (const name of ["research", "coder"]) {
      const agentId = await ctx.db.insert("agents", {
        accountId: accountId,
        name: name,
        createdAt: NOW,
        updatedAt: NOW,
      });
      await ctx.db.insert("agentConfigs", {
        authId: "auth_acme",
        projectId: projectId,
        stageId: stageId,
        agentId: agentId,
        name: name,
        updatedAt: NOW,
      });
      agents.push(agentId);
    }

    return {
      accountId: accountId,
      projectId: projectId,
      agents: agents,
      stageId: stageId,
      sandboxId: await ctx.db.insert("sandboxConfigs", {
        ...scope,
        name: "box",
        managedBy: "cli",
      }),
      mcpId: await ctx.db.insert("mcp", {
        ...scope,
        name: "browser",
        transport: "hosted",
        status: "active",
      }),
      workspaceId: await ctx.db.insert("workspaceConfigs", {
        ...scope,
        name: "files",
        config: {},
      }),
    };
  });
}

async function useSandbox(
  t: T,
  seeded: Seeded,
  reservationKey: string,
  agentId: Id<"agents"> | undefined,
): Promise<void> {
  await t.run(async (ctx) => {
    const held = await ctx.db
      .query("sandboxReservations")
      .withIndex("by_provider_and_reservationKey", (q) =>
        q.eq("provider", "lambda").eq("reservationKey", reservationKey),
      )
      .unique();
    if (!held) {
      await ctx.db.insert("sandboxReservations", {
        accountId: seeded.accountId,
        provider: "lambda",
        reservationKey: reservationKey,
        externalId: `vm-${reservationKey}`,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      });
    }
  });
  if (Date.now() < NOW) vi.setSystemTime(NOW);
  await t.mutation(internal.sandbox.instances.upsert, {
    accountId: seeded.accountId,
    projectId: seeded.projectId,
    provider: "lambda",
    reservationKey: reservationKey,
    externalId: `vm-${reservationKey}`,
    name: "box",
    specs: SPECS,
    sandboxConfigId: seeded.sandboxId,
    ...(agentId ? { agentId: agentId } : {}),
  });
}

test("a shared batch links its traces once, within the project and the last 90 days", async (): Promise<void> => {
  vi.useFakeTimers({ now: NOW });
  const t = meterTest();
  workosTest.register(t);
  const { accountId, projectId, stageId, mcpId, agents } = await seed(t);
  for (const id of ["auth_acme", "auth_stranger"]) await signUp(t, id);
  await t.run(async (ctx) => {
    await ctx.db.insert("agentDeployments", {
      authId: "auth_acme",
      accountId: accountId,
      projectId: projectId,
      stageId: stageId,
      status: "active",
      endpointId: "test-stage",
      projectSlug: "support-bot",
      stageSlug: "dev",
      apiKeyHash: "hash",
      keyHint: "hint",
      apiKeyCiphertext: "",
      apiKeyIv: "",
      apiKeyTag: "",
      updatedAt: NOW,
    });
  });
  const usage = { hostedMcpGbSeconds: 1800, hostedMcpRequests: 1 };
  const traces = ["a", "b"].map((c) => ({
    endpointId: "test-stage",
    traceId: c.repeat(32),
  }));
  const source = {
    projectId: projectId,
    mcpServerId: mcpId,
    agentId: agents[0],
    contributions: [{ usage: usage, traces: traces }],
  };
  for (let i = 0; i < 2; i++)
    await t.mutation(internal.account.budget.record, {
      accountId: accountId,
      at: NOW,
      writeId: "shared",
      usage: usage,
      source: source,
    });
  const args = {
    projectId: projectId,
    resource: "mcp" as const,
    serviceId: mcpId,
    from: NOW - 1,
    to: NOW + 1,
    paginationOpts: { numItems: 10, cursor: null },
  };
  const caller = t.withIdentity({ subject: "auth_acme" });
  const query = api.account.resourceUsage.contributions;
  const rows = await caller.query(query, args);
  expect(rows.page).toHaveLength(1);
  expect(rows.page[0].traces).toEqual(
    traces.map((t) => ({ traceId: t.traceId, stageId: stageId })),
  );
  expect(rows.page[0].amount).toBeCloseTo(
    (await caller.query(api.account.resourceUsage.forMonth, {
      projectId: projectId,
      month: "2026-10",
    }))!.totals.hostedMcpHours,
  );
  expect(
    (await caller.query(query, { ...args, agentId: agents[1] })).page,
  ).toHaveLength(0);
  await expect(
    t.withIdentity({ subject: "auth_stranger" }).query(query, args),
  ).rejects.toThrow("Project not found");
  vi.setSystemTime(NOW + 89 * 86400000);
  expect((await caller.query(query, args)).page).toHaveLength(1);
  vi.setSystemTime(NOW + 91 * 86400000);
  expect((await caller.query(query, args)).page).toHaveLength(0);
  await t.mutation(internal.account.budget.pruneContributions, {});
  expect(
    await t.run((ctx) => ctx.db.query("resourceContributions").collect()),
  ).toHaveLength(0);
});

test("removes fresh trace links on project and account teardown", async (): Promise<void> => {
  const t = meterTest();
  const { accountId, projectId, stageId } = await seed(t);
  const save = () =>
    t.run((ctx) =>
      ctx.db.insert("resourceContributions", {
        accountId: accountId,
        projectId: projectId,
        at: Date.now(),
        resource: "egress",
        amount: 1,
        traces: [{ stageId: stageId, traceId: "c".repeat(32) }],
      }),
    );
  const first = await save();
  await t.mutation(internal.account.budget.pruneContributions, {
    projectId: projectId,
  });
  expect(await t.run((ctx) => ctx.db.get(first))).toBeNull();
  const second = await save();
  await t.run(async (ctx) => {
    while (!(await deleteAccountContentsBatch(ctx, accountId))) {
      continue;
    }
  });
  expect(await t.run((ctx) => ctx.db.get(second))).toBeNull();
});

test("agent-filtered contributions paginate directly by agent index", async (): Promise<void> => {
  const t = meterTest();
  workosTest.register(t);
  const { accountId, projectId, stageId, agents } = await seed(t);
  await signUp(t, "auth_acme");
  const now = Date.now();
  await t.run(async (ctx) => {
    await ctx.db.insert("resourceContributions", {
      accountId: accountId,
      projectId: projectId,
      serviceId: "shared-mcp",
      agentId: agents[1],
      resource: "mcp",
      at: now - 10_000,
      amount: 0.5,
      traces: [{ stageId: stageId, traceId: "d".repeat(32) }],
    });
    for (let i = 0; i < 45; i++) {
      await ctx.db.insert("resourceContributions", {
        accountId: accountId,
        projectId: projectId,
        serviceId: "shared-mcp",
        agentId: agents[0],
        resource: "mcp",
        at: now - 1000 + i,
        amount: 0.1,
        traces: [{ stageId: stageId, traceId: "e".repeat(32) }],
      });
    }
  });
  const caller = t.withIdentity({ subject: "auth_acme" });
  const page = await caller.query(api.account.resourceUsage.contributions, {
    projectId: projectId,
    resource: "mcp",
    serviceId: "shared-mcp",
    agentId: agents[1],
    from: now - 20_000,
    to: now + 1000,
    paginationOpts: { numItems: 10, cursor: null },
  });
  expect(page.page).toHaveLength(1);
  expect(page.page[0].agentId).toBe(agents[1]);
  expect(page.isDone).toBe(true);
});
