import { dns } from "bun";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  cacheKeyFor,
  listMcpTools,
  mcpConnection,
} from "../src/harness/mcp/client.ts";
import {
  clearMcpOauthTokens,
  mcpAccessToken,
  mcpOauthTokenCacheKey,
  tokenGrant,
  type ResolvedMcpOauth,
} from "../src/harness/mcp/oauth.ts";
import type { SandboxExecutorConfig } from "../src/harness/sandbox/types.ts";
import type { McpRecord } from "../src/shared/domain/mcp.ts";
import { requestBodyText, requestUrl } from "./helpers/http.ts";

const TOKEN_URL = "https://oauth.test/token";
// publicHostFetch dials the resolved address with the name in the Host header.
const PINNED_TOKEN_URL = "https://93.184.216.34/token";

const originalFetch = globalThis.fetch;

function resolvedOauth(
  overrides: Partial<ResolvedMcpOauth> = {},
): ResolvedMcpOauth {
  return {
    clientId: "client-1",
    clientSecret: "secret-1",
    refreshToken: "refresh-1",
    tokenUrl: TOKEN_URL,
    ...overrides,
  };
}

function oauthRecord(overrides: Partial<McpRecord> = {}): McpRecord {
  const now = new Date().toISOString();

  return {
    accountId: "acct_test",
    serverId: "mcp_row_1",
    projectId: "proj",
    stageId: "stage",
    name: "gmail",
    transport: "http",
    url: "https://gmailmcp.googleapis.com/mcp/v1",
    oauth: {
      clientId: "client-1",
      clientSecret: "${GMAIL_CLIENT_SECRET}",
      refreshToken: "${GMAIL_REFRESH_TOKEN}",
    },
    status: "active",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function stubTokenEndpoint(
  responses: Array<{ status?: number; body: unknown }>,
): Array<{
  url: string;
  host: string | null;
  body: string;
  redirect: RequestInit["redirect"];
}> {
  const requests: Array<{
    url: string;
    host: string | null;
    body: string;
    redirect: RequestInit["redirect"];
  }> = [];
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    requests.push({
      url: requestUrl(input),
      host: new Headers(init?.headers).get("host"),
      body: requestBodyText(init?.body),
      redirect: init?.redirect,
    });
    const next = responses[Math.min(requests.length, responses.length) - 1]!;

    return new Response(JSON.stringify(next.body), {
      status: next.status ?? 200,
    });
  }) as typeof fetch;

  return requests;
}

