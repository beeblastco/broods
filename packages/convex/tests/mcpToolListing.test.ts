/// <reference types="vite/client" />

import cronsComponent from "@convex-dev/crons/test";
import workosTest from "@convex-dev/workos-authkit/test";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { api, components, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { accountCipher } from "../model/accountKeys";
import { apiErrorBody } from "../model/apiError";
import schema from "../schema";

const AUTH_ID = "user_mcp_tool_listing";
const modules = import.meta.glob("../**/*.ts");
const INPUT_SCHEMA = {
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  properties: { path: { type: "string" } },
};

afterEach((): void => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("tools and results with `$` keys travel as JSON text", async (): Promise<void> => {
  vi.stubEnv("BROODS_ACCOUNT_MANAGE_URL", "https://core.example.invalid");
  vi.stubEnv("SERVICE_AUTH_SECRET", "test-service-secret");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (): Promise<Response> =>
      Response.json({
        tools: [{ name: "read_docs", inputSchema: INPUT_SCHEMA }],
        result: { structuredContent: INPUT_SCHEMA },
        durationMs: 5,
      }),
    ),
  );
  const { caller, node } = await ownedMcpNode();
  const listed = [
    {
      name: "read_docs",
      inputSchemaJson: JSON.stringify(INPUT_SCHEMA, null, 2),
    },
  ];

  const saved = await caller.action(api.mcp.saveForNode, {
    ...node,
    nodeLabel: "dock",
    url: "https://mcp.example.com/mcp",
  });
  expect(saved.tools).toEqual(listed);
  expect(await caller.action(api.mcp.listTools, node)).toEqual(listed);
  expect(
    await caller.action(api.mcp.callTool, {
      ...node,
      toolName: "read_docs",
      inputJson: '{"$ref": "#/path"}',
    }),
  ).toEqual({
    isError: false,
    text: JSON.stringify(INPUT_SCHEMA, null, 2),
    durationMs: 5,
  });
});

test("adding a URL server enables it on the selected agent without replacing existing tools", async (): Promise<void> => {
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
  vi.stubEnv("BROODS_ACCOUNT_MANAGE_URL", "https://core.example.invalid");
  vi.stubEnv("SERVICE_AUTH_SECRET", "test-service-secret");
  vi.stubGlobal("fetch", async (): Promise<Response> =>
    Response.json({ tools: [] }),
  );
  const { caller, node } = await ownedMcpNode();
  const configId = await caller.mutation(api.agent.config.create, {
    projectId: node.projectId,
    stageId: node.stageId,
    name: "support",
  });
  const add = async (name: string): Promise<Id<"mcp">> => {
    const saved = await caller.action(api.mcp.saveForNode, {
      ...node,
      nodeId: name,
      nodeLabel: name,
      url: "https://mcp.example.com/mcp",
      enableOnAgent: configId,
    });

    return saved.serverId;
  };
  const first = await add("first");
  const second = await add("second");
  await caller.action(api.mcp.saveForNode, {
    ...node,
    nodeLabel: "unlinked",
    url: "https://mcp.example.com/mcp",
  });
  const config = await caller.query(api.agent.config.getById, {
    configId: configId,
  });
  const runtime = await caller.run(async (ctx) => {
    const agent = await ctx.db.query("agents").unique();
    if (!agent) throw new Error("Missing runtime agent");

    return (await accountCipher(ctx, agent.accountId)).decrypt(
      "agents:encryptedConfig",
      {
        ciphertext: agent.encryptedConfig ?? "",
        iv: agent.encryptionIv ?? "",
        tag: agent.encryptionTag ?? "",
      },
    );
  });
  expect(runtime?.mcp).toEqual(config?.extraConfig?.mcp);
  expect(config?.extraConfig?.mcp).toEqual({
    [first]: { enabled: true },
    [second]: { enabled: true },
  });
  await caller.run(async (ctx): Promise<void> => {
    await ctx.db.patch(configId, { managedBy: "cli" });
  });
  await expect(add("third")).rejects.toThrow("managed");
  expect(
    await caller.query(api.mcp.getByNode, { ...node, nodeId: "third" }),
  ).toBeNull();
});

test("a failing MCP server's error message reaches the dashboard", async (): Promise<void> => {
  vi.stubEnv("BROODS_ACCOUNT_MANAGE_URL", "https://core.example.invalid");
  vi.stubEnv("SERVICE_AUTH_SECRET", "test-service-secret");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (): Promise<Response> =>
      Response.json(
        apiErrorBody(400, "MCP server dock failed: Unable to connect"),
        { status: 400 },
      ),
    ),
  );
  const { caller, node } = await ownedMcpNode();

  await expect(
    caller.action(api.mcp.saveForNode, {
      ...node,
      nodeLabel: "dock",
      url: "https://mcp.example.com/mcp",
    }),
  ).rejects.toThrow("MCP server dock failed: Unable to connect");
});

async function ownedMcpNode(): Promise<{
  caller: ReturnType<ReturnType<typeof convexTest>["withIdentity"]>;
  node: { projectId: Id<"projects">; stageId: Id<"stages">; nodeId: string };
}> {
  const t = convexTest(schema, modules);
  workosTest.register(t);
  cronsComponent.register(t);
  const now = new Date().toISOString();
  await t.mutation(components.workOSAuthKit.lib.onWebhookEvent, {
    event: {
      id: "evt_mcp_tool_listing",
      event: "user.created",
      createdAt: now,
      data: {
        id: AUTH_ID,
        email: "mcp-tools@example.invalid",
        emailVerified: true,
        metadata: {},
        createdAt: now,
        updatedAt: now,
      },
    },
  });
  await t.run(async (ctx): Promise<void> => {
    await ctx.db.insert("users", {
      authId: AUTH_ID,
      email: "mcp-tools@example.invalid",
      name: "Tools owner",
      plan: "free",
    });
  });
  const caller = t.withIdentity({ subject: AUTH_ID });
  const orgId = await caller.mutation(api.org.orgs.create, { name: "Tools" });
  await t.mutation(internal.account.accounts.create, {
    orgId: orgId,
    username: "mcp-tools",
    secretHash: "hash-mcp-tools",
  });
  const { projectId, stageId } = await t.run(
    async (
      ctx,
    ): Promise<{ projectId: Id<"projects">; stageId: Id<"stages"> }> => {
      const projectId = await ctx.db.insert("projects", {
        authId: AUTH_ID,
        orgId: orgId,
        name: "tools",
        slug: "tools",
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

      return { projectId: projectId, stageId: stageId };
    },
  );

  return {
    caller: caller,
    node: { projectId: projectId, stageId: stageId, nodeId: "mcp-node" },
  };
}
