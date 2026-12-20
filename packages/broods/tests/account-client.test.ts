import { expect, test } from "bun:test";
import {
  BroodsAccountApiError,
  BroodsAccountClient,
  envPlaceholder,
} from "../src/account.ts";
import { requestUrl } from "./fixtures/request-url.ts";

type Call = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
};

function mockClient(responses: Array<{ status: number; body: unknown }>): {
  client: BroodsAccountClient;
  calls: Call[];
} {
  const calls: Call[] = [];
  const client = new BroodsAccountClient({
    baseUrl: "https://gateway.example.com///",
    accountSecret: "secret-1",
    fetch: async (input, init): Promise<Response> => {
      calls.push({
        url: requestUrl(input),
        method: init?.method ?? "GET",
        headers: (init?.headers ?? {}) as Record<string, string>,
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
      });
      const next = responses.shift() ?? { status: 200, body: {} };

      return new Response(JSON.stringify(next.body), { status: next.status });
    },
  });

  return { client: client, calls: calls };
}

test("sends bearer auth and strips the trailing slash from baseUrl", async (): Promise<void> => {
  const { client, calls } = mockClient([{ status: 200, body: { agents: [] } }]);

  const agents = await client.listAgents();

  expect(agents).toEqual([]);
  expect(calls[0]?.url).toBe("https://gateway.example.com/v1/agents");
  expect(calls[0]?.headers.Authorization).toBe("Bearer secret-1");
});

test("get/update return null on 404 so callers can upsert", async (): Promise<void> => {
  const { client } = mockClient([
    { status: 404, body: { error: "Agent not found" } },
    { status: 404, body: { error: "Agent not found" } },
  ]);

  expect(await client.getAgent("agent_missing")).toBeNull();
  expect(await client.updateAgent("agent_missing", { config: {} })).toBeNull();
});

test("non-2xx non-404 responses throw BroodsAccountApiError with status and code", async (): Promise<void> => {
  const { client } = mockClient([
    {
      status: 401,
      body: {
        error: {
          message: "Invalid token",
          type: "authentication_error",
          code: "invalid_token",
        },
      },
    },
  ]);
  const error = await client
    .listCrons()
    .catch((caught: unknown): unknown => caught);

  expect(error).toBeInstanceOf(BroodsAccountApiError);
  expect(error).toMatchObject({
    message: "GET /v1/crons failed with 401: Invalid token (invalid_token)",
    status: 401,
    code: "invalid_token",
    serverMessage: "Invalid token",
  });
});

test("createAgent posts JSON and unwraps the created record", async (): Promise<void> => {
  const { client, calls } = mockClient([
    {
      status: 201,
      body: { accountId: "acc_1", agentId: "agent_1", name: "tenant-a" },
    },
  ]);

  const created = await client.createAgent({
    name: "tenant-a",
    config: { publicAccess: true },
  });

  expect(created.agentId).toBe("agent_1");
  expect(calls[0]?.method).toBe("POST");
  expect(calls[0]?.headers["Content-Type"]).toBe("application/json");
  expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
    name: "tenant-a",
    config: { publicAccess: true },
  });
});

test("account env vars: list, set, and delete use write-only config-plane routes", async (): Promise<void> => {
  const { client, calls } = mockClient([
    { status: 200, body: { env: [{ name: "OVH_API_KEY", updatedAt: 123 }] } },
    { status: 200, body: { name: "OVH_API_KEY" } },
    { status: 200, body: { deleted: true } },
  ]);

  expect(await client.listEnvVars()).toEqual([
    { name: "OVH_API_KEY", updatedAt: 123 },
  ]);
  await client.setEnvVar("OVH_API_KEY", "secret-value");
  expect(await client.deleteEnvVar("OVH_API_KEY")).toBe(true);
  expect(calls.map((call): string[] => [call.method, call.url])).toEqual([
    ["GET", "https://gateway.example.com/v1/env"],
    ["PUT", "https://gateway.example.com/v1/env/OVH_API_KEY"],
    ["DELETE", "https://gateway.example.com/v1/env/OVH_API_KEY"],
  ]);
  expect(JSON.parse(calls[1]?.body ?? "{}")).toEqual({ value: "secret-value" });
});

