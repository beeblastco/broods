import { jsonSchema, tool, type JSONSchema7, type ToolSet } from "ai";
import { FileSystemChangedError } from "@broods/convex/model/file-system";
import {
  fileLockScript,
  filesInCore,
  resolveWorkspace,
  runSandbox,
  sandboxRunMetadata,
  toBase64,
  toWorkspaceRelative,
  workspaceParamSchema,
  type SandboxToolContext,
} from "./filesystem-utils.ts";
import type { ResolvedWorkspace } from "../../shared/workspaces.ts";
import { MAX_ATTACHMENT_BYTES } from "../../shared/media-types.ts";
import { workspaceDisk } from "../sandbox/file-system-mount.ts";
import { tellNotice } from "../sandbox/file-system-session.ts";
import { shellQuote } from "../sandbox/utils.ts";
import { toolError } from "./utils.ts";

// How `file-system replace` says the file no longer has the version it was given.
const FILE_SYSTEM_REPLACE_CHANGED = 3;

interface EditInput {
  file_path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
  workspace?: string;
}

export default function editTool(context: SandboxToolContext): ToolSet {
  return {
    edit: tool({
      description: `Performs exact string replacements in a workspace file.

Usage notes:
- file_path is relative to the workspace root.
- old_string must match the file contents exactly, including whitespace and indentation, and must be unique unless replace_all is true; otherwise the edit fails.
- new_string must differ from old_string.
- The edit fails if the file does not exist — use the \`write\` tool to create new files.`,
      inputSchema: jsonSchema(inputSchema(context)),
      execute: async function (input) {
        const { file_path, old_string, new_string, replace_all, workspace } =
          input as EditInput;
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
            return await editOnDisk(
              ws,
              rel,
              old_string ?? "",
              new_string ?? "",
              replace_all === true,
            );
          }
          const options = {
            onSandboxCpu: context.onSandboxCpu,
            metadata: sandboxRunMetadata(context, ws),
          };
          const code = editScript(
            rel,
            old_string ?? "",
            new_string ?? "",
            replace_all === true,
          );
          const result = await runSandbox(
            ws.sandbox,
            ws.namespace,
            code,
            options,
          );
          if (!result.ok) {
            return toolError(
              `${tellNotice(result)}${result.stderr}${result.stdout}`.trim() ||
                "Error: edit failed",
            );
          }

          return `${tellNotice(result)}${result.stdout.trim()}`;
        } catch (cause) {
          // toolError throws; rethrow as is so a fatal setup error is not prefixed twice.
          throw cause instanceof Error ? cause : new Error(String(cause));
        }
      },
    }),
  };
}

// The node script's rules, run in core on the file system disk. The write names the version read,
// so an edit another writer made in between is never overwritten.
async function editOnDisk(
  ws: ResolvedWorkspace,
  rel: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): Promise<string> {
  if (oldString.length === 0) toolError("Error: old_string must not be empty");
  if (oldString === newString)
    toolError("Error: old_string and new_string are identical");
  const disk = await workspaceDisk(ws.config.storage, ws.namespace);
  const read = await disk.readVersioned(rel, MAX_ATTACHMENT_BYTES);
  if (!read) return toolError(`Error: file not found: ${rel}`);
  // ignoreBOM keeps the byte order mark in the text, so the write puts it back.
  const data = new TextDecoder("utf-8", { ignoreBOM: true }).decode(read.bytes);
  const count = data.split(oldString).length - 1;
  if (count === 0) toolError(`Error: old_string not found in ${rel}`);
  if (!replaceAll && count > 1)
    toolError(
      `Error: old_string is not unique (${count} matches); add context or set replace_all`,
    );
  const updated = replaceAll
    ? data.split(oldString).join(newString)
    : data.replace(oldString, () => newString);
  try {
    await disk.write(rel, updated, { mode: "keep", ifVersion: read.version });
  } catch (error) {
    if (error instanceof FileSystemChangedError) toolError(changedMessage(rel));
    throw error;
  }
  const replacements = replaceAll ? count : 1;

  return `Edited ${rel} (${replacements} replacement${replacements === 1 ? "" : "s"})`;
}

