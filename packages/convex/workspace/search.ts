// Full-text and vector search over a workspace's folders. A workspace with `config.search` has
// one tick chain: each tick compares the disk's head seq with the seq its index reached and,
// when the disk moved, indexes the files whose stamp changed. An idle chain slows down to a tick
// a minute; a search that finds the index behind runs the next tick at once.

import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type ActionCtx,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { byeolDisk, type ByeolFile } from "../model/byeol";
import {
  MAX_SEARCH_FILES,
  MAX_SEARCH_FILE_BYTES,
  MAX_SEARCH_RESULTS,
  chunkText,
  embedTexts,
  embeddingConfigured,
  inSearchFolders,
  searchableText,
} from "../model/workspaceSearch";
import {
  normalizeWorkspaceConfig,
  workspaceNamespace,
  type WorkspaceConfig,
} from "../model/workspaceRules";
import { workspaceSearchStatesFields } from "../schema";

const TICK_MS = 2_000;
const IDLE_MAX_MS = 60_000;
const ERROR_BACKOFF_MS = 30_000;
const FEED_LIMIT = 1_000;
// One tick's work, so a large change set finishes over several ticks, none near the timeout.
const TICK_FILE_BUDGET = 200;
const TICK_TIME_BUDGET_MS = 60_000;
const DROP_BATCH = 200;
const NEVER_INDEXED = -1;

const searchHit = v.object({
  path: v.string(),
  line: v.number(),
  text: v.string(),
  score: v.optional(v.number()),
});
const searchState = v.object({
  ...workspaceSearchStatesFields,
  _id: v.id("workspaceSearchStates"),
  _creationTime: v.number(),
});
const chunkInput = v.object({
  line: v.number(),
  text: v.string(),
  embedding: v.optional(v.array(v.float64())),
});

// What one tick indexes: `files` whose stamp it checks, and the indexed paths it drops.
interface TickPlan {
  files: ByeolFile[];
  removed: (indexed: string[]) => string[];
  to: number;
  more: boolean;
  error?: string;
}

interface SearchTarget {
  accountId: Id<"accounts">;
  search: NonNullable<WorkspaceConfig["search"]> | null;
  state: Doc<"workspaceSearchStates"> | null;
}

/**
 * After a workspace config write: starts its tick chain when the config asks for search and no
 * tick is pending, and walks the folders again, which may have changed.
 */
export async function scheduleWorkspaceSearch(
  ctx: MutationCtx,
  accountId: Id<"accounts">,
  workspaceId: Id<"workspaceConfigs">,
  config: WorkspaceConfig | undefined,
): Promise<void> {
  if (!config?.search) return;
  const state = await stateOf(ctx, workspaceId);
  if (state) {
    await ctx.db.patch(state._id, { seq: NEVER_INDEXED });
    await tickNow(ctx, state);

    return;
  }
  const tick = await ctx.scheduler.runAfter(0, internal.workspace.search.tick, {
    workspaceId: workspaceId,
  });

  await ctx.db.insert("workspaceSearchStates", {
    accountId: accountId,
    workspaceId: workspaceId,
    seq: NEVER_INDEXED,
    files: 0,
    vectors: false,
    tick: tick,
  });
}

/** A search found the index behind its disk: the next tick runs now, not after an idle wait. */
export const nudge = internalMutation({
  args: { workspaceId: v.id("workspaceConfigs") },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const state = await stateOf(ctx, args.workspaceId);
    if (state) await tickNow(ctx, state);

    return null;
  },
});

export const target = internalQuery({
  args: { workspaceId: v.id("workspaceConfigs") },
  returns: v.union(
    v.null(),
    v.object({
      accountId: v.id("accounts"),
      search: v.union(
        v.null(),
        v.object({
          folders: v.array(v.string()),
          vectors: v.optional(v.literal(true)),
        }),
      ),
      state: v.union(v.null(), searchState),
    }),
  ),
  handler: async (ctx, args): Promise<SearchTarget | null> => {
    const workspace = await ctx.db.get(args.workspaceId);
    const state = await stateOf(ctx, args.workspaceId);
    if (!workspace || workspace.deletedAt !== undefined)
      return state
        ? { accountId: state.accountId, search: null, state: state }
        : null;

    return {
      accountId: workspace.accountId,
      search: normalizeWorkspaceConfig(workspace.config).search ?? null,
      state: state,
    };
  },
});

