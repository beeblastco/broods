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

test("sandbox discovery uses stage defaults but controls need an exact reservation", async (): Promise<void> => {
  const calls: string[] = [];
  openPlane = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req): Response => {
      const url = new URL(req.url);
      calls.push(url.pathname + url.search);

      return Response.json(
        req.method === "GET" ? { instances: [] } : { status: "ok" },
      );
    },
  });
  const login = new BroodsAccountClient({
    baseUrl: openPlane.url.origin,
    sessionToken: "bcli_test",
  });
  const client = await connect({
    login: login,
    scope: { project: "demo", stage: "dev" },
  });
  const call = async (args: Record<string, unknown>): Promise<boolean> =>
    (await client.callTool({ name: "sandbox-action", arguments: args }))
      .isError === true;
  expect(await call({ action: "list" })).toBe(false);
  expect(await call({ action: "list", stage: "qa" })).toBe(false);
  expect(calls.splice(0)).toEqual([
    "/v1/sandboxes?project=demo&stage=dev&view=instances",
    "/v1/sandboxes?project=demo&stage=qa&view=instances",
  ]);
  for (const action of [
    "suspend",
    "resume",
    "terminate",
    "open-terminal",
    "snapshot",
  ]) {
    const target = {
      action: action,
      sandboxId: "box",
      reservationKey: "key",
      name: "image",
    };
    expect(await call({ action: action, sandboxId: "box" })).toBe(true);
    expect(await call({ action: action, reservationKey: "key" })).toBe(true);
    expect(await call({ ...target, stage: "qa" })).toBe(true);
    expect(await call({ ...target, project: "other" })).toBe(true);
    expect(calls).toEqual([]);
    expect(await call(target)).toBe(false);
    expect(calls.splice(0)).toEqual([
      "/v1/sandboxes/box/" + (action === "open-terminal" ? "terminal" : action),
    ]);
  }
  await client.close();
  const bare = await connect({ login: login });
  expect(
    (
      await bare.callTool({
        name: "sandbox-action",
        arguments: { action: "list" },
      })
    ).isError,
  ).toBe(true);
  expect(calls).toEqual([]);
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

test("a login runs and stops an agent on a ticket for the asked stage", async (): Promise<void> => {
  const { asked, baseUrl } = runPlane();
  const client = await connect({
    login: new BroodsAccountClient({
      baseUrl: baseUrl,
      sessionToken: "bcli_test",
    }),
    scope: { project: "my-app", stage: "development" },
  });

  const answer = await client.callTool({
    name: "agent-run",
    arguments: { action: "ask", agent: "helper", prompt: "Hi" },
  });
  expect(resultText(answer)).toBe("Hello");
  for (const target of [
    { runId: "run_1" },
    { agent: "agent_development", eventId: "acct:slack:evt-1" },
  ])
    expect(
      resultText(
        await client.callTool({
          name: "agent-run",
          arguments: { action: "stop", ...target },
        }),
      ),
    ).toBe('{"runId":"run_1","stopping":false,"status":"queued"}');
  expect(
    asked.slice(1).map(({ args, name }): unknown[] => [name, args]),
  ).toEqual([
    ["ask_agent", { agent: "agent_development", prompt: "Hi" }],
    ["stop", { runId: "run_1" }],
    ["stop", { agentId: "agent_development", eventId: "acct:slack:evt-1" }],
  ]);
  expect(new Set(asked.map(({ token }): string => token))).toEqual(
    new Set(["Bearer bdts_ticket"]),
  );
});