test("envPlaceholder validates account env-var names", (): void => {
  expect(envPlaceholder("OVH_API_KEY")).toBe("${OVH_API_KEY}");
  expect((): string => envPlaceholder("lowercase")).toThrow();
  expect((): string => envPlaceholder("A".repeat(65))).toThrow();
});

test("unwraps list envelopes for crons, runs, workspaces, and files", async (): Promise<void> => {
  const { client, calls } = mockClient([
    { status: 200, body: { crons: [{ cronId: "cron_1" }] } },
    { status: 200, body: { runs: [{ runId: "run_1" }] } },
    { status: 200, body: { workspaces: [{ workspaceId: "ws_1" }] } },
    {
      status: 200,
      body: {
        files: [{ path: "memory/notes.md", name: "notes.md", isFolder: false }],
      },
    },
  ]);

  expect((await client.listCrons())[0]?.cronId).toBe("cron_1");
  expect((await client.listCronRuns("cron_1", { limit: 5 }))[0]?.runId).toBe(
    "run_1",
  );
  expect((await client.listWorkspaces())[0]?.workspaceId).toBe("ws_1");
  expect((await client.listWorkspaceFiles("ws_1"))[0]?.name).toBe("notes.md");
  expect(calls[1]?.url).toBe(
    "https://gateway.example.com/v1/crons/cron_1/runs?limit=5",
  );
});

test("getStorageTrust reads the account's external id and principal", async (): Promise<void> => {
  const trust = {
    externalId: "broods-abc",
    principalArn: "arn:aws:iam::999988887777:root",
    trustPolicy: "{}",
  };
  const { client, calls } = mockClient([
    { status: 200, body: { storageTrust: trust } },
  ]);

  expect(await client.getStorageTrust()).toEqual(trust);
  expect(calls[0]?.method).toBe("GET");
  expect(calls[0]?.url).toBe(
    "https://gateway.example.com/v1/account/storage-trust",
  );
});

test("sso: settings, connections and the portal link hit the account sso paths", async (): Promise<void> => {
  const sso = {
    provider: "self-host",
    defaultRole: "member",
    groupRules: [],
    connections: [],
    workosOrganizationId: null,
  };
  const connection = {
    id: "acme.com",
    type: "oidc",
    domain: "acme.com",
    issuer: "https://idp.acme.com",
    callbackUrl: "https://dash.acme.com/api/auth/sso/callback/acme.com",
  };
  const { client, calls } = mockClient([
    { status: 200, body: { sso: sso } },
    { status: 200, body: { sso: sso } },
    { status: 201, body: { connection: connection } },
    { status: 404, body: { error: "SSO connection not found" } },
    { status: 200, body: { url: "https://portal.example.com/x" } },
  ]);
  const input = {
    type: "oidc",
    domain: "acme.com",
    issuer: "https://idp.acme.com",
    clientId: "id",
    clientSecret: "secret",
  } as const;

  expect(await client.getSso()).toEqual(sso);
  expect(await client.updateSso({ groupRules: [] })).toEqual(sso);
  expect(await client.addSsoConnection(input)).toEqual(connection);
  expect(await client.removeSsoConnection("acme.com")).toBe(false);
  expect(await client.ssoPortalLink("dsync")).toBe(
    "https://portal.example.com/x",
  );
  expect(
    calls.map((call): string => `${call.method} ${new URL(call.url).pathname}`),
  ).toEqual([
    "GET /v1/account/sso",
    "PATCH /v1/account/sso",
    "POST /v1/account/sso/connections",
    "DELETE /v1/account/sso/connections/acme.com",
    "POST /v1/account/sso/portal",
  ]);
  expect(calls[1]?.body).toBe(JSON.stringify({ groupRules: [] }));
  expect(calls[4]?.body).toBe(JSON.stringify({ intent: "dsync" }));
});

