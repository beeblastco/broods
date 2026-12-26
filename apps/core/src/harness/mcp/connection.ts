// Server-run OAuth for a remote MCP server: the caller makes one request and a person opens a link.
// Discovery, client registration, PKCE and the code exchange all happen here.

import { createHmac, hkdfSync, randomBytes } from "node:crypto";
import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  registerClient,
  startAuthorization,
} from "@modelcontextprotocol/client";
import {
  resolveBearerAuth,
  timingSafeStringEqual,
  type AuthContext,
} from "../../shared/auth.ts";
import type { McpRecord } from "../../shared/domain/mcp.ts";
import { getHarnessPublicUrl, requireSecretsEnv } from "../../shared/env.ts";
import { toErrorMessage } from "../../shared/errors.ts";
import {
  errorResponse,
  jsonResponse,
  methodNotAllowed,
  publicHostFetch,
  type CoreRequest,
} from "../../shared/http.ts";
import { NODE_CRYPTO } from "../../shared/node-aead.ts";
import { getStorage, type StoredMcpConnection } from "../../shared/storage.ts";
import {
  forgetTokens,
  tokenFetch,
  type Fetch,
  type TokenSource,
} from "../connections.ts";
import { tokenGrant } from "./oauth.ts";
import { signInCheckPage, signInStatusPage } from "./sign-in-page.ts";

const CALLBACK_SEGMENT = "callback";
const CONFIRM_INFO = "broods-mcp-oauth-confirm";
const HKDF_INFO = "broods-mcp-oauth-state";
const IV_BYTES = 12;
const KEY_BYTES = 32;
const NO_AAD = new Uint8Array();
const OAUTH_ERROR = /^[a-z_]{1,64}$/;
const PATH_PREFIX = "/v1/mcp-connections/";
const ADMIN_ONLY_CONNECTIONS =
  "Only an owner or admin can start or remove an MCP server sign-in.";
const SERVER_CHANGED = "This server changed during sign-in. Start again.";
const STATE_TTL_MS = 10 * 60_000;

// Per server, in memory like the listings it separates: a new sign-in may be another account.
const signIns = new Map<string, number>();

class SignInUnsupportedError extends Error {}

// Sealed into the OAuth `state`, so a sign-in in progress needs no row.
interface PendingSignIn {
  accountId: string;
  serverId: string;
  url: string;
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  /** Where the person signs in, the host the check page names. */
  provider: string;
  resource: string;
  redirectUri: string;
  verifier: string;
  expiresAt: number;
}

export function routesToMcpConnection(path: string): boolean {
  return path.startsWith(PATH_PREFIX);
}

export async function handleMcpConnectionRequest(
  event: CoreRequest,
): Promise<Response> {
  let segment: string;
  try {
    segment = decodeURIComponent(event.path.slice(PATH_PREFIX.length));
  } catch {
    return errorResponse(404, "MCP server not found");
  }
  if (segment === CALLBACK_SEGMENT) return await finishSignIn(event);
  const auth = await resolveBearerAuth(event.headers);
  const record = auth ? await authorizedRecord(auth, segment) : null;
  if (!auth) return errorResponse(401, "Send Authorization: Bearer <key>.");
  if (!record) return errorResponse(404, "MCP server not found");
  if (event.method !== "GET" && !managesConnections(auth)) {
    return errorResponse(403, ADMIN_ONLY_CONNECTIONS);
  }
  if (event.method === "POST") return await startSignIn(record);
  if (event.method === "GET") {
    return jsonResponse(200, { connected: record.connected === true });
  }
  if (event.method === "DELETE") {
    const deleted = await getStorage().mcp.disconnect(
      record.accountId,
      record.serverId,
    );
    forgetTokens(tokenKey(record.accountId, record.serverId));

    return jsonResponse(200, { deleted: deleted });
  }

  return methodNotAllowed(["GET", "POST", "DELETE"]);
}

/** Sends a connected row's token, refreshing it ahead of expiry and once on a 401. */
export function mcpConnectionFetch(record: McpRecord): Fetch {
  return tokenFetch(connectionSource(record), publicHostFetch);
}

async function authorizedRecord(
  auth: AuthContext,
  serverId: string,
): Promise<McpRecord | null> {
  if (auth.kind !== "account" && auth.kind !== "deployment") return null;
  if (auth.kind === "deployment" && !auth.stageTicket) return null;
  const record = await getStorage().mcp.getById(
    auth.account.accountId,
    serverId,
  );
  if (record?.transport !== "http" || !record.url) return null;
  if (
    auth.kind === "deployment" &&
    auth.stageTicket?.stageId !== record.stageId
  ) {
    return null;
  }

  return record;
}

function managesConnections(auth: AuthContext): boolean {
  return auth.kind !== "deployment" || auth.stageTicket?.admin === true;
}

