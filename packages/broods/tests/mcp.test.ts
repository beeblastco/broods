import { afterEach, beforeEach, expect, test } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { MCP_PROTOCOL_VERSION } from "../../../apps/core/src/shared/mcp-protocol.ts";
import { BroodsAccountClient } from "../src/account.ts";
import type { BroodsMcpServerOptions } from "../src/mcp.ts";
import {
  createBroodsMcpServer,
  oneOrgFetch,
  serveBroodsMcp,
} from "../src/mcp.ts";
import { BroodsSyncClient } from "../src/sync.ts";
import type { McpServer } from "@modelcontextprotocol/server";

const CREDENTIAL_ENV_KEYS = [
  "BROODS_ACCOUNT_SECRET",
  "BROODS_SESSION_TOKEN",
] as const;

const savedEnv = Object.fromEntries(
  CREDENTIAL_ENV_KEYS.map(
    (
      key,
    ): [
      "BROODS_SESSION_TOKEN" | "BROODS_ACCOUNT_SECRET",
      string | undefined,
    ] => [key, process.env[key]],
  ),
);

let openClient: Client | undefined;
let openPlane: ReturnType<typeof Bun.serve> | undefined;

beforeEach((): void => {
  for (const key of CREDENTIAL_ENV_KEYS) delete process.env[key];
});

