"use node";

// A workspace bills the bytes its Byeol disks hold; one on its own bucket is not listed.

import { v, type Infer } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalAction, type ActionCtx } from "../_generated/server";
import {
  ByeolDisk,
  byeolServer,
  listByeolDisks,
  workspaceDiskBase,
} from "../model/byeol";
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
  diskIds: v.array(v.string()),
});

// Byeol lists its disks once for the run; each account gets only the disks of its workspaces.
export const snapshotAll = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    // One timestamp for all: an action that runs after midnight bills the snapshot's month.
    const snapshotAt = Date.now();
    // Only once a workspace needs it: a deployment with none may have no Byeol server.
    let disks: Map<string, string[]> | undefined;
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
          disks ??= disksByNamespace(
            (await listByeolDisks(byeolServer())).disks,
          );
          workspaces.push({
            ...workspace,
            diskIds:
              disks.get(
                await workspaceNamespace(accountId, workspace.workspaceId),
              ) ?? [],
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
    const workspaceBytes: {
      workspaceId: Id<"workspaceConfigs">;
      bytes: number;
    }[] = [];
    const workspaceStorage: {
      projectId: Id<"projects">;
      workspaceId: Id<"workspaceConfigs">;
      storageGbMonths: number;
    }[] = [];
    for (const { projectId, workspaceId, diskIds } of args.workspaces) {
      let held = 0;
      for (const id of diskIds)
        held += (await new ByeolDisk(byeolServer(), id).bytes()) ?? 0;
      bytes += held;
      workspaceBytes.push({ workspaceId: workspaceId, bytes: held });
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
    if (workspaceBytes.length > 0)
      await ctx.runMutation(internal.workspace.usage.recordSnapshots, {
        accountId: args.accountId,
        at: args.snapshotAt,
        workspaces: workspaceBytes,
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

function disksByNamespace(diskIds: readonly string[]): Map<string, string[]> {
  const grouped = new Map<string, string[]>();
  for (const id of diskIds) {
    const base = workspaceDiskBase(id);
    if (base) grouped.set(base, [...(grouped.get(base) ?? []), id]);
  }

  return grouped;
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
