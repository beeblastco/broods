import { jsonSchema, tool, type JSONSchema7, type ToolSet } from "ai";
import { normalizeFilePath } from "@broods/convex/model/workspaceRules";
import { MAX_SEARCH_RESULTS } from "@broods/convex/model/workspaceSearch";
import {
  adminAction,
  adminQuery,
  internal,
} from "../../shared/convex/client.ts";
import { workspaceSearchTool } from "../../shared/domain/workspace-config.ts";
import type { ResolvedWorkspace } from "../../shared/workspaces.ts";
import { resolveWorkspace, workspaceParamSchema } from "./filesystem-utils.ts";
import { toolError } from "./utils.ts";

const DEFAULT_RESULTS = 20;
const MAX_QUERY_CHARS = 500;
const SNIPPET_CHARS = 200;

interface WorkspaceSearchInput {
  query: string;
  mode?: "text" | "vector";
  folder?: string;
  limit?: number;
  workspace?: string;
}

interface SearchHit {
  path: string;
  line: number;
  text: string;
}

// Registered when a workspace sets config.search. The index covers the workspace's shared disk,
// so an isolated attach (its own disk) is not offered.
export default function workspaceSearchToolSet(
  workspaces: ResolvedWorkspace[],
): ToolSet {
  const offered = searchableWorkspaces(workspaces);

  return {
    workspace_search: tool({
      description:
        "Searches the workspace's indexed folders and answers path:line matches, best first. mode text matches words; vector matches meaning.",
      inputSchema: jsonSchema<WorkspaceSearchInput>(inputSchema(offered)),
      execute: async function (input): Promise<string> {
        const ws = resolveWorkspace(offered, input.workspace);
        if (!ws) return toolError("Error: no workspace has search");
        const query = input.query.trim();
        if (!query || query.length > MAX_QUERY_CHARS)
          return toolError(
            `Error: query must be 1 to ${MAX_QUERY_CHARS} characters`,
          );
        const root = (ws.subdirectory ?? "").replace(/^\/+|\/+$/g, "");
        const folder = [root, input.folder?.replace(/^\/+|\/+$/g, "") ?? ""]
          .filter(Boolean)
          .join("/");
        const args = {
          workspaceId: ws.workspaceId,
          query: query,
          limit: Math.min(
            Math.max(1, Math.floor(input.limit ?? DEFAULT_RESULTS)),
            MAX_SEARCH_RESULTS,
          ),
          ...(folder ? { folder: normalizeFilePath(folder) } : {}),
        };
        const hits = await searchHits(input.mode === "vector", args);
        if (typeof hits === "string") return toolError(hits);

        return formatHits(hits, root);
      },
    }),
  };
}

export function searchableWorkspaces(
  workspaces: ResolvedWorkspace[],
): ResolvedWorkspace[] {
  return workspaces.filter(
    (workspace) =>
      workspaceSearchTool(workspace.config) &&
      !workspace.namespace.includes("/"),
  );
}

function formatHits(hits: SearchHit[], root: string): string {
  if (hits.length === 0) return "No matches.";
  const prefix = root ? `${root}/` : "";

  return hits
    .map((hit) => {
      const snippet = (hit.text.split("\n")[0] ?? "").slice(0, SNIPPET_CHARS);

      return `${hit.path.slice(prefix.length)}:${hit.line}: ${snippet}`;
    })
    .join("\n");
}

function inputSchema(workspaces: ResolvedWorkspace[]): JSONSchema7 {
  const workspaceProp = workspaceParamSchema(workspaces);
  const vectors = workspaces.some(
    (workspace) => workspace.config.search?.vectors === true,
  );

  return {
    type: "object",
    properties: {
      query: { type: "string", minLength: 1, maxLength: MAX_QUERY_CHARS },
      ...(vectors
        ? { mode: { type: "string", enum: ["text", "vector"] } }
        : {}),
      folder: {
        type: "string",
        description: "Only matches under this folder.",
      },
      limit: { type: "integer", minimum: 1, maximum: MAX_SEARCH_RESULTS },
      ...(workspaceProp ? { workspace: workspaceProp } : {}),
    },
    required: ["query"],
    additionalProperties: false,
  };
}

async function searchHits(
  vector: boolean,
  args: { workspaceId: string; query: string; limit: number; folder?: string },
): Promise<SearchHit[] | string> {
  if (!vector)
    return await adminQuery(internal.workspace.search.searchText, args);
  const state = await adminQuery(internal.workspace.search.state, {
    workspaceId: args.workspaceId,
  });
  if (!state?.vectors)
    return "Error: vector search needs config.search.vectors and an embedding model on this deployment";

  return await adminAction(internal.workspace.search.searchVectors, args);
}
