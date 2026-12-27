/// <reference types="vite/client" />

import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");
const AUTH_ID = "auth_owner@example.com";

// The public query reads its caller through the WorkOS component, absent from the test runtime.
vi.mock("../auth", () => ({
  authKit: { getAuthUser: async () => ({ id: AUTH_ID }) },
}));

test("scopes names the project and stage of each agent that runs in one stage", async () => {
  const tt = convexTest(schema, modules);
  const { accountId, staged, loose } = await tt.run(async (ctx) => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "acme",
      slug: "acme",
      ownerAuthId: AUTH_ID,
      plan: "free" as const,
      createdAt: now,
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "acme",
      secretHash: "hash-agent-scopes",
      status: "active" as const,
      createdAt: now,
      updatedAt: now,
    });
    const projectId = await ctx.db.insert("projects", {
      authId: AUTH_ID,
      orgId: orgId,
      name: "shop",
      slug: "shop",
      updatedAt: now,
    });
    const stageId = await ctx.db.insert("stages", {
      authId: AUTH_ID,
      projectId: projectId,
      name: "production",
      kind: "production" as const,
      isDefault: true,
      updatedAt: now,
    });
    const agent = { accountId: accountId, createdAt: now, updatedAt: now };
    const stagedId = await ctx.db.insert("agents", {
      ...agent,
      name: "support",
    });
    await ctx.db.insert("agentConfigs", {
      authId: AUTH_ID,
      name: "support",
      agentId: stagedId,
      projectId: projectId,
      stageId: stageId,
      updatedAt: now,
    });

    return {
      accountId: accountId,
      staged: stagedId,
      loose: await ctx.db.insert("agents", { ...agent, name: "api-made" }),
    };
  });

  expect(
    await tt.query(internal.agent.agents.scopes, {
      accountId: accountId,
      agentIds: [staged, loose],
    }),
  ).toEqual([{ agentId: staged, project: "shop", stage: "production" }]);
});

test("listForProject with a stage names that stage's agents, not a same-named one elsewhere", async () => {
  const tt = convexTest(schema, modules);
  const { projectId, production, development } = await tt.run(async (ctx) => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "acme",
      slug: "acme",
      ownerAuthId: AUTH_ID,
      plan: "free" as const,
      createdAt: now,
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "acme",
      secretHash: "hash-agent-list",
      status: "active" as const,
      createdAt: now,
      updatedAt: now,
    });
    const projectId = await ctx.db.insert("projects", {
      authId: AUTH_ID,
      orgId: orgId,
      name: "shop",
      slug: "shop",
      updatedAt: now,
    });
    const stageWithSupport = async (
      name: string,
      isDefault: boolean,
    ): Promise<{ stageId: Id<"stages">; agentId: Id<"agents"> }> => {
      const stageId = await ctx.db.insert("stages", {
        authId: AUTH_ID,
        projectId: projectId,
        name: name,
        kind: isDefault ? ("production" as const) : ("development" as const),
        isDefault: isDefault,
        updatedAt: now,
      });
      const agentId = await ctx.db.insert("agents", {
        accountId: accountId,
        name: "support",
        createdAt: now,
        updatedAt: now,
      });
      await ctx.db.insert("agentConfigs", {
        authId: AUTH_ID,
        name: "support",
        agentId: agentId,
        projectId: projectId,
        stageId: stageId,
        updatedAt: now,
      });

      return { stageId: stageId, agentId: agentId };
    };

    return {
      projectId: projectId,
      production: await stageWithSupport("production", true),
      development: await stageWithSupport("development", false),
    };
  });

  expect(
    await tt.query(api.agent.agents.listForProject, { projectId: projectId }),
  ).toHaveLength(2);
  expect(
    await tt.query(api.agent.agents.listForProject, {
      projectId: projectId,
      stageId: development.stageId,
    }),
  ).toEqual([{ _id: development.agentId, name: "support" }]);
  expect(production.agentId).not.toBe(development.agentId);
});
