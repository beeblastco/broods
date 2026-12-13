// Tokens that mount a workspace from outside Broods with `byeol mount`. Off until the operator
// sets BYEOL_PUBLIC_MOUNT_ADDRESS, the address such a mount dials.

import { clientErrorResponse } from "@broods/convex/model/clientError";
import { nonEmptyString, parseInput } from "@broods/convex/model/inputSchema";
import { byeolDisk } from "@broods/convex/model/byeol";
import { z } from "zod/mini";
import {
  byeolDiskToken,
  workspaceDisk,
} from "./harness/sandbox/byeol-mount.ts";
import type { AuthContext } from "./shared/auth.ts";
import { adminMutation, adminQuery, internal } from "./shared/convex/client.ts";
import { optionalEnv } from "./shared/env.ts";
import {
  errorResponse,
  jsonResponse,
  methodNotAllowed,
} from "./shared/http.ts";
import { getStorage } from "./shared/storage.ts";
import { workspaceNamespace } from "./shared/workspaces.ts";
import { callerAuth, roleRefusal } from "./workspace-files.ts";

const ROUTE = /^\/v1\/workspaces\/([^/]+)\/mount-tokens(?:\/([^/]+))?$/;
const MAX_TTL_SECONDS = 24 * 60 * 60;
const TLS_SCHEME = "tls://";
const CREATE_INPUT = z.object(
  {
    name: z.optional(nonEmptyString),
    readOnly: z.optional(z.boolean()),
    ttlSeconds: z.optional(z.number()),
    once: z.optional(z.boolean()),
    allowedIps: z.optional(z.array(nonEmptyString).check(z.maxLength(100))),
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
): Promise<Response> {
  const [, rawWorkspaceId, rawTokenId] =
    ROUTE.exec(new URL(request.url).pathname) ?? [];
  if (!rawWorkspaceId) return errorResponse(404, "Not found");
  const methods = rawTokenId ? ["DELETE"] : ["GET", "POST"];
  if (!methods.includes(request.method)) return methodNotAllowed(methods);
  try {
    const auth = await callerAuth(request);
    if (auth instanceof Response) return auth;
    const workspaceId = decodeURIComponent(rawWorkspaceId);
    // Minting even a read-only token is a credential change: it needs write.
    const denial = await roleRefusal(
      auth,
      request.method === "GET" ? "GET" : "POST",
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
      const revoked = await adminMutation(
        internal.workspace.mountTokens.revoke,
        {
          ...keys,
          tokenId: decodeURIComponent(rawTokenId),
          actor: actorOf(auth),
        },
      );
      if (!revoked) return errorResponse(404, "Mount token not found");
      // Idempotent: a revoke that failed here is finished by calling it again.
      await (
        await byeolDisk(workspaceNamespace(keys.accountId, keys.workspaceId))
      ).revokeSub(revoked.sub);

      return jsonResponse(200, revoked.token);
    }

    return await mint(auth, workspace.config.storage, keys, request);
  } catch (err) {
    return clientErrorResponse(err) ?? errorResponse(502, "Mount token failed");
  }
}

async function mint(
  auth: TokenAuth,
  storage: Parameters<typeof workspaceDisk>[0],
  keys: { accountId: string; workspaceId: string; now: number },
  request: Request,
): Promise<Response> {
  const address = optionalEnv("BYEOL_PUBLIC_MOUNT_ADDRESS");
  if (!address || !optionalEnv("BYEOL_TOKEN_SECRET"))
    return errorResponse(
      409,
      "This deployment does not let workspaces mount from outside it: its operator sets BYEOL_PUBLIC_MOUNT_ADDRESS",
    );
  const input = parseInput(
    CREATE_INPUT,
    await request.json().catch((): null => null),
    "",
  );
  const ttlSeconds = Math.min(
    Math.max(1, Math.floor(input.ttlSeconds ?? MAX_TTL_SECONDS)),
    MAX_TTL_SECONDS,
  );
  const namespace = workspaceNamespace(keys.accountId, keys.workspaceId);
  const sub = `mt-${crypto.randomUUID()}`;
  const issuedAt = Math.floor(keys.now / 1000);
  const readOnly = input.readOnly === true;
  const { token } = await byeolDiskToken(
    storage,
    namespace,
    ttlSeconds,
    { aud: "mount", sub: sub, ...(input.once ? { once: true } : {}) },
    { accountId: keys.accountId },
    !readOnly,
  );
  // The list is the disk's, so it holds every outside token of the workspace alike.
  const allowedIps = input.allowedIps ?? operatorAllowedIps();
  if (allowedIps)
    await (await workspaceDisk(storage, namespace)).setAllowedIps(allowedIps);
  const row = await adminMutation(internal.workspace.mountTokens.create, {
    ...keys,
    name: input.name ?? sub,
    sub: sub,
    readOnly: readOnly,
    expiresAt: (issuedAt + ttlSeconds) * 1000,
    actor: actorOf(auth),
  });
  const tls = address.startsWith(TLS_SCHEME);

  return jsonResponse(201, {
    ...row,
    ...(input.once ? { once: true } : {}),
    ...(allowedIps ? { allowedIps: allowedIps } : {}),
    token: token,
    server: tls ? address.slice(TLS_SCHEME.length) : address,
    tls: tls,
  });
}

// BYEOL_MOUNT_ALLOWED_IPS, comma-separated: where outside mounts dial from unless a mint says.
function operatorAllowedIps(): string[] | undefined {
  const listed = optionalEnv("BYEOL_MOUNT_ALLOWED_IPS")
    ?.split(",")
    .map((entry): string => entry.trim())
    .filter(Boolean);

  return listed?.length ? listed : undefined;
}

function actorOf(auth: TokenAuth): {
  kind: "apiAccountSecret" | "role";
  id?: string;
} {
  return auth.kind === "role"
    ? { kind: "role", id: auth.role.roleId }
    : { kind: "apiAccountSecret" };
}