export const indexedFiles = internalQuery({
  args: { workspaceId: v.id("workspaceConfigs") },
  returns: v.array(v.object({ path: v.string(), stamp: v.string() })),
  handler: async (
    ctx,
    args,
  ): Promise<Array<{ path: string; stamp: string }>> => {
    const rows = await ctx.db
      .query("workspaceSearchFiles")
      .withIndex("by_workspaceId_and_path", (q) =>
        q.eq("workspaceId", args.workspaceId),
      )
      .take(MAX_SEARCH_FILES + 1);

    return rows.map((row) => ({ path: row.path, stamp: row.stamp }));
  },
});

/** Replaces one file's chunks; a binary file keeps its stamp and no chunks. */
export const saveFile = internalMutation({
  args: {
    accountId: v.id("accounts"),
    workspaceId: v.id("workspaceConfigs"),
    path: v.string(),
    stamp: v.string(),
    chunks: v.array(chunkInput),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    await deleteFile(ctx, args.workspaceId, args.path);
    await ctx.db.insert("workspaceSearchFiles", {
      accountId: args.accountId,
      workspaceId: args.workspaceId,
      path: args.path,
      stamp: args.stamp,
    });
    for (const chunk of args.chunks)
      await ctx.db.insert("workspaceSearchChunks", {
        accountId: args.accountId,
        workspaceId: args.workspaceId,
        path: args.path,
        line: chunk.line,
        text: chunk.text,
        ...(chunk.embedding ? { embedding: chunk.embedding } : {}),
      });

    return null;
  },
});

export const removeFiles = internalMutation({
  args: { workspaceId: v.id("workspaceConfigs"), paths: v.array(v.string()) },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    for (const path of args.paths)
      await deleteFile(ctx, args.workspaceId, path);

    return null;
  },
});

/** Records a tick and schedules the next, unless the chain was dropped meanwhile. */
export const finishTick = internalMutation({
  args: {
    workspaceId: v.id("workspaceConfigs"),
    // The seq the tick started from: a config write since then wins over `seq`.
    fromSeq: v.number(),
    seq: v.number(),
    vectors: v.boolean(),
    error: v.optional(v.string()),
    delayMs: v.number(),
    indexed: v.boolean(),
    files: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const state = await stateOf(ctx, args.workspaceId);
    if (!state) return null;
    // A config write during the tick reset `seq`: walk again now, not after an idle wait.
    const reset = state.seq !== args.fromSeq;
    const tick = await ctx.scheduler.runAfter(
      reset ? 0 : args.delayMs,
      internal.workspace.search.tick,
      {
        workspaceId: args.workspaceId,
        ...(args.indexed || reset ? {} : { idleMs: args.delayMs }),
      },
    );
    if (!args.indexed) {
      await ctx.db.patch(state._id, { tick: tick });

      return null;
    }
    await ctx.db.patch(state._id, {
      seq: reset ? state.seq : args.seq,
      vectors: args.vectors,
      ...(args.files !== undefined ? { files: args.files } : {}),
      indexedAt: Date.now(),
      error: args.error,
      tick: tick,
    });

    return null;
  },
});

/** Drops a batch of a workspace's index; true when nothing is left, the state row included. */
export const dropBatch = internalMutation({
  args: { workspaceId: v.id("workspaceConfigs") },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    const chunks = await ctx.db
      .query("workspaceSearchChunks")
      .withIndex("by_workspaceId_and_path", (q) =>
        q.eq("workspaceId", args.workspaceId),
      )
      .take(DROP_BATCH);
    const files = await ctx.db
      .query("workspaceSearchFiles")
      .withIndex("by_workspaceId_and_path", (q) =>
        q.eq("workspaceId", args.workspaceId),
      )
      .take(DROP_BATCH);
    for (const row of [...chunks, ...files]) await ctx.db.delete(row._id);
    if (chunks.length > 0 || files.length > 0) return false;
    const state = await stateOf(ctx, args.workspaceId);
    if (state) await ctx.db.delete(state._id);

    return true;
  },
});