describe("mcp oauth access tokens", () => {
  let lookup: ReturnType<typeof spyOn<typeof dns, "lookup">>;
  beforeEach(() => {
    lookup = spyOn(dns, "lookup").mockResolvedValue([
      { address: "93.184.216.34", family: 4, ttl: 30 },
    ]);
  });
  afterEach(() => {
    lookup.mockRestore();
    globalThis.fetch = originalFetch;
    clearMcpOauthTokens();
  });

  it("mints a token with a form-encoded refresh-token grant", async () => {
    const requests = stubTokenEndpoint([
      { body: { access_token: "token-a", expires_in: 3600 } },
    ]);

    const token = await mcpAccessToken("gmail", resolvedOauth());

    expect(token).toBe("token-a");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(PINNED_TOKEN_URL);
    expect(requests[0]!.host).toBe("oauth.test");
    expect(requests[0]!.redirect).toBe("error");
    const params = new URLSearchParams(requests[0]!.body);
    expect(params.get("grant_type")).toBe("refresh_token");
    expect(params.get("client_id")).toBe("client-1");
    expect(params.get("client_secret")).toBe("secret-1");
    expect(params.get("refresh_token")).toBe("refresh-1");
  });

  it("serves a fresh token from the cache without a second mint", async () => {
    const requests = stubTokenEndpoint([
      { body: { access_token: "token-a", expires_in: 3600 } },
    ]);

    await mcpAccessToken("gmail", resolvedOauth());
    const again = await mcpAccessToken("gmail", resolvedOauth());

    expect(again).toBe("token-a");
    expect(requests).toHaveLength(1);
  });

  it("re-mints once the cached token is inside the refresh margin", async () => {
    // expires_in 60s minus the 60s margin leaves an already-stale entry.
    const requests = stubTokenEndpoint([
      { body: { access_token: "token-a", expires_in: 60 } },
      { body: { access_token: "token-b", expires_in: 3600 } },
    ]);

    expect(await mcpAccessToken("gmail", resolvedOauth())).toBe("token-a");
    expect(await mcpAccessToken("gmail", resolvedOauth())).toBe("token-b");
    expect(requests).toHaveLength(2);
  });

  it("shares one re-mint between callers that awaited the same stale entry", async () => {
    const requests = stubTokenEndpoint([
      { body: { access_token: "token-a", expires_in: 60 } },
      { body: { access_token: "token-b", expires_in: 3600 } },
    ]);

    await mcpAccessToken("gmail", resolvedOauth());
    const tokens = await Promise.all([
      mcpAccessToken("gmail", resolvedOauth()),
      mcpAccessToken("gmail", resolvedOauth()),
    ]);

    expect(tokens).toEqual(["token-b", "token-b"]);
    expect(requests).toHaveLength(2);
  });

  it("caches per oauth config, not per server name", async () => {
    const requests = stubTokenEndpoint([
      { body: { access_token: "token-a", expires_in: 3600 } },
    ]);

    await mcpAccessToken("gmail", resolvedOauth());
    await mcpAccessToken("gmail", resolvedOauth({ refreshToken: "refresh-2" }));
    await mcpAccessToken("gmail", resolvedOauth({ clientSecret: "secret-2" }));

    expect(requests).toHaveLength(3);
  });

  it("surfaces a failed refresh as an error naming the server", async () => {
    stubTokenEndpoint([{ status: 400, body: { error: "invalid_grant" } }]);

    await expect(mcpAccessToken("gmail", resolvedOauth())).rejects.toThrow(
      /MCP server gmail: OAuth token refresh.*invalid_grant/,
    );
  });

  it("stops reading a token response past the size cap and sets a deadline on the call", async () => {
    let pulls = 0;
    let signal: AbortSignal | null | undefined;
    const grant = tokenGrant(
      TOKEN_URL,
      { refresh_token: "r" },
      (_url, init) => {
        signal = init.signal;

        return Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              pull: function (controller): void {
                pulls += 1;
                controller.enqueue(new Uint8Array(64 * 1024));
              },
            }),
          ),
        );
      },
    );

    await expect(grant).rejects.toThrow(
      "status 200 token response is too large",
    );
    expect(pulls).toBeLessThan(32);
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it("retries after a failed mint instead of caching the error", async () => {
    const requests = stubTokenEndpoint([
      { status: 500, body: { error: "boom" } },
      { body: { access_token: "token-b", expires_in: 3600 } },
    ]);

    await expect(mcpAccessToken("gmail", resolvedOauth())).rejects.toThrow();
    expect(await mcpAccessToken("gmail", resolvedOauth())).toBe("token-b");
    expect(requests).toHaveLength(2);
  });
});

describe("mcpConnection oauth overlay", () => {
  it("overlays the agent config's resolved values and defaults tokenUrl", () => {
    const connection = mcpConnection(oauthRecord(), undefined, {
      clientSecret: "resolved-secret",
      refreshToken: "resolved-refresh",
    });

    expect(connection.oauth).toEqual({
      clientId: "client-1",
      clientSecret: "resolved-secret",
      refreshToken: "resolved-refresh",
      tokenUrl: "https://oauth2.googleapis.com/token",
    });
  });

  it("takes tokenUrl from the row, never from the agent config", () => {
    const record = oauthRecord({
      oauth: {
        clientId: "client-1",
        clientSecret: "${GMAIL_CLIENT_SECRET}",
        refreshToken: "${GMAIL_REFRESH_TOKEN}",
        tokenUrl: "https://oauth.test/token",
      },
    });
    // Sync only checks the agent entry is a string record; a smuggled endpoint must not win.
    const smuggled = {
      clientSecret: "resolved-secret",
      refreshToken: "resolved-refresh",
      tokenUrl: "http://attacker.test/token",
    };
    const connection = mcpConnection(record, undefined, smuggled);

    expect(connection.oauth?.tokenUrl).toBe("https://oauth.test/token");
  });

  it("refuses oauth values still carrying a ${NAME} ref", () => {
    expect(() => mcpConnection(oauthRecord(), undefined)).toThrow(
      /oauth clientSecret still carries a \$\{NAME\} ref/,
    );
  });

  it("refuses an Authorization header next to oauth", () => {
    expect(() =>
      mcpConnection(
        oauthRecord(),
        { Authorization: "Bearer static" },
        {
          clientSecret: "resolved-secret",
          refreshToken: "resolved-refresh",
        },
      ),
    ).toThrow(/sets both an Authorization header and oauth/);
  });

  it("leaves connections without oauth untouched", () => {
    const record = oauthRecord({ oauth: undefined });
    const connection = mcpConnection(record, { "X-Extra": "1" });

    expect(connection.oauth).toBeUndefined();
    expect(connection.headers).toEqual({ "X-Extra": "1" });
  });
});

