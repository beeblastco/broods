import { type ActionCtx } from "../../_generated/server";
import { internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import { randomToken, sha256Hex } from "../../model/accountSecrets";
import { diskSettings } from "../../model/diskSettings";
import { auditDetailsJson, type AuditActor } from "../../model/auditEvents";
import {
  NoIsolatedDiskError,
  fileSystemDisk,
  isolatedFolderCandidates,
  type FileSystemDisk,
} from "../../model/fileSystem";
import {
  DOWNLOAD_ROUTE_PREFIX,
  UPLOAD_ROUTE_PREFIX,
  normalizeFilePath,
  normalizeWorkspaceConfig,
  workspaceNamespace,
  type WorkspaceStorageConfig,
} from "../../model/workspaceRules";
import {
  DEFAULT_DOWNLOAD_TOKEN_TTL_SECONDS,
  MAX_DOWNLOAD_TOKEN_TTL_SECONDS,
} from "../../workspace/files";
import { ClientError } from "../../model/clientError";
import type { WorkspaceFileEntry } from "../../model/workspaceFs";
import { json, jsonError, methodNotAllowed, writeAudit } from "./shared";

// A Convex HTTP action answers at most 20 MiB; core serves the public links without a cap.
const MAX_PROXIED_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const MAX_BATCH_DELETE_PATHS = 2000;
const MAX_PAGE_LIMIT = 1000;
const LINK_HEADERS = {
  "Cache-Control": "no-store",
  // The link is a bearer credential; keep it out of referrers and indexes.
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
};

// The token is the only credential. Any bad token is a flat 404: the route is no oracle.
export async function handleDownloadRedeemRoute(
  ctx: ActionCtx,
  req: Request,
  token: string,
): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD")
    return methodNotAllowed(["GET", "HEAD"]);

  const now = Date.now();
  const resolved = await ctx.runQuery(internal.workspace.files.resolveByHash, {
    tokenHash: await sha256Hex(token),
    now: now,
  });
  if (!resolved || resolved.kind === "upload")
    return jsonError(404, "Not found");

  const workspace = await ctx.runQuery(
    internal.runtimeLookups.workspaceConfigById,
    {
      accountId: resolved.accountId,
      workspaceId: resolved.workspaceId,
    },
  );
  if (!workspace) return jsonError(404, "Not found");
  const file = await attachedDisk(
    ctx,
    {
      accountId: resolved.accountId,
      workspaceId: resolved.workspaceId,
      storage: normalizeWorkspaceConfig(workspace.config).storage,
    },
    resolved.path,
  )
    .then((at) => at.disk.open(at.path))
    .catch(() => null);
  if (!file) return jsonError(404, "Not found");
  const size = Number(file.headers.get("content-length"));
  const tooLarge = size > MAX_PROXIED_DOWNLOAD_BYTES;
  if (tooLarge || req.method === "HEAD") await file.body?.cancel();
  if (tooLarge) return jsonError(413, "This link serves files up to 20 MiB");

  return new Response(req.method === "HEAD" ? null : file.body, {
    headers: {
      ...LINK_HEADERS,
      "Content-Length": String(size),
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(resolved.path.split("/").at(-1)!)}`,
    },
  });
}

// Answers a path, not a URL: behind the gateway, which strips Host, we cannot know our origin.
// Core redeems both kinds of link and streams the bytes, Range and all.
export async function handleWorkspaceLinkRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  actor: AuditActor,
  workspaceId: string,
  link: "download" | "upload",
): Promise<Response> {
  if (req.method !== "POST") return methodNotAllowed(["POST"]);
  const workspace = await ctx.runQuery(
    internal.runtimeLookups.workspaceConfigById,
    {
      accountId: accountId,
      workspaceId: workspaceId,
    },
  );
  if (!workspace) return jsonError(404, "Workspace not found");

  const body = (await req.json()) as {
    path?: unknown;
    expiresInSeconds?: unknown;
    inline?: unknown;
  };
  if (typeof body.path !== "string") return jsonError(400, "path is required");
  const ttl = parseDownloadTtlSeconds(body.expiresInSeconds);
  if (ttl instanceof Response) return ttl;
  const path = normalizeFilePath(body.path);

  // Checked now so a download link is never handed out for a file that would 404 when followed.
  if (link === "download") {
    const at = await attachedDisk(
      ctx,
      {
        accountId: accountId,
        workspaceId: workspace._id,
        storage: normalizeWorkspaceConfig(workspace.config).storage,
      },
      path,
    );
    if ((await at.disk.size(at.path)) === null)
      return jsonError(404, "Workspace file not found");
  }

  const kind =
    link === "upload" ? "upload" : body.inline === true ? "inline" : undefined;
  const now = Date.now();
  const token = randomToken("");
  await ctx.runMutation(internal.workspace.files.createDownloadToken, {
    accountId: accountId,
    workspaceId: workspace._id,
    path: path,
    filename: path.split("/").at(-1)!,
    ...(kind ? { kind: kind } : {}),
    tokenHash: await sha256Hex(token),
    expiresAt: now + ttl * 1000,
    now: now,
  });
  await writeAudit(ctx, {
    accountId: accountId,
    projectId: workspace.projectId,
    stageId: workspace.stageId,
    actor: actor,
    action:
      link === "upload" ? "file-upload-link-created" : "file-link-created",
    resource: { kind: "workspaceFile", id: workspace._id, name: path },
    summary:
      link === "upload"
        ? "Workspace upload link created"
        : "Workspace download link created",
    detailsJson: auditDetailsJson({
      workspaceId: workspace._id,
      path: path,
      expiresInSeconds: ttl,
      ...(kind ? { kind: kind } : {}),
    }),
  });

  return json({
    token: token,
    ...(link === "upload"
      ? { uploadPath: `${UPLOAD_ROUTE_PREFIX}${token}` }
      : { downloadPath: `${DOWNLOAD_ROUTE_PREFIX}${token}` }),
    path: path,
    expiresInSeconds: ttl,
  });
}

export async function handleWorkspaceFilesRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  actor: AuditActor,
  workspaceId: string,
): Promise<Response> {
  const workspace = await ctx.runQuery(
    internal.runtimeLookups.workspaceConfigById,
    {
      accountId: accountId,
      workspaceId: workspaceId,
    },
  );
  if (!workspace) return jsonError(404, "Workspace not found");
  const target = {
    accountId: accountId,
    workspaceId: workspace._id,
    storage: normalizeWorkspaceConfig(workspace.config).storage,
  };

  if (req.method === "GET") {
    const path = new URL(req.url).searchParams.get("path");
    if (path) {
      return json({
        downloadPath: await ctx.runAction(
          internal.aws.workspaceFiles.downloadPath,
          { ...target, path: path },
        ),
      });
    }

    const query = new URL(req.url).searchParams;
    const files = await ctx.runAction(internal.aws.workspaceFiles.list, {
      ...target,
      prefix: query.get("prefix") ?? "",
      shallow: query.get("delimiter") === "/",
    });

    return json(filesPage(files, query));
  }
  if (req.method === "POST") {
    const body = (await req.json()) as {
      path?: unknown;
      contentBase64?: unknown;
      contentType?: unknown;
    };
    if (
      typeof body.path !== "string" ||
      typeof body.contentBase64 !== "string"
    ) {
      return jsonError(400, "path and contentBase64 are required");
    }
    const file = await ctx.runAction(internal.aws.workspaceFiles.upload, {
      ...target,
      path: body.path,
      contentBase64: body.contentBase64,
      ...(typeof body.contentType === "string"
        ? { contentType: body.contentType }
        : {}),
    });
    await writeAudit(ctx, {
      accountId: accountId,
      projectId: workspace.projectId,
      stageId: workspace.stageId,
      actor: actor,
      action: "file-uploaded",
      resource: { kind: "workspaceFile", id: workspace._id, name: body.path },
      summary: "Workspace file uploaded",
      detailsJson: auditDetailsJson({
        workspaceId: workspace._id,
        path: body.path,
      }),
    });

    return json({ file: file }, 201);
  }
  if (req.method === "PATCH") {
    const body = (await req.json()) as { path?: unknown; newPath?: unknown };
    if (typeof body.path !== "string" || typeof body.newPath !== "string") {
      return jsonError(400, "path and newPath are required");
    }
    const renamed = await ctx.runAction(
      internal.aws.workspaceFiles.renamePath,
      {
        ...target,
        path: body.path,
        newPath: body.newPath,
      },
    );
    await writeAudit(ctx, {
      accountId: accountId,
      projectId: workspace.projectId,
      stageId: workspace.stageId,
      actor: actor,
      action: "file-updated",
      resource: {
        kind: "workspaceFile",
        id: workspace._id,
        name: body.newPath,
      },
      summary: "Workspace file updated",
      detailsJson: auditDetailsJson({
        workspaceId: workspace._id,
        path: body.path,
        newPath: body.newPath,
      }),
    });

    return json({ renamed: renamed });
  }
  if (req.method === "DELETE") {
    const body = (await req.json()) as { path?: unknown; paths?: unknown };
    if (Array.isArray(body.paths)) {
      if (body.paths.length > MAX_BATCH_DELETE_PATHS)
        return jsonError(
          400,
          `paths takes at most ${MAX_BATCH_DELETE_PATHS} entries`,
        );
      const results = await ctx.runAction(
        internal.aws.workspaceFiles.removePaths,
        { ...target, paths: body.paths.map(String) },
      );
      await writeAudit(ctx, {
        accountId: accountId,
        projectId: workspace.projectId,
        stageId: workspace.stageId,
        actor: actor,
        action: "file-deleted",
        resource: { kind: "workspaceFile", id: workspace._id, name: "*" },
        summary: `Workspace files deleted: ${results.filter((row) => row.deleted).length} of ${results.length}`,
        detailsJson: auditDetailsJson({
          workspaceId: workspace._id,
          paths: results.filter((row) => row.deleted).map((row) => row.path),
        }),
      });

      return json({ results: results });
    }
    if (typeof body.path !== "string")
      return jsonError(400, "path or paths is required");
    const deleted = await ctx.runAction(
      internal.aws.workspaceFiles.removePath,
      {
        ...target,
        path: body.path,
      },
    );
    if (deleted) {
      await writeAudit(ctx, {
        accountId: accountId,
        projectId: workspace.projectId,
        stageId: workspace.stageId,
        actor: actor,
        action: "file-deleted",
        resource: { kind: "workspaceFile", id: workspace._id, name: body.path },
        summary: "Workspace file deleted",
        detailsJson: auditDetailsJson({
          workspaceId: workspace._id,
          path: body.path,
        }),
      });
    }

    return json({ deleted: deleted });
  }

  return methodNotAllowed(["GET", "POST", "PATCH", "DELETE"]);
}

// No paging parameter answers every file, as before. `cursor` is the last path of the page before.
function filesPage(
  files: WorkspaceFileEntry[],
  query: URLSearchParams,
): { files: WorkspaceFileEntry[]; nextCursor?: string } {
  const prefix = query.get("prefix") ?? "";
  const delimiter = query.get("delimiter");
  if (delimiter !== null && delimiter !== "/")
    throw new ClientError("delimiter takes only /");
  const limit = query.has("limit") ? Number(query.get("limit")) : undefined;
  if (
    limit !== undefined &&
    (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT)
  )
    throw new ClientError(
      `limit must be an integer between 1 and ${MAX_PAGE_LIMIT}`,
    );
  const after = query.get("cursor");
  const under = files
    .filter(
      (file) =>
        file.path.startsWith(prefix) &&
        file.path !== prefix.replace(/\/$/, "") &&
        (delimiter === null || !file.path.slice(prefix.length).includes("/")),
    )
    .sort((left, right) =>
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
    );
  const start = after === null ? 0 : under.findIndex((f) => f.path > after);
  const rest = start < 0 ? [] : under.slice(start);
  const page = limit === undefined ? rest : rest.slice(0, limit);

  return {
    files: page,
    ...(limit !== undefined && rest.length > limit
      ? { nextCursor: page.at(-1)!.path }
      : {}),
  };
}

export function parseDownloadRoute(pathname: string): string | null {
  const match = pathname.match(/^\/v1\/downloads\/([A-Za-z0-9_-]{16,128})$/);

  return match?.[1] ?? null;
}

// An own bucket's keys are minted, and a managed disk is made or listed, in a Node action; the
// bytes then stream from here. A path in an isolated folder is read from that folder's own disk.
async function attachedDisk(
  ctx: ActionCtx,
  ref: {
    accountId: Id<"accounts">;
    workspaceId: Id<"workspaceConfigs">;
    storage: WorkspaceStorageConfig;
  },
  path: string,
): Promise<{ disk: FileSystemDisk; path: string }> {
  const attach = async (): Promise<void> => {
    await ctx.runAction(internal.aws.workspaceFiles.attach, {
      ...ref,
      path: path,
    });
  };
  if (ref.storage.bucket) await attach();
  const namespace = await workspaceNamespace(ref.accountId, ref.workspaceId);
  const reattach = ref.storage.bucket ? attach : undefined;
  const settings = diskSettings(ctx, ref, ref.storage);
  for (const folder of isolatedFolderCandidates(path)) {
    const disk = await fileSystemDisk(
      `${namespace}/${folder}`,
      reattach,
      settings,
    );
    if ((await disk.bytes()) !== null) {
      await disk.openImport(attach);

      return { disk: disk, path: path.slice(folder.length + 1) };
    }
    if (process.env.LEGACY_WORKSPACE_BUCKET)
      throw new NoIsolatedDiskError(folder);
  }
  const disk = await fileSystemDisk(namespace, reattach, settings);
  await disk.openImport(attach);

  return { disk: disk, path: path };
}

function parseDownloadTtlSeconds(value: unknown): number | Response {
  if (value === undefined) return DEFAULT_DOWNLOAD_TOKEN_TTL_SECONDS;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_DOWNLOAD_TOKEN_TTL_SECONDS
  ) {
    return jsonError(
      400,
      `expiresInSeconds must be an integer between 1 and ${MAX_DOWNLOAD_TOKEN_TTL_SECONDS}`,
    );
  }

  return value;
}