test("github runners: list, add and remove hit the account runner route", async (): Promise<void> => {
  const runner = {
    label: "broods",
    sandboxId: "sb-1",
    accountId: "acc-1",
    createdAt: 1,
  };
  const runners = { enabled: true, runners: [runner], jobs: [] };
  const { client, calls } = mockClient([
    { status: 200, body: runners },
    { status: 200, body: runner },
    { status: 200, body: { removed: false } },
  ]);

  expect(await client.githubRunners()).toEqual(runners);
  expect(await client.addGitHubRunner("broods", "sb-1")).toEqual(runner);
  expect(await client.removeGitHubRunner("gone")).toBe(false);
  expect(
    calls.map((call): string => `${call.method} ${new URL(call.url).pathname}`),
  ).toEqual([
    "GET /v1/account/github/runners",
    "POST /v1/account/github/runners",
    "DELETE /v1/account/github/runners",
  ]);
  expect(calls[0]?.body).toBeUndefined();
  expect(calls[1]?.body).toBe(
    JSON.stringify({ label: "broods", sandbox: "sb-1" }),
  );
  expect(calls[2]?.body).toBe(JSON.stringify({ label: "gone" }));
});

test("removeSsoConnection is true on the 204 a removed connection answers", async (): Promise<void> => {
  const client = new BroodsAccountClient({
    baseUrl: "https://gateway.example.com",
    accountSecret: "secret-1",
    fetch: async (): Promise<Response> => new Response(null, { status: 204 }),
  });

  expect(await client.removeSsoConnection("acme.com")).toBe(true);
});

test("webhookUrl builds the per-account channel path", (): void => {
  const { client } = mockClient([]);

  expect(client.webhookUrl("acc 1", "slack")).toBe(
    "https://gateway.example.com/v1/webhooks/acc%201/slack",
  );
});

test("constructor requires accountSecret when env vars are absent", (): void => {
  const savedBaseUrl = process.env.BROODS_BASE_URL;
  const savedSecret = process.env.BROODS_ACCOUNT_SECRET;
  delete process.env.BROODS_BASE_URL;
  delete process.env.BROODS_ACCOUNT_SECRET;
  try {
    expect((): BroodsAccountClient => new BroodsAccountClient()).toThrow();
  } finally {
    if (savedBaseUrl !== undefined) process.env.BROODS_BASE_URL = savedBaseUrl;
    if (savedSecret !== undefined)
      process.env.BROODS_ACCOUNT_SECRET = savedSecret;
  }
});

test("account metadata: update unwraps, delete returns cleanup, rotate returns the new secret", async (): Promise<void> => {
  const { client, calls } = mockClient([
    {
      status: 200,
      body: {
        account: { accountId: "acc_1", username: "renamed", status: "active" },
      },
    },
    {
      status: 200,
      body: { deleted: true, cleanup: { agentsDeleted: 2, cronsDeleted: 1 } },
    },
    {
      status: 200,
      body: {
        account: { accountId: "acc_1", username: "renamed", status: "active" },
        secret: "bask_new",
      },
    },
  ]);

  const updated = await client.updateAccount({ username: "renamed" });
  expect(updated?.username).toBe("renamed");
  expect(calls[0]?.method).toBe("PATCH");

  const deleted = await client.deleteAccount();
  expect(deleted.deleted).toBe(true);
  expect(deleted.cleanup?.agentsDeleted).toBe(2);

  const rotated = await client.rotateSecret();
  expect(rotated.secret).toBe("bask_new");
  expect(calls[2]?.url).toBe(
    "https://gateway.example.com/v1/account/rotate-secret",
  );
});

test("sandboxes: list/create unwrap, get returns null on 404", async (): Promise<void> => {
  const { client, calls } = mockClient([
    {
      status: 200,
      body: { sandboxes: [{ sandboxId: "sb_1", name: "default" }] },
    },
    { status: 201, body: { sandboxId: "sb_2", name: "reserved" } },
    { status: 404, body: { error: "Sandbox not found" } },
  ]);

  expect((await client.listSandboxes())[0]?.sandboxId).toBe("sb_1");
  expect(
    (
      await client.createSandbox({
        name: "reserved",
        config: { provider: "lambda" },
      })
    ).sandboxId,
  ).toBe("sb_2");
  expect(await client.getSandbox("sb_missing")).toBeNull();
  expect(calls[0]?.url).toBe("https://gateway.example.com/v1/sandboxes");
});