test("a key runs the named agent of the asked stage, never the same name elsewhere", async (): Promise<void> => {
  const { asked, baseUrl } = runPlane();
  const client = await connect({
    login: new BroodsAccountClient({
      baseUrl: baseUrl,
      sessionToken: "bsts_role",
    }),
    scope: { project: "my-app" },
  });
  const ask = async (agent: string, stage: string): Promise<string> =>
    resultText(
      await client.callTool({
        name: "agent-run",
        arguments: { action: "ask", agent: agent, prompt: "Hi", stage: stage },
      }),
    );

  await ask("helper", "development");
  expect(asked.at(-1)?.args).toEqual({
    agent: "agent_development",
    prompt: "Hi",
  });
  expect(await ask("helper", "staging")).toContain("No agent is named helper");
  expect(asked.at(-1)?.name).toBe("list_agents");
});

test("a stage ticket rejects a mismatched scope and still resolves shared or suffixed-slug agents", async (): Promise<void> => {
  const ticketFor = (projectSlug: string, stageSlug: string): string =>
    `bdts_${Buffer.from(
      JSON.stringify({ projectSlug: projectSlug, stageSlug: stageSlug }),
    ).toString("base64url")}.sig`;

  const prod = runPlane([
    {
      id: "agent_production",
      name: "helper",
      project: "My App",
      stage: "production",
    },
  ]);
  const prodClient = await connect({
    login: new BroodsAccountClient({
      baseUrl: prod.baseUrl,
      sessionToken: "bdts_opaque_prod",
    }),
    scope: { project: "my-app", stage: "development" },
  });
  const wrongOpaque = await prodClient.callTool({
    name: "agent-run",
    arguments: { action: "ask", agent: "helper", prompt: "Hi" },
  });
  expect(wrongOpaque.isError).toBe(true);
  expect(resultText(wrongOpaque)).toContain("Invalid stage ticket");
  expect(prod.asked).toEqual([]);
  await openClient?.close();
  await openPlane?.stop(true);

  const shared = runPlane([{ id: "agent_shared", name: "helper" }]);
  const wrongSignedClient = await connect({
    login: new BroodsAccountClient({
      baseUrl: shared.baseUrl,
      sessionToken: ticketFor("my-app", "production"),
    }),
    scope: { project: "my-app", stage: "development" },
  });
  const wrongSigned = await wrongSignedClient.callTool({
    name: "agent-run",
    arguments: { action: "ask", agent: "helper", prompt: "Hi" },
  });
  expect(wrongSigned.isError).toBe(true);
  expect(resultText(wrongSigned)).toContain("my-app (production)");
  expect(shared.asked).toEqual([]);
  await openClient?.close();

  const matchingSharedClient = await connect({
    login: new BroodsAccountClient({
      baseUrl: shared.baseUrl,
      sessionToken: ticketFor("my-app", "development"),
    }),
    scope: { project: "my-app", stage: "development" },
  });
  expect(
    resultText(
      await matchingSharedClient.callTool({
        name: "agent-run",
        arguments: { action: "ask", agent: "helper", prompt: "Hi" },
      }),
    ),
  ).toBe("Hello");
  expect(shared.asked.at(-1)?.args).toEqual({
    agent: "agent_shared",
    prompt: "Hi",
  });
  await openClient?.close();
  await openPlane?.stop(true);

  const suffixed = runPlane([
    {
      id: "agent_suffixed",
      name: "helper",
      project: "My App",
      stage: "development",
    },
  ]);
  const suffixedClient = await connect({
    login: new BroodsAccountClient({
      baseUrl: suffixed.baseUrl,
      sessionToken: ticketFor("my-app-1", "development"),
    }),
    scope: { project: "my-app-1", stage: "development" },
  });
  for (const input of [
    { action: "stop", runId: "run_1" },
    { action: "continue", runId: "run_1" },
    { action: "ask", agent: "helper", prompt: "Hi" },
  ]) {
    const result = await suffixedClient.callTool({
      name: "agent-run",
      arguments: { ...input, project: "my-app" },
    });
    expect(resultText(result)).toContain("Stage ticket is for my-app-1");
    expect(suffixed.asked).toEqual([]);
  }
  expect(
    resultText(
      await suffixedClient.callTool({
        name: "agent-run",
        arguments: { action: "ask", agent: "helper", prompt: "Hi" },
      }),
    ),
  ).toBe("Hello");
  expect(suffixed.asked.at(-1)?.args).toEqual({
    agent: "agent_suffixed",
    prompt: "Hi",
  });
});

