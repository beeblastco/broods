import {
  AUTOMATIC_CHECKPOINT_PREFIX,
  RESERVED_CHECKPOINT_NAME,
} from "@broods/convex/model/file-system";
import { jsonSchema, tool, type JSONSchema7, type ToolSet } from "ai";
import { workspaceCheckpointTool } from "../../shared/domain/workspace-config.ts";
import type { ResolvedWorkspace } from "../../shared/workspaces.ts";
import {
  checkpointNameAt,
  checkpointWorkspace,
} from "../workspace-checkpoints.ts";
import { resolveWorkspace, workspaceParamSchema } from "./filesystem-utils.ts";
import { toolError } from "./utils.ts";

interface WorkspaceCheckpointInput {
  name?: string;
  workspace?: string;
}

// Registered when a workspace sets checkpoints.tool; only those workspaces are offered.
export default function workspaceCheckpointToolSet(
  workspaces: ResolvedWorkspace[],
): ToolSet {
  const offered = workspaces.filter((workspace) =>
    workspaceCheckpointTool(workspace.config),
  );

  return {
    workspace_checkpoint: tool({
      description:
        "Checkpoints your files in the workspace as they are now, e.g. before a risky change. Restoring one happens outside the run.",
      inputSchema: jsonSchema<WorkspaceCheckpointInput>(inputSchema(offered)),
      execute: async function ({ name, workspace }): Promise<string> {
        const ws = resolveWorkspace(offered, workspace);
        if (!ws) return toolError("Error: no workspace takes checkpoints");
        if (name && AUTOMATIC_CHECKPOINT_PREFIX.test(name.trim()))
          return toolError(`Error: ${RESERVED_CHECKPOINT_NAME}`);
        const taken = await checkpointWorkspace(
          ws,
          name?.trim() || checkpointNameAt("agent", Date.now()),
        );

        return `Checkpointed workspace ${taken.workspace}${taken.folder ? ` (folder ${taken.folder})` : ""} as ${taken.name}.`;
      },
    }),
  };
}

function inputSchema(workspaces: ResolvedWorkspace[]): JSONSchema7 {
  const workspaceProp = workspaceParamSchema(workspaces);

  return {
    type: "object",
    properties: {
      name: {
        type: "string",
        description:
          "1 to 64 of A-Z, a-z, 0-9, ., _ and -. Omit for a dated one.",
      },
      ...(workspaceProp ? { workspace: workspaceProp } : {}),
    },
    additionalProperties: false,
  };
}
