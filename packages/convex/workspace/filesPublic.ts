"use node";
// The deployment's file server is the single source of truth for workspace contents.

import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { action, type ActionCtx } from "../_generated/server";
import { authKit, type AuthUser } from "../auth";
import {
  checkpointChanges as listCheckpointChanges,
  createCheckpoint as createWorkspaceCheckpoint,
  deleteCheckpoint as deleteWorkspaceCheckpoint,
  forkWorkspace,
  listCheckpoints,
  restoreCheckpoint as restoreWorkspaceCheckpoint,
  type WorkspaceChanges,
  type WorkspaceCheckpoint,
  type WorkspaceCheckpoints,
  type WorkspaceRestore,
} from "../model/workspaceCheckpoints";
import { auditCheckpoint, writeAudit } from "../config/routes/shared";
import { auditDetailsJson, dashboardAuditActor } from "../model/auditEvents";
import { diskLimits } from "../model/diskLimits";
import {
  deleteWorkspacePath,
  listWorkspaceFiles,
  readWorkspaceFile,
  renameWorkspacePath,
  uploadWorkspaceFile,
  withStorageAccess,
  workspaceFileDownloadPath,
  workspaceFileLink,
  type WorkspaceFileEntry,
  type WorkspaceFsRef,
} from "../model/workspaceFs";
import {
  DOWNLOAD_ROUTE_PREFIX,
  normalizeFilePath,
} from "../model/workspaceRules";

const fileEntry = v.object({
  path: v.string(),
  name: v.string(),
  isFolder: v.boolean(),
  isolated: v.optional(v.literal(true)),
  sizeBytes: v.optional(v.number()),
  updatedAt: v.optional(v.string()),
});

const SHARE_LINK_SECONDS = 24 * 60 * 60;

const checkpointEntry = v.object({ name: v.string(), createdAt: v.string() });

const checkpointArgs = {
  projectId: v.id("projects"),
  workspaceId: v.string(),
  name: v.string(),
};

type RuntimeWorkspace = WorkspaceFsRef & {
  accountId: Id<"accounts">;
  workspaceId: Id<"workspaceConfigs">;
  stageId?: Id<"stages">;
};

export const checkpointChanges = action({
  args: { ...checkpointArgs, to: v.optional(v.string()) },
  returns: v.object({
    changes: v.array(
      v.object({
        path: v.string(),
        change: v.union(
          v.literal("added"),
          v.literal("changed"),
          v.literal("removed"),
          v.literal("renamed"),
        ),
        from: v.optional(v.string()),
        kind: v.union(
          v.literal("file"),
          v.literal("dir"),
          v.literal("symlink"),
          v.literal("fifo"),
          v.literal("socket"),
          v.literal("whiteout"),
        ),
      }),
    ),
    truncated: v.boolean(),
  }),
  handler: async (ctx, args): Promise<WorkspaceChanges> => {
    const workspace = await findWorkspace(ctx, args);

    return await listCheckpointChanges(workspace, args.name, args.to);
  },
});

export const checkpoints = action({
  args: { projectId: v.id("projects"), workspaceId: v.string() },
  returns: v.object({
    checkpoints: v.array(checkpointEntry),
    writers: v.number(),
  }),
  handler: async (ctx, args): Promise<WorkspaceCheckpoints> => {
    return await listCheckpoints(await findWorkspace(ctx, args));
  },
});

export const createCheckpoint = action({
  args: checkpointArgs,
  returns: checkpointEntry,
  handler: async (ctx, args): Promise<WorkspaceCheckpoint> => {
    const workspace = await findWorkspace(ctx, args, "admin");

    const checkpoint = await createWorkspaceCheckpoint(workspace, args.name);
    await auditCheckpointChange(
      ctx,
      args,
      workspace,
      "checkpoint-created",
      "Workspace checkpoint created",
    );

    return checkpoint;
  },
});

export const deleteCheckpoint = action({
  args: checkpointArgs,
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    const workspace = await findWorkspace(ctx, args, "admin");

    const deleted = await deleteWorkspaceCheckpoint(workspace, args.name);
    if (deleted)
      await auditCheckpointChange(
        ctx,
        args,
        workspace,
        "checkpoint-deleted",
        "Workspace checkpoint deleted",
      );

    return deleted;
  },
});

/** A five-minute link to one file; the dashboard adds the gateway. */
export const downloadPath = action({
  args: {
    projectId: v.id("projects"),
    workspaceId: v.string(),
    path: v.string(),
  },
  returns: v.string(),
  handler: async (ctx, args): Promise<string> => {
    const workspace = await resolveWorkspace(ctx, args);

    return await workspaceFileDownloadPath(ctx, workspace, args.path);
  },
});

/** A day-long download link for the Files tab's share button; the dashboard adds the gateway. */
export const shareLink = action({
  args: {
    projectId: v.id("projects"),
    workspaceId: v.string(),
    path: v.string(),
  },
  returns: v.object({ downloadPath: v.string(), expiresInSeconds: v.number() }),
  handler: async (
    ctx,
    args,
  ): Promise<{ downloadPath: string; expiresInSeconds: number }> => {
    // Anyone can open the link, so it needs what the API's route needs: read and write.
    const workspace = await resolveWorkspace(ctx, args, "admin");
    const token = await workspaceFileLink(
      ctx,
      workspace,
      args.path,
      SHARE_LINK_SECONDS * 1000,
    );
    const path = normalizeFilePath(args.path);
    await writeAudit(ctx, {
      accountId: workspace.accountId,
      projectId: args.projectId,
      stageId: workspace.stageId,
      actor: dashboardAuditActor(await requireActionUser(ctx)),
      action: "file-link-created",
      resource: {
        kind: "workspaceFile",
        id: workspace.workspaceId,
        name: path,
      },
      summary: "Workspace download link created",
      detailsJson: auditDetailsJson({
        workspaceId: workspace.workspaceId,
        path: path,
        expiresInSeconds: SHARE_LINK_SECONDS,
      }),
    });

    return {
      downloadPath: `${DOWNLOAD_ROUTE_PREFIX}${token}`,
      expiresInSeconds: SHARE_LINK_SECONDS,
    };
  },
});

