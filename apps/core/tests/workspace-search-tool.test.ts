import { beforeEach, describe, expect, it, mock } from "bun:test";
import { getFunctionName, type FunctionReference } from "convex/server";
import type { ResolvedWorkspace } from "../src/shared/workspaces.ts";

const calls: Array<{ ref: string; args: Record<string, unknown> }> = [];
let vectorsOn = true;

const real = await import("../src/shared/convex/client.ts");

await mock.module("../src/shared/convex/client.ts", () => ({
  ...real,
  adminQuery: async (
    ref: FunctionReference<"query">,
    args: Record<string, unknown>,
  ): Promise<unknown> => {
    const name = record(ref, args);
    if (name === "state") return { vectors: vectorsOn };

    return [
      { path: "docs/a/notes.md", line: 12, text: "alpha beta\nmore" },
      { path: "docs/b.md", line: 1, text: "beta" },
    ];
  },
  adminAction: async (
    ref: FunctionReference<"action">,
    args: Record<string, unknown>,
  ): Promise<unknown> => {
    record(ref, args);

    return [{ path: "docs/c.md", line: 3, text: "gamma", score: 0.9 }];
  },
}));

const { default: workspaceSearchToolSet, searchableWorkspaces } =
  await import("../src/harness/tools/workspace-search.tool.ts");

beforeEach(() => {
  calls.length = 0;
  vectorsOn = true;
});

describe("workspace_search", () => {
  it("is offered only for a workspace with config.search on its shared disk", () => {
    const offered = searchableWorkspaces([
      workspace("notes", "ws_a", "fs-a", { folders: ["/"] }),
      workspace("plain", "ws_b", "fs-b"),
      workspace("mine", "ws_c", "fs-c/agents/x", { folders: ["/"] }),
    ]);

    expect(offered.map((ws) => ws.name)).toEqual(["notes"]);
  });

  it("text search calls searchText and answers path:line", async () => {
    const answer = await run(
      [workspace("notes", "ws_a", "fs-a", { folders: ["/"] })],
      { query: " beta ", folder: "/docs/", limit: 5 },
    );

    expect(calls).toEqual([
      {
        ref: "searchText",
        args: { workspaceId: "ws_a", query: "beta", limit: 5, folder: "docs" },
      },
    ]);
    expect(answer).toBe("docs/a/notes.md:12: alpha beta\ndocs/b.md:1: beta");
  });

  it("scopes to a subdirectory attach and strips it from the paths", async () => {
    const answer = await run(
      [
        {
          ...workspace("notes", "ws_a", "fs-a", { folders: ["/"] }),
          subdirectory: "/docs",
        },
      ],
      { query: "beta" },
    );

    expect(calls[0]?.args.folder).toBe("docs");
    expect(answer).toBe("a/notes.md:12: alpha beta\nb.md:1: beta");
  });

  it("vector search runs searchVectors only when the index has vectors", async () => {
    const ws = [
      workspace("notes", "ws_a", "fs-a", { folders: ["/"], vectors: true }),
    ];

    expect(await run(ws, { query: "meaning", mode: "vector" })).toBe(
      "docs/c.md:3: gamma",
    );
    expect(calls.map((call) => call.ref)).toEqual(["state", "searchVectors"]);

    calls.length = 0;
    vectorsOn = false;
    await expect(run(ws, { query: "meaning", mode: "vector" })).rejects.toThrow(
      "vector search needs",
    );
    expect(calls.map((call) => call.ref)).toEqual(["state"]);
  });

  it("offers mode only when a workspace asks for vectors", () => {
    const schema = (ws: ResolvedWorkspace[]): string =>
      JSON.stringify(
        (
          workspaceSearchToolSet(ws).workspace_search as {
            inputSchema: { jsonSchema: unknown };
          }
        ).inputSchema.jsonSchema,
      );

    expect(
      schema([workspace("notes", "ws_a", "fs-a", { folders: ["/"] })]),
    ).not.toContain('"mode"');
    expect(
      schema([
        workspace("notes", "ws_a", "fs-a", { folders: ["/"], vectors: true }),
      ]),
    ).toContain('"mode"');
  });
});

function workspace(
  name: string,
  workspaceId: string,
  namespace: string,
  search?: { folders: string[]; vectors?: true },
): ResolvedWorkspace {
  return {
    name: name,
    workspaceId: workspaceId,
    namespace: namespace,
    config: {
      storage: { provider: "s3" },
      ...(search ? { search: search } : {}),
    },
  };
}

async function run(
  workspaces: ResolvedWorkspace[],
  input: Record<string, unknown>,
): Promise<unknown> {
  const tool = workspaceSearchToolSet(workspaces).workspace_search as {
    execute: (input: unknown, options: unknown) => Promise<unknown>;
  };

  return await tool.execute(input, { toolCallId: "t", messages: [] });
}

function record(
  ref: FunctionReference<"query" | "action">,
  args: Record<string, unknown>,
): string {
  const name = getFunctionName(ref).split(":")[1] ?? "";
  calls.push({ ref: name, args: args });

  return name;
}
