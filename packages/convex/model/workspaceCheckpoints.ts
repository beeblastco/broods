// A checkpoint is a file system snapshot of the workspace's disk. An own-bucket workspace is a
// plain disk, whose files live as plain objects in that bucket, so it has none.

import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import {
  AUTOMATIC_CHECKPOINT_PREFIX,
  NoIsolatedDiskError,
  RESERVED_CHECKPOINT_NAME,
  fileSystemDisk,
  isolatedFolderCandidates,
  type FileSystemDisk,
} from "./file-system";
import { ClientError } from "./clientError";
import { parseInput, resourceName } from "./inputSchema";
import type { WorkspaceFsRef } from "./workspaceFs";
import { workspaceNamespace } from "./workspaceRules";

export const CHECKPOINTS_UNAVAILABLE =
  "Checkpoints are not available on a workspace in your own bucket";

// The file server's snapshot names, which it would refuse in its own words.
const CHECKPOINT_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/;
const RESTORE_SUFFIX_LENGTH = 6;

export interface WorkspaceCheckpoint {
  name: string;
  createdAt: string;
}

export interface WorkspaceCheckpoints {
  /** Newest first. */
  checkpoints: WorkspaceCheckpoint[];
  writers: number;
}

export interface WorkspaceChange {
  path: string;
  change: "added" | "changed" | "removed" | "renamed";
  /** Where a renamed path was before. */
  from?: string;
  kind: "file" | "dir" | "symlink" | "fifo" | "socket" | "whiteout";
}

export interface WorkspaceChanges {
  changes: WorkspaceChange[];
  truncated: boolean;
}

export interface WorkspaceRestore {
  restored: string;
  /** The checkpoint of live taken just before. */
  savedAs: string;
}

type CheckpointRef = Pick<
  WorkspaceFsRef,
  "accountId" | "workspaceId" | "storage" | "limits"
> & {
  /** An isolated agent's or user's folder, whose disk has checkpoints of its own. */
  folder?: string;
};

/** Paths changed since checkpoint `from`, up to checkpoint `to` or live. */
export async function checkpointChanges(
  ref: CheckpointRef,
  from: string,
  to?: string,
): Promise<WorkspaceChanges> {
  const disk = await checkpointDisk(ref);
  const diff = await disk.changes(
    checkpointName(from),
    to === undefined ? undefined : checkpointName(to),
  );

  return {
    changes: diff.changes.map((entry): WorkspaceChange => ({
      path: entry.path.replace(/^\/+/, ""),
      change: entry.change,
      ...(entry.from === undefined
        ? {}
        : { from: entry.from.replace(/^\/+/, "") }),
      kind: entry.kind,
    })),
    truncated: diff.truncated,
  };
}

export async function createCheckpoint(
  ref: CheckpointRef,
  name: string,
): Promise<WorkspaceCheckpoint> {
  const disk = await checkpointDisk(ref);
  const checkpoint = checkpointName(name);
  if (AUTOMATIC_CHECKPOINT_PREFIX.test(checkpoint))
    throw new ClientError(RESERVED_CHECKPOINT_NAME);
  await disk.createCheckpoint(checkpoint);
  const created = (await disk.checkpoints()).find(
    (entry) => entry.name === checkpoint,
  );

  return {
    name: checkpoint,
    createdAt: new Date(created?.created ?? Date.now()).toISOString(),
  };
}

/** `checkpoint-20261212-143005`, in UTC, for a checkpoint nobody named. */
export function defaultCheckpointName(prefix: string, now: number): string {
  const stamp = new Date(now).toISOString().slice(0, 19).replace(/[-:]/g, "");

  return `${prefix}-${stamp.replace("T", "-")}`;
}

/**
 * Forks a workspace from one of its checkpoints into a new workspace in the same project and
 * stage, with the same config, whose disk is a file system branch at that checkpoint. A failed
 * branch takes the new row and its disk back. The caller must be allowed to create a workspace
 * there.
 */
