import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import type { CryptoKey } from "jose";
import type { AuthContext } from "../src/shared/auth.ts";
import type { AccountRecord } from "../src/shared/domain/accounts.ts";
import type { AgentRecord } from "../src/shared/domain/agents.ts";
import type { CoreRequest } from "../src/shared/http.ts";
import { setStorageForTests, type Storage } from "../src/shared/storage.ts";
import { handleProtectedResourceRequest } from "../src/harness/mcp/authkit.ts";
import { handleMcpRequest } from "../src/harness/mcp-tasks.ts";
import type { RolePrincipal } from "@broods/convex/model/apiAuthorization";
import { MCP_ORG_CLAIM } from "@broods/convex/model/mcpSignIn";

const DOMAIN = "https://auth.test";
const BASE = "https://api.test";
const ACCOUNT: AccountRecord = {
  accountId: "acct_1",
  username: "tester",
  secretHash: "hash",
  status: "active",
  createdAt: "2026-06-01T00:00:00.000Z",
  updatedAt: "2026-06-01T00:00:00.000Z",
};
const AGENT = {
  accountId: "acct_1",
  agentId: "agent_1",
  name: "helper",
  config: { publicAccess: false },
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
} as AgentRecord;
// A custom-role member's live role: org-wide, so unpinned, as `resolveUserLogin` builds it.
const SUPPORT_ROLE: RolePrincipal = {
  accountId: "acct_1",
  roleId: "user_support_id",
  policy: {
    version: 1,
    mode: "enforce",
    rules: [{ id: "r", effect: "allow", actions: ["runs:write"] }],
  },
};
type StorageStubs = { [Store in keyof Storage]?: Partial<Storage[Store]> };

const askedOrgs: (string | undefined)[] = [];
const realFetch = globalThis.fetch;
let signingKey: CryptoKey;

beforeAll(async (): Promise<void> => {
  // Lazy, like authkit.ts: core's graph `require`s jose and must load it first.
  const { exportJWK, generateKeyPair } = await import("jose");
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  signingKey = privateKey;
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
  globalThis.fetch = (async (input: string | URL | Request) =>
    (input instanceof Request ? input.url : input.toString()) ===
    `${DOMAIN}/oauth2/jwks`
      ? Response.json({ keys: [jwk] })
      : new Response("not found", { status: 404 })) as typeof fetch;
  process.env.WORKOS_AUTHKIT_DOMAIN = "auth.test";
  process.env.PUBLIC_BASE_URL = BASE;
  setStorageForTests({
    accounts: {
      getForUser: async (authId: string, org?: string) => {
        askedOrgs.push(org);

        if (authId === "user_admin") return { account: ACCOUNT };
        if (authId === "user_support") {
          return { account: ACCOUNT, role: SUPPORT_ROLE };
        }

        return {
          refused:
            "You administer no organization. Sign in again and pick one, or add ?org=<slug> to the MCP URL.",
        };
      },
    },
    agents: { listForAccount: async (): Promise<AgentRecord[]> => [AGENT] },
  } as StorageStubs as Storage);
});

afterEach((): void => {
  process.env.WORKOS_AUTHKIT_DOMAIN = "auth.test";
});

afterAll((): void => {
  globalThis.fetch = realFetch;
  delete process.env.WORKOS_AUTHKIT_DOMAIN;
  delete process.env.PUBLIC_BASE_URL;
  setStorageForTests(null);
});