export const tick = internalAction({
  // How long this tick waited after one that found no change.
  args: {
    workspaceId: v.id("workspaceConfigs"),
    idleMs: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const workspace = { workspaceId: args.workspaceId };
    const found = await ctx.runQuery(
      internal.workspace.search.target,
      workspace,
    );
    if (!found?.state) return null;
    const { search, state } = found;
    if (!search) {
      while (
        !(await ctx.runMutation(internal.workspace.search.dropBatch, workspace))
      );

      return null;
    }
    const vectors = search.vectors === true && embeddingConfigured();
    const finish = async (fields: {
      seq: number;
      vectors: boolean;
      indexed: boolean;
      delayMs: number;
      files?: number;
      error?: string;
    }): Promise<void> => {
      await ctx.runMutation(internal.workspace.search.finishTick, {
        workspaceId: args.workspaceId,
        fromSeq: state.seq,
        ...fields,
      });
    };
    try {
      const disk = await byeolDisk(
        await workspaceNamespace(found.accountId, args.workspaceId),
      );
      const head = (await disk.headSeq()) ?? 0;
      if (head === state.seq && vectors === state.vectors) {
        await finish({
          seq: state.seq,
          vectors: vectors,
          indexed: false,
          delayMs: Math.min(
            IDLE_MAX_MS,
            Math.max(TICK_MS, (args.idleMs ?? 0) * 2),
          ),
        });

        return null;
      }
      const reindexAll = vectors !== state.vectors;
      const plan =
        (state.seq !== NEVER_INDEXED && !reindexAll
          ? await fedChanges(disk, search.folders, state.seq, state.files)
          : null) ?? (await walkFolders(disk, search.folders, head));
      const result = await indexChanges(ctx, {
        accountId: found.accountId,
        workspaceId: args.workspaceId,
        files: plan.files,
        removed: plan.removed,
        reindexAll: reindexAll,
        vectors: vectors,
        read: async (path) => await disk.read(path, MAX_SEARCH_FILE_BYTES),
      });
      await finish({
        seq: result.done ? plan.to : state.seq,
        vectors: vectors,
        indexed: true,
        delayMs: result.done && !plan.more ? TICK_MS : 0,
        files: result.files,
        ...(plan.error ? { error: plan.error } : {}),
      });
    } catch (error) {
      await finish({
        seq: state.seq,
        vectors: state.vectors,
        indexed: true,
        delayMs: ERROR_BACKOFF_MS,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    return null;
  },
});

export const searchText = internalQuery({
  args: {
    workspaceId: v.id("workspaceConfigs"),
    query: v.string(),
    folder: v.optional(v.string()),
    limit: v.number(),
  },
  returns: v.array(searchHit),
  handler: async (
    ctx,
    args,
  ): Promise<Array<{ path: string; line: number; text: string }>> => {
    const rows = await ctx.db
      .query("workspaceSearchChunks")
      .withSearchIndex("search_text", (q) =>
        q.search("text", args.query).eq("workspaceId", args.workspaceId),
      )
      .take(args.folder ? MAX_SEARCH_RESULTS * 4 : args.limit);

    return inFolder(rows, args.folder)
      .slice(0, args.limit)
      .map((row) => ({ path: row.path, line: row.line, text: row.text }));
  },
});

export const chunksById = internalQuery({
  args: { ids: v.array(v.id("workspaceSearchChunks")) },
  returns: v.array(searchHit),
  handler: async (
    ctx,
    args,
  ): Promise<Array<{ path: string; line: number; text: string }>> => {
    const rows = [];
    for (const id of args.ids) {
      const row = await ctx.db.get(id);
      if (row) rows.push({ path: row.path, line: row.line, text: row.text });
    }

    return rows;
  },
});

export const searchVectors = internalAction({
  args: {
    workspaceId: v.id("workspaceConfigs"),
    query: v.string(),
    folder: v.optional(v.string()),
    limit: v.number(),
  },
  returns: v.array(searchHit),
  handler: async (
    ctx,
    args,
  ): Promise<
    Array<{ path: string; line: number; text: string; score: number }>
  > => {
    const [vector] = await embedTexts([args.query]);
    const found = await ctx.vectorSearch(
      "workspaceSearchChunks",
      "by_embedding",
      {
        vector: vector!,
        limit: args.folder ? 256 : args.limit,
        filter: (q) => q.eq("workspaceId", args.workspaceId),
      },
    );
    const rows = await ctx.runQuery(internal.workspace.search.chunksById, {
      ids: found.map((hit) => hit._id),
    });

    return inFolder(
      rows.map((row, index) => ({ ...row, score: found[index]!._score })),
      args.folder,
    ).slice(0, args.limit);
  },
});

/** The index row a search reports, or null when the workspace has no search. */
export const state = internalQuery({
  args: { workspaceId: v.id("workspaceConfigs") },
  returns: v.union(v.null(), searchState),
  handler: async (ctx, args): Promise<Doc<"workspaceSearchStates"> | null> => {
    return await stateOf(ctx, args.workspaceId);
  },
});

async function deleteFile(
  ctx: MutationCtx,
  workspaceId: Id<"workspaceConfigs">,
  path: string,
): Promise<void> {
  const rows = [
    ...(await ctx.db
      .query("workspaceSearchChunks")
      .withIndex("by_workspaceId_and_path", (q) =>
        q.eq("workspaceId", workspaceId).eq("path", path),
      )
      .collect()),
    ...(await ctx.db
      .query("workspaceSearchFiles")
      .withIndex("by_workspaceId_and_path", (q) =>
        q.eq("workspaceId", workspaceId).eq("path", path),
      )
      .collect()),
  ];
  for (const row of rows) await ctx.db.delete(row._id);
}

async function indexChanges(
  ctx: ActionCtx,
  run: {
    accountId: Id<"accounts">;
    workspaceId: Id<"workspaceConfigs">;
    files: ByeolFile[];
    removed: TickPlan["removed"];
    reindexAll: boolean;
    vectors: boolean;
    read: (path: string) => Promise<Uint8Array | null>;
  },
): Promise<{ done: boolean; files: number }> {
  const indexed = new Map(
    (
      await ctx.runQuery(internal.workspace.search.indexedFiles, {
        workspaceId: run.workspaceId,
      })
    ).map((file) => [file.path, file.stamp]),
  );
  const removed = run.removed([...indexed.keys()]);
  const files = new Set([...indexed.keys(), ...run.files.map((f) => f.path)]);
  for (const path of removed) files.delete(path);
  for (let at = 0; at < removed.length; at += DROP_BATCH)
    await ctx.runMutation(internal.workspace.search.removeFiles, {
      workspaceId: run.workspaceId,
      paths: removed.slice(at, at + DROP_BATCH),
    });
  const changed = run.files.filter(
    (file) => run.reindexAll || indexed.get(file.path) !== file.stamp,
  );
  const started = Date.now();
  for (const [count, file] of changed.entries()) {
    if (count >= TICK_FILE_BUDGET || Date.now() - started > TICK_TIME_BUDGET_MS)
      return { done: false, files: files.size };
    const bytes = await run.read(file.path);
    const text = bytes ? searchableText(bytes) : null;
    const chunks = text ? chunkText(text) : [];
    const embeddings =
      run.vectors && chunks.length > 0
        ? await embedTexts(chunks.map((chunk) => chunk.text))
        : [];
    await ctx.runMutation(internal.workspace.search.saveFile, {
      accountId: run.accountId,
      workspaceId: run.workspaceId,
      path: file.path,
      stamp: file.stamp ?? "",
      chunks: chunks.map((chunk, index) => ({
        ...chunk,
        ...(embeddings[index] ? { embedding: embeddings[index] } : {}),
      })),
    });
  }

  return { done: true, files: files.size };
}

function inFolder<T extends { path: string }>(
  rows: T[],
  folder: string | undefined,
): T[] {
  return folder
    ? rows.filter((row) => inSearchFolders(row.path, [folder]))
    : rows;
}

// The files the commits after `since` touched in the folders, from Byeol's change feed; null when
// the server has no feed that far back, or the index would pass its cap, so the tick walks.
async function fedChanges(
  disk: Awaited<ReturnType<typeof byeolDisk>>,
  folders: string[],
  since: number,
  indexedFiles: number,
): Promise<TickPlan | null> {
  const feed = await disk.changeFeed(since, FEED_LIMIT);
  if (!feed) return null;
  const gone: string[] = [];
  const touched = new Map<string, string[]>();
  const madeDirs: string[] = [];
  for (const change of feed.changes) {
    const path = change.path.replace(/^\/+/, "");
    if (change.change === "removed") gone.push(path);
    else if (change.kind !== "dir") {
      if (!inSearchFolders(path, folders)) continue;
      const parent = path.includes("/")
        ? path.slice(0, path.lastIndexOf("/"))
        : "";
      touched.set(parent, [...(touched.get(parent) ?? []), path]);
    } else if (
      change.change === "created" &&
      folders.some(
        (folder) =>
          inSearchFolders(path, [folder]) || folder.startsWith(`${path}/`),
      )
    )
      madeDirs.push(path);
  }
  const files = new Map<string, ByeolFile>();
  for (const [parent, paths] of touched)
    for (const entry of await disk.entries(parent))
      if (paths.includes(entry.path)) files.set(entry.path, entry);
  for (const dir of madeDirs)
    for (const entry of await disk.list(dir))
      if (inSearchFolders(entry.path, folders)) files.set(entry.path, entry);
  for (const [path, entry] of files)
    if (entry.isFolder || entry.size > MAX_SEARCH_FILE_BYTES) {
      files.delete(path);
      gone.push(path);
    }
  if (indexedFiles + files.size > MAX_SEARCH_FILES) return null;

  return {
    files: [...files.values()],
    removed: (indexed) =>
      indexed.filter((path) =>
        gone.some((dead) => path === dead || path.startsWith(`${dead}/`)),
      ),
    to: feed.to,
    more: feed.more,
  };
}

async function walkFolders(
  disk: Awaited<ReturnType<typeof byeolDisk>>,
  folders: string[],
  head: number,
): Promise<TickPlan> {
  const files = new Map<string, ByeolFile>();
  for (const folder of folders)
    for (const entry of await disk.list(folder === "/" ? "" : folder))
      if (!entry.isFolder && entry.size <= MAX_SEARCH_FILE_BYTES)
        files.set(entry.path, entry);
  const sorted = [...files.values()].sort((a, b) =>
    a.path.localeCompare(b.path),
  );
  const kept = new Set(
    sorted.slice(0, MAX_SEARCH_FILES).map((file) => file.path),
  );

  return {
    files: sorted.slice(0, MAX_SEARCH_FILES),
    removed: (indexed) => indexed.filter((path) => !kept.has(path)),
    to: head,
    more: false,
    ...(sorted.length > MAX_SEARCH_FILES
      ? {
          error: `The search folders hold more than ${MAX_SEARCH_FILES} files; only the first ${MAX_SEARCH_FILES} are indexed`,
        }
      : {}),
  };
}

async function stateOf(
  ctx: { db: QueryCtx["db"] },
  workspaceId: Id<"workspaceConfigs">,
): Promise<Doc<"workspaceSearchStates"> | null> {
  return await ctx.db
    .query("workspaceSearchStates")
    .withIndex("by_workspaceId", (q) => q.eq("workspaceId", workspaceId))
    .unique();
}

// Runs the chain's next tick now: a pending one is replaced, a running one schedules its own.
async function tickNow(
  ctx: MutationCtx,
  state: Doc<"workspaceSearchStates">,
): Promise<void> {
  const pending = state.tick ? await ctx.db.system.get(state.tick) : null;
  if (pending?.state.kind === "inProgress") return;
  if (pending?.state.kind === "pending")
    await ctx.scheduler.cancel(pending._id);
  const tick = await ctx.scheduler.runAfter(0, internal.workspace.search.tick, {
    workspaceId: state.workspaceId,
  });
  await ctx.db.patch(state._id, { tick: tick });
}
