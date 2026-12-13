// A workspace's file bytes streamed between a caller and Byeol: raw reads with Range, writes,
// appends, and the download and upload links the config plane mints.

import {
  roleDenial,
  rolePrincipal,
} from "@broods/convex/model/apiAuthorization";
import { sha256Hex } from "@broods/convex/model/accountSecrets";
import {
  type ByeolDisk,
  byeolDisk,
  byeolServer,
  isolatedFolderCandidates,
  normalizeWorkspaceGrepInput,
} from "@broods/convex/model/byeol";
import { clientErrorResponse } from "@broods/convex/model/clientError";
import { normalizeFilePath } from "@broods/convex/model/workspaceRules";
import { BYEOL_BODY_LIMIT_BYTES, byteCap } from "./byeol-files.ts";
import { workspaceDiskLimits } from "./harness/plan-limits.ts";
import { workspaceDisk, workspaceGrep } from "./harness/sandbox/byeol-mount.ts";
import { type AuthContext, resolveBearerAuth } from "./shared/auth.ts";
import { resolveCliLoginAuth } from "./shared/cli-login.ts";
import { adminQuery, internal } from "./shared/convex/client.ts";
import type { WorkspaceConfigRecord } from "./shared/domain/workspace-config.ts";
import { errorResponse, methodNotAllowed } from "./shared/http.ts";
import { getStorage } from "./shared/storage.ts";
import { workspaceNamespace } from "./shared/workspaces.ts";

const FILE_ROUTE = /^\/v1\/workspaces\/([^/]+)\/file$/;
const GREP_ROUTE = /^\/v1\/workspaces\/([^/]+)\/grep$/;
const IMMUTABLE_ROUTE = /^\/v1\/workspaces\/([^/]+)\/immutable$/;
const LINK_ROUTE = /^\/v1\/(downloads|uploads)\/([A-Za-z0-9_-]{16,128})$/;
const FILE_METHODS = ["GET", "HEAD", "PUT", "POST"];
const PASSED_HEADERS = [
  "accept-ranges",
  "content-length",
  "content-range",
  "content-type",
];
// A link is a bearer credential; keep it out of caches, referrers and indexes.
const LINK_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
};
// An inline file renders on our origin: no script, no form, no same-origin access.
const INLINE_CSP =
  "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'";
const OWNER_FIELDS = ["mode", "uid", "gid"] as const;

interface FileTarget {
  disk: ByeolDisk;
  path: string;
}

export function routesToWorkspaceFiles(pathname: string): boolean {
  return (
    FILE_ROUTE.test(pathname) ||
    GREP_ROUTE.test(pathname) ||
    IMMUTABLE_ROUTE.test(pathname) ||
    LINK_ROUTE.test(pathname)
  );
}

/** Streams one file call; neither side's body is buffered here. */
export async function handleWorkspaceFilesRequest(
  request: Request,
): Promise<Response> {
  const url = new URL(request.url);
  try {
    const link = LINK_ROUTE.exec(url.pathname);
    if (link?.[1] && link[2])
      return await linkRequest(
        request,
        link[1] === "uploads" ? "upload" : "download",
        link[2],
      );
    const [, frozen] = IMMUTABLE_ROUTE.exec(url.pathname) ?? [];
    if (frozen)
      return await immutableRequest(request, decodeURIComponent(frozen));
    const [, grepped] = GREP_ROUTE.exec(url.pathname) ?? [];
    if (grepped) return await grepRequest(request, decodeURIComponent(grepped));
    const [, workspaceId] = FILE_ROUTE.exec(url.pathname) ?? [];
    if (!workspaceId) return errorResponse(404, "Not found");

    return await fileRequest(request, url, decodeURIComponent(workspaceId));
  } catch (err) {
    return clientErrorResponse(err) ?? errorResponse(502, "File call failed");
  }
}