afterEach(async (): Promise<void> => {
  await openClient?.close();
  openClient = undefined;
  await openPlane?.stop(true);
  openPlane = undefined;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("a stored login alone serves the config plane and the log, trace and usage reads", async (): Promise<void> => {
  const client = await connect({
    login: new BroodsAccountClient({
      baseUrl: "http://127.0.0.1:9",
      sessionToken: "bcli_test",
    }),
  });

  const names = await toolNames(client);
  for (const tool of [
    "read-logs",
    "read-trace",
    "list-runs",
    "read-audit",
    "read-bill",
    "read-usage",
    "read-resource-usage",
    "list-resources",
    "create-resource",
    "delete-resource",
    "sandbox-action",
    "set-env-var",
  ])
    expect(names).toContain(tool);
});

test("a login never gets rotate-secret, which the server refuses it", async (): Promise<void> => {
  const client = await connect({
    allowDestructive: true,
    login: new BroodsAccountClient({
      baseUrl: "http://127.0.0.1:9",
      sessionToken: "bcli_test",
    }),
  });

  expect(await toolNames(client)).not.toContain("rotate-secret");
});

test("a login moved to another org by another terminal cannot write until the agent selects one", async (): Promise<void> => {
  const { client, plane } = await connectGuarded();
  plane.org = "org_b";

  for (const tool of ["create-resource", "create-project"] as const) {
    const refused = await write(client, tool);
    expect(refused).toContain("switched to another organization");
    expect(refused).not.toContain("Cannot reach");
  }
  expect(plane.written).toEqual([]);

  await client.callTool({ name: "select-org", arguments: { orgId: "org_b" } });
  await write(client, "create-resource");
  expect(plane.written).toEqual(["org_b"]);
});

test("a login whose org could not be read at startup cannot write until the agent selects one", async (): Promise<void> => {
  const { client, plane } = await connectGuarded(503);
  plane.orgStatus = 200;
  plane.org = "org_b";

  expect(await write(client, "create-resource")).toContain(
    "Could not check which organization",
  );
  expect(plane.written).toEqual([]);

  await client.callTool({ name: "select-org", arguments: { orgId: "org_b" } });
  await write(client, "create-resource");
  expect(plane.written).toEqual(["org_b"]);
});

test("a member's login, which cannot switch org, still writes", async (): Promise<void> => {
  const { client, plane } = await connectGuarded(403);

  await write(client, "create-resource");
  expect(plane.written).toEqual(["org_a"]);
});

test("audit answers to the shell's credential, so a role's policy still bounds it beside a login", async (): Promise<void> => {
  process.env.BROODS_SESSION_TOKEN = "bsts_role";
  const seen: (string | null)[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (
    _url: string,
    init: RequestInit,
  ): Promise<Response> => {
    seen.push(new Headers(init.headers).get("authorization"));

    return Response.json({ events: [], nextSince: 0, head: null });
  }) as typeof fetch;
  try {
    const client = await connect({
      login: new BroodsAccountClient({
        baseUrl: "http://127.0.0.1:9",
        sessionToken: "bcli_someone_else",
      }),
    });
    await client.callTool({ name: "read-audit", arguments: {} });
  } finally {
    globalThis.fetch = realFetch;
  }

  expect(seen.length).toBeGreaterThan(0);
  expect(new Set(seen)).toEqual(new Set(["Bearer bsts_role"]));
});

test("an account credential registers the config plane, without the destructive or CLI tools", async (): Promise<void> => {
  const client = await connectWithSecret({});

  const names = await toolNames(client);
  expect(names).toContain("list-resources");
  expect(names).toContain("list-machines");
  expect(names).toContain("set-machine-agents");
  expect(names).toContain("create-resource");
  expect(names).toContain("sandbox-action");
  expect(names.length).toBeLessThanOrEqual(30);
  expect(names).toContain("upload-skill");
  expect(names).toContain("assume-role");
  expect(names).toContain("get-account");
  expect(names).not.toContain("rotate-secret");
  expect(names).not.toContain("delete-project");
  expect(names).not.toContain("list-orgs");
});

test("workspace-checkpoint restores through the checkpoint route and needs a name", async (): Promise<void> => {
  const seen: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (
    url: string,
    init: RequestInit,
  ): Promise<Response> => {
    seen.push(`${init.method} ${new URL(url).pathname}`);

    return Response.json({ restored: "v1", savedAs: "before-restore-1" });
  }) as typeof fetch;
  try {
    const client = await connectWithSecret({});
    const restored = await client.callTool({
      name: "workspace-checkpoint",
      arguments: { action: "restore", workspaceId: "ws_1", name: "v1" },
    });
    const unnamed = await client.callTool({
      name: "workspace-checkpoint",
      arguments: { action: "delete", workspaceId: "ws_1" },
    });

    expect(resultText(restored)).toContain("before-restore-1");
    expect(unnamed.isError).toBe(true);
    expect(resultText(unnamed)).toContain("needs the checkpoint name");
  } finally {
    globalThis.fetch = realFetch;
  }

  expect(seen).toEqual(["POST /v1/workspaces/ws_1/checkpoints/v1/restore"]);
});

test("workspace-trash lists the trash and restores through the undelete route", async (): Promise<void> => {
  const seen: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (
    url: string,
    init: RequestInit,
  ): Promise<Response> => {
    const parsed = new URL(url);
    seen.push(`${init.method} ${parsed.pathname}${parsed.search}`);

    return parsed.pathname.endsWith("/undelete")
      ? Response.json({ workspaceId: "ws_1", name: "notes" })
      : Response.json({ workspaces: [{ workspaceId: "ws_1" }] });
  }) as typeof fetch;
  try {
    const client = await connectWithSecret({});
    const listed = await client.callTool({
      name: "workspace-trash",
      arguments: { action: "list" },
    });
    const restored = await client.callTool({
      name: "workspace-trash",
      arguments: { action: "restore", workspaceId: "ws_1" },
    });
    const unnamed = await client.callTool({
      name: "workspace-trash",
      arguments: { action: "restore" },
    });

    expect(resultText(listed)).toContain("ws_1");
    expect(resultText(restored)).toContain("notes");
    expect(unnamed.isError).toBe(true);
  } finally {
    globalThis.fetch = realFetch;
  }

  expect(seen).toEqual([
    "GET /v1/workspaces?deleted=1",
    "POST /v1/workspaces/ws_1/undelete",
  ]);
});

test("allowDestructive registers rotate-secret, delete-project and delete-stage", async (): Promise<void> => {
  const client = await connectWithSecret({
    allowDestructive: true,
    cli: syncClient(),
  });

  const names = await toolNames(client);
  expect(names).toContain("rotate-secret");
  expect(names).toContain("delete-project");
  expect(names).toContain("delete-stage");
});

test("the CLI scope alone serves only the org, project and stage tools", async (): Promise<void> => {
  const client = await connect({ cli: syncClient() });

  expect(await toolNames(client)).toEqual([
    "add-sandbox",
    "create-org",
    "create-project",
    "create-stage",
    "list-deploys",
    "list-orgs",
    "list-projects",
    "list-stages",
    "select-org",
  ]);
});

