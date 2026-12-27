import { afterEach, beforeEach, expect, it, mock, spyOn } from "bun:test";
import { resetConvexClientForTests } from "../src/shared/convex/client.ts";
import type { AccountRecord } from "../src/shared/domain/accounts.ts";
import { getStorage } from "../src/shared/storage.ts";
import { handleMountTokensRequest } from "../src/workspace-mount-tokens.ts";

const ACCOUNT: AccountRecord = {
  accountId: "acct_1",
  username: "acme",
  secretHash: "hash",
  status: "active",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};
const savedEnv = { ...process.env };
let calls: string[] = [];
let fileSystemStatus = 200;
let lentToAgent = false;

beforeEach((): void => {
  calls = [];
  fileSystemStatus = 200;
  lentToAgent = false;
  process.env.CONVEX_URL = "https://convex.example.com";
  process.env.CONVEX_DEPLOY_KEY = "dev:test|key";
  process.env.FILE_SYSTEM_URL = "https://file-system.example.com";
  process.env.FILE_SYSTEM_ADMIN_SECRET = "admin-secret";
  resetConvexClientForTests();
  spyOn(getStorage().accounts, "getById").mockResolvedValue(ACCOUNT);
  spyOn(getStorage().workspaceConfigs, "getById").mockResolvedValue({
    accountId: ACCOUNT.accountId,
    workspaceId: "ws_1",
    name: "notes",
    config: { storage: { provider: "s3" } },
    fence: 0,
    createdAt: ACCOUNT.createdAt,
    updatedAt: ACCOUNT.updatedAt,
  });
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(answer, { preconnect: globalThis.fetch.preconnect }),
  );
});

afterEach((): void => {
  mock.restore();
  process.env = { ...savedEnv };
  resetConvexClientForTests();
});

it.each([
  ["POST", ""],
  ["DELETE", "/tok_1"],
])(
  "a login lent to the agent cannot %s a mount token",
  async (method, path): Promise<void> => {
    lentToAgent = true;

    const response = await send(method, path);

    expect(response.status).toBe(403);
    expect(await response.text()).toContain("lent to the agent");
    expect(calls).toEqual(["cli/auth:resolveAccountLogin"]);
  },
);

it("a login lent to the agent still lists mount tokens", async (): Promise<void> => {
  lentToAgent = true;

  expect((await send("GET", "")).status).toBe(200);
});

it.each([
  [["workspaces:write"], undefined, 403],
  [["workspaces:write"], true, 403],
  [["workspaces:read"], undefined, 403],
  [["workspaces:read"], true, 201],
  [["workspaces:read", "workspaces:write"], undefined, 201],
] as const)(
  "a role with %p mints with readOnly %p: %i",
  async (actions, readOnly, status): Promise<void> => {
    process.env.FILE_SYSTEM_PUBLIC_MOUNT_ADDRESS =
      "tls://mount.example.com:9000";
    process.env.FILE_SYSTEM_TOKEN_SECRET = "stage-secret";
    spyOn(getStorage().roleSessions, "resolveByTokenHash").mockResolvedValue({
      accountId: ACCOUNT.accountId,
      roleId: "role_1",
      policy: {
        version: 1,
        rules: [{ id: "r", effect: "allow", actions: [...actions] }],
      },
    });

    const response = await send("POST", "", "bsts_session", {
      readOnly: readOnly,
    });

    expect(response.status).toBe(status);
    expect(calls.includes("workspace/mountTokens:create")).toBe(status === 201);
  },
);

it("a retired disk workspace gets no mount token, and is told why", async (): Promise<void> => {
  process.env.FILE_SYSTEM_PUBLIC_MOUNT_ADDRESS = "tls://mount.example.com:9000";
  process.env.FILE_SYSTEM_TOKEN_SECRET = "stage-secret";
  spyOn(getStorage().workspaceConfigs, "getById").mockResolvedValue({
    accountId: ACCOUNT.accountId,
    workspaceId: "ws_1",
    name: "notes",
    config: { storage: { provider: "disk" as never } },
    fence: 0,
    createdAt: ACCOUNT.createdAt,
    updatedAt: ACCOUNT.updatedAt,
  });

  const response = await send("POST", "");

  expect(response.status).toBe(400);
  expect(await response.text()).toContain("was removed: every workspace");
});

it("a mount token is marked revoked only after the file server refused it", async (): Promise<void> => {
  expect((await send("DELETE", "/tok_1")).status).toBe(200);
  expect(calls).toEqual([
    "cli/auth:resolveAccountLogin",
    "workspace/mountTokens:session",
    "file-system revoke",
    "workspace/mountTokens:revoke",
  ]);

  calls = [];
  fileSystemStatus = 500;
  const failed = await send("DELETE", "/tok_1");
  expect(failed.status).toBe(502);
  expect(await failed.text()).toContain("still works");
  expect(calls).not.toContain("workspace/mountTokens:revoke");
});

async function answer(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const request =
    input instanceof Request ? input : new Request(input.toString(), init);
  if (request.url.startsWith("https://file-system.example.com")) {
    calls.push(`file-system ${request.url.split("/").at(-1)}`);

    return Response.json({}, { status: fileSystemStatus });
  }
  const { path } = (await request.json()) as { path: string };
  calls.push(path);

  return Response.json({ status: "success", value: convexValue(path) });
}

function convexValue(path: string): unknown {
  switch (path) {
    case "cli/auth:resolveAccountLogin":
      return {
        account: { _id: ACCOUNT.accountId },
        authId: "user_1",
        lentToAgent: lentToAgent,
        observed: false,
      };
    case "workspace/mountTokens:session":
      return "mt-1";
    case "workspace/mountTokens:revoke":
      return { tokenId: "tok_1", status: "revoked" };
    default:
      return [];
  }
}

function send(
  method: string,
  path: string,
  bearer: string = "bcli_login",
  input: Record<string, unknown> = {},
): Promise<Response> {
  return handleMountTokensRequest(
    new Request(`https://core.test/v1/workspaces/ws_1/mount-tokens${path}`, {
      method: method,
      headers: { Authorization: `Bearer ${bearer}` },
    }),
    method === "POST" ? JSON.stringify(input) : "",
  );
}
