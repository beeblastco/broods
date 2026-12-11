import { cacheDigest } from "../../shared/cache-digest.ts";
import type { McpOauth } from "../../shared/domain/mcp.ts";
import { toErrorMessage } from "../../shared/errors.ts";
import { publicHostFetch, readCappedBody } from "../../shared/http.ts";

export const DEFAULT_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";

const DEFAULT_EXPIRES_IN_SECONDS = 3600;
const MAX_ERROR_BODY_LENGTH = 512;
const MAX_TOKEN_CACHE_ENTRIES = 256;
const MAX_TOKEN_RESPONSE_BYTES = 1024 * 1024;
const TOKEN_GRANT_TIMEOUT_MS = 15_000;
export const REFRESH_MARGIN_MS = 60_000;

const tokenCache = new Map<string, Promise<MintedToken>>();
// A rotating server spends the configured token. This lasts until a restart; a connection persists.
const rotatedRefreshTokens = new Map<string, string>();

export type ResolvedMcpOauth = Required<McpOauth>;

interface MintedToken {
  accessToken: string;
  expiresAt: number;
}

interface TokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
}

export interface RefreshedToken {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
}

export function clearMcpOauthTokens(): void {
  tokenCache.clear();
  rotatedRefreshTokens.clear();
}

// Secrets are identity (a rotated one re-mints) and ride the long-lived key only as a digest.
export function mcpOauthTokenCacheKey(oauth: ResolvedMcpOauth): string {
  return cacheDigest(
    JSON.stringify([
      oauth.tokenUrl,
      oauth.clientId,
      oauth.clientSecret,
      oauth.refreshToken,
    ]),
  );
}

export async function mcpAccessToken(
  serverName: string,
  oauth: ResolvedMcpOauth,
): Promise<string> {
  const key = mcpOauthTokenCacheKey(oauth);
  const pending = tokenCache.get(key);
  if (pending) {
    const minted = await pending.catch(() => null);
    if (minted && minted.expiresAt > Date.now()) return minted.accessToken;
    // Another waiter on the same stale entry may have replaced it already: join that mint.
    if (tokenCache.get(key) !== pending)
      return mcpAccessToken(serverName, oauth);
    tokenCache.delete(key);
  }
  const mint = mintAccessToken(serverName, oauth, key);
  mint.catch(() => {
    if (tokenCache.get(key) === mint) tokenCache.delete(key);
  });
  while (tokenCache.size >= MAX_TOKEN_CACHE_ENTRIES) {
    const oldest = tokenCache.keys().next().value;
    if (oldest === undefined) break;
    tokenCache.delete(oldest);
  }
  tokenCache.set(key, mint);

  return (await mint).accessToken;
}

export async function tokenGrant(
  tokenUrl: string,
  form: Record<string, string>,
  fetchToken: (url: string, init: RequestInit) => Promise<Response>,
): Promise<RefreshedToken> {
  const response = await fetchToken(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      ...form,
    }).toString(),
    // The token host is tenant-chosen: the deadline covers the body too.
    signal: AbortSignal.timeout(TOKEN_GRANT_TIMEOUT_MS),
  });
  const body = await readCappedBody(response, MAX_TOKEN_RESPONSE_BYTES);
  if (!body) {
    throw new Error(`status ${response.status} token response is too large`);
  }
  const text = body.toString("utf8");
  if (!response.ok) {
    throw new Error(
      `status ${response.status} ${text.slice(0, MAX_ERROR_BODY_LENGTH)}`,
    );
  }
  let parsed: TokenResponse;
  try {
    parsed = JSON.parse(text) as TokenResponse;
  } catch {
    throw new Error("token endpoint returned non-JSON");
  }
  if (typeof parsed.access_token !== "string" || parsed.access_token === "") {
    throw new Error("token response carries no access_token");
  }
  const expiresInSeconds =
    typeof parsed.expires_in === "number" && parsed.expires_in > 0
      ? parsed.expires_in
      : DEFAULT_EXPIRES_IN_SECONDS;

  return {
    accessToken: parsed.access_token,
    ...(typeof parsed.refresh_token === "string" && parsed.refresh_token
      ? { refreshToken: parsed.refresh_token }
      : {}),
    expiresAt: Date.now() + expiresInSeconds * 1000,
  };
}

async function mintAccessToken(
  serverName: string,
  oauth: ResolvedMcpOauth,
  key: string,
): Promise<MintedToken> {
  try {
    const token = await tokenGrant(
      oauth.tokenUrl,
      {
        client_id: oauth.clientId,
        client_secret: oauth.clientSecret,
        refresh_token: rotatedRefreshTokens.get(key) ?? oauth.refreshToken,
      },
      publicHostFetch,
    );
    if (token.refreshToken) {
      if (
        !rotatedRefreshTokens.has(key) &&
        rotatedRefreshTokens.size >= MAX_TOKEN_CACHE_ENTRIES
      ) {
        // Oldest only: every entry is the one valid token for its server.
        rotatedRefreshTokens.delete(rotatedRefreshTokens.keys().next().value!);
      }
      rotatedRefreshTokens.set(key, token.refreshToken);
    }

    return {
      accessToken: token.accessToken,
      expiresAt: token.expiresAt - REFRESH_MARGIN_MS,
    };
  } catch (error) {
    throw new Error(
      `MCP server ${serverName}: OAuth token refresh against ${oauth.tokenUrl} failed: ${toErrorMessage(error)}`,
    );
  }
}