test("create-project posts the name and returns the project with its default stage", async (): Promise<void> => {
  const sent: { url: string; body: unknown }[] = [];
  const cli = new BroodsSyncClient({
    baseUrl: "http://stub.invalid",
    fetch: async (input, init): Promise<Response> => {
      const request = new Request(input, init);
      sent.push({ url: request.url, body: await request.json() });

      return Response.json(
        { created: true, project: { id: "p1", name: "lab" }, stageId: "s1" },
        { status: 201 },
      );
    },
    token: "cli_test",
  });
  const client = await connect({ cli: cli });

  const result = await client.callTool({
    name: "create-project",
    arguments: { name: "lab" },
  });
  expect(result.isError).toBeFalsy();
  expect(sent).toEqual([
    { url: "http://stub.invalid/v1/account/projects", body: { name: "lab" } },
  ]);
  expect(resultText(result)).toContain('"stageId":"s1"');
});

test("no credential at all fails at startup", (): void => {
  expect((): McpServer => createBroodsMcpServer({})).toThrow(
    "needs a credential",
  );
});

const GUARD_CASES = [
  {
    tool: "delete-resource",
    args: { resource: "agent", id: "agent_x", confirm: false },
    refusal: "Refusing without confirm:true",
  },
  {
    tool: "list-resources",
    args: { resource: "mcp" },
    refusal: "'project' and 'stage'",
  },
] as const;

test("a client on a 2025-era revision is refused with -32022", async (): Promise<void> => {
  process.env.BROODS_ACCOUNT_SECRET = "bask_test";

  await expect(connect({}, false)).rejects.toMatchObject({ code: -32022 });
});

test.each(GUARD_CASES)(
  "$tool refuses without its guard satisfied",
  async ({ tool, args, refusal }): Promise<void> => {
    const client = await connectWithSecret({});

    const result = await client.callTool({ name: tool, arguments: args });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain(refusal);
  },
);

async function connect(
  options: BroodsMcpServerOptions,
  pinned = true,
): Promise<Client> {
  const server = createBroodsMcpServer(options);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  serveBroodsMcp(server, serverTransport);
  const client = new Client(
    { name: "mcp-test", version: "1" },
    pinned
      ? { versionNegotiation: { mode: { pin: MCP_PROTOCOL_VERSION } } }
      : {},
  );
  openClient = client;
  await client.connect(clientTransport);

  return client;
}

// `broods mcp` on a login, against a config plane that has already answered its startup check.
async function connectGuarded(orgStatus = 200): Promise<{
  client: Client;
  plane: { org: string; orgStatus: number; written: string[] };
}> {
  const checked = Promise.withResolvers<void>();
  const plane = { org: "org_a", orgStatus: orgStatus, written: [] as string[] };
  const server = Bun.serve({
    port: 0,
    fetch: async (request): Promise<Response> => {
      if (new URL(request.url).pathname !== "/v1/account/onboarding") {
        plane.written.push(plane.org);

        return Response.json({ sandbox: { sandboxId: "sbx_1" } });
      }
      if (request.method === "POST") {
        plane.org = ((await request.json()) as { orgId: string }).orgId;
      }
      checked.resolve();

      return Response.json(
        { currentOrgId: plane.org, orgs: [], projects: [] },
        { status: plane.orgStatus },
      );
    },
  });
  openPlane = server;
  const login = {
    baseUrl: `http://127.0.0.1:${server.port}`,
    token: "bcli_test",
  };
  const guarded = oneOrgFetch(login);
  await checked.promise;
  const client = await connect({
    cli: new BroodsSyncClient({ ...login, fetch: guarded }),
    login: new BroodsAccountClient({
      baseUrl: login.baseUrl,
      fetch: guarded,
      sessionToken: login.token,
    }),
  });

  return { client: client, plane: plane };
}

async function connectWithSecret(
  options: BroodsMcpServerOptions,
): Promise<Client> {
  process.env.BROODS_ACCOUNT_SECRET = "bask_test";

  return await connect(options);
}

function resultText(result: { content?: unknown }): string {
  const content = result.content as Array<{ text?: string }>;

  return content.map((block): string => block.text ?? "").join("\n");
}

function syncClient(): BroodsSyncClient {
  return new BroodsSyncClient({
    baseUrl: "http://stub.invalid",
    fetch: async (): Promise<never> => {
      throw new Error("no network in tests");
    },
    token: "cli_test",
  });
}

async function toolNames(client: Client): Promise<string[]> {
  const result = await client.listTools();

  return result.tools.map((tool): string => tool.name).sort();
}

async function write(
  client: Client,
  tool: "create-project" | "create-resource",
): Promise<string> {
  return resultText(
    await client.callTool({
      name: tool,
      arguments:
        tool === "create-project"
          ? { name: "app" }
          : {
              resource: "sandbox",
              body: { name: "box", config: { provider: "lambda" } },
            },
    }),
  );
}