async function fileRequest(
  request: Request,
  url: URL,
  workspaceId: string,
): Promise<Response> {
  if (!FILE_METHODS.includes(request.method))
    return methodNotAllowed(FILE_METHODS);
  const auth = await callerAuth(request);
  if (auth instanceof Response) return auth;
  const workspace = await getStorage().workspaceConfigs.getById(
    auth.account.accountId,
    workspaceId,
  );
  const denial = await roleRefusal(auth, request.method, workspaceId);
  if (denial) return denial;
  if (!workspace) return errorResponse(404, "Workspace not found");
  const target = await fileTarget(
    workspace,
    url.searchParams.get("path"),
    request.method === "PUT" || request.method === "POST",
  );
  const query = new URLSearchParams();
  for (const field of OWNER_FIELDS) {
    const value = url.searchParams.get(field);
    if (value === null) continue;
    if (!/^\d{1,10}$/.test(value))
      return errorResponse(400, `${field} must be a decimal integer`);
    query.set(field, value);
  }
  if (request.method === "POST") {
    query.set("append", "1");
    query.set("create", "1");
  }
  const ifMatch = request.headers.get("if-match")?.replace(/^"|"$/g, "");
  if (ifMatch) query.set("if_version", ifMatch);

  return await byeolFile(request, target, query);
}

// A read for roles: grep changes nothing, so `workspaces:read` is enough.
async function grepRequest(
  request: Request,
  workspaceId: string,
): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowed(["POST"]);
  const auth = await callerAuth(request);
  if (auth instanceof Response) return auth;
  const workspace = await getStorage().workspaceConfigs.getById(
    auth.account.accountId,
    workspaceId,
  );
  const denial = await roleRefusal(auth, "GET", workspaceId);
  if (denial) return denial;
  if (!workspace) return errorResponse(404, "Workspace not found");
  const input = normalizeWorkspaceGrepInput(
    await request.json().catch((): null => null),
  );

  return Response.json(
    await workspaceGrep(
      workspace.config.storage,
      workspaceNamespace(workspace.accountId, workspace.workspaceId),
      input,
    ),
  );
}

// PUT {immutable} makes every writer read-only, mounts and API alike; it lives on the disk.
async function immutableRequest(
  request: Request,
  workspaceId: string,
): Promise<Response> {
  if (request.method !== "PUT") return methodNotAllowed(["PUT"]);
  const auth = await callerAuth(request);
  if (auth instanceof Response) return auth;
  const workspace = await getStorage().workspaceConfigs.getById(
    auth.account.accountId,
    workspaceId,
  );
  const denial = await roleRefusal(auth, "PUT", workspaceId);
  if (denial) return denial;
  if (!workspace) return errorResponse(404, "Workspace not found");
  const body = (await request.json().catch((): null => null)) as {
    immutable?: unknown;
  } | null;
  if (typeof body?.immutable !== "boolean")
    return errorResponse(400, "immutable must be true or false");
  const disk = await workspaceDisk(
    workspace.config.storage,
    workspaceNamespace(workspace.accountId, workspace.workspaceId),
  );
  // A disk made on its first write; an immutable workspace starts as an empty one.
  if (!(await disk.setImmutable(body.immutable))) {
    if (!workspace.config.storage?.bucket)
      await disk.create(
        undefined,
        await workspaceDiskLimits(workspace.accountId),
      );
    await disk.setImmutable(body.immutable);
  }

  return Response.json({ immutable: body.immutable });
}

// The token is the only credential. Any bad token is a flat 404: the route is no oracle.
async function linkRequest(
  request: Request,
  link: "download" | "upload",
  token: string,
): Promise<Response> {
  const methods = link === "upload" ? ["PUT"] : ["GET", "HEAD"];
  if (!methods.includes(request.method)) return methodNotAllowed(methods);
  const resolved = await adminQuery(internal.workspace.files.resolveByHash, {
    tokenHash: await sha256Hex(token),
    now: Date.now(),
  });
  if (!resolved || (resolved.kind === "upload") !== (link === "upload"))
    return errorResponse(404, "Not found");
  const [account, workspace] = await Promise.all([
    getStorage().accounts.getById(resolved.accountId),
    getStorage().workspaceConfigs.getById(
      resolved.accountId,
      resolved.workspaceId,
    ),
  ]);
  if (account?.status !== "active" || !workspace)
    return errorResponse(404, "Not found");
  const response = await byeolFile(
    request,
    await fileTarget(workspace, resolved.path, link === "upload"),
    new URLSearchParams(),
  );
  if (link === "upload" || (!response.ok && response.status !== 416)) {
    await response.body?.cancel();

    return response.ok
      ? new Response(null, { status: 204, headers: LINK_HEADERS })
      : errorResponse(response.status === 413 ? 413 : 404, "Not found");
  }
  const filename = encodeURIComponent(resolved.filename);
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(LINK_HEADERS))
    headers.set(name, value);
  headers.set("Content-Type", "application/octet-stream");
  headers.set(
    "Content-Disposition",
    `${resolved.kind === "inline" ? "inline" : "attachment"}; filename*=UTF-8''${filename}`,
  );
  if (resolved.kind === "inline") {
    headers.set("Content-Security-Policy", INLINE_CSP);
    headers.set("X-Content-Type-Options", "nosniff");
  }

  return new Response(response.body, {
    status: response.status,
    headers: headers,
  });
}

