import { jsonSchema, tool, type JSONSchema7, type ToolSet } from "ai";
import {
  diskWrite,
  filesInCore,
  resolveWorkspace,
  runSandbox,
  sandboxRunMetadata,
  toBase64,
  toWorkspaceRelative,
  workspaceParamSchema,
  type SandboxToolContext,
} from "./filesystem-utils.ts";
import { tellNotice } from "../sandbox/file-system-session.ts";
import { shellQuote } from "../sandbox/utils.ts";
import { toolError } from "./utils.ts";

interface WriteInput {
  file_path: string;
  content: string;
  workspace?: string;
  createOnly?: boolean;
}

export default function writeTool(context: SandboxToolContext): ToolSet {
  return {
    write: tool({
      description: `Writes a file to the workspace, overwriting it if it already exists.

Usage notes:
- file_path is relative to the workspace root; missing parent directories are created.
- Prefer editing an existing file with the \`edit\` tool over overwriting it with \`write\`.
- Always prefer this over \`bash\` redirection for creating files.`,
      inputSchema: jsonSchema(inputSchema(context)),
      execute: async function (input) {
        const { file_path, content, workspace, createOnly } =
          input as WriteInput;
        try {
          const ws = resolveWorkspace(context.workspaces, workspace);
          if (!ws?.sandbox) {
            return toolError("Error: workspace is read-only");
          }
          const rel = toWorkspaceRelative(file_path);
          if (rel === ".") {
            return toolError("Error: file_path must reference a file");
          }
          if (filesInCore(ws)) {
            if (createOnly)
              return toolError(
                "Error: createOnly needs a sandbox that mounts the workspace",
              );
            await diskWrite(ws, rel, content ?? "");

            return `Wrote ${rel} (${Buffer.byteLength(content ?? "")} bytes)`;
          }
          const code = writeScript(rel, content ?? "", createOnly === true);
          const result = await runSandbox(ws.sandbox, ws.namespace, code, {
            onSandboxCpu: context.onSandboxCpu,
            metadata: sandboxRunMetadata(context, ws),
          });
          if (!result.ok) {
            return toolError(
              `${tellNotice(result)}${result.stderr}${result.stdout}`.trim() ||
                "Error: write failed",
            );
          }

          return `${tellNotice(result)}${result.stdout.trim()}`;
        } catch (cause) {
          // toolError already threw; re-wrapping would prefix a setup error twice.
          throw cause instanceof Error ? cause : new Error(String(cause));
        }
      },
    }),
  };
}

// A reader never sees half a file: the bytes land beside it, are checked whole and synced, then
// renamed over it, or linked when createOnly, which the file server fails across mounts if the file
// exists. The last writer wins; an edit that read the file before this write is refused by its
// version.
export function writeScript(
  rel: string,
  content: string,
  createOnly: boolean,
): string {
  const q = shellQuote(rel);
  const temp = shellQuote(`.${crypto.randomUUID()}.broods-write`);

  return [
    `[ ! -d ${q} ] || { printf 'Error: %s is a directory\\n' ${q} >&2; exit 1; }`,
    `d=$(dirname -- ${q}) && mkdir -p "$d" && t="$d/"${temp} || exit 1`,
    `trap 'rm -f "$t"' EXIT`,
    `printf '%s' ${shellQuote(toBase64(content))} | base64 -d > "$t" || exit 1`,
    `[ "$(wc -c < "$t")" -eq ${Buffer.byteLength(content)} ] || { printf 'Error: short write to %s\\n' ${q} >&2; exit 1; }`,
    `if [ -e ${q} ]; then chmod "$(stat -c %a ${q} 2>/dev/null || stat -f %Lp ${q})" "$t" || exit 1; fi`,
    createOnly
      ? `sync "$t" && ln "$t" ${q} && sync "$d" || exit 1`
      : `sync "$t" && mv -f "$t" ${q} && sync "$d" || exit 1`,
    createOnly
      ? `printf 'Created %s\\n' ${q}`
      : `printf 'Wrote %s (%s bytes)\\n' ${q} ${Buffer.byteLength(content)}`,
  ].join("\n");
}

function inputSchema(context: SandboxToolContext): JSONSchema7 {
  const workspaceProp = workspaceParamSchema(context.workspaces);

  return {
    type: "object",
    properties: {
      file_path: {
        type: "string",
        description: "Path to write, relative to the workspace root.",
      },
      createOnly: {
        type: "boolean",
        description: "Create atomically and fail if the file exists.",
      },
      content: { type: "string", description: "Full file contents to write." },
      ...(workspaceProp ? { workspace: workspaceProp as JSONSchema7 } : {}),
    },
    required: ["file_path", "content"],
    additionalProperties: false,
  };
}