test("asking by name never picks a different agent whose name only looks the same", async (): Promise<void> => {
  const names = ["my-bot", "My Bot", "MY BOT", "支持", "助手"];
  const { asked, baseUrl } = runPlane(
    names.map((name): Record<string, string> => ({
      id: `id of ${name}`,
      name: name,
      project: "My App!",
      stage: "development",
    })),
  );
  const client = await connect({
    login: new BroodsAccountClient({
      baseUrl: baseUrl,
      sessionToken: "bsts_role",
    }),
    scope: { project: "my-app", stage: "development" },
  });
  const ask = async (agent: string): Promise<string> =>
    resultText(
      await client.callTool({
        name: "agent-run",
        arguments: { action: "ask", agent: agent, prompt: "Hi" },
      }),
    );

  for (const name of names) {
    expect(await ask(name)).toBe("Hello");
    expect(asked.at(-1)?.args).toEqual({
      agent: `id of ${name}`,
      prompt: "Hi",
    });
  }
  expect(await ask("my bot")).toContain("Several agents are named my bot");
  expect(await ask("客服")).toContain("No agent is named 客服");
});

test("agent-run says which argument an action misses, before it opens a session", async (): Promise<void> => {
  const { asked, baseUrl } = runPlane();
  const client = await connect({
    login: new BroodsAccountClient({
      baseUrl: baseUrl,
      sessionToken: "bcli_test",
    }),
    scope: { project: "app", stage: "development" },
  });

  for (const [args, message] of [
    [{ action: "ask", agent: "helper" }, "ask needs agent and prompt"],
    [{ action: "continue" }, "continue needs the runId"],
    [{ action: "stop", agent: "helper" }, "stop needs a runId"],
  ] as const)
    expect(
      resultText(await client.callTool({ name: "agent-run", arguments: args })),
    ).toContain(message);
  expect(asked).toEqual([]);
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
        return Response.json({ downloadPath: "data:text/plain,unexpected" });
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
            ? { downloadPath: "/content" + url.search }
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
  for (const action of ["upload", "write", "append", "move", "delete", "link"])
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

/** A Broods server with one agent named helper in two stages; records what `/mcp` was asked. */
function runPlane(
  agents = ["production", "development"].map(
    (stage): Record<string, string> => ({
      id: `agent_${stage}`,
      name: "helper",
      project: "My App",
      stage: stage,
    }),
  ),
): {
  asked: Array<{ name?: string; args?: unknown; token: string }>;
  baseUrl: string;
} {
  const asked: ReturnType<typeof runPlane>["asked"] = [];
  openPlane = Bun.serve({
    port: 0,
    fetch: async (request): Promise<Response> => {
      const { pathname } = new URL(request.url);
      const token = request.headers.get("authorization") ?? "";
      if (pathname === "/v1/account/stage-session")
        return Response.json({ token: "bdts_ticket" });
      const body = (await request.json()) as {
        params: { name?: string; arguments?: unknown };
      };
      if (pathname === "/v1/runs/stop") {
        asked.push({ name: "stop", args: body, token: token });

        return Response.json({
          runId: "run_1",
          stopping: false,
          status: "queued",
        });
      }
      const { params } = body;
      asked.push({ name: params.name, args: params.arguments, token: token });
      const text =
        params.name === "list_agents"
          ? JSON.stringify({
              agents: token === "Bearer bdts_ticket" ? agents.slice(1) : agents,
            })
          : "Hello";

      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: text }] },
      });
    },
  });

  return { asked: asked, baseUrl: `http://127.0.0.1:${openPlane.port}` };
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
