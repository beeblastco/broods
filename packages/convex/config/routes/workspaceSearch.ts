import { type ActionCtx } from "../../_generated/server";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import { byeolDisk } from "../../model/byeol";
import { ClientError } from "../../model/clientError";
import { MAX_SEARCH_RESULTS } from "../../model/workspaceSearch";
import {
  normalizeFilePath,
  normalizeWorkspaceConfig,
  workspaceNamespace,
} from "../../model/workspaceRules";
import { json, jsonError, methodNotAllowed } from "./shared";

const DEFAULT_RESULTS = 20;
const MAX_QUERY_CHARS = 500;

/**
 * `GET /v1/workspaces/{id}/search?query=&mode=text|vector&folder=&limit=`: the indexed chunks
 * that match, best first, and how far the index has come.
 */
export async function handleWorkspaceSearchRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  workspaceId: string,
): Promise<Response> {
  if (req.method !== "GET") return methodNotAllowed(["GET"]);
  const { mode, ...query } = searchQuery(new URL(req.url).searchParams);
  const record: Doc<"workspaceConfigs"> | null = await ctx.runQuery(
    internal.workspace.configs.getById,
    { accountId: accountId, workspaceId: workspaceId },
  );
  if (!record) return jsonError(404, "Workspace not found");
  const search = normalizeWorkspaceConfig(record.config).search;
  const state = await ctx.runQuery(internal.workspace.search.state, {
    workspaceId: record._id,
  });
  if (!search || !state)
    return jsonError(
      409,
      "Search is off for this workspace: set config.search to index its folders",
    );
  if (mode === "vector" && !state.vectors)
    return jsonError(
      409,
      "Vector search needs config.search.vectors and an embedding model on this deployment",
    );
  const args = { workspaceId: record._id, ...query };
  const results =
    mode === "vector"
      ? await ctx.runAction(internal.workspace.search.searchVectors, args)
      : await ctx.runQuery(internal.workspace.search.searchText, args);
  const disk = await byeolDisk(await workspaceNamespace(accountId, record._id));
  const head = (await disk.headSeq()) ?? 0;
  if (state.seq !== head)
    await ctx.runMutation(internal.workspace.search.nudge, {
      workspaceId: record._id,
    });

  return json({
    results: results,
    index: {
      folders: search.folders,
      vectors: state.vectors,
      files: state.files,
      upToDate: state.seq === head,
      ...(state.indexedAt !== undefined
        ? { indexedAt: new Date(state.indexedAt).toISOString() }
        : {}),
      ...(state.error !== undefined ? { error: state.error } : {}),
    },
  });
}

function searchQuery(params: URLSearchParams): {
  mode: "text" | "vector";
  query: string;
  limit: number;
  folder?: string;
} {
  const query = params.get("query")?.trim() ?? "";
  if (!query || query.length > MAX_QUERY_CHARS)
    throw new ClientError(`query must be 1 to ${MAX_QUERY_CHARS} characters`);
  const mode = params.get("mode") ?? "text";
  if (mode !== "text" && mode !== "vector")
    throw new ClientError('mode must be "text" or "vector"');
  const limit = Number(params.get("limit") ?? DEFAULT_RESULTS);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_RESULTS)
    throw new ClientError(`limit must be 1 to ${MAX_SEARCH_RESULTS}`);
  const folder = params.get("folder")?.replace(/^\/+|\/+$/g, "");

  return {
    mode: mode,
    query: query,
    limit: limit,
    ...(folder ? { folder: normalizeFilePath(folder) } : {}),
  };
}