// Run in the sandbox. A symlink is edited where it points. The file server checks the version read
// in the commit that replaces the file, so no writer in between is ever overwritten, API calls
// included. The lock only makes edit tools on one file wait for each other instead of refusing all
// but one.
export function editScript(
  path: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): string {
  const tempName = crypto.randomUUID();
  const pathB64 = toBase64(path);
  const oldB64 = toBase64(oldString);
  const newB64 = toBase64(newString);

  return [
    `command -v file-system >/dev/null 2>&1 || { printf 'Error: this sandbox has no file-system command, so %s cannot be checked for changes by other writers: install file-system in its image\\n' ${shellQuote(path)} >&2; exit 1; }`,
    fileLockScript(shellQuote(path)),
    "node <<'NODEEOF'",
    "const fs = require('node:fs');",
    "const { spawnSync } = require('node:child_process');",
    `const path = Buffer.from("${pathB64}", "base64").toString("utf8");`,
    `const oldString = Buffer.from("${oldB64}", "base64").toString("utf8");`,
    `const newString = Buffer.from("${newB64}", "base64").toString("utf8");`,
    `const replaceAll = ${replaceAll ? "true" : "false"};`,
    "function fail(message) { process.stderr.write(message + '\\n'); process.exit(1); }",
    "function fileSystem(...args) { return spawnSync('file-system', args, { encoding: 'utf8' }); }",
    "function reason(run) { return (run.error ? run.error.message : run.stderr).trim(); }",
    "if (oldString.length === 0) fail('Error: old_string must not be empty');",
    "if (oldString === newString) fail('Error: old_string and new_string are identical');",
    "let real, bytes, version;",
    "try {",
    "  real = fs.realpathSync(path);",
    // Before the read: what is read is then this version or a later one.
    "  version = fileSystem('file-version', real);",
    "  bytes = fs.readFileSync(real);",
    "} catch (error) {",
    "  if (error && error.code === 'ENOENT') fail(`Error: file not found: ${path}`);",
    "  throw error;",
    "}",
    "if (version.status !== 0) fail(`Error: cannot tell the version of ${path}: ${reason(version)}`);",
    "const data = bytes.toString('utf8');",
    "const count = data.split(oldString).length - 1;",
    "if (count === 0) fail(`Error: old_string not found in ${path}`);",
    "if (!replaceAll && count > 1) fail(`Error: old_string is not unique (${count} matches); add context or set replace_all`);",
    "const updated = replaceAll ? data.split(oldString).join(newString) : data.replace(oldString, () => newString);",
    // Beside the file, checked whole and synced, then put over it: a reader never sees half.
    `const temp = require('node:path').dirname(real) + '/.${tempName}.broods-edit';`,
    "try {",
    "  const fd = fs.openSync(temp, 'w');",
    "  try { fs.fchmodSync(fd, fs.statSync(real).mode & 0o7777); fs.writeFileSync(fd, updated, 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }",
    "  if (fs.statSync(temp).size !== Buffer.byteLength(updated)) throw new Error(`Error: short write to ${path}`);",
    "  const replaced = fileSystem('replace', '--if-version', version.stdout.trim(), temp, real);",
    `  if (replaced.status === ${FILE_SYSTEM_REPLACE_CHANGED}) throw new Error(\`${changedMessage("${path}")}\`);`,
    "  if (replaced.status !== 0) throw new Error(`Error: cannot replace ${path}: ${reason(replaced)}`);",
    "} catch (error) {",
    "  fs.rmSync(temp, { force: true });",
    "  fail(error instanceof Error ? error.message : String(error));",
    "}",
    "const replacements = replaceAll ? count : 1;",
    "process.stdout.write(`Edited ${path} (${replacements} replacement${replacements === 1 ? '' : 's'})\\n`);",
    "NODEEOF",
  ].join("\n");
}

function changedMessage(path: string): string {
  return `Error: ${path} changed since it was read; read it again and retry`;
}

function inputSchema(context: SandboxToolContext): JSONSchema7 {
  const workspaceProp = workspaceParamSchema(context.workspaces);

  return {
    type: "object",
    properties: {
      file_path: {
        type: "string",
        description: "Path to edit, relative to the workspace root.",
      },
      old_string: { type: "string", description: "The exact text to replace." },
      new_string: {
        type: "string",
        description: "The replacement text (must differ from old_string).",
      },
      replace_all: {
        type: "boolean",
        description:
          "Replace every occurrence instead of requiring a unique match.",
      },
      ...(workspaceProp ? { workspace: workspaceProp as JSONSchema7 } : {}),
    },
    required: ["file_path", "old_string", "new_string"],
    additionalProperties: false,
  };
}