function connectionSource(record: McpRecord): TokenSource<StoredMcpConnection> {
  const reconnect = `POST ${PATH_PREFIX}${record.serverId} with the account key to sign in again.`;
  const store = getStorage().mcp;

  return {
    key: tokenKey(record.accountId, record.serverId),
    missing: `MCP server ${record.name} has no connection. ${reconnect}`,
    load: () => store.loadConnection(record.accountId, record.serverId),
    refresh: async (stored) => {
      if (!stored.refreshToken) throw new Error("no refresh token was issued");

      return await tokenGrant(
        stored.tokenUrl,
        {
          client_id: stored.clientId,
          refresh_token: stored.refreshToken,
          resource: stored.resource,
          ...(stored.clientSecret
            ? { client_secret: stored.clientSecret }
            : {}),
        },
        publicHostFetch,
      );
    },
    refreshFailed: (message) =>
      `MCP server ${record.name} could not refresh: ${message}. ${reconnect}`,
    save: (stored, rotated) =>
      store.saveRefreshedConnection(
        record.accountId,
        record.serverId,
        stored,
        rotated,
      ),
  };
}

async function finishSignIn(event: CoreRequest): Promise<Response> {
  const state = event.query.get("state") ?? "";
  const pending = await openState(state);
  if (!pending || pending.expiresAt < Date.now()) {
    return signInStatusPage(
      400,
      "This sign-in link expired",
      "Start the connection again.",
    );
  }
  const record = await getStorage().mcp.getById(
    pending.accountId,
    pending.serverId,
  );
  if (record?.url !== pending.url) {
    return signInStatusPage(409, "Sign-in failed", SERVER_CHANGED);
  }
  const answer = event.query.get("answer");
  if (answer === "done") return donePage(record);
  const code = event.query.get("code");
  if (!code) {
    const error = event.query.get("error") ?? "";

    return signInStatusPage(
      400,
      "Sign-in failed",
      OAUTH_ERROR.test(error)
        ? `The provider answered ${error}.`
        : "The provider sent no code.",
    );
  }
  if (answer === "cancel") {
    return signInStatusPage(
      200,
      "Connection cancelled",
      "Nothing changed. You can close this tab.",
    );
  }
  const secrets = requireSecretsEnv("MEDIA_TICKET_SECRET");
  const confirm = event.query.get("confirm") ?? "";
  const confirmed = secrets.some((secret) =>
    timingSafeStringEqual(confirm, confirmTag(secret, state, code)),
  );
  if (answer !== "connect" || !confirmed) {
    const account = await getStorage().accounts.getById(pending.accountId);

    return signInCheckPage({
      account: account?.username,
      code: code,
      confirm: confirmTag(secrets[0]!, state, code),
      provider: pending.provider,
      server: record.name,
      state: state,
    });
  }
  try {
    const tokens = await tokenGrant(
      pending.tokenUrl,
      {
        grant_type: "authorization_code",
        code: code,
        code_verifier: pending.verifier,
        client_id: pending.clientId,
        redirect_uri: pending.redirectUri,
        resource: pending.resource,
        ...(pending.clientSecret
          ? { client_secret: pending.clientSecret }
          : {}),
      },
      publicHostFetch,
    );
    const stored = await getStorage().mcp.setConnection({
      accountId: pending.accountId,
      serverId: pending.serverId,
      url: pending.url,
      clientId: pending.clientId,
      tokenUrl: pending.tokenUrl,
      resource: pending.resource,
      expiresAt: tokens.expiresAt,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken ?? "",
      ...(pending.clientSecret ? { clientSecret: pending.clientSecret } : {}),
    });
    if (!stored) return signInStatusPage(409, "Sign-in failed", SERVER_CHANGED);
    const key = tokenKey(pending.accountId, pending.serverId);
    forgetTokens(key);
    signIns.set(key, (signIns.get(key) ?? 0) + 1);
  } catch (error) {
    return signInStatusPage(502, "Sign-in failed", toErrorMessage(error));
  }

  // Off the code's URL, so a reload cannot spend the single-use code twice.
  return new Response(null, {
    status: 303,
    headers: {
      location: `${PATH_PREFIX}${CALLBACK_SEGMENT}?${new URLSearchParams({ state: state, answer: "done" }).toString()}`,
    },
  });
}

function donePage(record: McpRecord): Response {
  return record.connected
    ? signInStatusPage(
        200,
        "Connected",
        `${record.name} is connected. You can close this tab.`,
      )
    : signInStatusPage(
        409,
        "Not connected",
        `${record.name} is not connected. Start the connection again.`,
      );
}

// Bound to the provider's code, which only the person's browser sees, so a link someone else
// edited cannot carry a Connect that skips the check page.
function confirmTag(secret: string, state: string, code: string): string {
  return createHmac("sha256", derivedKey(secret, CONFIRM_INFO))
    .update(`${state}\n${code}`)
    .digest("base64url");
}

