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

test("workspace files keep credentials private and require confirmation before changes or sharing", async (): Promise<void> => {
  const calls: string[] = [];
  openPlane = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req): Promise<Response> => {
      const url = new URL(req.url);
      if (url.pathname === "/content") {
        expect(req.headers.has("authorization")).toBe(false);

        switch (url.searchParams.get("path")) {
          case "bad":
            return new Response(new Uint8Array([255]));
          case "limit":
            return new Response("a".repeat(512 * 1024));
          case "redirect":
            return Response.redirect(url.origin + "/content");
          case "large":
            return new Response(new Uint8Array(512 * 1024 + 1));
          case "failed":
            return new Response(null, { status: 500 });
          default:
            return new Response("\uFEFFhello");
        }
      }
      calls.push(req.method);
      expect(req.headers.get("authorization")).toBe("Bearer bcli_test");
      if (url.searchParams.get("path") === "unsupported")
        return Response.json({ url: "data:text/plain,unexpected" });
      if (url.searchParams.get("path") === "missing")
        return new Response(null, { status: 404 });
      if (url.pathname.endsWith("/download-links")) {
        if ((await req.json()).path === "missing")
          return new Response(null, { status: 404 });

        return Response.json({
          downloadPath: "/share",
          path: "dir/file",
          expiresInSeconds: 60,
        });
      }
      expect(url.pathname).toBe("/v1/workspaces/ws/files");
      if (req.method === "GET")
        return Response.json(
          url.searchParams.has("path")
            ? { url: url.origin + "/content" + url.search }
            : { files: [{ path: "dir/file" }, { path: "dir2/file" }] },
        );
      if (req.method === "POST") {
        expect(await req.json()).toEqual({
          path: "dir/file",
          contentBase64: "aGVsbG8=",
        });

        return Response.json({ file: { path: "dir/file" } });
      }

      return Response.json({ renamed: 1, deleted: 1 });
    },
  });
  const client = await connect({
    login: new BroodsAccountClient({
      baseUrl: openPlane.url.origin,
      sessionToken: "bcli_test",
    }),
  });
  const call = async (
    action: string,
    args: Record<string, unknown> = {},
  ): Promise<string> =>
    resultText(
      await client.callTool({
        name: "workspace-file",
        arguments: {
          workspaceId: "ws",
          path: "dir/file",
          action: action,
          ...args,
        },
      }),
    );
  for (const action of ["upload", "move", "delete", "link"])
    expect(await call(action)).toContain("confirm:true");
  expect(
    await call("upload", {
      content: "a".repeat(512 * 1024 + 1),
      confirm: true,
    }),
  ).toContain("512 KiB");
  expect(
    await call("upload", { content: "!!", encoding: "base64", confirm: true }),
  ).toContain("Invalid base64");
  expect(calls).toEqual([]);
  expect(await call("list", { path: " dir " })).toBe('[{"path":"dir/file"}]');
  expect(JSON.parse(await call("read"))).toEqual({
    content: "\uFEFFhello",
    encoding: "text",
  });
  expect(JSON.parse(await call("read", { encoding: "base64" }))).toEqual({
    content: "77u/aGVsbG8=",
    encoding: "base64",
  });
  expect(await call("upload", { content: "hello", confirm: true })).toContain(
    "dir/file",
  );
  expect(await call("move", { newPath: "new", confirm: true })).toBe(
    '{"renamed":1}',
  );
  expect(await call("link", { expiresInSeconds: 60, confirm: true })).toContain(
    "/share",
  );
  expect(await call("delete", { confirm: true })).toBe('{"deleted":1}');
  expect(calls).toEqual([
    "GET",
    "GET",
    "GET",
    "POST",
    "PATCH",
    "POST",
    "DELETE",
  ]);
  expect(
    await call("upload", {
      content: "aGVsbG8=",
      encoding: "base64",
      confirm: true,
    }),
  ).toContain("dir/file");
  expect(await call("read", { path: "unsupported" })).toContain(
    "Invalid file download URL",
  );
  expect(await call("read", { path: "missing" })).toContain("File not found");
  expect(await call("link", { path: "missing", confirm: true })).toContain(
    "File not found",
  );
  expect(await call("list", { path: undefined })).toContain("dir2/file");
  expect(await call("upload", { confirm: true })).toContain("needs content");
  expect(await call("move", { confirm: true })).toContain("needs newPath");
  expect(await call("read", { path: undefined })).toContain("needs path");
  const atLimit = await call("read", { path: "limit" });
  expect(atLimit).toContain("a".repeat(512 * 1024));
  for (const path of ["bad", "large", "failed", "redirect"]) {
    const invalid = await client.callTool({
      name: "workspace-file",
      arguments: { workspaceId: "ws", path: path, action: "read" },
    });
    expect(invalid.isError).toBe(true);
    if (path === "large") expect(resultText(invalid)).toContain("512 KiB");
    if (path === "failed") expect(resultText(invalid)).toContain("HTTP 500");
  }
});

test("an account credential registers the config plane, without the destructive or CLI tools", async (): Promise<void> => {
  const client = await connectWithSecret({});

  const names = await toolNames(client);
  expect(names).toContain("list-resources");
  expect(names).toContain("list-machines");
  expect(names).toContain("set-machine-agents");
  expect(names).toContain("create-resource");
  expect(names).toContain("sandbox-action");
  expect(names).toContain("workspace-file");
  expect(names.length).toBeLessThanOrEqual(26);
  expect(names).toContain("upload-skill");
  expect(names).toContain("assume-role");
  expect(names).toContain("get-account");
  expect(names).not.toContain("rotate-secret");
  expect(names).not.toContain("delete-project");
  expect(names).not.toContain("list-orgs");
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
