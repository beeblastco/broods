"use node";

import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalAction } from "../_generated/server";
import {
  ByeolDisk,
  byeolServer,
  listByeolDisks,
  orphanRepoDisks,
  orphanWorkspaceDisks,
  type ByeolDiskSummary,
} from "../model/byeol";
import { workspaceNamespace } from "../model/workspaceRules";
import { workspaceStorageValidator } from "../workspace/files";
import {
  deleteWorkspacePath,
  listWorkspaceFiles,
  purgeWorkspaceFilesystem,
  renameWorkspacePath,
  undeleteWorkspaceFilesystem,
  uploadWorkspaceFile,
  withStorageAccess,
  workspaceDisk,
  workspacePathDisk,
  workspaceFileDownloadUrl,
  type WorkspaceFileEntry,
} from "../model/workspaceFs";

// A disk is deleted as an orphan only when two sweeps this far apart both saw it orphaned.
const ORPHAN_CONFIRM_MS = 24 * 60 * 60 * 1000;
const PURGE_ATTEMPTS = 6;
const PURGE_FIRST_RETRY_MS = 60_000;
const WORKSPACE_PAGE_SIZE = 500;

// Per-workspace storage, so an own bucket's disk gets that bucket's keys.
const workspaceRef = {
  accountId: v.id("accounts"),
  workspaceId: v.id("workspaceConfigs"),
  storage: v.optional(workspaceStorageValidator),
};

const skipped = v.array(v.object({ key: v.string(), reason: v.string() }));
const diskSummary = v.object({
  bytes: v.number(),
  inodes: v.number(),
  writers: v.number(),
  exclusiveWriter: v.boolean(),
  inStore: v.boolean(),
  pendingUploads: v.optional(v.number()),
  notMirrored: v.optional(skipped),
  notMirroredCount: v.optional(v.number()),
  notImported: v.optional(skipped),
  notImportedCount: v.optional(v.number()),
  import: v.optional(
    v.object({
      state: v.union(
        v.literal("listing"),
        v.literal("copying"),
        v.literal("complete"),
      ),
      files: v.number(),
      bytes: v.number(),
      filesDone: v.number(),
      bytesDone: v.number(),
      errorCount: v.number(),
      verifiedAt: v.optional(v.string()),
      sourceDeleted: v.optional(v.number()),
    }),
  ),
});

const fileEntry = v.object({
  path: v.string(),
  name: v.string(),
  isFolder: v.boolean(),
  sizeBytes: v.optional(v.number()),
  updatedAt: v.optional(v.string()),
});

export const list = internalAction({
  args: workspaceRef,
  returns: v.array(fileEntry),
  handler: async (ctx, args): Promise<WorkspaceFileEntry[]> => {
    return await listWorkspaceFiles(await withStorageAccess(ctx, args));
  },
});

export const upload = internalAction({
  args: {
    ...workspaceRef,
    path: v.string(),
    contentBase64: v.string(),
    contentType: v.optional(v.string()),
  },
  returns: fileEntry,
  handler: async (ctx, args): Promise<WorkspaceFileEntry> => {
    return await uploadWorkspaceFile(await withStorageAccess(ctx, args), {
      path: args.path,
      contentBase64: args.contentBase64,
    });
  },
});

export const downloadUrl = internalAction({
  args: { ...workspaceRef, path: v.string() },
  returns: v.string(),
  handler: async (ctx, args): Promise<string> => {
    return await workspaceFileDownloadUrl(
      ctx,
      await withStorageAccess(ctx, args),
      args.path,
    );
  },
});

export const removePath = internalAction({
  args: { ...workspaceRef, path: v.string() },
  returns: v.number(),
  handler: async (ctx, args): Promise<number> => {
    return await deleteWorkspacePath(
      await withStorageAccess(ctx, args),
      args.path,
    );
  },
});

