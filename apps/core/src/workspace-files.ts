// A workspace's file bytes streamed between a caller and the file server: raw reads with Range,
// writes, appends, and the download and upload links the config plane mints.

import {
  roleDenial,
  rolePrincipal,
} from "@broods/convex/model/apiAuthorization";
import { sha256Hex } from "@broods/convex/model/accountSecrets";
import { auditDetailsJson } from "@broods/convex/model/auditEvents";
import {
  FILE_MODE,
  NoIsolatedDiskError,
  type FileSystemDisk,
  fileSystemDisk,
  isolatedFolderCandidates,
  settled,
} from "@broods/convex/model/fileSystem";
import {
  ClientError,
  clientErrorResponse,
} from "@broods/convex/model/clientError";
import { normalizeFilePath } from "@broods/convex/model/workspaceRules";
import {
  FILE_RETRY_HEADERS,
  FILE_SYSTEM_BODY_LIMIT_BYTES,
  BodyTooLargeError,
  byteCap,
} from "./file-system-files.ts";
import { workspaceDisk } from "./harness/sandbox/file-system-mount.ts";
import { type AuthContext, resolveBearerAuth } from "./shared/auth.ts";
import { resolveCliLoginAuth } from "./shared/cli-login.ts";
import { adminMutation, adminQuery, internal } from "./shared/convex/client.ts";
import { optionalEnv } from "./shared/env.ts";
import { toErrorMessage } from "./shared/errors.ts";
import { waitUntil } from "./shared/in-flight.ts";
import { logWarn } from "./shared/log.ts";
import type { WorkspaceConfigRecord } from "./shared/domain/workspace-config.ts";
import { errorResponse, methodNotAllowed } from "./shared/http.ts";
import { inlineContentType } from "./shared/media-types.ts";
import { getStorage } from "./shared/storage.ts";
import { workspaceNamespace } from "./shared/workspaces.ts";

const FILE_ROUTE = /^\/v1\/workspaces\/([^/]+)\/file$/;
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
  disk: FileSystemDisk;
  path: string;
}

export function routesToWorkspaceFiles(pathname: string): boolean {
  return FILE_ROUTE.test(pathname) || LINK_ROUTE.test(pathname);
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
    const [, workspaceId] = FILE_ROUTE.exec(url.pathname) ?? [];
    if (!workspaceId) return errorResponse(404, "Not found");

    return await fileRequest(request, url, decodeURIComponent(workspaceId));
  } catch (err) {
    if (err instanceof BodyTooLargeError)
      return errorResponse(413, err.message);

    const refusal = clientErrorResponse(err);
    if (refusal?.status === 503)
      for (const [name, value] of Object.entries(FILE_RETRY_HEADERS))
        refusal.headers.set(name, value);

    return refusal ?? errorResponse(502, "File call failed");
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
  const response = await fileSystemFile(request, target, query);
  if (response.ok && request.method !== "GET" && request.method !== "HEAD")
    waitUntil(
      adminMutation(internal.audit.ledger.record, {
        accountId: workspace.accountId,
        actor: auditActorOf(auth),
        action: "file-uploaded",
        resource: {
          kind: "workspaceFile",
          id: workspaceId,
          name: normalizeFilePath(url.searchParams.get("path")),
        },
        summary: "Workspace file uploaded",
        detailsJson: auditDetailsJson({
          workspaceId: workspaceId,
          path: normalizeFilePath(url.searchParams.get("path")),
        }),
      }).catch((error: unknown): void => {
        logWarn("Workspace file audit write failed", {
          workspaceId: workspaceId,
          error: toErrorMessage(error),
        });
      }),
    );

  return response;
}

// The token is the only credential. Any bad token is a flat 404: the route is no oracle. Only a
// good one hears why a write was refused, as on the file route.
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
  const response = await fileSystemFile(
    request,
    await fileTarget(workspace, resolved.path, link === "upload"),
    new URLSearchParams(),
  );
  if (
    link === "upload" ||
    (!response.ok && ![412, 416].includes(response.status))
  ) {
    await response.body?.cancel();

    return response.ok
      ? new Response(null, { status: 204, headers: LINK_HEADERS })
      : errorResponse(404, "Not found");
  }
  const filename = encodeURIComponent(resolved.filename);
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(LINK_HEADERS))
    headers.set(name, value);
  // By the name only: the bytes are a tenant's.
  headers.set(
    "Content-Type",
    resolved.kind === "inline"
      ? inlineContentType(resolved.filename)
      : "application/octet-stream",
  );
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

