/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import type { DocumentByName, SystemDataModel } from "convex/server";
import { afterEach, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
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
  vi.useRealTimers();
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
  // The write replaces the pending tick with one that runs now.
  expect(updated?.tick).not.toBe(indexed?.tick);
  expect(await scheduled(t, indexed!.tick!)).toMatchObject({
    state: { kind: "canceled" },
  });
  expect(await scheduled(t, (await state())!.tick!)).toMatchObject({
    args: [{ workspaceId: workspaceId }],
  });
  expect((await state())?.seq).toBe(-1);
});

test("a tick walks first, then reads the change feed, backs off while idle, and walks an old Byeol", async () => {
  // Scheduled ticks stay queued; the test runs each one itself.
  vi.useFakeTimers();
  vi.stubEnv("BYEOL_URL", "http://byeol.test");
  vi.stubEnv("BYEOL_ADMIN_SECRET", "admin-secret-0123456789abcdef0123456789");
  const disk = {
    head: 5,
    feed: true as boolean,
    files: new Map([["docs/a.md", "alpha"]]),
  };
  const asked: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL): Promise<Response> => {
      const url = new URL(String(input));
      const route = url.pathname.replace(/^\/v1\/disks\/[^/]+/, "");
      asked.push(`${route}${url.search}`);
      const path = url.searchParams.get("path") ?? "";
      if (route === "") return Response.json({ head_seq: disk.head });
      if (route === "/changes")
        return disk.feed
          ? Response.json({
              since: 5,
              to: 6,
              head_seq: 6,
              more: false,
              changes: [
                { path: "/docs/a.md", change: "removed", kind: "file" },
                { path: "/docs/b.md", change: "created", kind: "file" },
                { path: "/other/x.md", change: "created", kind: "file" },
              ],
            })
          : new Response(null, { status: 404 });
      if (route === "/files")
        return Response.json({
          files: [...disk.files.keys()]
            .filter((key) => key.startsWith(`${path}/`))
            .map((key, index) => ({
              name: key.slice(path.length + 1),
              ino: index + 1,
              kind: "file",
              mode: 0o644,
              size: disk.files.get(key)!.length,
              mtime_ns: 0,
              ctime_ns: disk.head,
            })),
        });
      if (route === "/file") return new Response(disk.files.get(path));

      return new Response(null, { status: 500 });
    }),
  );
  const t = convexTest(schema, modules);
  const workspaceId = await searchWorkspace(t);
  const tick = async (idleMs?: number): Promise<void> => {
    await t.action(internal.workspace.search.tick, {
      workspaceId: workspaceId,
      ...(idleMs === undefined ? {} : { idleMs: idleMs }),
    });
  };
  const state = async () =>
    await t.query(internal.workspace.search.state, {
      workspaceId: workspaceId,
    });
  const hits = async (query: string): Promise<string[]> =>
    (
      await t.query(internal.workspace.search.searchText, {
        workspaceId: workspaceId,
        query: query,
        limit: 10,
      })
    ).map((hit) => hit.path);

  await tick();
  const walked = await state();
  disk.head = 6;
  // A file the feed does not name stays out: only a walk would find it.
  disk.files = new Map([
    ["docs/b.md", "beta"],
    ["docs/z.md", "zeta"],
  ]);
  asked.length = 0;
  await tick();
  const fed = await state();
  const fedAsked = [...asked];
  const fedHits = [await hits("beta"), await hits("alpha"), await hits("zeta")];
  await tick(8_000);
  const idle = await scheduled(t, (await state())!.tick!);
  disk.head = 7;
  disk.feed = false;
  disk.files = new Map([["docs/c.md", "gamma"]]);
  await tick();

  expect(walked).toMatchObject({ seq: 5, files: 1 });
  expect(fed).toMatchObject({ seq: 6, files: 1 });
  expect(fedAsked).toContain("/changes?since=5&limit=1000");
  expect(fedAsked.some((asked) => asked.includes("other"))).toBe(false);
  expect(fedHits).toEqual([["docs/b.md"], [], []]);
  expect(idle?.args).toEqual([{ workspaceId: workspaceId, idleMs: 16_000 }]);
  expect((await state())?.seq).toBe(7);
  expect(await hits("gamma")).toEqual(["docs/c.md"]);
  expect(await hits("beta")).toEqual([]);
});

test("a search nudge runs a pending idle tick now", async () => {
  vi.useFakeTimers();
  const t = convexTest(schema, modules);
  const workspaceId = await searchWorkspace(t);
  await t.mutation(internal.workspace.search.finishTick, {
    workspaceId: workspaceId,
    fromSeq: -1,
    seq: -1,
    vectors: false,
    indexed: false,
    delayMs: 60_000,
  });
  const idle = (await t.query(internal.workspace.search.state, {
    workspaceId: workspaceId,
  }))!.tick!;

  await t.mutation(internal.workspace.search.nudge, {
    workspaceId: workspaceId,
  });
  const now = (await t.query(internal.workspace.search.state, {
    workspaceId: workspaceId,
  }))!.tick!;

  expect(await scheduled(t, idle)).toMatchObject({
    args: [{ workspaceId: workspaceId, idleMs: 60_000 }],
    state: { kind: "canceled" },
  });
  expect(await scheduled(t, now)).toMatchObject({
    args: [{ workspaceId: workspaceId }],
    state: { kind: "pending" },
  });
});

async function scheduled(
  t: ReturnType<typeof convexTest>,
  id: Id<"_scheduled_functions">,
): Promise<DocumentByName<SystemDataModel, "_scheduled_functions"> | null> {
  return await t.run(async (ctx) => await ctx.db.system.get(id));
}

async function searchWorkspace(
  t: ReturnType<typeof convexTest>,
): Promise<Id<"workspaceConfigs">> {
  const accountId = await t.run(async (ctx) => {
    const orgId = await ctx.db.insert("orgs", {
      name: "feed",
      slug: "feed",
      ownerAuthId: "auth_feed",
      plan: "free" as const,
      createdAt: Date.now(),
    });

    return await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "feed",
      secretHash: "hash",
      status: "active" as const,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  });

  return await t.mutation(internal.workspace.configs.create, {
    accountId: accountId,
    name: "feed",
    config: { storage: { provider: "s3" }, search: { folders: ["docs"] } },
  });
}
