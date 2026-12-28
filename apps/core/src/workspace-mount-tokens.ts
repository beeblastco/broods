// Tokens that mount a workspace from outside Broods with `file-system mount`. Off until the
// operator sets FILE_SYSTEM_PUBLIC_MOUNT_ADDRESS, the address such a mount dials.

import { clientErrorResponse } from "@broods/convex/model/clientError";
import { nonEmptyString, parseInput } from "@broods/convex/model/inputSchema";
import { fileSystemDisk } from "@broods/convex/model/fileSystem";
import { z } from "zod/mini";
import {
  mintFileSystemToken,
  tokenIssueTime,
  workspaceDisk,
} from "./harness/sandbox/file-system-mount.ts";
import type { AuthContext } from "./shared/auth.ts";
import { adminMutation, adminQuery, internal } from "./shared/convex/client.ts";
import { optionalEnv } from "./shared/env.ts";
import {
  errorResponse,
  jsonResponse,
  methodNotAllowed,
  parseJsonBody,
} from "./shared/http.ts";
import { getStorage } from "./shared/storage.ts";
import { workspaceNamespace } from "./shared/workspaces.ts";
import { auditActorOf, callerAuth, roleRefusal } from "./workspace-files.ts";

const ROUTE = /^\/v1\/workspaces\/([^/]+)\/mount-tokens(?:\/([^/]+))?$/;
const MAX_TTL_SECONDS = 24 * 60 * 60;
const TLS_SCHEME = "tls://";
const CREATE_INPUT = z.object(
  {
    name: z.optional(nonEmptyString),
    readOnly: z.optional(z.boolean()),
    ttlSeconds: z.optional(z.number()),
  },
  { error: "Request body must be an object" },
);

type TokenAuth = Extract<AuthContext, { kind: "account" | "role" }>;

export function routesToMountTokens(pathname: string): boolean {
  return ROUTE.test(pathname);
}

/** Mints (POST), lists (GET) and revokes (DELETE `/{tokenId}`) a workspace's mount tokens. */
export async function handleMountTokensRequest(
  request: Request,
  body: string,
): Promise<Response> {
  const [, rawWorkspaceId, rawTokenId] =
    ROUTE.exec(new URL(request.url).pathname) ?? [];
  if (!rawWorkspaceId) return errorResponse(404, "Not found");
  const methods = rawTokenId ? ["DELETE"] : ["GET", "POST"];
  if (!methods.includes(request.method)) return methodNotAllowed(methods);
  try {
    const auth = await callerAuth(request, request.method !== "GET");
    if (auth instanceof Response) return auth;
    const workspaceId = decodeURIComponent(rawWorkspaceId);
    // Any token reads the files; `mint` asks for write once it knows the token writes.
    const denial = await roleRefusal(
      auth,
      rawTokenId ? "DELETE" : "GET",
      workspaceId,
    );
    if (denial) return denial;
    const workspace = await getStorage().workspaceConfigs.getById(
      auth.account.accountId,
      workspaceId,
    );
    if (!workspace) return errorResponse(404, "Workspace not found");
    const keys = {
      accountId: auth.account.accountId,
      workspaceId: workspace.workspaceId,
      now: Date.now(),
    };
    if (request.method === "GET")
      return jsonResponse(200, {
        tokens: await adminQuery(internal.workspace.mountTokens.list, keys),
      });
    if (rawTokenId) {
      return await revoke(auth, decodeURIComponent(rawTokenId), keys);
    }

    return await mint(auth, workspace.config.storage, keys, body);
  } catch (err) {
    return clientErrorResponse(err) ?? errorResponse(502, "Mount token failed");
  }
}

async function mint(
  auth: TokenAuth,
  storage: Parameters<typeof workspaceDisk>[0],
  keys: { accountId: string; workspaceId: string; now: number },
  body: string,
): Promise<Response> {
  const address = optionalEnv("FILE_SYSTEM_PUBLIC_MOUNT_ADDRESS");
  const secret = optionalEnv("FILE_SYSTEM_TOKEN_SECRET");
  if (!address || !secret)
    return errorResponse(
      409,
      "This deployment does not let workspaces mount from outside it: its operator sets FILE_SYSTEM_PUBLIC_MOUNT_ADDRESS",
    );
  const input = parseInput(CREATE_INPUT, parseJsonBody({ body: body }), "");
  const readOnly = input.readOnly === true;
  const denial = readOnly
    ? null
    : await roleRefusal(auth, "POST", keys.workspaceId);
  if (denial) return denial;
  const ttlSeconds = Math.min(
    Math.max(1, Math.floor(input.ttlSeconds ?? MAX_TTL_SECONDS)),
    MAX_TTL_SECONDS,
  );
  const disk = await workspaceDisk(
    storage,
    workspaceNamespace(keys.accountId, keys.workspaceId),
    { accountId: keys.accountId },
  );
  const sub = `mt-${crypto.randomUUID()}`;
  const issuedAt = await tokenIssueTime(storage, disk);
  const expiresAt = Math.floor(issuedAt / 1000) + ttlSeconds;
  const token = mintFileSystemToken(secret, {
    aud: "mount",
    disk: disk.id,
    iat_ms: issuedAt,
    exp: expiresAt,
    write: !readOnly,
    sub: sub,
  });
  const row = await adminMutation(internal.workspace.mountTokens.create, {
    ...keys,
    now: issuedAt,
    name: input.name ?? sub,
    sub: sub,
    readOnly: readOnly,
    expiresAt: expiresAt * 1000,
    actor: auditActorOf(auth),
  });
  const tls = address.startsWith(TLS_SCHEME);

  return jsonResponse(201, {
    ...row,
    token: token,
    server: tls ? address.slice(TLS_SCHEME.length) : address,
    tls: tls,
  });
}

// The file server first: a token that still opens the disk must not be listed as revoked.
async function revoke(
  auth: TokenAuth,
  tokenId: string,
  keys: { accountId: string; workspaceId: string; now: number },
): Promise<Response> {
  const sub = await adminQuery(internal.workspace.mountTokens.session, {
    accountId: keys.accountId,
    workspaceId: keys.workspaceId,
    tokenId: tokenId,
  });
  if (sub === null) return errorResponse(404, "Mount token not found");
  try {
    await (
      await fileSystemDisk(workspaceNamespace(keys.accountId, keys.workspaceId))
    ).revokeSub(sub);
  } catch {
    return errorResponse(
      502,
      "The mount token still works: the file server did not confirm the revoke. Try again",
    );
  }
  const revoked = await adminMutation(internal.workspace.mountTokens.revoke, {
    ...keys,
    tokenId: tokenId,
    actor: auditActorOf(auth),
  });

  return revoked
    ? jsonResponse(200, revoked)
    : errorResponse(404, "Mount token not found");
}
