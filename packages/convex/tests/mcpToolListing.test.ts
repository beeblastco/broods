/// <reference types="vite/client" />

import cronsComponent from "@convex-dev/crons/test";
import workosTest from "@convex-dev/workos-authkit/test";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { api, components, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { accountCipher } from "../model/accountKeys";
import { apiErrorBody } from "../model/apiError";
import { enabledMcpEntry } from "../model/envRefs";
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
  const add = async (name: string, token?: string): Promise<Id<"mcp">> => {
    const saved = await caller.action(api.mcp.saveForNode, {
      ...node,
      nodeId: name,
      nodeLabel: name,
      url: "https://mcp.example.com/mcp",
      enableOnAgent: configId,
      token: token,
    });

    return saved.serverId;
  };
  const first = await add("first");
  const second = await add("second", "fixture-token");
  await caller.action(api.mcp.saveForNode, {
    ...node,
    nodeLabel: "unlinked",
    url: "https://mcp.example.com/mcp",
  });
  const config = await caller.query(api.agent.config.getById, {
    configId: configId,
  });
  const runtime = async (): Promise<unknown> =>
    caller.run(async (ctx) => {
      const agent = await ctx.db.query("agents").unique();
      if (!agent) throw new Error("Missing runtime agent");

      const decrypted = await (
        await accountCipher(ctx, agent.accountId)
      ).decrypt("agents:encryptedConfig", {
        ciphertext: agent.encryptedConfig ?? "",
        iv: agent.encryptionIv ?? "",
        tag: agent.encryptionTag ?? "",
      });

      return decrypted?.mcp;
    });
  const expected = {
    [first]: { enabled: true },
    [second]: {
      enabled: true,
      headers: { Authorization: "Bearer fixture-token" },
    },
  };
  expect(await runtime()).toEqual(expected);
  expect(config?.extraConfig?.mcp).toEqual({
    [first]: { enabled: true },
    [second]: {
      enabled: true,
      headers: { Authorization: "Bearer ${SECOND_TOKEN}" },
    },
  });
  const server = await caller.query(api.mcp.getByNode, {
    ...node,
    nodeId: "second",
  });
  await caller.mutation(api.agent.config.update, {
    configId: configId,
    extraConfig: { mcp: { [first]: { enabled: true } } },
  });
  expect(await runtime()).toEqual({ [first]: { enabled: true } });
  await caller.mutation(api.agent.config.update, {
    configId: configId,
    extraConfig: {
      mcp: {
        [first]: { enabled: true },
        [second]: enabledMcpEntry(server?.headers),
      },
    },
  });
  expect(await runtime()).toEqual(expected);
  await caller.run(async (ctx): Promise<void> => {
    await ctx.db.patch(configId, { managedBy: "cli" });
  });
  await expect(add("third", "rejected-token")).rejects.toThrow("managed");
  const variables = await caller.query(api.environmentVariables.list, {
    projectId: node.projectId,
    stageId: node.stageId,
  });
  expect(variables.map((item) => item.name)).toEqual(["SECOND_TOKEN"]);
  expect(
    await caller.query(api.mcp.getByNode, { ...node, nodeId: "third" }),
  ).toBeNull();
});

test("a new MCP verifies before saving and never replaces an existing variable", async (): Promise<void> => {
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
  vi.stubEnv("BROODS_ACCOUNT_MANAGE_URL", "https://core.example.invalid");
  vi.stubEnv("SERVICE_AUTH_SECRET", "test-service-secret");
  const { caller, node } = await ownedMcpNode();
  const scope = { projectId: node.projectId, stageId: node.stageId };
  const draft = {
    ...node,
    nodeLabel: "web-search",
    url: "https://mcp.example.com/mcp",
    token: "fixture-token",
  };
  const probe = vi.fn(
    async (_url: string, init: { body: string }): Promise<Response> => {
      const request: { probe: { headers: Record<string, string> } } =
        JSON.parse(init.body);
      expect(request.probe.headers).toEqual({
        Authorization: "Bearer fixture-token",
      });

      return Response.json({ tools: [] });
    },
  );
  vi.stubGlobal("fetch", probe);
  await expect(
    caller.action(api.mcp.saveForNode, {
      ...draft,
      url: "http://mcp.example.com",
    }),
  ).rejects.toThrow("HTTPS");
  expect(probe).not.toHaveBeenCalled();
  probe.mockResolvedValueOnce(
    Response.json({ error: "refused fixture-token" }, { status: 401 }),
  );
  await expect(caller.action(api.mcp.saveForNode, draft)).rejects.toThrow(
    "Could not verify the server. Check the URL and token.",
  );
  expect(await caller.query(api.environmentVariables.list, scope)).toEqual([]);
  expect(await caller.query(api.mcp.getByNode, node)).toBeNull();

  const saved = await caller.action(api.mcp.saveForNode, draft);
  expect(saved.verified).toBe(true);
  expect(probe).toHaveBeenCalledTimes(2);
  const server = await caller.query(api.mcp.getByNode, node);
  expect(server?.headers).toEqual({
    Authorization: "Bearer ${WEB_SEARCH_TOKEN}",
  });
  expect(JSON.stringify(server)).not.toContain(draft.token);
  await expect(caller.action(api.mcp.saveForNode, draft)).rejects.toThrow(
    "new URL server",
  );

  const variableId = await caller.mutation(api.environmentVariables.set, {
    ...scope,
    name: "OTHER_TOKEN",
    value: "original",
  });
  await expect(
    caller.action(api.mcp.saveForNode, {
      ...draft,
      nodeId: "other",
      nodeLabel: "other",
    }),
  ).rejects.toThrow("OTHER_TOKEN already exists");
  expect(
    await caller.query(api.mcp.getByNode, { ...node, nodeId: "other" }),
  ).toBeNull();
  expect(
    await caller.mutation(api.environmentVariables.reveal, {
      ...scope,
      variableId: variableId,
    }),
  ).toEqual({ value: "original" });
});