test("sandbox lifecycle: suspend posts the reservationKey and returns status", async (): Promise<void> => {
  const { client, calls } = mockClient([
    { status: 200, body: { status: "suspended" } },
    {
      status: 200,
      body: {
        token: "tkt_1",
        expiresAt: 123,
        websocketPath: "/v1/sandboxes/terminal/ws",
      },
    },
  ]);

  const suspended = await client.suspendSandbox("sb_1", "ws-namespace");
  expect(suspended.status).toBe("suspended");
  expect(calls[0]?.method).toBe("POST");
  expect(calls[0]?.url).toBe(
    "https://gateway.example.com/v1/sandboxes/sb_1/suspend",
  );
  expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
    reservationKey: "ws-namespace",
  });

  const ticket = await client.openSandboxTerminal("sb_1", "ws-namespace");
  expect(ticket.token).toBe("tkt_1");
  expect(calls[1]?.url).toBe(
    "https://gateway.example.com/v1/sandboxes/sb_1/terminal",
  );
});

test("sandbox lifecycle throws on a missing sandbox (404)", async (): Promise<void> => {
  const { client } = mockClient([
    { status: 404, body: { error: "Sandbox not found" } },
  ]);

  await expect(client.terminateSandbox("sb_missing", "key")).rejects.toThrow(
    BroodsAccountApiError,
  );
});

test("policies: list/create unwrap and get returns null on 404", async (): Promise<void> => {
  const { client } = mockClient([
    { status: 200, body: { policies: [{ policyId: "pol_1", name: "guard" }] } },
    { status: 201, body: { policyId: "pol_2", name: "guard2" } },
    { status: 404, body: { error: "Policy not found" } },
  ]);

  expect((await client.listPolicies())[0]?.policyId).toBe("pol_1");
  expect(
    (
      await client.createPolicy({
        name: "guard2",
        document: { version: 1, rules: [] } as never,
      })
    ).policyId,
  ).toBe("pol_2");
  expect(await client.getPolicy("pol_missing")).toBeNull();
});

test("roles: list/create unwrap, assumeRole posts the exchange body", async (): Promise<void> => {
  const { client, calls } = mockClient([
    { status: 200, body: { roles: [{ roleId: "brole_1", name: "reader" }] } },
    { status: 201, body: { roleId: "brole_2", name: "writer" } },
    {
      status: 200,
      body: { token: "bsts_abc", expiresAt: "2026-08-28T00:00:00.000Z" },
    },
  ]);

  expect((await client.listRoles())[0]?.roleId).toBe("brole_1");
  expect(
    (
      await client.createRole({
        name: "writer",
        policy: { version: 1, rules: [] } as never,
      })
    ).roleId,
  ).toBe("brole_2");

  const session = await client.assumeRole("brole_2", { ttlSeconds: 900 });
  expect(session.token).toBe("bsts_abc");
  expect(calls[2]?.url).toBe(
    "https://gateway.example.com/v1/account/assume-role",
  );
  expect(calls[2]?.method).toBe("POST");
  expect(JSON.parse(calls[2]?.body ?? "{}")).toEqual({
    roleId: "brole_2",
    ttlSeconds: 900,
  });
});

test("a sessionToken is accepted as the bearer instead of the account key", async (): Promise<void> => {
  const calls: Call[] = [];
  const client = new BroodsAccountClient({
    baseUrl: "https://gateway.example.com",
    sessionToken: "bsts_session-1",
    fetch: async (input, init): Promise<Response> => {
      calls.push({
        url: requestUrl(input),
        method: init?.method ?? "GET",
        headers: (init?.headers ?? {}) as Record<string, string>,
      });

      return new Response(JSON.stringify({ agents: [] }), { status: 200 });
    },
  });

  await client.listAgents();
  expect(calls[0]?.headers.Authorization).toBe("Bearer bsts_session-1");
});

