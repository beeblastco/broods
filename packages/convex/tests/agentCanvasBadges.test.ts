/// <reference types="vite/client" />
import { convexTest, type TestConvex } from "convex-test";
import { describe, expect, test, vi } from "vitest";
import { api } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import schema from "../schema";

const OWNER_AUTH_ID = "auth_owner";

const caller = vi.hoisted(() => ({ authId: "auth_owner" }));

// The query reads its caller through the WorkOS component, absent from the test runtime.
vi.mock("../auth", () => ({
  authKit: { getAuthUser: async () => ({ id: caller.authId }) },
}));

const modules = import.meta.glob("../**/*.ts");

const badgesTest = (): TestConvex<typeof schema> => convexTest(schema, modules);

type T = ReturnType<typeof badgesTest>;

type Seeded = {
  configs: Record<"chat" | "plain" | "writer", Id<"agentConfigs">>;
  otherStageConfigId: Id<"agentConfigs">;
  otherStageId: Id<"stages">;
  projectId: Id<"projects">;
  stageId: Id<"stages">;
};

describe("agent.config.canvasBadges", () => {
  test("reads each agent of the stage as its card draws it", async () => {
    const t = badgesTest();
    const { configs, projectId, stageId } = await seed(t);
    caller.authId = OWNER_AUTH_ID;

    const badges = await t.query(api.agent.config.canvasBadges, {
      projectId: projectId,
      stageId: stageId,
    });

    expect(badges).toEqual({
      [configs.writer]: {
        modelId: null,
        modelKeyMissing: null,
        publicAccess: true,
        skills: ["skills/release-notes", "triage"],
        structuredOutput: true,
        voice: null,
      },
      // Skills switched off load none, whatever the list still names.
      [configs.chat]: {
        modelId: null,
        modelKeyMissing: null,
        publicAccess: false,
        skills: [],
        structuredOutput: false,
        voice: null,
      },
      [configs.plain]: {
        modelId: null,
        modelKeyMissing: null,
        publicAccess: false,
        skills: [],
        structuredOutput: false,
        voice: null,
      },
    });
  });

  test("a skill list with a non-string entry still answers", async () => {
    const t = badgesTest();
    const { projectId, stageId } = await seed(t);
    caller.authId = OWNER_AUTH_ID;
    // The column checks shape only, so the Skills JSON editor can still save a number.
    const mixed = await t.run(
      async (ctx) =>
        await ctx.db.insert("agentConfigs", {
          authId: OWNER_AUTH_ID,
          name: "mixed",
          projectId: projectId,
          stageId: stageId,
          extraConfig: { skills: { enabled: true, allowed: ["triage", 1] } },
          updatedAt: Date.now(),
        }),
    );

    const badges = await t.query(api.agent.config.canvasBadges, {
      projectId: projectId,
      stageId: stageId,
    });

    expect(badges[mixed]).toEqual({
      modelId: null,
      modelKeyMissing: null,
      publicAccess: false,
      skills: ["triage"],
      structuredOutput: false,
      voice: null,
    });
  });

  test("a model key is missing until every variable it reads exists where the agent reads it", async () => {
    const t = badgesTest();
    const { projectId, stageId } = await seed(t);
    caller.authId = OWNER_AUTH_ID;
    const agent = async (
      name: string,
      fields: Partial<
        Pick<Doc<"agentConfigs">, "extraConfig" | "managedBy" | "provider">
      >,
    ): Promise<Id<"agentConfigs">> =>
      await t.run(
        async (ctx) =>
          await ctx.db.insert("agentConfigs", {
            authId: OWNER_AUTH_ID,
            name: name,
            projectId: projectId,
            stageId: stageId,
            provider: "anthropic",
            ...fields,
            updatedAt: Date.now(),
          }),
      );
    const keyRef = (apiKey: string): Doc<"agentConfigs">["extraConfig"] => ({
      provider: { anthropic: { apiKey: apiKey } },
    });
    const agents = {
      api: await agent("api", {
        extraConfig: keyRef("${ACCOUNT_KEY}"),
        managedBy: "api",
      }),
      chatgpt: await agent("chatgpt", { provider: "chatgpt" }),
      cli: await agent("cli", {
        extraConfig: keyRef("${ACCOUNT_KEY}"),
        managedBy: "cli",
      }),
      lower: await agent("lower", {
        extraConfig: keyRef("${support_key}"),
        managedBy: "cli",
      }),
      noKey: await agent("no-key", {}),
      parts: await agent("parts", {
        extraConfig: keyRef("${PART_A}${PART_B}"),
      }),
    };
    await t.run(async (ctx) => {
      const project = await ctx.db.get(projectId);
      if (!project) throw new Error("seed lost its project");
      const accountId = await ctx.db.insert("accounts", {
        orgId: project.orgId,
        username: "example",
        secretHash: "x",
        status: "active",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      await ctx.db.insert("accountEnvVars", {
        accountId: accountId,
        name: "ACCOUNT_KEY",
        ciphertext: "x",
        iv: "x",
        tag: "x",
        updatedAt: Date.now(),
      });
      await ctx.db.insert("environmentVariables", {
        projectId: projectId,
        stageId: stageId,
        name: "PART_A",
        ciphertext: "x",
        iv: "x",
        tag: "x",
        valueDigest: "x",
        updatedAt: Date.now(),
      });
    });

    const badges = await t.query(api.agent.config.canvasBadges, {
      projectId: projectId,
      stageId: stageId,
    });

    expect({
      api: badges[agents.api]?.modelKeyMissing,
      chatgpt: badges[agents.chatgpt]?.modelKeyMissing,
      cli: badges[agents.cli]?.modelKeyMissing,
      lower: badges[agents.lower]?.modelKeyMissing,
      noKey: badges[agents.noKey]?.modelKeyMissing,
      parts: badges[agents.parts]?.modelKeyMissing,
    }).toEqual({
      api: null,
      chatgpt: null,
      // A CLI agent reads the stage, never the account's variables.
      cli: { names: ["ACCOUNT_KEY"], scope: "stage" },
      // Stage variable names are uppercase: a lowercase ref never resolves, so it is flagged.
      lower: { names: ["support_key"], scope: "stage" },
      // Core refuses a provider with no apiKey, whatever the stage holds.
      noKey: { names: [], scope: "stage" },
      parts: { names: ["PART_B"], scope: "stage" },
    });
  });

  test("with no stage reads the project's default stage", async () => {
    const t = badgesTest();
    const { configs, otherStageConfigId, projectId } = await seed(t);
    caller.authId = OWNER_AUTH_ID;

    const badges = await t.query(api.agent.config.canvasBadges, {
      projectId: projectId,
    });

    expect(Object.keys(badges).sort()).toEqual(
      [configs.chat, configs.plain, configs.writer].sort(),
    );
    expect(badges[otherStageConfigId]).toBeUndefined();
  });

  test("a member reads the badges, as they read the config", async () => {
    const t = badgesTest();
    const { configs, projectId, stageId } = await seed(t);
    caller.authId = "auth_member";

    const badges = await t.query(api.agent.config.canvasBadges, {
      projectId: projectId,
      stageId: stageId,
    });

    expect(badges[configs.writer]?.publicAccess).toBe(true);
  });

  test("answers nothing outside the org or for another project's stage", async () => {
    const t = badgesTest();
    const { otherStageId, projectId, stageId } = await seed(t);
    const other = await seed(t);

    caller.authId = "auth_stranger";
    expect(
      await t.query(api.agent.config.canvasBadges, {
        projectId: projectId,
        stageId: stageId,
      }),
    ).toEqual({});

    caller.authId = OWNER_AUTH_ID;
    expect(
      await t.query(api.agent.config.canvasBadges, {
        projectId: other.projectId,
        stageId: otherStageId,
      }),
    ).toEqual({});
  });
});

async function seed(t: T): Promise<Seeded> {
  return await t.run(async (ctx) => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "example",
      slug: `example-${now}-${Math.random()}`,
      ownerAuthId: OWNER_AUTH_ID,
      plan: "free" as const,
      createdAt: now,
    });
    const memberId = await ctx.db.insert("users", {
      authId: "auth_member",
      email: `member-${Math.random()}@example.com`,
      name: "member",
      plan: "free",
    });
    await ctx.db.insert("orgMembers", {
      orgId: orgId,
      userId: memberId,
      role: "member",
      createdAt: now,
    });
    const projectId = await ctx.db.insert("projects", {
      authId: OWNER_AUTH_ID,
      orgId: orgId,
      name: "demo",
      slug: "demo",
      updatedAt: now,
    });
    const stage = async (
      name: string,
      isDefault: boolean,
    ): Promise<Id<"stages">> =>
      await ctx.db.insert("stages", {
        authId: OWNER_AUTH_ID,
        projectId: projectId,
        name: name,
        kind: "development" as const,
        isDefault: isDefault,
        updatedAt: now,
      });
    const stageId = await stage("development", true);
    const otherStageId = await stage("preview", false);
    const config = async (
      name: string,
      stage: Id<"stages">,
      fields: Partial<
        Pick<Doc<"agentConfigs">, "extraConfig" | "outputFormat">
      > = {},
    ): Promise<Id<"agentConfigs">> =>
      await ctx.db.insert("agentConfigs", {
        authId: OWNER_AUTH_ID,
        name: name,
        projectId: projectId,
        stageId: stage,
        systemPrompt: "A prompt the cards never draw.",
        ...fields,
        updatedAt: now,
      });

    return {
      configs: {
        chat: await config("chat", stageId, {
          extraConfig: { skills: { enabled: false, allowed: ["triage"] } },
          outputFormat: { type: "text" },
        }),
        plain: await config("plain", stageId),
        writer: await config("writer", stageId, {
          extraConfig: {
            publicAccess: true,
            skills: {
              enabled: true,
              allowed: ["skills/release-notes", "triage"],
            },
          },
          outputFormat: { type: "object", schema: { type: "object" } },
        }),
      },
      otherStageConfigId: await config("preview-writer", otherStageId, {
        extraConfig: { publicAccess: true },
      }),
      otherStageId: otherStageId,
      projectId: projectId,
      stageId: stageId,
    };
  });
}
