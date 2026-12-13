"use node";
// Operator-only: managed workspaces' files from before Byeol, imported into their disks.
// Runbook: apps/docs/docs/internals/storage.md, Cutover import. On no account route.

import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalAction, type ActionCtx } from "../_generated/server";
import { platformBucketKeys } from "../model/aws";
import {
  ByeolDisk,
  byeolDisk,
  byeolServer,
  importLegacyFilesWith,
  listByeolDisks,
  workspaceDiskBase,
  workspaceDiskIds,
  type ByeolImportProgress,
  type ByeolImportReport,
} from "../model/byeol";
import { ClientError } from "../model/clientError";
import { workspaceNamespace } from "../model/workspaceRules";

const WORKSPACE_PAGE_SIZE = 100;

importLegacyFilesWith(platformBucketKeys);

const workspaceArgs = {
  accountId: v.id("accounts"),
  workspaceId: v.id("workspaceConfigs"),
};
const skipped = v.object({ key: v.string(), reason: v.string() });
const reportValidator = v.object({
  disk: v.string(),
  verified: v.boolean(),
  files: v.number(),
  bytes: v.number(),
  matched: v.number(),
  mismatched: v.array(skipped),
  mismatched_count: v.number(),
});

/** Makes one managed workspace's disk, or every one's a page at a time, over its old files. */
export const start = internalAction({
  args: {
    accountId: v.optional(v.id("accounts")),
    workspaceId: v.optional(v.id("workspaceConfigs")),
    cursor: v.optional(v.string()),
  },
  returns: v.number(),
  handler: async (ctx, args): Promise<number> => {
    if (!process.env.LEGACY_WORKSPACE_BUCKET)
      throw new ClientError(
        "Set LEGACY_WORKSPACE_BUCKET on Convex and core first",
        "conflict",
      );
    if (args.accountId && args.workspaceId) {
      await managedWorkspace(ctx, args.accountId, args.workspaceId);
      await (
        await byeolDisk(
          await workspaceNamespace(args.accountId, args.workspaceId),
        )
      ).create();

      return 1;
    }
    const result = await ctx.runQuery(internal.workspace.configs.listIdsPage, {
      paginationOpts: {
        numItems: WORKSPACE_PAGE_SIZE,
        cursor: args.cursor ?? null,
      },
    });
    let started = 0;
    for (const { accountId, workspaceId, managed } of result.page) {
      if (!managed) continue;
      await (
        await byeolDisk(await workspaceNamespace(accountId, workspaceId))
      ).create();
      started++;
    }
    if (!result.isDone)
      await ctx.scheduler.runAfter(0, internal.workspace.legacyImport.start, {
        cursor: result.continueCursor,
      });

    return started;
  },
});

/** Each of the workspace's disks and its import, null for one that imports nothing. */
export const status = internalAction({
  args: workspaceArgs,
  returns: v.array(
    v.object({
      disk: v.string(),
      import: v.union(
        v.null(),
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
    }),
  ),
  handler: async (
    ctx,
    args,
  ): Promise<{ disk: string; import: ByeolImportProgress | null }[]> => {
    const disks = await workspaceDisks(ctx, args.accountId, args.workspaceId);

    return await Promise.all(
      disks.map(async (disk) => ({
        disk: disk.id,
        import: (await disk.summary())?.import ?? null,
      })),
    );
  },
});

/** Checks every copy against its old object; changes nothing. */
export const verify = internalAction({
  args: workspaceArgs,
  returns: v.array(reportValidator),
  handler: async (
    ctx,
    args,
  ): Promise<(ByeolImportReport & { disk: string })[]> => {
    return await verifyAll(ctx, args.accountId, args.workspaceId);
  },
});

/**
 * Deletes the workspace's old objects, only once every disk's import verifies. Never runs on
 * its own: an operator names each workspace. Answers the objects deleted per disk.
 */
export const deleteSource = internalAction({
  args: workspaceArgs,
  returns: v.array(v.object({ disk: v.string(), deleted: v.number() })),
  handler: async (ctx, args): Promise<{ disk: string; deleted: number }[]> => {
    const workspace = await managedWorkspace(
      ctx,
      args.accountId,
      args.workspaceId,
    );
    // The base disk's import holds the isolated folders too: their own disks may not exist yet.
    if (workspace.config?.isolation)
      throw new ClientError(
        "This workspace is isolated: its folders' disks import their old files when first made, so delete its old objects by hand once every folder's disk verifies",
        "conflict",
      );
    const reports = await verifyAll(ctx, args.accountId, args.workspaceId);
    const failed = reports.filter((report): boolean => !report.verified);
    if (reports.length === 0 || failed.length > 0)
      throw new ClientError(
        reports.length === 0
          ? "The workspace imported nothing"
          : `The import does not verify on ${failed.map((report) => report.disk).join(", ")}`,
        "conflict",
      );
    const server = byeolServer();
    const deleted: { disk: string; deleted: number }[] = [];
    for (const report of reports)
      deleted.push({
        disk: report.disk,
        deleted: await new ByeolDisk(server, report.disk).deleteImportSource(),
      });

    return deleted;
  },
});

// Byeol keeps import keys in memory and STS keys last an hour: every unfinished copy gets new ones.
export const refreshKeys = internalAction({
  args: {},
  returns: v.number(),
  handler: async (): Promise<number> => {
    if (!process.env.LEGACY_WORKSPACE_BUCKET) return 0;
    const server = byeolServer();
    const { disks } = await listByeolDisks(server);
    let refreshed = 0;
    for (const id of disks.filter((disk) => workspaceDiskBase(disk) !== null))
      if (await new ByeolDisk(server, id).refreshImport()) refreshed++;

    return refreshed;
  },
});

async function managedWorkspace(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  workspaceId: Id<"workspaceConfigs">,
): Promise<Doc<"workspaceConfigs">> {
  const workspace = await ctx.runQuery(internal.workspace.configs.getById, {
    accountId: accountId,
    workspaceId: workspaceId,
  });
  if (!workspace) throw new ClientError("Workspace not found", "not_found");
  if (workspace.config?.storage?.bucket)
    throw new ClientError(
      "The workspace is in its own bucket: it never had files in the platform bucket",
      "conflict",
    );

  return workspace;
}

async function verifyAll(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  workspaceId: Id<"workspaceConfigs">,
): Promise<(ByeolImportReport & { disk: string })[]> {
  const reports: (ByeolImportReport & { disk: string })[] = [];
  for (const disk of await workspaceDisks(ctx, accountId, workspaceId)) {
    if (!(await disk.summary())?.import) continue;
    reports.push({ disk: disk.id, ...(await disk.verifyImport()) });
  }

  return reports;
}

async function workspaceDisks(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  workspaceId: Id<"workspaceConfigs">,
): Promise<ByeolDisk[]> {
  await managedWorkspace(ctx, accountId, workspaceId);
  const server = byeolServer();
  const { disks } = await listByeolDisks(server);

  return workspaceDiskIds(
    await workspaceNamespace(accountId, workspaceId),
    disks,
  ).map((id) => new ByeolDisk(server, id));
}
