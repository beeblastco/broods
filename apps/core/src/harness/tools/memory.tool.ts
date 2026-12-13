import { createHash } from "node:crypto";
import { ByeolChangedError, type ByeolDisk } from "@broods/convex/model/byeol";
import { jsonSchema, tool, type JSONSchema7, type ToolSet } from "ai";
import { workspaceMemoryHarnessEnabled } from "../../shared/domain/workspace-config.ts";
import { channelScopeKeyFromConversation } from "../../shared/runtime-keys.ts";
import { workspaceDisk } from "../sandbox/byeol-mount.ts";
import {
  resolveWorkspace,
  workspaceParamSchema,
  type SandboxToolContext,
} from "./filesystem-utils.ts";
import { toolError } from "./utils.ts";

export const MEMORY_DIR = "memory";
export const MEMORY_INDEX_PATH = `${MEMORY_DIR}/MEMORY.md`;
const MEMORY_INDEX_HEADER = "# Memory Index";
const MEMORY_TYPES = ["user", "feedback", "project", "reference"] as const;
const INDEX_REWRITE_ATTEMPTS = 5;

export type MemoryToolContext = SandboxToolContext & {
  conversationKey: string;
};

interface MemorySaveInput {
  title: string;
  description: string;
  content: string;
  type?: (typeof MEMORY_TYPES)[number];
  workspace?: string;
}

export default function memoryTool(context: MemoryToolContext): ToolSet {
  return {
    memory_save: tool({
      description: `Saves one durable fact to your persistent memory so it survives future conversations.

Usage notes:
- The entry is written to memory/<slug>.md and indexed in memory/MEMORY.md (loaded into your context every turn).
- Its metadata records the conversation scope it was learned in (originSessionId), so you can tell where a memory came from when reading it later.
- Check the memory index already in your context first: saving an existing title updates that entry instead of duplicating it.`,
      inputSchema: jsonSchema(inputSchema(context)),
      execute: async function (input) {
        const { title, description, content, type, workspace } =
          input as MemorySaveInput;
        try {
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
          // `[` or `]` would break the index line's markdown link and its anchored pattern.
          const cleanTitle = (title ?? "")
            .replace(/[[\]]/g, " ")
            .replace(/\s+/g, " ")
            .trim();
          const cleanDescription = (description ?? "")
            .replace(/\s+/g, " ")
            .trim();
          if (!cleanTitle) {
            return toolError("Error: title must not be empty");
          }
          if (!cleanDescription) {
            return toolError("Error: description must not be empty");
          }
          const memoryType =
            type && (MEMORY_TYPES as readonly string[]).includes(type)
              ? type
              : "project";
          const originSessionId = channelScopeKeyFromConversation(
            context.conversationKey,
          );
          const slug = memorySlug(cleanTitle);
          const filePath = `${MEMORY_DIR}/${slug}.md`;

          const entry = [
            "---",
            `name: ${slug}`,
            `description: ${JSON.stringify(cleanDescription)}`,
            "metadata:",
            "  node_type: memory",
            `  type: ${memoryType}`,
            `  originSessionId: ${originSessionId}`,
            "---",
            "",
            content ?? "",
            "",
          ].join("\n");
          const indexLine = `- [${cleanTitle}](${slug}.md) — ${cleanDescription}`;
          // On Byeol from core for every provider: a shell rewrite of the index would drop a line
          // another save wrote between its read and its write.
          const disk = await workspaceDisk(ws.config.storage, ws.namespace);
          await disk.write(filePath, entry);
          // Made empty if missing, in one call, so two first saves cannot drop each other's line.
          await disk.append(MEMORY_INDEX_PATH, "", true);
          await rewriteMemoryIndex(
            disk,
            (body): string =>
              `${withoutMemoryLine(body, slug) || MEMORY_INDEX_HEADER}\n${indexLine}\n`,
          );

          return `Saved memory ${filePath} (indexed in ${MEMORY_INDEX_PATH})`;
        } catch (cause) {
          // toolError throws; rethrow as is so a fatal setup error is not prefixed twice.
          throw cause instanceof Error ? cause : new Error(String(cause));
        }
      },
    }),
  };
}

// Rewrites the index from what it holds at that moment, on the version read: a write by another
// save in between makes it read again. Answers false when there is no index.
export async function rewriteMemoryIndex(
  disk: ByeolDisk,
  change: (body: string) => string | null,
): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    const index = await disk.readVersioned(MEMORY_INDEX_PATH);
    if (!index) return false;
    const next = change(new TextDecoder().decode(index.bytes));
    if (next === null) return false;
    try {
      await disk.write(MEMORY_INDEX_PATH, next, {
        mode: "keep",
        ifVersion: index.version,
      });

      return true;
    } catch (error) {
      if (!(error instanceof ByeolChangedError)) throw error;
      if (attempt >= INDEX_REWRITE_ATTEMPTS)
        throw new Error(
          `Error: ${MEMORY_INDEX_PATH} kept changing while this rewrote it; retry`,
        );
    }
  }
}

// The index without the line memory_save writes for `slug`, trailing newlines dropped as `$(...)`
// drops them in the shell path.
export function withoutMemoryLine(body: string, slug: string): string {
  const line = new RegExp(`^- \\[[^\\]]*\\]\\(${slug}\\.md\\) — `);

  return body
    .split("\n")
    .filter((entry): boolean => !line.test(entry))
    .join("\n")
    .replace(/\n+$/, "");
}

// A capped or empty slug gets a title hash: distinct titles must never share a file.
export function memorySlug(title: string): string {
  const kebab = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const slug = kebab.slice(0, 60).replace(/-+$/, "");
  if (slug.length > 0 && slug === kebab) {
    return slug;
  }
  const hash = createHash("sha256")
    .update(title, "utf8")
    .digest("hex")
    .slice(0, 8);

  return slug.length > 0 ? `${slug}-${hash}` : `memory-${hash}`;
}

function inputSchema(context: MemoryToolContext): JSONSchema7 {
  const workspaceProp = workspaceParamSchema(context.workspaces);

  return {
    type: "object",
    properties: {
      title: {
        type: "string",
        description:
          "Short title of the fact; it becomes the entry's file name (kebab-cased).",
      },
      description: {
        type: "string",
        description:
          "One-line summary, shown in the MEMORY.md index and used to decide relevance later.",
      },
      content: {
        type: "string",
        description: "The memory itself (markdown). One fact per entry.",
      },
      type: {
        type: "string",
        enum: [...MEMORY_TYPES],
        description:
          'Kind of memory: "user" for who a person is, "feedback" for guidance or corrections on how to behave, "project" for ongoing work or goals, "reference" for pointers to resources. Defaults to "project".',
      },
      ...(workspaceProp ? { workspace: workspaceProp as JSONSchema7 } : {}),
    },
    required: ["title", "description", "content"],
    additionalProperties: false,
  };
}
