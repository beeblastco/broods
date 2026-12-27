/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const stageTest = () => convexTest(schema, modules);

type T = ReturnType<typeof stageTest>;

const AUTH_ID = "auth_owner";

async function seedProject(
  t: T,
  projectName = "demo-app",
): Promise<{
  accountId: Id<"accounts">;
  projectId: Id<"projects">;
  stageId: Id<"stages">;
}> {
  return await t.run(async (ctx) => {
    const orgId = await ctx.db.insert("orgs", {
      name: "beeblast",
      slug: "beeblast",
      ownerAuthId: AUTH_ID,
      plan: "free" as const,
      createdAt: Date.now(),
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "beeblast",
      secretHash: "hash-beeblast",
      status: "active" as const,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const projectId = await ctx.db.insert("projects", {
      authId: AUTH_ID,
      orgId: orgId,
      name: projectName,
      slug: projectName,
      updatedAt: Date.now(),
    });
    const stageId = await ctx.db.insert("stages", {
      authId: AUTH_ID,
      projectId: projectId,
      name: "Development",
      kind: "development" as const,
      isDefault: true,
      updatedAt: Date.now(),
    });
    for (const name of ["DEEPSEEK_API_KEY", "ZALO_BOT_TOKEN"]) {
      await ctx.db.insert("environmentVariables", {
        projectId: projectId,
        stageId: stageId,
        name: name,
        ciphertext: `ct-${name}`,
        iv: `iv-${name}`,
        tag: `tag-${name}`,
        valueDigest: `digest-${name}`,
        updatedAt: Date.now(),
      });
    }

    return {
      accountId: accountId,
      projectId: projectId,
      stageId: stageId,
    };
  });
}

const list = (t: T, accountId: Id<"accounts">, project: string) =>
  t.query(internal.cli.stages.listByAccount, {
    accountId: accountId,
    project: project,
  });

const create = (
  t: T,
  accountId: Id<"accounts">,
  args: { project: string; name: string; duplicateFrom?: string },
) =>
  t.mutation(internal.cli.stages.createByAccount, {
    accountId: accountId,
    ...args,
  });

describe("listByAccount", () => {
  test("summarizes each stage with its agent and variable counts", async () => {
    const t = stageTest();
    const { accountId } = await seedProject(t);

    const stages = await list(t, accountId, "demo-app");

    expect(stages).toHaveLength(1);
    expect(stages?.[0]).toMatchObject({
      name: "Development",
      kind: "development",
      isDefault: true,
      agentCount: 0,
      variableCount: 2,
    });
  });

  test("returns null when the project is not in the account's org", async () => {
    const t = stageTest();
    const { accountId } = await seedProject(t);

    expect(await list(t, accountId, "other-project")).toBeNull();
  });
});

describe("createByAccount", () => {
  test("clones the source stage's environment variables", async () => {
    const t = stageTest();
    const { accountId, projectId } = await seedProject(t);

    const created = await create(t, accountId, {
      project: "demo-app",
      name: "staging",
      duplicateFrom: "development",
    });

    expect(created?.clonedFrom).toBe("Development");
    expect(created?.stage).toMatchObject({
      name: "staging",
      kind: "custom",
      isDefault: false,
      variableCount: 2,
    });

    // The clone must copy the ciphertext verbatim: the AES-GCM key is derived
    // from the shared secret alone, so re-encryption would be pointless churn.
    const cloned = await t.run(async (ctx) =>
      ctx.db
        .query("environmentVariables")
        .withIndex("by_projectId_and_stageId", (q) =>
          q
            .eq("projectId", projectId)
            .eq("stageId", created!.stage.id as Id<"stages">),
        )
        .collect(),
    );
    expect(cloned.map((entry) => entry.name).sort()).toEqual([
      "DEEPSEEK_API_KEY",
      "ZALO_BOT_TOKEN",
    ]);
    expect(cloned[0]?.ciphertext).toBe("ct-DEEPSEEK_API_KEY");
  });

  test("creates an empty stage when no source is given", async () => {
    const t = stageTest();
    const { accountId } = await seedProject(t);

    const created = await create(t, accountId, {
      project: "demo-app",
      name: "staging",
    });

    expect(created?.clonedFrom).toBeNull();
    expect(created?.stage.variableCount).toBe(0);
  });

  test("canonicalizes the reserved production name and kind", async () => {
    const t = stageTest();
    const { accountId } = await seedProject(t);

    const created = await create(t, accountId, {
      project: "demo-app",
      name: "production",
    });

    expect(created?.stage).toMatchObject({
      name: "Production",
      kind: "production",
      isDefault: false,
    });
  });

  test("rejects a name that already exists, case-insensitively", async () => {
    const t = stageTest();
    const { accountId } = await seedProject(t);

    await expect(
      create(t, accountId, { project: "demo-app", name: "DEVELOPMENT" }),
    ).rejects.toThrow(/already exists/);
  });

  test("rejects an unknown clone source", async () => {
    const t = stageTest();
    const { accountId } = await seedProject(t);

    await expect(
      create(t, accountId, {
        project: "demo-app",
        name: "staging",
        duplicateFrom: "nope",
      }),
    ).rejects.toThrow(/was not found/);
  });
});

const remove = (
  t: T,
  accountId: Id<"accounts">,
  stageId: string,
  authId = AUTH_ID,
) =>
  t.mutation(internal.cli.stages.removeByAccount, {
    accountId: accountId,
    authId: authId,
    stageId: stageId,
  });

describe("removeByAccount", () => {
  test("deletes the stage and its contents, and keeps the other stage's", async () => {
    const t = stageTest();
    const { accountId, projectId, stageId } = await seedProject(t);
    const created = await create(t, accountId, {
      project: "demo-app",
      name: "staging",
      duplicateFrom: "development",
    });

    const deleted = await remove(t, accountId, created!.stage.id);

    expect(deleted).toMatchObject({ name: "staging", variableCount: 2 });
    const stages = await list(t, accountId, "demo-app");
    expect(stages?.map((stage) => stage.name)).toEqual(["Development"]);
    expect(stages?.[0]?.variableCount).toBe(2);
    const variables = await t.run(async (ctx) =>
      ctx.db
        .query("environmentVariables")
        .withIndex("by_projectId_and_stageId", (q) =>
          q.eq("projectId", projectId),
        )
        .collect(),
    );
    expect(new Set(variables.map((entry) => entry.stageId))).toEqual(
      new Set([stageId]),
    );
  });

  test("frees the account-wide hooks the deleted stage managed", async () => {
    const t = stageTest();
    const { accountId, projectId } = await seedProject(t);
    const created = await create(t, accountId, {
      project: "demo-app",
      name: "staging",
    });
    await t.run(async (ctx) => {
      await ctx.db.insert("cliExternalResources", {
        accountId: accountId,
        projectId: projectId,
        stageId: created!.stage.id,
        kind: "hook" as const,
        name: "shared-hooks",
        externalId: `${accountId}/shared-hooks`,
        config: {},
        updatedAt: Date.now(),
      });
    });
    const managedElsewhere = (): Promise<string[]> =>
      t
        .query(internal.cli.sync.listExternalResourcesForAccount, {
          accountId: accountId,
          project: "demo-app",
          stage: "development",
        })
        .then((rows) =>
          rows
            .filter((row) => !row.own)
            .map((row) => `${row.kind}:${row.name}`),
        );
    expect(await managedElsewhere()).toEqual(["hook:shared-hooks"]);

    await remove(t, accountId, created!.stage.id);

    expect(await managedElsewhere()).toEqual([]);
  });

  test("refuses the default stage", async () => {
    const t = stageTest();
    const { accountId, stageId } = await seedProject(t);

    await expect(remove(t, accountId, stageId)).rejects.toThrow(
      /default stage cannot be deleted/,
    );
    expect(await list(t, accountId, "demo-app")).toHaveLength(1);
  });

  test("answers forbidden for a caller without an admin role", async () => {
    const t = stageTest();
    const { accountId, projectId } = await seedProject(t);
    const created = await create(t, accountId, {
      project: "demo-app",
      name: "staging",
    });
    await t.run(async (ctx) => {
      const project = await ctx.db.get(projectId);
      const userId = await ctx.db.insert("users", {
        authId: "auth_member",
        email: "member@example.com",
        name: "member",
        plan: "free" as const,
      });
      await ctx.db.insert("orgMembers", {
        orgId: project!.orgId,
        userId: userId,
        role: "member" as const,
        createdAt: Date.now(),
      });
    });

    expect(await remove(t, accountId, created!.stage.id, "auth_member")).toBe(
      "forbidden",
    );
    expect(await list(t, accountId, "demo-app")).toHaveLength(2);
  });

  test("returns null for an unknown stage and for another org's stage", async () => {
    const t = stageTest();
    const { accountId } = await seedProject(t);
    const foreignStage = await t.run(async (ctx) => {
      const orgId = await ctx.db.insert("orgs", {
        name: "other",
        slug: "other",
        ownerAuthId: AUTH_ID,
        plan: "free" as const,
        createdAt: Date.now(),
      });
      const projectId = await ctx.db.insert("projects", {
        authId: AUTH_ID,
        orgId: orgId,
        name: "theirs",
        slug: "theirs",
        updatedAt: Date.now(),
      });

      return await ctx.db.insert("stages", {
        authId: AUTH_ID,
        projectId: projectId,
        name: "staging",
        kind: "custom" as const,
        isDefault: false,
        updatedAt: Date.now(),
      });
    });

    expect(await remove(t, accountId, "never-existed")).toBeNull();
    expect(await remove(t, accountId, foreignStage)).toBeNull();
    await t.run(async (ctx) => {
      expect(await ctx.db.get(foreignStage)).not.toBeNull();
    });
  });
});

describe("stage names are slugs", () => {
  test("rejects a custom name that would not survive a URL", async () => {
    const t = stageTest();
    const { accountId } = await seedProject(t);

    await expect(
      create(t, accountId, { project: "demo-app", name: "My Stage / v2" }),
    ).rejects.toThrow(
      /lowercase letters, digits and dashes \(try "my-stage-v2"\)/,
    );
    await expect(
      create(t, accountId, { project: "demo-app", name: "-staging" }),
    ).rejects.toThrow(/lowercase letters/);
  });
});
