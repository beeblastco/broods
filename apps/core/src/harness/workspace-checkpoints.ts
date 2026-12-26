// Checkpoints a run takes of the files it writes, the same file system snapshots the API lists: an
// isolated run's own folder has a disk, and so checkpoints, of its own.

import { workspaceCheckpointsEachTurn } from "../shared/domain/workspace-config.ts";
import { logWarn } from "../shared/log.ts";
import type { ResolvedWorkspace } from "../shared/workspaces.ts";
import {
  isolatedFolder,
  type FileSystemDisk,
} from "@broods/convex/model/file-system";
import { workspaceDisk } from "./sandbox/file-system-mount.ts";

// The file server's snapshot names; the API refuses any other.
const CHECKPOINT_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/;
const SUFFIX_LENGTH = 6;

export interface TakenCheckpoint {
  workspace: string;
  name: string;
  /** The isolated folder it holds, which a restore must name; unset for the shared files. */
  folder?: string;
}

/** `<prefix>-20261212-143005-<random>`, in UTC, so two in one second stay apart. */
export function checkpointNameAt(prefix: string, now: number): string {
  const stamp = new Date(now).toISOString().slice(0, 19).replace(/[-:]/g, "");

  return `${prefix}-${stamp.replace("T", "-")}-${crypto.randomUUID().slice(0, SUFFIX_LENGTH)}`;
}

/**
 * Checkpoints the disk a run writes in one workspace. An own-bucket workspace has plain objects, no
 * snapshots, so it answers with why instead.
 */
export async function checkpointWorkspace(
  workspace: ResolvedWorkspace,
  name: string,
): Promise<TakenCheckpoint> {
  if (workspace.config.storage?.bucket)
    throw new Error(
      `workspace ${workspace.name} is in its own bucket, which has no checkpoints`,
    );
  if (!CHECKPOINT_NAME.test(name) || name === "head")
    throw new Error(
      "checkpoint names are 1 to 64 of A-Z, a-z, 0-9, ., _ and -, do not start with a dot, and are not head",
    );
  await (await runDisk(workspace)).createCheckpoint(name);
  const folder = isolatedFolder(workspace.namespace)?.replace(/\/$/, "");

  return {
    workspace: workspace.name,
    name: name,
    ...(folder ? { folder: folder } : {}),
  };
}

// Before a turn's first pass, for each workspace that opts in and the run can write, keeping the
// newest turn ones only.
// A failed one is logged and the turn goes on: the checkpoint is a safety net, not a gate.
export async function takeTurnCheckpoints(
  workspaces: readonly ResolvedWorkspace[],
  now: number,
): Promise<TakenCheckpoint[]> {
  const taken: TakenCheckpoint[] = [];
  for (const workspace of workspaces) {
    if (!workspace.sandbox || !workspaceCheckpointsEachTurn(workspace.config))
      continue;
    try {
      if (!workspace.config.storage?.bucket)
        await (await runDisk(workspace)).pruneAutomaticCheckpoints();
      taken.push(
        await checkpointWorkspace(workspace, checkpointNameAt("turn", now)),
      );
    } catch (error) {
      logWarn("Turn checkpoint failed", {
        workspace: workspace.workspaceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return taken;
}

function runDisk(workspace: ResolvedWorkspace): Promise<FileSystemDisk> {
  return workspaceDisk(workspace.config.storage, workspace.namespace);
}
