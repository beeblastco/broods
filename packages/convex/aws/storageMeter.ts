"use node";

// A workspace bills the bytes its file system disks hold; one on its own bucket is not listed.

import { v, type Infer } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalAction, type ActionCtx } from "../_generated/server";
import {
  FileSystemDisk,
  fileSystemServer,
  listFileSystemDisks,
  workspaceDiskBase,
} from "../model/fileSystem";
import { DAYS_PER_MONTH } from "../model/pricing";
import { listS3Prefix } from "../model/s3";
import { skillsBucketName } from "../model/skills";
import { filesystemBucketName } from "../model/workspaceFs";
import { workspaceNamespace } from "../model/workspaceRules";

const ACCOUNT_PAGE_SIZE = 100;
const WORKSPACE_PAGE_SIZE = 500;
const BYTES_PER_GB = 1e9;
// Core's `ATTACHMENT_STORE_ROOT` (apps/core/src/shared/media-ticket.ts).
const ATTACHMENT_STORE_ROOT = "attachments/";

const workspaceDisks = v.object({
  workspaceId: v.id("workspaceConfigs"),
  projectId: v.optional(v.id("projects")),
  bytes: v.number(),
});

// The file server answers what every disk holds once for the run; each account gets its workspaces'
// bytes.
export const snapshotAll = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    // One timestamp for all: an action that runs after midnight bills the snapshot's month.
    const snapshotAt = Date.now();
    // Only once a workspace needs it: a deployment with none may have no file server.
    let held: Map<string, number> | undefined;
    let failure: unknown;
    let cursor: string | null = null;
    let isDone = false;
    while (!isDone) {
      const result: {
        page: Id<"accounts">[];
        isDone: boolean;
        continueCursor: string;
      } = await ctx.runQuery(internal.account.budget.listAccountIds, {
        paginationOpts: { numItems: ACCOUNT_PAGE_SIZE, cursor: cursor },
      });
      for (const accountId of result.page) {
        const workspaces: Infer<typeof workspaceDisks>[] = [];
        for (const workspace of await billedWorkspaces(ctx, accountId)) {
          if (!held && !failure) {
            try {
              held = await bytesByNamespace();
            } catch (error) {
              // The rest is still metered: a day that is missed is never billed.
              failure = error;
            }
          }
          if (!held) break;
          workspaces.push({
            ...workspace,
            bytes:
              held.get(
                await workspaceNamespace(accountId, workspace.workspaceId),
              ) ?? 0,
          });
        }
        await ctx.scheduler.runAfter(
          0,
          internal.aws.storageMeter.snapshotAccount,
          {
            accountId: accountId,
            snapshotAt: snapshotAt,
            workspaces: workspaces,
          },
        );
      }
      cursor = result.continueCursor;
      isDone = result.isDone;
    }
    if (failure) throw failure;

    return null;
  },
});

export const snapshotAccount = internalAction({
  args: {
    accountId: v.id("accounts"),
    snapshotAt: v.number(),
    workspaces: v.array(workspaceDisks),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const encoded = encodeURIComponent(args.accountId);
    const filesystem = filesystemBucketName();
    const bundles = process.env.TOOL_BUNDLES_BUCKET_NAME;
    const prefixes: [string, string][] = [
      [filesystem, `${ATTACHMENT_STORE_ROOT}${encoded}/`],
      [skillsBucketName(), `${args.accountId}/`],
    ];
    if (bundles) {
      prefixes.push(
        [bundles, `account-hooks/${encoded}/`],
        [bundles, `account-mcp/${encoded}/`],
      );
    }
    let bytes = 0;
    for (const [bucket, prefix] of prefixes) {
      bytes += await prefixBytes(bucket, prefix);
    }
    const projectBytes = new Map<Id<"projects">, number>();
    const workspaceStorage: {
      projectId: Id<"projects">;
      workspaceId: Id<"workspaceConfigs">;
      storageGbMonths: number;
    }[] = [];
    for (const { projectId, workspaceId, bytes: held } of args.workspaces) {
      bytes += held;
      if (projectId) {
        projectBytes.set(projectId, (projectBytes.get(projectId) ?? 0) + held);
        workspaceStorage.push({
          projectId: projectId,
          workspaceId: workspaceId,
          storageGbMonths: toGbMonths(held),
        });
      }
    }
    await ctx.runMutation(internal.account.budget.record, {
      accountId: args.accountId,
      usage: { storageGbMonths: toGbMonths(bytes) },
      at: args.snapshotAt,
      projectStorage: [...projectBytes].map(([projectId, held]) => ({
        projectId: projectId,
        storageGbMonths: toGbMonths(held),
      })),
      workspaceStorage: workspaceStorage,
    });

    return null;
  },
});

async function billedWorkspaces(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
): Promise<
  { workspaceId: Id<"workspaceConfigs">; projectId?: Id<"projects"> }[]
> {
  const workspaces: {
    workspaceId: Id<"workspaceConfigs">;
    projectId?: Id<"projects">;
  }[] = [];
  let cursor: string | null = null;
  let isDone = false;
  while (!isDone) {
    const result: {
      page: typeof workspaces;
      isDone: boolean;
      continueCursor: string;
    } = await ctx.runQuery(internal.account.budget.listWorkspaces, {
      accountId: accountId,
      paginationOpts: { numItems: WORKSPACE_PAGE_SIZE, cursor: cursor },
    });
    workspaces.push(...result.page);
    cursor = result.continueCursor;
    isDone = result.isDone;
  }

  return workspaces;
}

// One listing for all; only a disk the file server never measured is asked on its own.
async function bytesByNamespace(): Promise<Map<string, number>> {
  const server = fileSystemServer();
  const { disks, usage } = await listFileSystemDisks(server, "", true);
  const held = new Map<string, number>();
  for (const id of disks) {
    const base = workspaceDiskBase(id);
    if (!base) continue;
    const bytes =
      usage[id]?.bytes ?? (await new FileSystemDisk(server, id).bytes()) ?? 0;
    held.set(base, (held.get(base) ?? 0) + bytes);
  }

  return held;
}

async function prefixBytes(bucket: string, prefix: string): Promise<number> {
  let bytes = 0;
  for (const object of await listS3Prefix(bucket, prefix)) {
    bytes += object.size ?? 0;
  }

  return bytes;
}

function toGbMonths(bytes: number): number {
  return bytes / BYTES_PER_GB / DAYS_PER_MONTH;
}
