"use node";
// Operator-only: managed workspaces' files from before the file system, imported into their disks.
// Runbook: apps/docs/docs/internals/storage.md, Cutover import. On no account route.

import { v, type Infer } from "convex/values";
import { z } from "zod/mini";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalAction, type ActionCtx } from "../_generated/server";
import { decryptAgentConfig } from "../config/routes/agents";
import { accountCipherForAction } from "../config/routes/shared";
import { diskLimits } from "../model/diskLimits";
import { platformBucketKeys } from "../model/aws";
import {
  assertNoOldFiles,
  FileSystemDisk,
  fileSystemDisk,
  fileSystemDiskId,
  fileSystemServer,
  importLegacyFilesWith,
  isolatedFolderCandidates,
  legacyStore,
  listFileSystemDisks,
  workspaceDiskBase,
  workspaceDiskIds,
  type FileSystemImportProgress,
  type FileSystemImportReport,
  type FileSystemImportSkips,
} from "../model/fileSystem";
import { partitionAlias } from "../model/channelRules";
import { ClientError } from "../model/clientError";
import { listS3Folders } from "../model/s3";
import { parseOr } from "../model/storedJson";
import {
  normalizeFilesystemNamespace,
  workspaceNamespace,
  type WorkspaceConfig,
} from "../model/workspaceRules";

const WORKSPACE_PAGE_SIZE = 100;
const FOLDER_PAGE_SIZE = 300;
const LISTS_AT_ONCE = 8;
// Leaves an action the time to make a page of disks.
const SEARCH_MS = 5 * 60_000;
/** Core's USER_PARTITION_ALIAS: where a user token's conversations have their folders. */
const USER_FOLDER = "users";
const PARTITIONED_CHANNEL = z.looseObject({
  partition: z.looseObject({ alias: partitionAlias }),
});

importLegacyFilesWith(platformBucketKeys, listS3Folders);

const workspaceArgs = {
  accountId: v.id("accounts"),
  workspaceId: v.id("workspaceConfigs"),
};
/** `failed` names the workspaces and folders (`start`) or disks (`refreshKeys`) to run again. */
const importRun = v.object({
  done: v.number(),
  failed: v.array(v.object({ name: v.string(), reason: v.string() })),
});
const skipped = v.object({ key: v.string(), reason: v.string() });
type ImportRun = Infer<typeof importRun>;

interface ImportStatus {
  disks: {
    disk: string;
    folder: string | null;
    import: (FileSystemImportProgress & FileSystemImportSkips) | null;
  }[];
  waiting: string[];
  unowned: string[];
  unnamed: number;
}

const reportValidator = v.object({
  disk: v.string(),
  verified: v.boolean(),
  files: v.number(),
  bytes: v.number(),
  matched: v.number(),
  mismatched: v.array(skipped),
  mismatched_count: v.number(),
  left_out: v.optional(v.array(skipped)),
  left_out_count: v.optional(v.number()),
});

/**
 * Makes one managed workspace's disks over its old files: its shared one, then each isolated
 * folder's own. With no workspace, every one's. `cursor` is where the call before stopped: a
 * page of workspaces, or with a workspace its last folder (empty: only the folders). Those run as
 * calls of their own, so `failed` does not hold what fails there: `status` shows it.
 */
