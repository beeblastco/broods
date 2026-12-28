import { createHash } from "node:crypto";
import { jsonSchema, tool, type JSONSchema7, type ToolSet } from "ai";
import { workspaceMemoryHarnessEnabled } from "../../shared/domain/workspace-config.ts";
import { channelScopeKeyFromConversation } from "../../shared/runtime-keys.ts";
import {
  resolveWorkspace,
  runSandbox,
  sandboxRunMetadata,
  toBase64,
  workspaceParamSchema,
  type SandboxToolContext,
} from "./filesystem-utils.ts";
import { shellQuote } from "../sandbox/utils.ts";
import { toolError } from "./utils.ts";

export const MEMORY_DIR = "memory";
export const MEMORY_INDEX_PATH = `${MEMORY_DIR}/MEMORY.md`;
export const MEMORY_INDEX_HEADER = "# Memory Index";
export const MEMORY_TYPES = [
  "user",
  "feedback",
  "project",
  "reference",
] as const;

export type MemoryType = (typeof MEMORY_TYPES)[number];

export interface MemoryEntry {
  slug: string;
  description: string;
  type: MemoryType;
  originSessionId: string;
  content: string;
}

export type MemoryToolContext = SandboxToolContext & {
  conversationKey: string;
};

interface MemorySaveInput {
  title: string;
  description: string;
  content: string;
  type?: MemoryType;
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
          if (!workspaceMemoryHarnessEnabled(ws.config)) {
            return toolError(
              `Error: the memory harness is disabled for workspace ${ws.name}`,
            );
          }
          const cleanTitle = cleanMemoryTitle(title ?? "");
          const cleanDescription = cleanMemoryDescription(description ?? "");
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

          const entry = memoryFileText({
            slug: slug,
            description: cleanDescription,
            type: memoryType,
            originSessionId: originSessionId,
            content: content ?? "",
          });
          const indexLine = memoryIndexLine(cleanTitle, slug, cleanDescription);

          const qFile = shellQuote(filePath);
          const qIndex = shellQuote(MEMORY_INDEX_PATH);
          const qHeader = shellQuote(MEMORY_INDEX_HEADER);
          // Anchored to `- [title](slug.md) — ` so a mere cross-reference never matches;
          // a safe BRE since slugs are [a-z0-9-] and titles have no `]`.
          const indexLinePattern = `^- \\[[^]]*](${slug}\\.md) — `;
          // mountpoint-s3 rejects O_APPEND and rename(), so the index is rebuilt in a variable and
          // rewritten in one `>`; `sync` uploads both files before the sandbox freezes.
          // grep exits 2 on a read error; the index is read first, so that error writes nothing.
          const code =
            `index_body='' && if [ -f ${qIndex} ]; then index_body=$(grep -v ${shellQuote(indexLinePattern)} ${qIndex}); [ "$?" -le 1 ] || exit 1; fi && ` +
            `if [ -z "$index_body" ]; then index_body=${qHeader}; fi && ` +
            `mkdir -p ${shellQuote(MEMORY_DIR)} && printf '%s' ${shellQuote(toBase64(entry))} | base64 -d > ${qFile} && sync ${qFile} && ` +
            `printf '%s\\n%s\\n' "$index_body" ${shellQuote(indexLine)} > ${qIndex} && ` +
            `sync ${qIndex} && printf 'Saved memory %s (indexed in %s)\\n' ${qFile} ${qIndex}`;
          const result = await runSandbox(ws.sandbox, ws.namespace, code, {
            onSandboxCpu: context.onSandboxCpu,
            metadata: sandboxRunMetadata(context, ws),
          });
          if (!result.ok) {
            return toolError(
              `${result.stderr}${result.stdout}`.trim() ||
                "Error: memory save failed",
            );
          }

          return result.stdout.trim();
        } catch (cause) {
          // toolError throws; rethrow as is so a fatal setup error is not prefixed twice.
          throw cause instanceof Error ? cause : new Error(String(cause));
        }
      },
    }),
  };
}

export function cleanMemoryDescription(description: string): string {
  return description.replace(/\s+/g, " ").trim();
}

// `[` or `]` would break the index line's markdown link and its anchored pattern.
export function cleanMemoryTitle(title: string): string {
  return title.replace(/[[\]]/g, " ").replace(/\s+/g, " ").trim();
}

export function memoryFileText(entry: MemoryEntry): string {
  return [
    "---",
    `name: ${entry.slug}`,
    `description: ${JSON.stringify(entry.description)}`,
    "metadata:",
    "  node_type: memory",
    `  type: ${entry.type}`,
    `  originSessionId: ${entry.originSessionId}`,
    `  modified: ${new Date().toISOString()}`,
    "---",
    "",
    entry.content,
    "",
  ].join("\n");
}

export function memoryIndexLine(
  title: string,
  slug: string,
  description: string,
): string {
  return `- [${title}](${slug}.md) — ${description}`;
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
