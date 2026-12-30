/// <reference types="vite/client" />
import { convexTest, type TestConvex } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import type { DataModel, Id } from "../_generated/dataModel";
import schema from "../schema";
import { deleteStageContents, duplicateStageContents } from "../stage";

const modules = import.meta.glob("../**/*.ts");

const cascadeTest = (): TestConvex<typeof schema> =>
  convexTest(schema, modules);

type T = ReturnType<typeof cascadeTest>;
type StageScopedTable = Extract<
  keyof DataModel,
  | "accountHooks"
  | "agentConfigs"
  | "canvasLayouts"
  | "agentDeployments"
  | "deployKeys"
  | "mcp"
  | "environmentVariables"
  | "environmentVariableReveals"
  | "channelRecords"
  | "agentPolicies"
  | "sandboxConfigs"
  | "workspaceConfigs"
  | "cliExternalResources"
>;

const AUTH_ID = "auth_owner";

// Runtime and audit tables are swept per account, so they are absent on purpose.
const STAGE_SCOPED_TABLES: StageScopedTable[] = [
  "accountHooks",
  "agentConfigs",
  "canvasLayouts",
  "agentDeployments",
  "deployKeys",
  "mcp",
  "environmentVariables",
  "environmentVariableReveals",
  "channelRecords",
  "agentPolicies",
  "sandboxConfigs",
  "workspaceConfigs",
  "cliExternalResources",
];

