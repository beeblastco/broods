import { type ActionCtx } from "../../_generated/server";
import { internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import type { AuditActor } from "../../model/auditEvents";
import {
  checkpointChanges,
  createCheckpoint,
  defaultCheckpointName,
  deleteCheckpoint,
  forkWorkspace,
  listCheckpoints,
  restoreCheckpoint,
} from "../../model/workspaceCheckpoints";
import { fileSystemDisk } from "../../model/fileSystem";
import { diskSettings } from "../../model/diskSettings";
import {
  normalizeWorkspaceConfig,
  workspaceNamespace,
} from "../../model/workspaceRules";
import { toPublicWorkspaceConfigResponse } from "../../model/responses";
import {
  auditCheckpoint,
  json,
  jsonError,
  methodNotAllowed,
  parseJsonRequest,
} from "./shared";

export interface CheckpointRoute {
  workspaceId: string;
  name?: string;
  leaf?: "changes" | "fork" | "restore";
}

// `/v1/workspaces/{id}/checkpoints[/{name}[/changes|/fork|/restore]]`, with the files routes'
// auth. `?folder=` names an isolated agent's or user's folder instead of the shared files.
export async function handleWorkspaceCheckpointsRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  actor: AuditActor,
  route: CheckpointRoute,
): Promise<Response> {
  const workspace = await ctx.runQuery(internal.workspace.configs.getById, {
    accountId: accountId,
    workspaceId: route.workspaceId,
  });
  if (!workspace) return jsonError(404, "Workspace not found");
  const folder = new URL(req.url).searchParams.get("folder");
  if (folder !== null && route.leaf === "fork")
    return jsonError(400, "Only the shared files fork; leave folder out");
  const { storage } = normalizeWorkspaceConfig(workspace.config);
  const owner = { accountId: accountId, workspaceId: workspace._id };
  const ref = {
    ...owner,
    storage: storage,
    settings: diskSettings(ctx, owner, storage),
    ...(folder === null ? {} : { folder: folder.replace(/\/$/, "") }),
  };
  const audit = async (
    action: string,
    name: string,
    summary: string,
  ): Promise<void> =>
    await auditCheckpoint(ctx, workspace, actor, {
      action: action,
      name: name,
      summary: summary,
      folder: ref.folder,
    });
  const name = route.name;
  // Only the Node runtime can make a disk over its old files.
  if (!ref.storage.bucket) {
    const namespace = await workspaceNamespace(accountId, workspace._id);
    const disk = await fileSystemDisk(
      ref.folder ? `${namespace}/${ref.folder}` : namespace,
    );
    await disk.openImport(async (): Promise<void> => {
      await ctx.runAction(internal.aws.workspaceFiles.attach, {
        accountId: accountId,
        workspaceId: workspace._id,
        storage: ref.storage,
        ...(ref.folder ? { path: `${ref.folder}/-` } : {}),
      });
    });
  }

  if (name === undefined) {
    if (req.method === "GET") return json(await listCheckpoints(ref));
    if (req.method !== "POST") return methodNotAllowed(["GET", "POST"]);
    const body = (await parseJsonRequest(req)) as { name?: unknown };
    if (body.name !== undefined && typeof body.name !== "string")
      return jsonError(400, "name must be a string");
    const checkpoint = await createCheckpoint(
      ref,
      body.name ?? defaultCheckpointName("checkpoint", Date.now()),
    );
    await audit(
      "checkpoint-created",
      checkpoint.name,
      "Workspace checkpoint created",
    );

    return json({ checkpoint: checkpoint }, 201);
  }
  if (route.leaf === "changes") {
    if (req.method !== "GET") return methodNotAllowed(["GET"]);
    const to = new URL(req.url).searchParams.get("to");

    return json(await checkpointChanges(ref, name, to ?? undefined));
  }
  if (route.leaf === "fork") {
    if (req.method !== "POST") return methodNotAllowed(["POST"]);
    const body = (await parseJsonRequest(req)) as { name?: unknown };
    if (body.name !== undefined && typeof body.name !== "string")
      return jsonError(400, "name must be a string");
    const fork = await forkWorkspace(ctx, ref, name, body.name);
    await audit("checkpoint-forked", name, `Workspace forked as ${fork.name}`);

    return json(
      {
        workspace: toPublicWorkspaceConfigResponse(fork),
        forkedFrom: { workspaceId: workspace._id, checkpoint: name },
      },
      201,
    );
  }
  if (route.leaf === "restore") {
    if (req.method !== "POST") return methodNotAllowed(["POST"]);
    const restored = await restoreCheckpoint(ref, name, Date.now());
    await audit("checkpoint-restored", name, "Workspace checkpoint restored");

    return json(restored);
  }
  if (req.method !== "DELETE") return methodNotAllowed(["DELETE"]);
  const deleted = await deleteCheckpoint(ref, name);
  if (deleted)
    await audit("checkpoint-deleted", name, "Workspace checkpoint deleted");

  return json({ deleted: deleted });
}
