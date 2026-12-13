import { jsonSchema, tool, type JSONSchema7, type ToolSet } from "ai";
import { workspaceMemoryHarnessEnabled } from "../../shared/domain/workspace-config.ts";
import { workspaceDisk } from "../sandbox/byeol-mount.ts";
import {
  resolveWorkspace,
  workspaceParamSchema,
  type SandboxToolContext,
} from "./filesystem-utils.ts";
import {
  MEMORY_DIR,
  MEMORY_INDEX_PATH,
  memorySlug,
  rewriteMemoryIndex,
  withoutMemoryLine,
} from "./memory.tool.ts";
import { toolError } from "./utils.ts";

interface MemoryDeleteInput {
  title: string;
  workspace?: string;
}

// Registered next to memory_save; removes one memory file and its index line.
export default function memoryDeleteTool(context: SandboxToolContext): ToolSet {
  return {
    memory_delete: tool({
      description: `Deletes one memory that no longer holds: its file and its memory/MEMORY.md line.

Usage notes:
- Pass the title as the index shows it.
- To correct a memory instead, save it again with memory_save under the same title.`,
      inputSchema: jsonSchema<MemoryDeleteInput>(inputSchema(context)),
      execute: async function ({ title, workspace }): Promise<string> {
        const ws = resolveWorkspace(context.workspaces, workspace);
        if (!ws?.sandbox) {
          return toolError("Error: workspace is read-only");
        }
        if (ws.subdirectory) {
          return toolError(
            `Error: workspace ${ws.name} is mounted from a subdirectory; memory is saved on the whole disk`,
          );
        }
        if (!workspaceMemoryHarnessEnabled(ws.config)) {
          return toolError(
            `Error: the memory harness is disabled for workspace ${ws.name}`,
          );
        }
        if (!(title ?? "").trim()) {
          return toolError("Error: title must not be empty");
        }
        // The policy check derives the path the same way, so a path rule cannot be stepped around.
        const slug = memorySlug(title);
        const filePath = `${MEMORY_DIR}/${slug}.md`;
        // The index goes first, conditional on what it read, so a failed rewrite or a concurrent
        // save never loses a line; then the file.
        const disk = await workspaceDisk(ws.config.storage, ws.namespace);
        const found = await rewriteMemoryIndex(disk, (body): string | null => {
          const kept = withoutMemoryLine(body, slug);

          return kept === body.replace(/\n+$/, "") ? null : `${kept}\n`;
        });
        if (!(await disk.unlink(filePath)) && !found)
          return toolError(`Error: no memory at ${filePath}`);

        return `Deleted memory ${filePath} and ${found ? "removed its line from" : "found no line for it in"} ${MEMORY_INDEX_PATH}.`;
      },
    }),
  };
}

function inputSchema(context: SandboxToolContext): JSONSchema7 {
  const workspaceProp = workspaceParamSchema(context.workspaces);

  return {
    type: "object",
    properties: {
      title: {
        type: "string",
        description:
          "Title of the memory exactly as the memory/MEMORY.md index shows it.",
      },
      ...(workspaceProp ? { workspace: workspaceProp as JSONSchema7 } : {}),
    },
    required: ["title"],
    additionalProperties: false,
  };
}