// One action for the whole batch: a bad or missing path is its own row, never the batch's error.
export const removePaths = internalAction({
  args: { ...workspaceRef, paths: v.array(v.string()) },
  returns: v.array(
    v.object({
      path: v.string(),
      deleted: v.boolean(),
      error: v.optional(v.string()),
    }),
  ),
  handler: async (
    ctx,
    { paths, ...ref },
  ): Promise<{ path: string; deleted: boolean; error?: string }[]> => {
    const access = await withStorageAccess(ctx, ref);
    const results: { path: string; deleted: boolean; error?: string }[] = [];
    for (const path of paths) {
      try {
        const removed = await deleteWorkspacePath(access, path);
        results.push(
          removed > 0
            ? { path: path, deleted: true }
            : { path: path, deleted: false, error: "not found" },
        );
      } catch (error) {
        results.push({
          path: path,
          deleted: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return results;
  },
});

// To Byeol's trash, undoable for 7 days; `purge` deletes the disks now.
export const purge = internalAction({
  args: { ...workspaceRef, purge: v.optional(v.boolean()) },
  returns: v.number(),
  handler: async (ctx, { purge, ...ref }): Promise<number> => {
    return await purgeWorkspaceFilesystem(ref, { purge: purge });
  },
});

export const undelete = internalAction({
  args: workspaceRef,
  returns: v.number(),
  handler: async (ctx, args): Promise<number> => {
    return await undeleteWorkspaceFilesystem(args);
  },
});

// For a workspace whose record is already gone: Convex never retries an action, so this does,
// doubling the wait each time. The daily sweep catches a disk that outlasts every attempt.
export const purgeDeleted = internalAction({
  args: {
    accountId: v.id("accounts"),
    workspaceId: v.id("workspaceConfigs"),
    attempt: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const attempt = args.attempt ?? 1;
    try {
      await purgeWorkspaceFilesystem(args);
    } catch (error) {
      if (attempt >= PURGE_ATTEMPTS) throw error;
      await ctx.scheduler.runAfter(
        PURGE_FIRST_RETRY_MS * 2 ** (attempt - 1),
        internal.aws.workspaceFiles.purgeDeleted,
        {
          accountId: args.accountId,
          workspaceId: args.workspaceId,
          attempt: attempt + 1,
        },
      );
    }

    return null;
  },
});

// Disks are listed before workspaces and repos: a disk is made only for a row that exists, so one
// made during the sweep has its row in the second list. A disk is deleted, to Byeol's trash, only
// when the sweep `confirm` names it, scheduled a day after the sweep that first saw it.
export const sweepOrphanDisks = internalAction({
  args: { confirm: v.optional(v.array(v.string())) },
  returns: v.number(),
  handler: async (ctx, { confirm }): Promise<number> => {
    const server = byeolServer();
    const { disks: diskIds } = await listByeolDisks(server);
    const live = new Set<string>();
    let cursor: string | null = null;
    let isDone = false;
    while (!isDone) {
      const result: {
        page: {
          accountId: Id<"accounts">;
          workspaceId: Id<"workspaceConfigs">;
        }[];
        isDone: boolean;
        continueCursor: string;
      } = await ctx.runQuery(internal.workspace.configs.listIdsPage, {
        paginationOpts: { numItems: WORKSPACE_PAGE_SIZE, cursor: cursor },
      });
      for (const { accountId, workspaceId } of result.page)
        live.add(await workspaceNamespace(accountId, workspaceId));
      cursor = result.continueCursor;
      isDone = result.isDone;
    }
    const repoDisks = new Set<string>();
    cursor = null;
    isDone = false;
    while (!isDone) {
      const result: {
        page: string[];
        isDone: boolean;
        continueCursor: string;
      } = await ctx.runQuery(internal.git.repos.listDiskIdsPage, {
        paginationOpts: { numItems: WORKSPACE_PAGE_SIZE, cursor: cursor },
      });
      for (const diskId of result.page) repoDisks.add(diskId);
      cursor = result.continueCursor;
      isDone = result.isDone;
    }
    const orphans = [
      ...orphanWorkspaceDisks(diskIds, live),
      ...orphanRepoDisks(diskIds, repoDisks),
    ];
    if (confirm === undefined) {
      if (orphans.length > 0)
        await ctx.scheduler.runAfter(
          ORPHAN_CONFIRM_MS,
          internal.aws.workspaceFiles.sweepOrphanDisks,
          { confirm: orphans },
        );

      return 0;
    }
    const seen = new Set(confirm);
    let deleted = 0;
    for (const id of orphans.filter((orphan): boolean => seen.has(orphan))) {
      try {
        await new ByeolDisk(server, id).destroy();
        deleted++;
      } catch (error) {
        console.warn(`orphan disk ${id} was not deleted`, error);
      }
    }

    return deleted;
  },
});

// Lists an own bucket now: the disk takes what changed there without waiting for its next listing.
export const relist = internalAction({
  args: workspaceRef,
  returns: v.union(v.null(), diskSummary),
  handler: async (ctx, args): Promise<ByeolDiskSummary | null> => {
    return await (
      await workspaceDisk(await withStorageAccess(ctx, args))
    ).relist();
  },
});

// For the HTTP routes, which read the disk themselves but cannot mint an own bucket's keys:
// the disk `path` lives on, an isolated folder's own when it is in one.
export const attach = internalAction({
  args: { ...workspaceRef, path: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { path, ...ref }): Promise<null> => {
    const access = await withStorageAccess(ctx, ref);
    if (path === undefined) await workspaceDisk(access);
    else await workspacePathDisk(access, path);

    return null;
  },
});

export const renamePath = internalAction({
  args: { ...workspaceRef, path: v.string(), newPath: v.string() },
  returns: v.number(),
  handler: async (ctx, args): Promise<number> => {
    return await renameWorkspacePath(
      await withStorageAccess(ctx, args),
      args.path,
      args.newPath,
    );
  },
});
