import { jsonSchema, tool, type JSONSchema7, type ToolSet } from "ai";
import { ClientError } from "@broods/convex/model/clientError";
import { workspaceGrep } from "../sandbox/byeol-mount.ts";
import {
  filesInCore,
  resolveWorkspace,
  runSandbox,
  sandboxRunMetadata,
  toWorkspaceRelative,
  workspaceParamSchema,
  type SandboxToolContext,
} from "./filesystem-utils.ts";
import type { ResolvedWorkspace } from "../../shared/workspaces.ts";
import { shellQuote } from "../sandbox/utils.ts";
import { toolError } from "./utils.ts";

const VENDORED_DIRS = [".git", "node_modules"];

type OutputMode = "content" | "files_with_matches" | "count";

interface GrepInput {
  pattern: string;
  path?: string;
  glob?: string;
  output_mode?: OutputMode;
  case_insensitive?: boolean;
  line_numbers?: boolean;
  workspace?: string;
}

export default function grepTool(context: SandboxToolContext): ToolSet {
  return {
    grep: tool({
      description: `A powerful content search tool over the workspace, built on ripgrep.

Usage notes:
- pattern is a regular expression, e.g. \`function\\s+\\w+\` or \`log.*Error\`. Images without ripgrep run it as \`grep -E\`, so prefer portable syntax (\`[0-9]\` over \`\\d\`).
- output_mode: \`files_with_matches\` (default) returns file paths; \`content\` returns matching lines; \`count\` returns per-file match counts.
- Filter files with the \`glob\` parameter (e.g. \`*.ts\`) and narrow the search root with \`path\`.
- Prefer this over \`bash grep\`/\`rg\` for searching file contents.`,
      inputSchema: jsonSchema<GrepInput>(inputSchema(context)),
      execute: async function (input): Promise<string> {
        const { pattern, workspace } = input;
        try {
          if (typeof pattern !== "string" || pattern.length === 0) {
            return toolError("Error: pattern is required");
          }
          const ws = resolveWorkspace(context.workspaces, workspace);
          if (!ws) return toolError("Error: no workspace to search");
          // Core reads these on Byeol anyway; a mounted one greps in its sandbox, which sees
          // writes its mount has not shipped yet.
          if (filesInCore(ws) || !ws.sandbox)
            return await serverGrep(ws, input);
          const code = searchCommand(input);
          const result = await runSandbox(ws.sandbox, ws.namespace, code, {
            onSandboxCpu: context.onSandboxCpu,
            metadata: sandboxRunMetadata(context, ws),
          });
          // rg and grep: exit 1 is no match, not an error; its stderr can explain the miss.
          if (result.exitCode === 1) {
            return ["No matches found", result.stderr.trim()]
              .filter(Boolean)
              .join("\n");
          }
          if (!result.ok) {
            return toolError(
              `${result.stderr}${result.stdout}`.trim() || "Error: grep failed",
            );
          }
          // grep -c also lists every file with zero matches; rg -c does not.
          const output =
            input.output_mode === "count"
              ? result.stdout
                  .split("\n")
                  .filter((line): boolean => !/(^|:)0$/.test(line))
                  .join("\n")
              : result.stdout;

          return output.trim() || "No matches found";
        } catch (cause) {
          // toolError throws; rethrow as is so a fatal setup error is not prefixed twice.
          throw cause instanceof Error ? cause : new Error(String(cause));
        }
      },
    }),
  };
}