export async function forkWorkspace(
  ctx: ActionCtx,
  ref: CheckpointRef & { accountId: Id<"accounts"> },
  checkpoint: string,
  forkName?: string,
): Promise<Doc<"workspaceConfigs">> {
  const name = checkpointName(checkpoint);
  const source = await ctx.runQuery(internal.workspace.configs.getById, {
    accountId: ref.accountId,
    workspaceId: ref.workspaceId,
  });
  if (!source) throw new ClientError("Workspace not found", "not_found");
  const disk = await checkpointDisk(ref);
  const forkId: Id<"workspaceConfigs"> = await ctx.runMutation(
    internal.workspace.configs.create,
    {
      accountId: ref.accountId,
      name: forkName?.trim()
        ? parseInput(resourceName, forkName, "name").trim()
        : `${source.name}-${name}`,
      ...(source.description ? { description: source.description } : {}),
      config: source.config,
      forkedFrom: [source._id, ...(source.forkedFrom ?? [])],
      ...(source.projectId && source.stageId
        ? { projectId: source.projectId, stageId: source.stageId }
        : {}),
    },
  );
  try {
    const branch = await workspaceNamespace(ref.accountId, forkId);
    await disk.branch(name, branch);
    // A branch starts with no limits.
    await (await fileSystemDisk(branch, undefined, ref.limits)).create();
  } catch (error) {
    const fork = { accountId: ref.accountId, workspaceId: forkId };
    await ctx.runMutation(internal.workspace.configs.remove, fork);
    await ctx.scheduler.runAfter(0, internal.aws.workspaceFiles.purgeDeleted, {
      ...fork,
      purge: true,
    });
    throw error;
  }
  const fork = await ctx.runQuery(internal.workspace.configs.getById, {
    accountId: ref.accountId,
    workspaceId: forkId,
  });
  if (!fork) throw new Error("Failed to fetch the forked workspace");

  return fork;
}

export async function deleteCheckpoint(
  ref: CheckpointRef,
  name: string,
): Promise<boolean> {
  return await (
    await checkpointDisk(ref)
  ).deleteCheckpoint(checkpointName(name));
}

export async function listCheckpoints(
  ref: CheckpointRef,
): Promise<WorkspaceCheckpoints> {
  const disk = await checkpointDisk(ref);
  const [checkpoints, writers] = await Promise.all([
    disk.checkpoints(),
    disk.writers(),
  ]);

  return {
    checkpoints: checkpoints
      .map((entry): WorkspaceCheckpoint => ({
        name: entry.name,
        createdAt: new Date(entry.created).toISOString(),
      }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    writers: writers,
  };
}

// The file server saves live as `savedAs` and restores in one step, so a restore can itself be
// undone and no write lands between the two. The suffix keeps two restores in one second apart.
export async function restoreCheckpoint(
  ref: CheckpointRef,
  name: string,
  now: number,
): Promise<WorkspaceRestore> {
  const disk = await checkpointDisk(ref);
  const restored = checkpointName(name);
  const savedAs = `${defaultCheckpointName("before-restore", now)}-${crypto.randomUUID().slice(0, RESTORE_SUFFIX_LENGTH)}`;
  // Before, as the server may cap how many a disk has. One left behind is not worth failing it.
  await disk.pruneAutomaticCheckpoints(restored).catch((): number => 0);
  try {
    await disk.restoreCheckpoint(restored, savedAs);
  } catch (error) {
    // A ClientError is the file server refusing, so nothing changed; anything else may have
    // restored.
    if (error instanceof ClientError) throw error;
    throw new ClientError(
      `Restoring ${restored} failed without a clear answer, so it may have happened. If checkpoint ${savedAs} exists, it holds the workspace as it was just before (${error instanceof Error ? error.message : String(error)})`,
      "service_unavailable",
    );
  }

  return { restored: restored, savedAs: savedAs };
}

async function checkpointDisk(ref: CheckpointRef): Promise<FileSystemDisk> {
  if (ref.storage?.bucket)
    throw new ClientError(CHECKPOINTS_UNAVAILABLE, "conflict");

  const namespace = await workspaceNamespace(ref.accountId, ref.workspaceId);
  if (
    ref.folder !== undefined &&
    isolatedFolderCandidates(`${ref.folder}/-`)[0] !== ref.folder
  )
    throw new ClientError(
      "folder must be an isolated agent's or user's folder, as the files list names it",
    );

  const disk = await fileSystemDisk(
    ref.folder === undefined ? namespace : `${namespace}/${ref.folder}`,
    undefined,
    ref.limits,
  );
  if (ref.folder !== undefined && (await disk.bytes()) === null)
    throw new NoIsolatedDiskError(ref.folder);

  return disk;
}

function checkpointName(name: string): string {
  if (!CHECKPOINT_NAME.test(name) || name === "head")
    throw new ClientError(
      "Checkpoint names are 1 to 64 of A-Z, a-z, 0-9, ., _ and -, do not start with a dot, and are not head",
    );

  return name;
}