test("unlinked tools keep the saved reference private and calls admin-only", async (): Promise<void> => {
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
  vi.stubEnv("BROODS_ACCOUNT_MANAGE_URL", "https://core.example.invalid");
  vi.stubEnv("SERVICE_AUTH_SECRET", "test-service-secret");
  const rpc = vi.fn(async (): Promise<Response> =>
    Response.json({
      tools: [{ name: "search" }],
      result: { content: [{ type: "text", text: "found" }] },
      durationMs: 1,
    }),
  );
  vi.stubGlobal("fetch", rpc);
  const { caller, node } = await ownedMcpNode();
  const url = "https://mcp.example.com/mcp";
  const { serverId } = await caller.action(api.mcp.saveForNode, {
    ...node,
    nodeLabel: "search",
    url: url,
    token: "fixture-token",
  });
  const server = await caller.query(api.mcp.getByNode, node);
  if (!server) throw new Error("Missing MCP server");
  const scope = {
    accountId: server.accountId,
    serverId: serverId,
    url: url,
    authorization: "Bearer ${SEARCH_TOKEN}",
  };
  const lookup = internal.account.mcp.loadExplorerToken;
  expect(await caller.query(lookup, scope)).toBe("fixture-token");
  expect(
    await caller.query(lookup, { ...scope, url: "https://other.invalid/mcp" }),
  ).toBeNull();
  expect(
    await caller.query(lookup, {
      ...scope,
      authorization: "Bearer ${OTHER_TOKEN}",
    }),
  ).toBeNull();
  const target = { accountId: server.accountId, serverId: serverId };
  await caller.mutation(internal.account.mcp.update, {
    ...target,
    name: "renamed",
  });
  expect(await caller.query(lookup, scope)).toBe("fixture-token");
  await caller.mutation(api.environmentVariables.set, {
    projectId: node.projectId,
    stageId: node.stageId,
    name: "SEARCH_TOKEN",
    value: "rotated-token",
  });
  expect(await caller.query(lookup, scope)).toBe("rotated-token");
  await caller.mutation(internal.account.mcp.update, {
    ...target,
    disabled: true,
  });
  expect(await caller.query(lookup, scope)).toBeNull();
  await caller.mutation(internal.account.mcp.update, {
    ...target,
    disabled: false,
  });
  const call = { ...node, toolName: "search" };
  const membershipId = await caller.run(async (ctx) => {
    const member = await ctx.db.query("orgMembers").unique();
    if (!member) throw new Error("Missing member");
    await ctx.db.patch(member.orgId, { ownerAuthId: "another-owner" });
    await ctx.db.patch(member._id, { role: "admin" });

    return member._id;
  });
  expect((await caller.action(api.mcp.callTool, call)).text).toBe("found");
  await caller.run(async (ctx): Promise<void> => {
    await ctx.db.patch(membershipId, { role: "member" });
  });
  rpc.mockClear();
  expect(await caller.action(api.mcp.listTools, node)).toEqual([
    { name: "search", inputSchemaJson: "{}" },
  ]);
  expect(
    JSON.stringify(await caller.query(api.mcp.getByNode, node)),
  ).not.toContain("fixture-token");
  await expect(caller.action(api.mcp.callTool, call)).rejects.toThrow("admin");
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(rpc.mock.calls)).not.toContain("rotated-token");
  expect(await caller.query(lookup, scope)).toBe("rotated-token");
  const moved = "https://other.invalid/mcp";
  await caller.mutation(internal.account.mcp.update, { ...target, url: moved });
  expect(await caller.query(lookup, { ...scope, url: moved })).toBeNull();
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