async function byeolFile(
  request: Request,
  target: FileTarget,
  query: URLSearchParams,
): Promise<Response> {
  if (Number(request.headers.get("content-length")) > BYEOL_BODY_LIMIT_BYTES)
    return errorResponse(413, "A file write takes up to 64 MiB per call");
  query.set("path", target.path);
  const server = byeolServer();
  const range = request.headers.get("range");
  const upstream = await fetch(
    `${server.url}/v1/disks/${target.disk.id}/file?${query.toString()}`,
    {
      method: request.method,
      headers: {
        Authorization: `Bearer ${server.bearer}`,
        ...(range ? { Range: range } : {}),
      },
      ...(request.body
        ? { body: request.body.pipeThrough(byteCap(BYEOL_BODY_LIMIT_BYTES)) }
        : {}),
    },
  );
  const headers = new Headers();
  for (const name of PASSED_HEADERS) {
    const value = upstream.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const version = upstream.headers.get("x-byeol-version");
  if (version) headers.set("ETag", `"${version}"`);
  if (!upstream.ok && upstream.status !== 416) {
    const message = (await upstream.text()).slice(0, 300);

    return errorResponse(upstream.status, message || "File call failed");
  }

  return new Response(upstream.body, {
    status: upstream.status,
    headers: headers,
  });
}

// The account key, a CLI login, or a role allowed `workspaces:*` on this workspace.
export async function callerAuth(
  request: Request,
): Promise<Extract<AuthContext, { kind: "account" | "role" }> | Response> {
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  const auth =
    (await resolveBearerAuth(headers)) ??
    (await resolveCliLoginAuth(headers.authorization, request.method));
  if (auth instanceof Response) return auth;
  if (!auth) return errorResponse(401, "Unauthorized");
  if (auth.kind !== "account" && auth.kind !== "role")
    return errorResponse(403, "Forbidden");

  return auth;
}

// An isolated folder's path is read from that folder's own disk, as the files route does. A
// write makes a managed disk that is not there yet; the body streams, so it cannot be retried.
async function fileTarget(
  workspace: WorkspaceConfigRecord,
  rawPath: unknown,
  write: boolean,
): Promise<FileTarget> {
  const path = normalizeFilePath(rawPath);
  const namespace = workspaceNamespace(
    workspace.accountId,
    workspace.workspaceId,
  );
  const storage = workspace.config.storage;
  for (const folder of isolatedFolderCandidates(path)) {
    const isolated = `${namespace}/${folder}`;
    if ((await (await byeolDisk(isolated)).bytes()) !== null)
      return {
        disk: await workspaceDisk(storage, isolated),
        path: path.slice(folder.length + 1),
      };
  }
  const disk = await workspaceDisk(storage, namespace);
  if (write && !storage?.bucket && (await disk.bytes()) === null)
    await disk.create(
      undefined,
      await workspaceDiskLimits(workspace.accountId),
    );

  return { disk: disk, path: path };
}

// Judged before any 404, so the status never reveals workspaces a role may not touch.
export async function roleRefusal(
  auth: Extract<AuthContext, { kind: "account" | "role" }>,
  method: string,
  workspaceId: string,
): Promise<Response | null> {
  if (auth.kind !== "role") return null;
  const principal = rolePrincipal(auth.role);
  const scope =
    principal.projectId === undefined && principal.stageId === undefined
      ? null
      : await adminQuery(internal.account.roles.resourceScope, {
          accountId: auth.account.accountId,
          type: "workspaces",
          id: workspaceId,
        });
  const denial = roleDenial(principal, method === "HEAD" ? "GET" : method, {
    type: "workspaces",
    id: workspaceId,
    ...scope,
  });

  return denial ? errorResponse(403, denial) : null;
}