/** The shared files, with the files of the `isolated` folders named; the others are only named. */
export const list = action({
  args: {
    projectId: v.id("projects"),
    workspaceId: v.string(),
    isolated: v.array(v.string()),
  },
  returns: v.array(fileEntry),
  handler: async (ctx, args): Promise<WorkspaceFileEntry[]> => {
    const workspace = await resolveWorkspace(ctx, args);

    return await listWorkspaceFiles(workspace, { isolated: args.isolated });
  },
});

export const read = action({
  args: {
    projectId: v.id("projects"),
    workspaceId: v.string(),
    path: v.string(),
  },
  returns: v.string(),
  handler: async (ctx, args): Promise<string> => {
    const workspace = await resolveWorkspace(ctx, args);

    return await readWorkspaceFile(workspace, args.path);
  },
});

export const remove = action({
  args: {
    projectId: v.id("projects"),
    workspaceId: v.string(),
    path: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const workspace = await resolveWorkspace(ctx, args, "admin");
    await deleteWorkspacePath(workspace, args.path);

    return null;
  },
});

export const rename = action({
  args: {
    projectId: v.id("projects"),
    workspaceId: v.string(),
    path: v.string(),
    newPath: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const workspace = await resolveWorkspace(ctx, args, "admin");
    await renameWorkspacePath(workspace, args.path, args.newPath);

    return null;
  },
});

export const restoreCheckpoint = action({
  args: checkpointArgs,
  returns: v.object({ restored: v.string(), savedAs: v.string() }),
  handler: async (ctx, args): Promise<WorkspaceRestore> => {
    const workspace = await findWorkspace(ctx, args, "admin");

    const restored = await restoreWorkspaceCheckpoint(
      workspace,
      args.name,
      Date.now(),
    );
    await auditCheckpointChange(
      ctx,
      args,
      workspace,
      "checkpoint-restored",
      "Workspace checkpoint restored",
    );

    return restored;
  },
});

export const forkCheckpoint = action({
  args: { ...checkpointArgs, forkName: v.optional(v.string()) },
  returns: v.object({ workspaceId: v.string(), name: v.string() }),
  handler: async (
    ctx,
    args,
  ): Promise<{ workspaceId: string; name: string }> => {
    const workspace = await findWorkspace(ctx, args, "admin");
    const fork = await forkWorkspace(ctx, workspace, args.name, args.forkName);
    await auditCheckpointChange(
      ctx,
      args,
      workspace,
      "checkpoint-forked",
      `Workspace forked as ${fork.name}`,
    );

    return { workspaceId: fork._id, name: fork.name };
  },
});

export const upload = action({
  args: {
    projectId: v.id("projects"),
    workspaceId: v.string(),
    path: v.string(),
    contentBase64: v.string(),
    contentType: v.optional(v.string()),
  },
  returns: fileEntry,
  handler: async (ctx, args): Promise<WorkspaceFileEntry> => {
    const workspace = await resolveWorkspace(ctx, args, "admin");

    return await uploadWorkspaceFile(workspace, {
      path: args.path,
      contentBase64: args.contentBase64,
    });
  },
});

async function auditCheckpointChange(
  ctx: ActionCtx,
  args: { projectId: Id<"projects">; name: string },
  workspace: RuntimeWorkspace,
  action: string,
  summary: string,
): Promise<void> {
  await auditCheckpoint(
    ctx,
    { ...workspace, _id: workspace.workspaceId, projectId: args.projectId },
    dashboardAuditActor(await requireActionUser(ctx)),
    { action: action, name: args.name, summary: summary },
  );
}

// Checkpoints skip `withStorageAccess`: an own bucket has none, so its keys are never needed.
async function findWorkspace(
  ctx: ActionCtx,
  args: { projectId: Id<"projects">; workspaceId: string },
  requiredRole?: "admin",
): Promise<RuntimeWorkspace> {
  const user = await requireActionUser(ctx);
  const workspace: RuntimeWorkspace | null = await ctx.runQuery(
    internal.workspace.files.resolveRuntimeWorkspaceInternal,
    {
      authId: user.id,
      projectId: args.projectId,
      workspaceId: args.workspaceId,
      ...(requiredRole ? { requiredRole: requiredRole } : {}),
    },
  );
  if (!workspace) {
    throw new Error(
      requiredRole
        ? "Workspace files can only be changed by an org admin."
        : "Workspace not found",
    );
  }

  return { ...workspace, limits: diskLimits(ctx, workspace.accountId) };
}

async function requireActionUser(ctx: ActionCtx): Promise<AuthUser> {
  const user = await authKit.getAuthUser(ctx);
  if (!user) throw new Error("User not found or not authenticated");

  return user;
}

async function resolveWorkspace(
  ctx: ActionCtx,
  args: { projectId: Id<"projects">; workspaceId: string },
  requiredRole?: "admin",
): Promise<RuntimeWorkspace> {
  return await withStorageAccess(
    ctx,
    await findWorkspace(ctx, args, requiredRole),
  );
}
