/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import { normalizeWorkspaceConfig } from "../model/workspaceRules";
import {
  WORKSPACE_SEARCH_DIMENSIONS,
  chunkText,
  embedTexts,
  embeddingConfigured,
  inSearchFolders,
  searchableText,
} from "../model/workspaceSearch";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("search folders normalize, and the root covers everything", () => {
  expect(
    normalizeWorkspaceConfig({ search: { folders: ["/notes/", "docs"] } })
      .search,
  ).toEqual({ folders: ["docs", "notes"] });
  expect(
    normalizeWorkspaceConfig({
      search: { folders: ["docs", "/"], vectors: true },
    }).search,
  ).toEqual({ folders: ["/"], vectors: true });
  expect(normalizeWorkspaceConfig({ search: {} }).search).toEqual({
    folders: ["/"],
  });
  expect(() =>
    normalizeWorkspaceConfig({ search: { folders: ["../up"] } }),
  ).toThrow("Invalid workspace file path");
  expect(() => normalizeWorkspaceConfig({ search: { folders: [] } })).toThrow();
});

test("chunks start at their first line and split long lines", () => {
  const chunks = chunkText(
    ["", "alpha", "beta", "x".repeat(3200), "omega"].join("\n"),
  );

  expect(chunks[0]).toEqual({ line: 2, text: "alpha\nbeta" });
  expect(chunks.slice(1, 4).map((chunk) => chunk.line)).toEqual([4, 4, 4]);
  expect(chunks.at(-1)?.text.endsWith("omega")).toBe(true);
  expect(chunks.every((chunk) => chunk.text.length <= 1500)).toBe(true);
});

test("binary and invalid UTF-8 are not searchable", () => {
  expect(searchableText(new TextEncoder().encode("plain text"))).toBe(
    "plain text",
  );
  expect(searchableText(new Uint8Array([104, 0, 105]))).toBeNull();
  expect(searchableText(new Uint8Array([0xff, 0xfe, 0x41]))).toBeNull();
});

test("a folder covers its own files, not a sibling sharing its prefix", () => {
  expect(inSearchFolders("docs/a.md", ["docs"])).toBe(true);
  expect(inSearchFolders("docs-old/a.md", ["docs"])).toBe(false);
  expect(inSearchFolders("any/where.md", ["/"])).toBe(true);
});

test("no embedding model, no call", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  vi.stubEnv("BROODS_EMBEDDING_URL", "");
  vi.stubEnv("BROODS_EMBEDDING_MODEL", "");

  expect(embeddingConfigured()).toBe(false);
  await expect(embedTexts(["hello"])).rejects.toThrow("no embedding model");
  expect(fetch).not.toHaveBeenCalled();
});

test("vectors come back in input order, zero-padded to the index's dimensions", async () => {
  vi.stubEnv("BROODS_EMBEDDING_URL", "http://embed.test/v1/");
  vi.stubEnv("BROODS_EMBEDDING_MODEL", "small");
  vi.stubEnv("BROODS_EMBEDDING_DIMENSIONS", "2");
  const fetch = vi.fn(
    async (_url: string, _init?: RequestInit): Promise<Response> =>
      Response.json({
        data: [
          { index: 1, embedding: [0, 1] },
          { index: 0, embedding: [1, 0] },
        ],
      }),
  );
  vi.stubGlobal("fetch", fetch);

  const [first, second] = await embedTexts(["a", "b"]);

  expect(first?.slice(0, 2)).toEqual([1, 0]);
  expect(second?.slice(0, 2)).toEqual([0, 1]);
  expect(first).toHaveLength(WORKSPACE_SEARCH_DIMENSIONS);
  expect(fetch.mock.calls[0]?.[0]).toBe("http://embed.test/v1/embeddings");
  const body = fetch.mock.calls[0]?.[1]?.body;
  expect(typeof body === "string" ? JSON.parse(body) : body).toEqual({
    model: "small",
    input: ["a", "b"],
    dimensions: 2,
  });
});

test("one tick chain per workspace, and a config write walks the folders again", async () => {
  const t = convexTest(schema, modules);
  const accountId = await t.run(async (ctx) => {
    const orgId = await ctx.db.insert("orgs", {
      name: "search",
      slug: "search",
      ownerAuthId: "auth_search",
      plan: "free" as const,
      createdAt: Date.now(),
    });

    return await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "search",
      secretHash: "hash",
      status: "active" as const,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  });
  const config = { storage: { provider: "s3" }, search: { folders: ["docs"] } };
  const workspaceId = await t.mutation(internal.workspace.configs.create, {
    accountId: accountId,
    name: "notes",
    config: config,
  });
  const state = async () =>
    await t.query(internal.workspace.search.state, {
      workspaceId: workspaceId,
    });
  const first = await state();
  await t.mutation(internal.workspace.search.finishTick, {
    workspaceId: workspaceId,
    fromSeq: -1,
    seq: 7,
    vectors: false,
    indexed: true,
    delayMs: 60_000,
    files: 2,
  });
  const indexed = await state();
  await t.mutation(internal.workspace.configs.update, {
    accountId: accountId,
    workspaceId: workspaceId,
    config: config,
  });
  const updated = await state();
  // A tick that started before the write must not claim the seq it reached.
  await t.mutation(internal.workspace.search.finishTick, {
    workspaceId: workspaceId,
    fromSeq: 7,
    seq: 9,
    vectors: false,
    indexed: true,
    delayMs: 60_000,
  });

  expect(first).toMatchObject({ seq: -1, files: 0 });
  expect(indexed).toMatchObject({ seq: 7, files: 2 });
  expect(updated?.seq).toBe(-1);
  expect(updated?.tick).toBe(indexed?.tick);
  expect((await state())?.seq).toBe(-1);
});