export const start = internalAction({
  args: {
    accountId: v.optional(v.id("accounts")),
    workspaceId: v.optional(v.id("workspaceConfigs")),
    cursor: v.optional(v.string()),
  },
  returns: importRun,
  handler: async (ctx, args): Promise<ImportRun> => {
    if (!process.env.LEGACY_WORKSPACE_BUCKET)
      throw new ClientError(
        "Set LEGACY_WORKSPACE_BUCKET on Convex and core first",
        "conflict",
      );
    await assertNoOldFiles();
    if (args.accountId && args.workspaceId)
      return await startWorkspace(
        ctx,
        args.accountId,
        args.workspaceId,
        args.cursor,
      );
    const result = await ctx.runQuery(internal.workspace.configs.listIdsPage, {
      paginationOpts: {
        numItems: WORKSPACE_PAGE_SIZE,
        cursor: args.cursor ?? null,
      },
    });
    // First, so a page that outlives its action stops no other.
    if (!result.isDone)
      await ctx.scheduler.runAfter(0, internal.workspace.legacyImport.start, {
        cursor: result.continueCursor,
      });

    return await eachDisk(
      result.page
        .filter(({ managed, trashed }): boolean => managed && !trashed)
        .map(({ accountId, workspaceId }) => ({
          name: workspaceId,
          run: async (): Promise<boolean> => {
            await createDisk(ctx, accountId, workspaceId);
            await ctx.scheduler.runAfter(
              0,
              internal.workspace.legacyImport.start,
              { accountId: accountId, workspaceId: workspaceId, cursor: "" },
            );

            return true;
          },
        })),
    );
  },
});

/**
 * Each of the workspace's disks, the isolated folder it holds (null for the shared one) and its
 * import, null for one that imports nothing. No disk holds the old files of the folders in
 * `waiting`, which `start` or its owner's first open makes, or in `unowned`, which nobody opens.
 * `unnamed` counts an own bucket's folders past the 1,000 the file server names per disk.
 */
export const status = internalAction({
  args: workspaceArgs,
  returns: v.object({
    disks: v.array(
      v.object({
        disk: v.string(),
        folder: v.union(v.string(), v.null()),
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
            errors: v.array(skipped),
            leftOut: v.array(skipped),
            leftOutCount: v.number(),
            verifiedAt: v.optional(v.string()),
            sourceDeleted: v.optional(v.number()),
          }),
        ),
      }),
    ),
    waiting: v.array(v.string()),
    unowned: v.array(v.string()),
    unnamed: v.number(),
  }),
  handler: async (ctx, args): Promise<ImportStatus> => {
    const { accountId, workspaceId } = args;
    const workspace = await workspaceRow(ctx, accountId, workspaceId);
    const disks = await workspaceDisks(accountId, workspaceId);
    const namespace = await workspaceNamespace(accountId, workspaceId);
    const { labels } = await listFileSystemDisks(fileSystemServer(), namespace);
    const made = new Set(disks.map((disk) => disk.id));
    const owned = await ownedFolders(ctx, accountId);
    const waiting: string[] = [];
    const unowned: string[] = [];
    const folders = new Set<string>();
    let unnamed = 0;
    // An own bucket imports nothing: its disks say which folders they hide.
    if (workspace.config?.storage?.bucket)
      for (const disk of disks) {
        const hidden = await disk.privateFolders();
        unnamed += hidden.count - hidden.folders.length;
        for (const folder of hidden.folders)
          folders.add(`${labels[disk.id] ?? ""}${folder.replace(/\/$/, "")}`);
      }
    else
      for (const folder of await oldPrivateFolders(namespace))
        folders.add(folder);
    for (const folder of folders)
      if (!made.has(await fileSystemDiskId(`${namespace}/${folder}`)))
        (owned(folder) ? waiting : unowned).push(folder);

    return {
      disks: await Promise.all(
        disks.map(async (disk) => {
          const copy = (await disk.summary())?.import;

          return {
            disk: disk.id,
            folder: labels[disk.id]?.replace(/\/$/, "") ?? null,
            import: copy ? { ...copy, ...(await disk.importSkips()) } : null,
          };
        }),
      ),
      waiting: waiting,
      unowned: unowned,
      unnamed: unnamed,
    };
  },
});

/** Checks every copy against its old object; changes nothing. */
export const verify = internalAction({
  args: workspaceArgs,
  returns: v.array(reportValidator),
  handler: async (
    ctx,
    args,
  ): Promise<(FileSystemImportReport & { disk: string })[]> => {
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
    const reports = await verifyAll(ctx, args.accountId, args.workspaceId);
    const failed = reports.filter((report): boolean => !report.verified);
    if (reports.length === 0 || failed.length > 0)
      throw new ClientError(
        reports.length === 0
          ? "The workspace imported nothing"
          : `The import does not verify on ${failed.map((report) => report.disk).join(", ")}`,
        "conflict",
      );
    const server = fileSystemServer();
    const deleted: { disk: string; deleted: number }[] = [];
    for (const report of reports)
      deleted.push({
        disk: report.disk,
        deleted: await new FileSystemDisk(
          server,
          report.disk,
        ).deleteImportSource(),
      });

    return deleted;
  },
});