async function fileSystemFile(
  request: Request,
  target: FileTarget,
  query: URLSearchParams,
): Promise<Response> {
  // The file server's API has no write that only makes a new file, so ignoring this would overwrite
  // one.
  if (
    (request.method === "PUT" || request.method === "POST") &&
    request.headers.has("if-none-match")
  )
    throw new ClientError(
      "If-None-Match is not supported on a write, so nothing was written. Send If-Match with the file's ETag to refuse a stale write",
    );
  if (
    Number(request.headers.get("content-length")) > FILE_SYSTEM_BODY_LIMIT_BYTES
  )
    throw new BodyTooLargeError();
  await target.disk.openImport();
  // The file server makes a new file its API's own; the sandbox user is another uid and must edit
  // it.
  if (
    (request.method === "PUT" || request.method === "POST") &&
    !query.has("mode") &&
    (await target.disk.size(target.path)) === null
  )
    query.set("mode", String(FILE_MODE));
  query.set("path", target.path);
  // An empty one is passed on too: it names no version, so the write is refused. A read takes none,
  // and is judged by the version it got.
  const ifMatch = request.headers.get("if-match");
  if (ifMatch !== null) query.set("if_version", ifMatch.replace(/^"|"$/g, ""));
  const range = request.headers.get("range");
  const upstream = await target.disk.forward(
    request.method,
    `/file?${query.toString()}`,
    {
      ...(range ? { headers: { Range: range } } : {}),
      ...(request.body
        ? {
            body: request.body.pipeThrough(
              byteCap(FILE_SYSTEM_BODY_LIMIT_BYTES),
            ),
          }
        : {}),
    },
  );
  const headers = new Headers();
  for (const name of PASSED_HEADERS) {
    const value = upstream.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const version = upstream.headers.get("x-file-system-version");
  if (version) headers.set("ETag", `"${version}"`);
  if (
    version &&
    ifMatch !== null &&
    (request.method === "GET" || request.method === "HEAD") &&
    !namesVersion(ifMatch, version)
  ) {
    await upstream.body?.cancel();

    return errorResponse(
      412,
      "The file is no longer at the version that If-Match names",
      {},
      { ETag: `"${version}"` },
    );
  }
  if (upstream.status === 404) {
    await upstream.body?.cancel();

    return errorResponse(404, "Workspace file not found");
  }
  await target.disk.refuseUnreadImport(upstream);
  if (upstream.status === 413) throw new BodyTooLargeError();
  if (upstream.status !== 416) await settled(upstream, "file call");

  return new Response(upstream.body, {
    status: upstream.status,
    headers: headers,
  });
}

// `If-Match` is a list of quoted versions, or `*` for any.
function namesVersion(ifMatch: string, version: string): boolean {
  const named = new Set(
    ifMatch.split(",").map((tag) => tag.trim().replace(/^"|"$/g, "")),
  );

  return named.has("*") || named.has(version);
}

export function auditActorOf(
  auth: Extract<AuthContext, { kind: "account" | "role" }>,
): { kind: "apiAccountSecret" | "role"; id?: string } {
  return auth.kind === "role"
    ? { kind: "role", id: auth.role.roleId }
    : { kind: "apiAccountSecret" };
}

// The account key, a CLI login, or a role allowed `workspaces:*` on this workspace.
export async function callerAuth(
  request: Request,
  managesCredentials = false,
): Promise<Extract<AuthContext, { kind: "account" | "role" }> | Response> {
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  const auth =
    (await resolveBearerAuth(headers)) ??
    (await resolveCliLoginAuth(
      headers.authorization,
      request.method,
      managesCredentials,
    ));
  if (auth instanceof Response) return auth;
  if (!auth) return errorResponse(401, "Unauthorized");
  if (auth.kind !== "account" && auth.kind !== "role")
    return errorResponse(403, "Forbidden");

  return auth;
}

// An isolated folder's path is on that folder's own disk. While it has none a write is refused, as
// the files route does, and during the cutover a read too. A write makes a managed shared disk that
// is not there yet; the body streams, so it cannot be retried.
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
    if ((await (await fileSystemDisk(isolated)).bytes()) !== null)
      return {
        disk: await workspaceDisk(storage, isolated),
        path: path.slice(folder.length + 1),
      };
    if (write || optionalEnv("LEGACY_WORKSPACE_BUCKET"))
      throw new NoIsolatedDiskError(folder);
  }
  const disk = await workspaceDisk(storage, namespace);
  if (write && !storage?.bucket && (await disk.bytes()) === null)
    await disk.create();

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
