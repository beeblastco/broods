"use node";

import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalAction, type ActionCtx } from "../_generated/server";
import { terminateReservedInstances } from "../config/routes/shared";
import { reservedBy } from "../model/cliSyncResources";
import {
  destroyFileSystemWorkspace,
  FileSystemDisk,
  fileSystemServer,
  listFileSystemDisks,
  orphanWorkspaceDisks,
  undeleteFileSystemWorkspace,
  workspaceDiskIds,
  type FileSystemDiskSummary,
} from "../model/fileSystem";
import {
  ATTEMPT_MS,
  normalizeWorkspaceConfig,
  PURGE_FIRST_RETRY_MS,
  workspaceNamespace,
  type WorkspaceSaves,
} from "../model/workspaceRules";
import { ownWorkspace, workspaceConfigDoc } from "../workspace/configs";
import { workspaceStorageValidator } from "../workspace/files";
import {
  deleteWorkspacePath,
  listWorkspaceFiles,
  renameWorkspacePath,
  uploadWorkspaceFile,
  withStorageAccess,
  workspaceDisk,
  workspacePathDisk,
  workspaceFileDownloadPath,
  type WorkspaceFileEntry,
} from "../model/workspaceFs";

// A disk is deleted as an orphan only when two sweeps this far apart both saw it orphaned.
const ORPHAN_CONFIRM_MS = 24 * 60 * 60 * 1000;
// Doubling from a minute, the last look is two hours after the delete: a run lives 90 minutes.
const PURGE_PASSES = 8;
const WORKSPACE_PAGE_SIZE = 500;

// Per-workspace storage, so an own bucket's disk gets that bucket's keys.
const workspaceRef = {
  accountId: v.id("accounts"),
  workspaceId: v.id("workspaceConfigs"),
  storage: v.optional(workspaceStorageValidator),
};

const disksOfDelete = {
  ...ownWorkspace,
  /** Unset once the row is gone for good. */
  fence: v.optional(v.number()),
  purge: v.optional(v.boolean()),
};

interface DisksOfDelete {
  accountId: Id<"accounts">;
  workspaceId: Id<"workspaceConfigs">;
  fence?: number;
  purge?: boolean;
}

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
  isolated: v.optional(v.literal(true)),
  sizeBytes: v.optional(v.number()),
  updatedAt: v.optional(v.string()),
});

