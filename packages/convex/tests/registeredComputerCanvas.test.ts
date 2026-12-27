/// <reference types="vite/client" />

import cronsComponent from "@convex-dev/crons/test";
import workosTest from "@convex-dev/workos-authkit/test";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, components, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { CanvasEdge, CanvasNode } from "../model/canvasShapes";
import { resourcesForStage } from "../model/cliSyncManifest";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const AUTH_ID = "user_registered_computer";
const SECRET_HASH = "hash-registered-computer";

type T = ReturnType<typeof convexTest>;

beforeEach(() => {
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

test("a deploy draws a registered computer the agent lists by id and leaves it account-level", async () => {
  const t = convexTest(schema, modules);
  const { accountId, computerId } = await seed(t);

  await deploy(t, computerId);
  await deploy(t, computerId);

  const { nodes, edges } = await layout(t);
  const agent = nodes.find((node) => node.type === "agent")!;
  const computer = nodes.find((node) => node.data.label === "my-mac")!;
  expect(computer.data.resourceId).toBe(computerId);
  expect(agent.data.sandboxOrder).toEqual([computer.id]);
  expect(
    edges.some(
      (edge) => edge.source === agent.id && edge.target === computer.id,
    ),
  ).toBe(true);
  expect(await computerRow(t, computerId)).toMatchObject({
    accountId: accountId,
    name: "my-mac",
  });
  expect((await computerRow(t, computerId))?.stageId).toBeUndefined();
});

test.each(["my-mac", "constructor", "__proto__"])(
  "a deploy that lists a registered computer by the name %s stores its id and draws it",
  async (name) => {
    const t = convexTest(schema, modules);
    const { accountId, computerId } = await seed(t, name);

    await deploy(t, name);

    const stored = await t.run(
      async (ctx) => (await ctx.db.query("agentConfigs").first())!,
    );
    const { nodes } = await layout(t);
    expect(JSON.stringify(stored)).toContain(computerId);
    expect(
      nodes.find((node) => node.data.label === name)?.data.resourceId,
    ).toBe(computerId);
    expect((await computerRow(t, computerId))?.stageId).toBeUndefined();
    const readBack = await t.run(
      async (ctx) =>
        await resourcesForStage(
          ctx,
          accountId,
          stored.projectId!,
          stored.stageId!,
        ),
    );
    expect(
      readBack.find((resource) => resource.kind === "agent")?.config,
    ).toMatchObject({ sandboxes: [name] });
  },
);

test("the stage reads a registered computer's connection and saves its card untouched", async () => {
  const t = convexTest(schema, modules);
  workosTest.register(t);
  cronsComponent.register(t);
  const { accountId, computerId } = await seed(t);
  const now = new Date().toISOString();
  await t.mutation(components.workOSAuthKit.lib.onWebhookEvent, {
    event: {
      id: "evt_registered_computer",
      event: "user.created",
      createdAt: now,
      data: {
        id: AUTH_ID,
        email: "owner@example.com",
        emailVerified: true,
        metadata: {},
        createdAt: now,
        updatedAt: now,
      },
    },
  });
  await deploy(t, computerId);
  await t.mutation(internal.sandbox.machines.connected, {
    accountId: accountId,
    sandboxConfigId: computerId,
    connectionId: "first",
    hostname: "office-mbp",
    computer: false,
    mcp: [],
  });
  const caller = t.withIdentity({ subject: AUTH_ID });
  const saved = await t.run(
    async (ctx) => (await ctx.db.query("canvasLayouts").first())!,
  );

  const connections = await caller.query(
    api.sandbox.machines.listForActiveOrg,
    {
      projectId: saved.projectId,
      stageId: saved.stageId,
    },
  );
  await caller.mutation(api.canvas.saveLayout, {
    projectId: saved.projectId,
    stageId: saved.stageId,
    nodes: saved.nodes,
    edges: saved.edges,
  });

  expect(connections).toMatchObject([
    { name: "my-mac", hostname: "office-mbp", allowedAgents: [] },
  ]);
  // A card the layout still holds must not block a save once the key is gone.
  await t.run(async (ctx) => {
    const key = await ctx.db.query("machineKeys").unique();
    await ctx.db.delete(key!._id);
  });
  await caller.mutation(api.canvas.saveLayout, {
    projectId: saved.projectId,
    stageId: saved.stageId,
    nodes: saved.nodes,
    edges: saved.edges,
  });
  // A tab opened before the card was removed must not save it back.
  const agentOnly = (saved.nodes as CanvasNode[]).filter(
    (node) => node.type === "agent",
  );
  await t.run(async (ctx) => {
    await ctx.db.patch(saved._id, { nodes: agentOnly, edges: [] });
  });
  const stale = await caller.mutation(api.canvas.saveLayout, {
    projectId: saved.projectId,
    stageId: saved.stageId,
    nodes: saved.nodes,
    edges: saved.edges,
  });
  expect(stale.nodes.map((node) => node.type)).toEqual(["agent"]);
  expect(stale.edges).toEqual([]);
  expect((await computerRow(t, computerId))?.stageId).toBeUndefined();
});

test("revoking a computer takes its card off the canvas", async () => {
  vi.useFakeTimers();
  const t = convexTest(schema, modules);
  const { accountId, computerId } = await seed(t);
  await deploy(t, computerId);

  await t.mutation(internal.account.machineKeys.revoke, {
    accountId: accountId,
    sandboxConfigId: computerId,
  });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.useRealTimers();

  const { nodes, edges } = await layout(t);
  const agent = nodes.find((node) => node.type === "agent")!;
  expect(nodes.map((node) => node.type)).toEqual(["agent"]);
  expect(agent.data.sandboxOrder).toEqual([]);
  expect(edges).toEqual([]);
});

test("a computer cannot register under a name another sandbox of the account holds", async () => {
  const t = convexTest(schema, modules);
  const { accountId } = await seed(t);
  const twinId = await t.run(async (ctx) => {
    const now = Date.now();

    return await ctx.db.insert("sandboxConfigs", {
      accountId: accountId,
      name: "my-mac",
      createdAt: now,
      updatedAt: now,
    });
  });

  const issued = await t.mutation(internal.account.machineKeys.issue, {
    accountId: accountId,
    sandboxConfigId: twinId,
    publicKey: "other-public-key",
    keyHash: "other-key-hash",
    rotate: false,
  });

  expect(issued).toEqual({ outcome: "named", machine: null });
  await expect(
    t.mutation(internal.sandbox.configs.create, {
      accountId: accountId,
      name: "my-mac",
    }),
  ).rejects.toThrow("needs a name of its own");
  await expect(
    t.mutation(internal.sandbox.configs.update, {
      accountId: accountId,
      sandboxId: twinId,
      name: "my-mac-2",
    }),
  ).resolves.toBeNull();
  await expect(
    t.mutation(internal.sandbox.configs.update, {
      accountId: accountId,
      sandboxId: twinId,
      name: "my-mac",
    }),
  ).rejects.toThrow("needs a name of its own");
});

async function seed(
  t: T,
  name = "my-mac",
): Promise<{ accountId: Id<"accounts">; computerId: Id<"sandboxConfigs"> }> {
  return await t.run(async (ctx) => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "beeblast",
      slug: "beeblast",
      ownerAuthId: AUTH_ID,
      plan: "free" as const,
      createdAt: now,
    });
    const userId = await ctx.db.insert("users", {
      authId: AUTH_ID,
      email: "owner@example.com",
      name: "Owner",
      plan: "free" as const,
    });
    await ctx.db.insert("orgMembers", {
      orgId: orgId,
      userId: userId,
      role: "owner" as const,
      createdAt: now,
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "beeblast-dev",
      secretHash: SECRET_HASH,
      status: "active" as const,
      createdAt: now,
      updatedAt: now,
    });
    const computerId = await ctx.db.insert("sandboxConfigs", {
      accountId: accountId,
      name: name,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert("machineKeys", {
      accountId: accountId,
      sandboxConfigId: computerId,
      publicKey: "public-key",
      keyHash: "key-hash",
      allowedAgents: [],
      createdAt: now,
      updatedAt: now,
    });

    return { accountId: accountId, computerId: computerId };
  });
}

async function deploy(t: T, computerRef: string): Promise<void> {
  await t.mutation(internal.cli.sync.syncManifestBySecretHash, {
    secretHash: SECRET_HASH,
    manifest: {
      version: 1 as const,
      project: "registered-computer",
      stage: "development",
      resources: [
        {
          kind: "agent",
          name: "helper",
          config: {
            model: { provider: "deepseek", modelId: "deepseek-v4-flash" },
            agent: { system: "You are a helpful assistant." },
            sandboxes: [computerRef],
          },
        },
      ],
    },
  });
}

async function layout(
  t: T,
): Promise<{ nodes: CanvasNode[]; edges: CanvasEdge[] }> {
  const saved = await t.run(
    async (ctx) => await ctx.db.query("canvasLayouts").first(),
  );

  return {
    nodes: (saved?.nodes ?? []) as CanvasNode[],
    edges: (saved?.edges ?? []) as CanvasEdge[],
  };
}

async function computerRow(
  t: T,
  computerId: Id<"sandboxConfigs">,
): Promise<{
  accountId: Id<"accounts">;
  name: string;
  stageId?: string;
} | null> {
  return await t.run(async (ctx) => await ctx.db.get(computerId));
}