async function seedFullStage(t: T): Promise<{
  accountId: Id<"accounts">;
  projectId: Id<"projects">;
  stageId: Id<"stages">;
}> {
  return await t.run(async (ctx) => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "beeblast",
      slug: "beeblast",
      ownerAuthId: AUTH_ID,
      plan: "free" as const,
      createdAt: now,
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "beeblast",
      secretHash: "hash-beeblast",
      status: "active" as const,
      createdAt: now,
      updatedAt: now,
    });
    const projectId = await ctx.db.insert("projects", {
      authId: AUTH_ID,
      orgId: orgId,
      name: "demo-app",
      slug: "demo-app",
      updatedAt: now,
    });
    const stageId = await ctx.db.insert("stages", {
      authId: AUTH_ID,
      projectId: projectId,
      name: "Production",
      kind: "production" as const,
      isDefault: false,
      updatedAt: now,
    });

    await ctx.db.insert("accountHooks", {
      accountId: accountId,
      projectId: projectId,
      stageId: stageId,
      name: "notify",
      events: ["agent.finished"],
      bundleStorageKey: "account-hooks/notify.mjs",
      sha256: "notify",
      status: "active" as const,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert("agentConfigs", {
      authId: AUTH_ID,
      name: "planner",
      projectId: projectId,
      stageId: stageId,
      updatedAt: now,
    });
    await ctx.db.insert("canvasLayouts", {
      authId: AUTH_ID,
      projectId: projectId,
      stageId: stageId,
      nodes: [],
      edges: [],
      updatedAt: now,
    });
    await ctx.db.insert("agentDeployments", {
      authId: AUTH_ID,
      accountId: accountId,
      projectId: projectId,
      stageId: stageId,
      status: "active" as const,
      endpointId: `stage-${stageId.slice(-8)}`,
      projectSlug: "demo-app",
      stageSlug: "production",
      apiKeyHash: "hash-key",
      keyHint: "bd_…abcd",
      apiKeyCiphertext: "ct",
      apiKeyIv: "iv",
      apiKeyTag: "tag",
      updatedAt: now,
    });
    await ctx.db.insert("deployKeys", {
      accountId: accountId,
      projectId: projectId,
      stageId: stageId,
      name: "ci",
      keyHash: "hash-deploy",
      keyHint: "bd_…wxyz",
      status: "active" as const,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert("mcp", {
      accountId: accountId,
      projectId: projectId,
      stageId: stageId,
      name: "lookup",
      transport: "http" as const,
      url: "https://mcp.example.com/mcp",
      status: "active" as const,
      createdAt: now,
      updatedAt: now,
    });
    const environmentVariableId = await ctx.db.insert("environmentVariables", {
      projectId: projectId,
      stageId: stageId,
      name: "DEEPSEEK_API_KEY",
      ciphertext: "ct",
      iv: "iv",
      tag: "tag",
      valueDigest: "digest",
      updatedAt: now,
    });
    await ctx.db.insert("environmentVariableReveals", {
      projectId: projectId,
      stageId: stageId,
      environmentVariableId: environmentVariableId,
      name: "DEEPSEEK_API_KEY",
      source: "dashboard" as const,
      revealedByAuthId: AUTH_ID,
      revealedAt: now,
    });
    await ctx.db.insert("channelRecords", {
      accountId: accountId,
      projectId: projectId,
      stageId: stageId,
      platform: "slack",
      externalId: "C_LAMY",
      name: "#lamy",
      config: {},
      status: "active" as const,
      managedBy: "cli" as const,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert("agentPolicies", {
      accountId: accountId,
      projectId: projectId,
      stageId: stageId,
      name: "guardrails",
      document: { version: 1 as const, rules: [] },
      status: "active" as const,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert("sandboxConfigs", {
      accountId: accountId,
      projectId: projectId,
      stageId: stageId,
      name: "builder",
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert("workspaceConfigs", {
      accountId: accountId,
      projectId: projectId,
      stageId: stageId,
      name: "repo",
      config: {},
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert("cliExternalResources", {
      accountId: accountId,
      projectId: projectId,
      stageId: stageId,
      kind: "skill" as const,
      name: "research",
      externalId: "skill_1",
      config: {},
      updatedAt: now,
    });

    return {
      accountId: accountId,
      projectId: projectId,
      stageId: stageId,
    };
  });
}

async function rowsForStage(
  t: T,
  table: StageScopedTable,
  stageId: Id<"stages">,
) {
  return await t.run(async (ctx) => {
    const rows = await ctx.db.query(table).collect();

    return rows.filter((row) => row.stageId === stageId);
  });
}

// Both `stage.remove` and `cascade.purgeProject` run this, so a missed table orphans rows.
describe("deleteStageContents", () => {
  // Fake timers keep the scheduled runtime and S3 cleanup from logging past teardown.
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("leaves no row carrying the deleted stage id", async () => {
    const t = cascadeTest();
    const { stageId } = await seedFullStage(t);
    for (const table of STAGE_SCOPED_TABLES) {
      expect(
        (await rowsForStage(t, table, stageId)).length,
        `${table} should be seeded`,
      ).toBe(1);
    }

    await t.run(async (ctx) => {
      const stage = await ctx.db.get(stageId);
      await deleteStageContents(ctx, stage!);
    });

    const orphaned: string[] = [];
    for (const table of STAGE_SCOPED_TABLES) {
      const rows = await rowsForStage(t, table, stageId);
      if (rows.length > 0) orphaned.push(`${table} (${rows.length})`);
    }

    expect(orphaned).toEqual([]);
  });

  test("hands the stage's machines to the next sweep and leaves other stages' alone", async () => {
    const t = cascadeTest();
    const { accountId, projectId, stageId } = await seedFullStage(t);
    const expiresAt = Math.floor(Date.now() / 1000) + 3_600;
    await t.run(async (ctx) => {
      const now = Date.now();
      const otherStageId = await ctx.db.insert("stages", {
        authId: AUTH_ID,
        projectId: projectId,
        name: "Development",
        kind: "development" as const,
        isDefault: true,
        updatedAt: now,
      });
      for (const [name, stage] of [
        ["doomed", stageId],
        ["kept", otherStageId],
      ] as const) {
        const machine = {
          accountId: accountId,
          provider: "lambda" as const,
          reservationKey: `fs-${name}`,
          externalId: `vm-${name}`,
        };
        await ctx.db.insert("sandboxReservations", {
          ...machine,
          expiresAt: expiresAt,
          mountRoot: "/mnt/workspaces",
          mountSub: `sub-${name}`,
          unsavedSince: now,
        });
        await ctx.db.insert("sandboxInstances", {
          ...machine,
          projectId: projectId,
          stageId: stage,
          name: name,
          status: "running" as const,
          specs: { vcpu: 1, memoryMb: 2_048, storageGb: 8 },
          createdAt: now,
          lastUsedAt: now,
        });
      }
      await deleteStageContents(ctx, (await ctx.db.get(stageId))!);
    });
    // A run still going saves its machine once more, under the key it knows.
    await t.mutation(internal.runtime.saveSandboxReservation, {
      accountId: accountId,
      provider: "lambda",
      reservationKey: "fs-doomed",
      externalId: "vm-doomed",
    });

    const expired = await t.query(
      internal.runtime.listExpiredSandboxReservations,
      { limit: 10 },
    );
    expect(
      expired.map((row) => [
        row.reservationKey,
        row.externalId,
        row.ttlSeconds,
        row.mountRoot,
        row.mountSub,
        row.unsavedSince,
      ]),
    ).toEqual([
      ["teardown:vm-doomed", "vm-doomed", 60, undefined, undefined, undefined],
    ]);
    // Core still finds whose credentials started it, although its config is gone.
    const target = await t.query(internal.runtime.getSandboxReleaseTarget, {
      accountId: accountId,
      provider: "lambda",
      reservationKey: "teardown:vm-doomed",
      externalId: "vm-doomed",
    });
    expect(target.instance?.ownCredentials).toBe(false);
  });

  test("drops own-credential machines without queueing them for the sweeper", async () => {
    const t = cascadeTest();
    const { accountId, projectId, stageId } = await seedFullStage(t);
    const expiresAt = Math.floor(Date.now() / 1000) + 3_600;
    await t.run(async (ctx) => {
      const now = Date.now();
      const machine = {
        accountId: accountId,
        provider: "daytona" as const,
        reservationKey: "fs-byo",
        externalId: "vm-byo",
      };
      await ctx.db.insert("sandboxReservations", {
        ...machine,
        expiresAt: expiresAt,
      });
      await ctx.db.insert("sandboxInstances", {
        ...machine,
        projectId: projectId,
        stageId: stageId,
        name: "byo",
        status: "running" as const,
        ownCredentials: true,
        specs: { vcpu: 1, memoryMb: 2_048, storageGb: 8 },
        createdAt: now,
        lastUsedAt: now,
      });
      await ctx.db.insert("sandboxReservations", {
        accountId: accountId,
        provider: "daytona",
        reservationKey: "teardown:vm-byo-kept",
        externalId: "vm-byo-kept",
        expiresAt: expiresAt,
      });
      await ctx.db.insert("sandboxInstances", {
        accountId: accountId,
        provider: "daytona",
        reservationKey: "fs-byo-kept",
        externalId: "vm-byo-kept",
        projectId: projectId,
        stageId: stageId,
        name: "byo-kept",
        status: "running" as const,
        ownCredentials: true,
        specs: { vcpu: 1, memoryMb: 2_048, storageGb: 8 },
        createdAt: now,
        lastUsedAt: now,
      });
      await deleteStageContents(ctx, (await ctx.db.get(stageId))!);
    });

    const [reservations, instances] = await t.run(async (ctx) => [
      await ctx.db.query("sandboxReservations").collect(),
      await ctx.db.query("sandboxInstances").collect(),
    ]);
    expect(reservations).toEqual([]);
    expect(instances).toEqual([]);
  });

  test("deduplicates when a teardown reservation already exists for the machine", async () => {
    const t = cascadeTest();
    const { accountId, projectId, stageId } = await seedFullStage(t);
    const expiresAt = Math.floor(Date.now() / 1000) + 3_600;
    await t.run(async (ctx) => {
      const now = Date.now();
      await ctx.db.insert("sandboxReservations", {
        accountId: accountId,
        provider: "lambda",
        reservationKey: "fs-dup",
        externalId: "vm-dup",
        expiresAt: expiresAt,
      });
      await ctx.db.insert("sandboxReservations", {
        accountId: accountId,
        provider: "lambda",
        reservationKey: "teardown:vm-dup",
        externalId: "vm-dup",
        expiresAt: expiresAt,
      });
      await ctx.db.insert("sandboxInstances", {
        accountId: accountId,
        provider: "lambda",
        reservationKey: "fs-dup",
        externalId: "vm-dup",
        projectId: projectId,
        stageId: stageId,
        name: "dup",
        status: "running" as const,
        specs: { vcpu: 1, memoryMb: 2_048, storageGb: 8 },
        createdAt: now,
        lastUsedAt: now,
      });
      await deleteStageContents(ctx, (await ctx.db.get(stageId))!);
    });

    const expired = await t.query(
      internal.runtime.listExpiredSandboxReservations,
      { limit: 10 },
    );
    expect(
      expired.map((row) => [
        row.reservationKey,
        row.externalId,
        row.ttlSeconds,
      ]),
    ).toEqual([["teardown:vm-dup", "vm-dup", 60]]);
    const deleted = await t.mutation(
      internal.runtime.deleteSandboxReservation,
      {
        accountId: accountId,
        provider: "lambda",
        reservationKey: "teardown:vm-dup",
        expectedExternalId: "vm-dup",
        onlyExpired: true,
      },
    );
    expect(deleted).toBe(true);
  });

  test("leaves account-scoped worker workspaces alone while sweeping stage-scoped ones", async () => {
    const t = cascadeTest();
    const { accountId, projectId, stageId } = await seedFullStage(t);
    const expiresAt = Math.floor(Date.now() / 1000) + 3_600;
    await t.run(async (ctx) => {
      const now = Date.now();
      const stageWorkspaceId = await ctx.db.insert("workspaceConfigs", {
        accountId: accountId,
        projectId: projectId,
        stageId: stageId,
        name: "stage-disk",
        config: {},
        createdAt: now,
        updatedAt: now,
      });
      const sharedWorkspaceId = await ctx.db.insert("workspaceConfigs", {
        accountId: accountId,
        name: "shared-disk",
        config: {},
        createdAt: now,
        updatedAt: now,
      });
      for (const [name, workspaceId] of [
        ["stage", stageWorkspaceId],
        ["shared", sharedWorkspaceId],
      ] as const) {
        const machine = {
          accountId: accountId,
          provider: "worker" as const,
          reservationKey: `fs-${name}`,
          externalId: `wk-${name}`,
        };
        await ctx.db.insert("sandboxReservations", {
          ...machine,
          expiresAt: expiresAt,
        });
        await ctx.db.insert("sandboxInstances", {
          ...machine,
          projectId: projectId,
          stageId: stageId,
          workspaceId: workspaceId,
          name: name,
          status: "running" as const,
          specs: { vcpu: 1, memoryMb: 2_048, storageGb: 8 },
          createdAt: now,
          lastUsedAt: now,
        });
      }
      await deleteStageContents(ctx, (await ctx.db.get(stageId))!);
    });

    const expired = await t.query(
      internal.runtime.listExpiredSandboxReservations,
      { limit: 10 },
    );
    expect(
      expired.map((row) => [
        row.reservationKey,
        row.externalId,
        row.ttlSeconds,
      ]),
    ).toEqual([["teardown:wk-stage", "wk-stage", 60]]);
    const shared = await t.query(internal.runtime.getSandboxReservationRecord, {
      provider: "worker",
      reservationKey: "fs-shared",
    });
    expect(shared?.externalId).toBe("wk-shared");
    expect(shared?.expiresAt).toBe(expiresAt);
  });

  test("a copied stage's server starts signed out", async () => {
    vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
    const t = cascadeTest();
    const { projectId, stageId } = await seedFullStage(t);
    const copyId = await t.run(async (ctx) => {
      const [server] = await ctx.db.query("mcp").collect();
      await ctx.db.patch(server!._id, {
        connection: {
          clientId: "client_1",
          tokenUrl: "https://auth.example.com/token",
          resource: "https://mcp.example.com/mcp",
          expiresAt: 1,
          updatedAt: 1,
        },
        connectionCiphertext: "ct",
        connectionIv: "iv",
        connectionTag: "tag",
      });

      return await ctx.db.insert("stages", {
        authId: AUTH_ID,
        projectId: projectId,
        name: "Copy",
        kind: "development" as const,
        isDefault: false,
        updatedAt: 1,
      });
    });

    await t.run(async (ctx) => {
      await duplicateStageContents(ctx, AUTH_ID, projectId, stageId, copyId, 2);
    });
    const copied = await t.run(async (ctx) =>
      (await ctx.db.query("mcp").collect()).find(
        (server) => server.stageId === copyId,
      ),
    );

    expect(copied?.connection).toBeUndefined();
    expect(copied?.connectionCiphertext).toBeUndefined();
    vi.unstubAllEnvs();
  });

  test("deletes the account's own agents row and leaves another account's alone", async () => {
    const t = cascadeTest();
    const { accountId, projectId, stageId } = await seedFullStage(t);
    const { ownAgentId, foreignAgentId } = await t.run(async (ctx) => {
      const now = Date.now();
      const foreignOrgId = await ctx.db.insert("orgs", {
        name: "other",
        slug: "other",
        ownerAuthId: "auth_other",
        plan: "free" as const,
        createdAt: now,
      });
      const foreignAccountId = await ctx.db.insert("accounts", {
        orgId: foreignOrgId,
        username: "other",
        secretHash: "hash-other",
        status: "active" as const,
        createdAt: now,
        updatedAt: now,
      });
      const agentIds = {
        ownAgentId: await ctx.db.insert("agents", {
          accountId: accountId,
          name: "ours",
          createdAt: now,
          updatedAt: now,
        }),
        foreignAgentId: await ctx.db.insert("agents", {
          accountId: foreignAccountId,
          name: "theirs",
          createdAt: now,
          updatedAt: now,
        }),
      };
      for (const agentId of Object.values(agentIds)) {
        await ctx.db.insert("agentConfigs", {
          authId: AUTH_ID,
          name: agentId,
          agentId: agentId,
          projectId: projectId,
          stageId: stageId,
          updatedAt: now,
        });
      }

      return agentIds;
    });

    await t.run(async (ctx) => {
      const stage = await ctx.db.get(stageId);
      await deleteStageContents(ctx, stage!);
    });

    expect(await rowsForStage(t, "agentConfigs", stageId)).toEqual([]);
    await t.run(async (ctx) => {
      expect(await ctx.db.get(ownAgentId)).toBeNull();
      expect(await ctx.db.get(foreignAgentId)).not.toBeNull();
    });
  });

  // The webhook lookup ignores stageId: an orphaned record routes messages into the dead
  // stage and squats the (accountId, platform, externalId) slot `create` guards.
  test("frees the channel place so it can be rebound after deletion", async () => {
    const t = cascadeTest();
    const { accountId, stageId } = await seedFullStage(t);

    await t.run(async (ctx) => {
      const stage = await ctx.db.get(stageId);
      await deleteStageContents(ctx, stage!);
    });

    const stillRouting = await t.run(async (ctx) =>
      ctx.db
        .query("channelRecords")
        .withIndex("by_accountId_platform_external", (q) =>
          q
            .eq("accountId", accountId)
            .eq("platform", "slack")
            .eq("externalId", "C_LAMY")
            .eq("status", "active"),
        )
        .first(),
    );

    expect(stillRouting).toBeNull();
  });
});