export const list = internalAction({
  args: {
    ...workspaceRef,
    prefix: v.optional(v.string()),
    shallow: v.optional(v.boolean()),
  },
  returns: v.array(fileEntry),
  handler: async (
    ctx,
    { prefix, shallow, ...ref },
  ): Promise<WorkspaceFileEntry[]> => {
    return await listWorkspaceFiles(await withStorageAccess(ctx, ref), {
      prefix: prefix,
      shallow: shallow,
    });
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

export const downloadPath = internalAction({
  args: { ...workspaceRef, path: v.string() },
  returns: v.string(),
  handler: async (ctx, args): Promise<string> => {
    return await workspaceFileDownloadPath(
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

/**
 * Puts the workspace's `storage.saves`, as it is now, in force on `disk`, or on every disk it has.
 * The next try is scheduled first, and called off only once every disk took what the workspace
 * still asks for.
 */
export const applySaves = internalAction({
  args: {
    ...ownWorkspace,
    attempt: v.optional(v.number()),
    disk: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { attempt = 1, disk, ...ref }): Promise<null> => {
    const next =
      attempt < PURGE_PASSES
        ? await ctx.scheduler.runAfter(
            PURGE_FIRST_RETRY_MS * 2 ** (attempt - 1),
            internal.aws.workspaceFiles.applySaves,
            { ...ref, disk: disk, attempt: attempt + 1 },
          )
        : undefined;
    const asked = async (): Promise<WorkspaceSaves | null> => {
      const workspace: Doc<"workspaceConfigs"> | null = await ctx.runQuery(
        internal.workspace.configs.getById,
        ref,
      );

      return (
        workspace &&
        (normalizeWorkspaceConfig(workspace.config).storage.saves ?? "safe")
      );
    };
    const saves = await asked();
    if (saves) {
      const namespace = await workspaceNamespace(
        ref.accountId,
        ref.workspaceId,
      );
      const server = fileSystemServer();
      const disks = disk
        ? [disk]
        : (await listFileSystemDisks(server, namespace)).disks;
      for (const id of workspaceDiskIds(namespace, disks))
        await new FileSystemDisk(server, id).setSaves(saves);
    }
    // A change made meanwhile has a call of its own, which this one may have undone.
    if (next && (await asked()) === saves) await ctx.scheduler.cancel(next);

    return null;
  },
});

/**
 * Deletes a workspace's disks for the delete or purge that gave `fence`, and with a purge its row.
 * Answers whether that delete still stands.
 */
export const deleteDisks = internalAction({
  args: disksOfDelete,
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => await deleteAll(ctx, args),
});

/**
 * Takes a workspace out of the trash with its files. It is live again only once every disk is back
 * under this restore's fence, so no request of an earlier delete still does anything.
 */
export const restore = internalAction({
  args: ownWorkspace,
  returns: workspaceConfigDoc,
  handler: async (ctx, ref): Promise<Doc<"workspaceConfigs">> => {
    const { fence, before, disks } = await ctx.runMutation(
      internal.workspace.configs.beginRestore,
      ref,
    );
    const attempt = { ...ref, fence: fence };
    try {
      await undeleteFileSystemWorkspace(
        await workspaceNamespace(ref.accountId, ref.workspaceId),
        { fence: fence, before: before, expected: disks },
      );

      return await ctx.runMutation(internal.workspace.configs.publish, attempt);
    } catch (error) {
      await ctx.runMutation(internal.workspace.configs.giveUp, attempt);
      throw error;
    }
  },
});

// Every pass looks again, as a run admitted before the delete may still make a disk; it ends early,
// and ends no sandbox, once a later call has the workspace. A purge has no last pass while its row
// is there. The daily sweep catches a disk that outlasts every pass.
export const purgeDeleted = internalAction({
  args: { ...disksOfDelete, attempt: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const { attempt = 1, ...of } = args;
    const { purge: _purge, ...claim } = of;
    const isLast = attempt >= PURGE_PASSES;
    const goOn = (afterMs: number): Promise<Id<"_scheduled_functions">> =>
      ctx.scheduler.runAfter(
        afterMs,
        internal.aws.workspaceFiles.purgeDeleted,
        { ...of, attempt: attempt + 1 },
      );
    // For an action that dies on the way, and only once it must be dead.
    const fallback = await goOn(ATTEMPT_MS);
    let goesOn = true;
    try {
      const namespace = await workspaceNamespace(of.accountId, of.workspaceId);
      await terminateReservedInstances(
        ctx,
        of.accountId,
        (instance) => reservedBy(instance, { namespace: namespace }),
        () =>
          ctx.runMutation(internal.workspace.configs.claimDelete, {
            ...claim,
            disks: 0,
          }),
      ).catch((error: unknown): void => {
        // Writes that could not be saved are waited for, but not for good.
        if (!of.purge && !isLast) throw error;
      });
      goesOn = (await deleteAll(ctx, of)) && !isLast;
    } catch (error) {
      if (isLast && !of.purge) {
        await ctx.scheduler.cancel(fallback);
        throw error;
      }
      console.warn(`disks of workspace ${args.workspaceId} remain`, error);
    }
    if (goesOn)
      await goOn(
        PURGE_FIRST_RETRY_MS * 2 ** (Math.min(attempt, PURGE_PASSES) - 1),
      );
    await ctx.scheduler.cancel(fallback);

    return null;
  },
});

// Disks are listed before workspaces: a disk is made only for a workspace that exists, so one
// made during the sweep has its record in the second list. A disk is deleted, to the file server's
// trash, only when the sweep `confirm` names it, scheduled a day after the sweep that first saw it.
// A disk names no deployment, so only an operator who knows the server is this one's turns it on.
export const sweepOrphanDisks = internalAction({
  args: { confirm: v.optional(v.array(v.string())) },
  returns: v.number(),
  handler: async (ctx, { confirm }): Promise<number> => {
    if (process.env.FILE_SYSTEM_SWEEP_ORPHAN_DISKS !== "true") return 0;
    const server = fileSystemServer();
    const { disks: diskIds } = await listFileSystemDisks(server);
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
    const orphans = orphanWorkspaceDisks(diskIds, live);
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
        await new FileSystemDisk(server, id).destroy();
        deleted++;
      } catch (error) {
        console.warn(`orphan workspace disk ${id} was not deleted`, error);
      }
    }

    return deleted;
  },
});

// Lists an own bucket now: the disk takes what changed there without waiting for its next listing.
export const relist = internalAction({
  args: workspaceRef,
  returns: v.union(v.null(), diskSummary),
  handler: async (ctx, args): Promise<FileSystemDiskSummary | null> => {
    return await (
      await workspaceDisk(await withStorageAccess(ctx, args), true)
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
    const disk =
      path === undefined
        ? await workspaceDisk(access)
        : (await workspacePathDisk(access, path)).disk;
    // A managed disk has nothing to attach, only old files that may still have to be listed.
    await disk.openImport(() => disk.create());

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

// The row is asked after the disks were listed, so none made since a restore is ever deleted.
async function deleteAll(
  ctx: ActionCtx,
  { purge, ...of }: DisksOfDelete,
): Promise<boolean> {
  const claim = (disks: number): Promise<boolean> =>
    ctx.runMutation(internal.workspace.configs.claimDelete, {
      ...of,
      disks: disks,
    });
  let stands = false;
  const deleted = await destroyFileSystemWorkspace(
    await workspaceNamespace(of.accountId, of.workspaceId),
    {
      purge: purge,
      fence: of.fence,
      onlyIf: async (): Promise<boolean> => (stands = await claim(0)),
    },
  );
  if (stands && !purge) stands = await claim(deleted);
  const { fence, ...ref } = of;
  if (stands && purge && fence !== undefined)
    await ctx.runMutation(internal.workspace.configs.finishPurge, {
      ...ref,
      fence: fence,
    });

  return stands;
}