// The first secret seals and every one opens, so rotating it keeps sign-ins in flight.
async function openState(state: string): Promise<PendingSignIn | null> {
  const sealed = Buffer.from(state, "base64url");
  for (const secret of requireSecretsEnv("MEDIA_TICKET_SECRET")) {
    const opened = await openWith(derivedKey(secret, HKDF_INFO), sealed);
    if (opened) return opened;
  }

  return null;
}

async function openWith(
  key: Buffer,
  sealed: Buffer,
): Promise<PendingSignIn | null> {
  try {
    const plain = await NODE_CRYPTO.open(
      key,
      sealed.subarray(0, IV_BYTES),
      NO_AAD,
      sealed.subarray(IV_BYTES),
    );

    return JSON.parse(Buffer.from(plain).toString()) as PendingSignIn;
  } catch {
    return null;
  }
}

async function sealState(pending: PendingSignIn): Promise<string> {
  const iv = randomBytes(IV_BYTES);
  const key = derivedKey(
    requireSecretsEnv("MEDIA_TICKET_SECRET")[0]!,
    HKDF_INFO,
  );
  const body = await NODE_CRYPTO.seal(
    key,
    iv,
    NO_AAD,
    Buffer.from(JSON.stringify(pending)),
  );

  return Buffer.concat([iv, body]).toString("base64url");
}

async function startSignIn(record: McpRecord): Promise<Response> {
  if (!getHarnessPublicUrl()) {
    return errorResponse(503, "PUBLIC_BASE_URL is not configured");
  }
  try {
    return jsonResponse(200, {
      status: "pending",
      authorizeUrl: await mcpSignInLink(record),
      next: "Give authorizeUrl to a person to open. GET this same URL until connected is true.",
    });
  } catch (error) {
    return errorResponse(
      error instanceof SignInUnsupportedError ? 422 : 502,
      error instanceof SignInUnsupportedError
        ? error.message
        : `Could not start sign-in for ${record.name}: ${toErrorMessage(error)}`,
    );
  }
}

/** Which sign-in a connected row answers as, for cache keys; null when it is not signed in. */
export function mcpSignInGeneration(record: McpRecord): number | null {
  if (!record.connected) return null;

  return signIns.get(tokenKey(record.accountId, record.serverId)) ?? 0;
}

/** The link a person opens to sign in to a remote server; the callback stores the tokens. */
export async function mcpSignInLink(record: McpRecord): Promise<string> {
  const base = getHarnessPublicUrl();
  if (!base) throw new Error("PUBLIC_BASE_URL is not configured");
  const url = record.url!;
  const redirectUri = `${base}${PATH_PREFIX}${CALLBACK_SEGMENT}`;
  {
    const protectedResource = await discoverOAuthProtectedResourceMetadata(
      url,
      undefined,
      publicHostFetch,
    ).catch((): undefined => undefined);
    const issuer =
      protectedResource?.authorization_servers?.[0] ?? new URL("/", url).href;
    const metadata = await discoverAuthorizationServerMetadata(issuer, {
      fetchFn: publicHostFetch,
    });
    if (!metadata?.registration_endpoint) {
      throw new SignInUnsupportedError(
        `${record.name} offers no OAuth sign-in Broods can register with. Give it an Authorization header instead.`,
      );
    }
    if (new URL(metadata.token_endpoint).protocol !== "https:") {
      throw new SignInUnsupportedError(
        `${record.name} has a non-https token endpoint`,
      );
    }
    const client = await registerClient(issuer, {
      metadata: metadata,
      fetchFn: publicHostFetch,
      clientMetadata: {
        client_name: "Broods",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
    });
    const resource = new URL(protectedResource?.resource ?? url);
    const scope = protectedResource?.scopes_supported?.join(" ");
    const { authorizationUrl, codeVerifier } = await startAuthorization(
      issuer,
      {
        metadata: metadata,
        clientInformation: client,
        redirectUrl: redirectUri,
        resource: resource,
        ...(scope ? { scope: scope } : {}),
      },
    );
    authorizationUrl.searchParams.set(
      "state",
      await sealState({
        accountId: record.accountId,
        serverId: record.serverId,
        url: url,
        tokenUrl: String(metadata.token_endpoint),
        clientId: client.client_id,
        ...(client.client_secret ? { clientSecret: client.client_secret } : {}),
        provider: new URL(String(metadata.authorization_endpoint)).host,
        resource: resource.href,
        redirectUri: redirectUri,
        verifier: codeVerifier,
        expiresAt: Date.now() + STATE_TTL_MS,
      }),
    );

    return authorizationUrl.href;
  }
}

// Derived per purpose, so a sealed sign-in, a confirm tag and a media ticket never open each other.
function derivedKey(secret: string, info: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, "", info, KEY_BYTES));
}

function tokenKey(accountId: string, serverId: string): string {
  return `mcp:${accountId}:${serverId}`;
}