// The file server keeps import keys in memory and STS keys last an hour: every unfinished copy gets
// new ones.
export const refreshKeys = internalAction({
  args: {},
  returns: importRun,
  handler: async (): Promise<ImportRun> => {
    if (!process.env.LEGACY_WORKSPACE_BUCKET) return { done: 0, failed: [] };
    const server = fileSystemServer();
    const { disks } = await listFileSystemDisks(server);

    return await eachDisk(
      disks
        .filter((disk) => workspaceDiskBase(disk) !== null)
        .map((id) => ({
          name: id,
          run: () => new FileSystemDisk(server, id).refreshImport(),
        })),
    );
  },
});

async function createDisk(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  workspaceId: Id<"workspaceConfigs">,
  folder?: string,
): Promise<void> {
  const namespace = await workspaceNamespace(accountId, workspaceId);
  const workspace = await ctx.runQuery(internal.workspace.configs.getById, {
    accountId: accountId,
    workspaceId: workspaceId,
  });
  const config = workspace?.config as Partial<WorkspaceConfig> | undefined;
  const disk = await fileSystemDisk(
    folder === undefined ? namespace : `${namespace}/${folder}`,
    undefined,
    { limits: diskLimits(ctx, accountId), saves: config?.storage?.saves },
  );
  await disk.create();
}

// One disk that fails, say with an unreadable old object, must not keep the others from importing.
async function eachDisk(
  disks: { name: string; run: () => Promise<boolean> }[],
): Promise<ImportRun> {
  const result: ImportRun = { done: 0, failed: [] };
  for (const { name, run } of disks) {
    try {
      if (await run()) result.done++;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`legacy import of ${name} failed: ${reason}`);
      result.failed.push({ name: name, reason: reason });
    }
  }

  return result;
}

async function managedWorkspace(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  workspaceId: Id<"workspaceConfigs">,
): Promise<void> {
  const workspace = await workspaceRow(ctx, accountId, workspaceId);
  if (workspace.config?.storage?.bucket)
    throw new ClientError(
      "The workspace is in its own bucket: it never had files in the platform bucket",
      "conflict",
    );
}

// The private folders in the old bucket, `agent/fs-…` and those inside one, found by names alone.
// Fails when it is not complete in time.
async function oldPrivateFolders(namespace: string): Promise<string[]> {
  if (!process.env.LEGACY_WORKSPACE_BUCKET) return [];
  const { bucket, prefix, region, endpoint } = legacyStore(namespace);
  const access = {
    credentials: await platformBucketKeys(prefix),
    ...(region ? { region: region } : {}),
    ...(endpoint ? { endpoint: endpoint } : {}),
  };
  const signal = AbortSignal.timeout(SEARCH_MS);
  const each = async (prefixes: string[]): Promise<string[]> => {
    const found: string[] = [];
    for (let next = 0; next < prefixes.length; next += LISTS_AT_ONCE)
      found.push(
        ...(
          await Promise.all(
            prefixes
              .slice(next, next + LISTS_AT_ONCE)
              .map((at) => listS3Folders(bucket, at, access, signal)),
          )
        ).flat(),
      );

    return found;
  };
  const inside = async (parents: string[]): Promise<string[]> => {
    const tops = await each(parents.map((parent) => `${prefix}${parent}`));

    return (await each(tops.map((top) => `${top}fs-`)))
      .map((key) => key.slice(prefix.length, -1))
      .filter(
        // A key with an empty or dot part is no path, so no disk can hold it.
        (folder) =>
          isolatedFolderCandidates(`${folder}/-`)[0] === folder &&
          !/(?:^|\/)\.{0,2}\//.test(folder),
      );
  };
  const outer = await inside([""]);

  return [
    ...outer,
    ...(await inside(outer.map((folder): string => `${folder}/`))),
  ];
}