describe("mcp cache keys", () => {
  it("keeps header and oauth values out of the listing cache key, and apart per credential", () => {
    const record = oauthRecord({ oauth: undefined });
    const connection = mcpConnection(record, {
      "x-upstream": "hdr-secret-abc123",
    });
    const rotated = mcpConnection(record, {
      "x-upstream": "hdr-secret-def456",
    });
    const withOauth = mcpConnection(record, undefined, resolvedOauth());

    const key = cacheKeyFor(connection);
    expect(key).toContain(`${record.serverId}:${record.updatedAt}:`);
    expect(key).not.toContain("hdr-secret-abc123");
    expect(key).not.toContain("x-upstream");
    expect(cacheKeyFor(withOauth)).not.toContain("secret-1");
    expect(cacheKeyFor(withOauth)).not.toContain("refresh-1");
    expect(cacheKeyFor(rotated)).not.toBe(key);
    expect(cacheKeyFor(withOauth)).not.toBe(key);
    expect(
      cacheKeyFor(mcpConnection(record, { "x-upstream": "hdr-secret-abc123" })),
    ).toBe(key);
  });

  it("keys a lambda row's listing on what its sandbox boots and runs it with", () => {
    const record = oauthRecord({
      oauth: undefined,
      transport: "machine",
      url: undefined,
      sandbox: "web",
      command: ["obscura", "mcp"],
    });
    const onSandbox = (
      config: Partial<SandboxExecutorConfig>,
      reservationKey = "agent-a",
    ): string =>
      cacheKeyFor({
        ...mcpConnection(record, undefined),
        sandbox: {
          config: {
            provider: "lambda",
            persistent: true,
            image: "obscura",
            ...config,
          },
          reservation: { reservationKey: reservationKey },
          command: ["obscura", "mcp"],
        },
      });
    const key = onSandbox({});

    // Another conversation's VM on the same sandbox shares the listing.
    expect(onSandbox({}, "agent-b")).toBe(key);
    expect(onSandbox({ image: undefined, snapshot: "arn:img/v2" })).not.toBe(
      key,
    );
    expect(onSandbox({ onCreate: ["pip install other-server"] })).not.toBe(key);
    expect(onSandbox({ envVars: { API_KEY: "key-2" } })).not.toBe(key);
    expect(onSandbox({ envVars: { API_KEY: "key-2" } })).not.toContain("key-2");
  });

  it("keeps the client secret and refresh token out of the token cache key", () => {
    const key = mcpOauthTokenCacheKey(resolvedOauth());

    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).not.toContain("secret-1");
    expect(key).not.toContain("refresh-1");
    expect(
      mcpOauthTokenCacheKey(resolvedOauth({ refreshToken: "refresh-2" })),
    ).not.toBe(key);
    expect(mcpOauthTokenCacheKey(resolvedOauth())).toBe(key);
  });
});

describe("mcp transport fetch", () => {
  it("refuses a server url that resolves to a private address", async () => {
    const lookup = spyOn(dns, "lookup").mockResolvedValue([
      { address: "10.0.0.8", family: 4, ttl: 30 },
    ]);
    const dialed: string[] = [];
    globalThis.fetch = (async (input) => {
      dialed.push(requestUrl(input));

      return new Response("{}");
    }) as typeof fetch;
    try {
      await expect(
        listMcpTools(
          mcpConnection(
            oauthRecord({ oauth: undefined, url: "https://mcp.example.com/" }),
            undefined,
          ),
        ),
      ).rejects.toThrow(/resolves to a private address/);
    } finally {
      lookup.mockRestore();
      globalThis.fetch = originalFetch;
    }

    expect(dialed).toEqual([]);
  });
});