test("skills: list unwraps, upload uses PUT, delete returns the flag", async (): Promise<void> => {
  const { client, calls } = mockClient([
    {
      status: 200,
      body: {
        skills: [{ path: "acc_1/flow", name: "flow", description: "d" }],
      },
    },
    {
      status: 200,
      body: { path: "acc_1/flow", name: "flow", description: "updated" },
    },
    { status: 200, body: { deleted: true } },
  ]);

  expect((await client.listSkills())[0]?.name).toBe("flow");

  const uploaded = await client.uploadSkill("flow", {
    source: "json",
    name: "flow",
    description: "updated",
    content: "# Flow",
  });
  expect(uploaded.description).toBe("updated");
  expect(calls[1]?.method).toBe("PUT");
  expect(calls[1]?.url).toBe("https://gateway.example.com/v1/skills/flow");

  expect(await client.deleteSkill("flow")).toBe(true);
});

test("workspace files: upload unwraps the file, rename and delete return object counts", async (): Promise<void> => {
  const { client, calls } = mockClient([
    {
      status: 201,
      body: {
        file: { path: "memory/notes.md", name: "notes.md", isFolder: false },
      },
    },
    { status: 200, body: { renamed: 1 } },
    { status: 200, body: { deleted: 1 } },
    { status: 200, body: { url: "https://s3.example.com/signed" } },
  ]);

  const file = await client.uploadWorkspaceFile("ws_1", {
    path: "memory/notes.md",
    contentBase64: "aGk=",
  });
  expect(file.name).toBe("notes.md");
  expect(calls[0]?.method).toBe("POST");

  expect(
    await client.renameWorkspaceFile(
      "ws_1",
      "memory/notes.md",
      "memory/renamed.md",
    ),
  ).toBe(1);
  expect(calls[1]?.method).toBe("PATCH");

  expect(await client.deleteWorkspaceFile("ws_1", "memory/renamed.md")).toBe(1);
  expect(calls[2]?.method).toBe("DELETE");

  expect(await client.getWorkspaceFileUrl("ws_1", "memory/renamed.md")).toBe(
    "https://s3.example.com/signed",
  );
  expect(calls[3]?.url).toBe(
    "https://gateway.example.com/v1/workspaces/ws_1/files?path=memory%2Frenamed.md",
  );
});

test("workspace checkpoints: list, create, changes, restore and delete hit the checkpoint paths", async (): Promise<void> => {
  const { client, calls } = mockClient([
    {
      status: 200,
      body: {
        checkpoints: [{ name: "v1.2", createdAt: "2026-12-12T10:00:00Z" }],
        writers: 2,
      },
    },
    {
      status: 201,
      body: { checkpoint: { name: "v1.3", createdAt: "2026-12-12T11:00:00Z" } },
    },
    {
      status: 200,
      body: {
        changes: [{ path: "notes.md", change: "changed", kind: "file" }],
        truncated: false,
      },
    },
    {
      status: 200,
      body: { restored: "v1.2", savedAs: "before-restore-20261212-110000" },
    },
    { status: 200, body: { deleted: true } },
    {
      status: 409,
      body: {
        error: {
          message:
            "Checkpoints are not available on a workspace in your own bucket",
        },
      },
    },
  ]);

  expect((await client.listWorkspaceCheckpoints("ws 1")).writers).toBe(2);
  expect(calls[0]?.url).toBe(
    "https://gateway.example.com/v1/workspaces/ws%201/checkpoints",
  );
  expect((await client.createWorkspaceCheckpoint("ws_1", "v1.3")).name).toBe(
    "v1.3",
  );
  expect(calls[1]?.method).toBe("POST");
  expect(calls[1]?.body).toBe(JSON.stringify({ name: "v1.3" }));
  expect(
    (await client.listWorkspaceChanges("ws_1", "v1.2", { to: "v1.3" }))
      .changes[0]?.change,
  ).toBe("changed");
  expect(calls[2]?.url).toBe(
    "https://gateway.example.com/v1/workspaces/ws_1/checkpoints/v1.2/changes?to=v1.3",
  );
  expect(
    (await client.restoreWorkspaceCheckpoint("ws_1", "v1.2")).savedAs,
  ).toBe("before-restore-20261212-110000");
  expect(calls[3]?.url).toBe(
    "https://gateway.example.com/v1/workspaces/ws_1/checkpoints/v1.2/restore",
  );
  expect(await client.deleteWorkspaceCheckpoint("ws_1", "v1.2")).toBe(true);
  expect(calls[4]?.method).toBe("DELETE");
  const refused = await client
    .listWorkspaceCheckpoints("ws_byo")
    .catch((error: unknown): unknown => error);
  expect(refused).toBeInstanceOf(BroodsAccountApiError);
  expect((refused as BroodsAccountApiError).status).toBe(409);
  expect(String((refused as Error).message)).toContain("your own bucket");
});