describe("AuthKit sign-in at /mcp", () => {
  it("publishes AuthKit as the authorization server for /mcp", async () => {
    expect(await handleProtectedResourceRequest().json()).toEqual({
      resource: `${BASE}/mcp`,
      authorization_servers: [DOMAIN],
      bearer_methods_supported: ["header"],
      resource_name: "Broods",
    });
    delete process.env.WORKOS_AUTHKIT_DOMAIN;
    expect(handleProtectedResourceRequest().status).toBe(404);
  });

  it("points a caller with no credential at the metadata", async () => {
    const response = await handleMcpRequest(request(""), noReplay);

    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe(
      `Bearer realm="broods", resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it("signs an admin's token in as their account, and replays with it", async () => {
    const replayed: AuthContext[] = [];
    const response = await handleMcpRequest(
      request(await token({}), "tools/call", {
        name: "ask_agent",
        arguments: { agent: "helper", prompt: "hi" },
      }),
      async (_request, auth): Promise<Response> => {
        replayed.push(auth);

        return Response.json({ runId: "run_1" }, { status: 202 });
      },
    );

    expect(response.status).toBe(200);
    expect(replayed[0]).toEqual({
      kind: "account",
      account: ACCOUNT,
      signedInUserId: "user_admin",
    });
  });

  it("signs in to the org the MCP URL names", async () => {
    const named = request(await token({}));
    named.query = new URLSearchParams("org=acme");
    await handleMcpRequest(named, noReplay);

    expect(askedOrgs.at(-1)).toBe("acme");
  });

  it("signs in to the org picked at sign-in, whatever the dashboard shows", async () => {
    await handleMcpRequest(request(await token({ org: "globex" })), noReplay);

    expect(askedOrgs.at(-1)).toBe("globex");
  });

  it("accepts a URL that names the org picked at sign-in", async () => {
    const named = request(await token({ org: "acme" }));
    named.query = new URLSearchParams("org=acme");
    await handleMcpRequest(named, noReplay);

    expect(askedOrgs.at(-1)).toBe("acme");
  });

  it("refuses a URL that names another org than the one picked at sign-in", async () => {
    const asked = askedOrgs.length;
    const named = request(await token({ org: "acme" }));
    named.query = new URLSearchParams("org=globex");
    const response = await handleMcpRequest(named, noReplay);

    expect(response.status).toBe(403);
    expect(await response.text()).toContain(
      "This client signed in to acme. Remove ?org=globex",
    );
    expect(askedOrgs.length).toBe(asked);
  });

  it("tells a client whose picked org refuses it to sign in again", async () => {
    const response = await handleMcpRequest(
      request(await token({ org: "acme", subject: "user_member" })),
      noReplay,
    );

    expect(response.status).toBe(403);
    expect(await response.text()).toContain(
      "Sign in again to pick another organization.",
    );
  });

  it("refuses a token minted for another resource", async () => {
    const response = await handleMcpRequest(
      request(await token({ audience: "https://other.test" })),
      noReplay,
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain(
      'error="invalid_token"',
    );
  });

  it("tells a member with no org named how to pick one", async () => {
    const response = await handleMcpRequest(
      request(await token({ subject: "user_member" })),
      noReplay,
    );

    expect(response.status).toBe(403);
    expect(await response.text()).toContain("add ?org=<slug>");
  });

  it("signs a custom-role member in as their role, never as the account", async () => {
    const response = await handleMcpRequest(
      request(
        await token({ org: "acme", subject: "user_support" }),
        "tools/call",
        {
          name: "ask_agent",
          arguments: { agent: "helper", prompt: "hi" },
        },
      ),
      noReplay,
    );

    // Judged as a role: core runs agents only for a stage-pinned one, so this grant runs none.
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("may run no agents here");
  });
});

async function noReplay(): Promise<Response> {
  throw new Error("nothing should replay");
}

function request(
  bearer: string,
  method = "tools/list",
  params: Record<string, unknown> = {},
): CoreRequest {
  return {
    method: "POST",
    path: "/mcp",
    search: "",
    query: new URLSearchParams(),
    headers: {
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {
            extensions: { "io.modelcontextprotocol/tasks": {} },
          },
        },
      },
    }),
    clientIp: "127.0.0.1",
  };
}

async function token(options: {
  audience?: string;
  org?: string;
  subject?: string;
}): Promise<string> {
  const { SignJWT } = await import("jose");

  return await new SignJWT(options.org ? { [MCP_ORG_CLAIM]: options.org } : {})
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(DOMAIN)
    .setAudience(options.audience ?? `${BASE}/mcp`)
    .setSubject(options.subject ?? "user_admin")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(signingKey);
}