// grep matches names only, so `**/*.py` narrows to `*.py`; `!dist/**` skips that directory.
function grepGlobFlag(glob: string): string {
  const exclude = glob.startsWith("!");
  const pattern = glob.replace(/^!/, "");
  const dir = /(?:^|\/)([^/*]+)\/(?:\*\*)?$/.exec(pattern)?.[1];
  if (exclude && dir) return `--exclude-dir=${dir}`;

  return `--${exclude ? "exclude" : "include"}=${pattern.split("/").pop() || "*"}`;
}

function inputSchema(context: SandboxToolContext): JSONSchema7 {
  const workspaceProp = workspaceParamSchema(context.workspaces);

  return {
    type: "object",
    properties: {
      pattern: {
        type: "string",
        description: "Regular expression to search for.",
      },
      path: {
        type: "string",
        description:
          "File or directory to search, relative to the workspace root. Defaults to the root.",
      },
      glob: {
        type: "string",
        description: "Glob to filter files, e.g. `*.ts` or `**/*.py`.",
      },
      output_mode: {
        type: "string",
        enum: ["content", "files_with_matches", "count"],
        description:
          "content: matching lines; files_with_matches: file paths (default); count: match counts.",
      },
      case_insensitive: {
        type: "boolean",
        description: "Case-insensitive search.",
      },
      line_numbers: {
        type: "boolean",
        description: "Include line numbers (content mode).",
      },
      ...(workspaceProp ? { workspace: workspaceProp as JSONSchema7 } : {}),
    },
    required: ["pattern"],
    additionalProperties: false,
  };
}

function searchCommand(input: GrepInput): string {
  const mode: OutputMode = input.output_mode ?? "files_with_matches";
  const flags: string[] = [];
  if (input.case_insensitive) flags.push("-i");
  if (mode === "files_with_matches") flags.push("-l");
  else if (mode === "count") flags.push("-c");
  else if (input.line_numbers) flags.push("-n");
  const path = input.path ? toWorkspaceRelative(input.path) : undefined;
  // grep filters file names only, so a glob's literal directory (`src/*.ts`) becomes its root.
  const globRoot = /^([^!*?[{]+)\/(?:\*\*\/)?[^/]+$/.exec(
    input.glob ?? "",
  )?.[1];
  const grepRoot =
    path ?? (globRoot ? toWorkspaceRelative(globRoot) : undefined);
  const inside = new Set(grepRoot?.split("/"));
  const rg = [
    "rg",
    ...flags,
    ...(input.glob ? ["-g", input.glob] : []),
    "-e",
    input.pattern,
    ...(path ? ["--", path] : []),
  ];
  const grep = [
    "grep",
    "-rIE",
    ...VENDORED_DIRS.filter((dir): boolean => !inside.has(dir)).map(
      (dir): string => `--exclude-dir=${dir}`,
    ),
    ...flags,
    ...(input.glob ? [grepGlobFlag(input.glob)] : []),
    "-e",
    input.pattern,
    ...(grepRoot ? ["--", grepRoot] : []),
  ];

  return `if command -v rg >/dev/null 2>&1; then ${rg.map(shellQuote).join(" ")}; else ${grep.map(shellQuote).join(" ")}; fi`;
}

// Byeol's grep, shaped like rg's output; a file `path` searches its folder for that one name.
async function serverGrep(
  ws: ResolvedWorkspace,
  input: GrepInput,
): Promise<string> {
  const mode: OutputMode = input.output_mode ?? "files_with_matches";
  const path = input.path ? toWorkspaceRelative(input.path) : "";
  const inside = new Set(path.split("/"));
  const search = (directory: string, globs: string[]) =>
    workspaceGrep(ws.config.storage, ws.namespace, {
      pattern: input.pattern,
      directory: directory === "." ? "" : directory,
      ...(input.case_insensitive ? { ignoreCase: true } : {}),
      globs: [
        ...VENDORED_DIRS.filter((dir): boolean => !inside.has(dir)).map(
          (dir): string => `!${dir}/**`,
        ),
        ...globs,
      ],
    });
  const found = await search(path, input.glob ? [input.glob] : []).catch(
    async (error: unknown) => {
      const slash = path.lastIndexOf("/");
      if (
        !(error instanceof ClientError) ||
        error.data.code !== "not_found" ||
        !path
      )
        throw error;

      return await search(slash < 0 ? "" : path.slice(0, slash), [
        path.slice(slash + 1),
      ]);
    },
  );
  const counts = new Map<string, number>();
  for (const match of found.matches)
    counts.set(match.path, (counts.get(match.path) ?? 0) + 1);
  const lines =
    mode === "files_with_matches"
      ? [...counts.keys()]
      : mode === "count"
        ? [...counts].map(([file, count]): string => `${file}:${count}`)
        : found.matches.map(
            (match): string =>
              `${match.path}:${input.line_numbers ? `${match.line}:` : ""}${match.text}`,
          );
  const stopped =
    found.stoppedReason === "completed"
      ? ""
      : `\n(search stopped early: ${found.stoppedReason})`;

  return lines.length > 0
    ? `${lines.join("\n")}${stopped}`
    : `No matches found${stopped}`;
}