// A folder's name is a hash, so it has an owner only when core would still name it for one: an
// agent there is, a channel partition in use, or a user token's conversation (`users/`).
async function ownedFolders(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
): Promise<(folder: string) => boolean> {
  const account = { accountId: accountId };
  const agents = await ctx.runQuery(internal.agent.agents.list, account);
  const records = await ctx.runQuery(
    internal.channel.records.listActive,
    account,
  );
  const cipher = await accountCipherForAction(ctx, accountId, "read");
  const channels: unknown[] = records.map((record) => record.config);
  const agentFolders = new Set<string>();
  for (const agent of agents) {
    agentFolders.add(`agent/${await normalizeFilesystemNamespace(agent._id)}`);
    const config = await decryptAgentConfig(cipher, agent);
    channels.push(...Object.values(config.channels ?? {}));
  }
  const aliases = new Set(
    channels.map(
      (channel) => parseOr(PARTITIONED_CHANNEL, channel)?.partition.alias,
    ),
  );

  return (folder): boolean => {
    const [top, hash, inner] = folder.split("/");
    const ofAgent = agentFolders.has(`${top}/${hash}`);
    if (inner !== undefined) return ofAgent && inner === USER_FOLDER;

    return ofAgent || top === USER_FOLDER || aliases.has(top);
  };
}

async function startWorkspace(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  workspaceId: Id<"workspaceConfigs">,
  after: string | undefined,
): Promise<ImportRun> {
  await managedWorkspace(ctx, accountId, workspaceId);
  const namespace = await workspaceNamespace(accountId, workspaceId);
  const owned = await ownedFolders(ctx, accountId);
  const folders = (await oldPrivateFolders(namespace))
    .filter((folder) => owned(folder) && folder > (after ?? ""))
    .sort();
  const page = folders.slice(0, FOLDER_PAGE_SIZE);
  if (folders.length > page.length)
    await ctx.scheduler.runAfter(0, internal.workspace.legacyImport.start, {
      accountId: accountId,
      workspaceId: workspaceId,
      cursor: page.at(-1),
    });

  return await eachDisk(
    [...(after === undefined ? [undefined] : []), ...page].map((folder) => ({
      name: folder === undefined ? workspaceId : `${workspaceId}/${folder}`,
      run: async (): Promise<boolean> => {
        await createDisk(ctx, accountId, workspaceId, folder);

        return true;
      },
    })),
  );
}

async function verifyAll(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  workspaceId: Id<"workspaceConfigs">,
): Promise<(FileSystemImportReport & { disk: string })[]> {
  const reports: (FileSystemImportReport & { disk: string })[] = [];
  await managedWorkspace(ctx, accountId, workspaceId);
  for (const disk of await workspaceDisks(accountId, workspaceId)) {
    if (!(await disk.summary())?.import) continue;
    // Its keys are gone an hour after the copy or a file server restart, and this reads the old
    // objects.
    await disk.refreshImport(true);
    reports.push({ disk: disk.id, ...(await disk.verifyImport()) });
  }

  return reports;
}

async function workspaceDisks(
  accountId: Id<"accounts">,
  workspaceId: Id<"workspaceConfigs">,
): Promise<FileSystemDisk[]> {
  const server = fileSystemServer();
  const namespace = await workspaceNamespace(accountId, workspaceId);
  const { disks } = await listFileSystemDisks(server, namespace);

  return workspaceDiskIds(namespace, disks).map(
    (id) => new FileSystemDisk(server, id),
  );
}

async function workspaceRow(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  workspaceId: Id<"workspaceConfigs">,
): Promise<Doc<"workspaceConfigs">> {
  const workspace = await ctx.runQuery(internal.workspace.configs.getById, {
    accountId: accountId,
    workspaceId: workspaceId,
  });
  if (!workspace) throw new ClientError("Workspace not found", "not_found");

  return workspace;
}