test("deleteWorkspace keeps the files in the trash unless asked to purge them", async (): Promise<void> => {
  const { client, calls } = mockClient([
    { status: 200, body: { deleted: true } },
    { status: 200, body: { deleted: true } },
  ]);

  expect(await client.deleteWorkspace("ws_1")).toBe(true);
  expect(await client.deleteWorkspace("ws 2", { purge: true })).toBe(true);
  expect(calls.map((call): string => `${call.method} ${call.url}`)).toEqual([
    "DELETE https://gateway.example.com/v1/workspaces/ws_1",
    "DELETE https://gateway.example.com/v1/workspaces/ws%202?purge=1",
  ]);
});

test("forkWorkspaceCheckpoint posts the name to the checkpoint's fork path", async (): Promise<void> => {
  const fork = {
    workspace: { workspaceId: "ws_2", name: "docs-fork" },
    forkedFrom: { workspaceId: "ws_1", checkpoint: "v1" },
  };
  const { client, calls } = mockClient([{ status: 201, body: fork }]);

  expect(
    await client.forkWorkspaceCheckpoint("ws_1", "v1", { name: "docs-fork" }),
  ).toEqual(fork);
  expect(calls[0]).toMatchObject({
    method: "POST",
    url: "https://gateway.example.com/v1/workspaces/ws_1/checkpoints/v1/fork",
    body: JSON.stringify({ name: "docs-fork" }),
  });
});

test("resource usage asks the usage route for the resources view and skips unset filters", async (): Promise<void> => {
  const { client, calls } = mockClient([
    { status: 200, body: { rows: [] } },
    { status: 404, body: { error: "No project gone" } },
  ]);

  await client.readResourceUsage("support bot", {
    resource: "mcp",
    agent: undefined,
    from: "2026-01-01",
  });

  expect(calls[0]?.url).toBe(
    "https://gateway.example.com/v1/usage?view=resources&project=support+bot&resource=mcp&from=2026-01-01",
  );
  expect(await client.readResourceUsage("gone")).toBeNull();
});

test("baseUrl defaults to the managed gateway when option and env var are absent", (): void => {
  const savedBaseUrl = process.env.BROODS_BASE_URL;
  delete process.env.BROODS_BASE_URL;
  try {
    const client = new BroodsAccountClient({ accountSecret: "bask_test" });
    expect(client.webhookUrl("acc1", "slack")).toBe(
      "https://gateway.broods.app/v1/webhooks/acc1/slack",
    );
  } finally {
    if (savedBaseUrl !== undefined) process.env.BROODS_BASE_URL = savedBaseUrl;
  }
});

test("requests one saved run without sending new inputs", async (): Promise<void> => {
  const { client, calls } = mockClient([
    { status: 200, body: { accepted: true } },
  ]);
  await client.runCron("job_1");
  expect(calls[0]).toMatchObject({
    method: "POST",
    url: "https://gateway.example.com/v1/crons/job_1/runs",
    body: "{}",
  });
});
