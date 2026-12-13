import { jsonSchema, tool, type ToolSet } from "ai";
import { matchesGlob } from "node:path";
import type { BroodsAccountClient } from "./account.ts";

const LISTING_PAGE = 1000;
// The client-side grep reads every file it searches: these keep one call bounded.
const GREP_MAX_FILES = 200;
const GREP_MAX_MATCHES = 200;
const GREP_MAX_FILE_BYTES = 1024 * 1024;
const INPUT_FIELDS: ReadonlyArray<keyof WorkspaceToolInput> = [
  "path",
  "content",
  "pattern",
  "command",
];
const WORKSPACE_TOOL_NAMES = [
  "read_file",
  "write_file",
  "delete_file",
  "list_files",
  "glob",
  "grep",
  "run_bash",
] as const;

export type WorkspaceToolName = (typeof WORKSPACE_TOOL_NAMES)[number];

/** Every tool's input; each tool's schema says which fields it needs. */
export interface WorkspaceToolInput {
  path?: string;
  content?: string;
  pattern?: string;
  command?: string;
}

interface InputSchema {
  type: "object";
  properties: Partial<
    Record<keyof WorkspaceToolInput, { type: "string"; description: string }>
  >;
  required: Array<keyof WorkspaceToolInput>;
  additionalProperties: false;
}

/** A framework-neutral tool: wrap it with `aiSdkTools`, `langchainTools` or your own framework. */
export interface WorkspaceTool {
  name: WorkspaceToolName;
  description: string;
  inputSchema: InputSchema;
  execute(input: WorkspaceToolInput): Promise<string>;
}

type WorkspaceToolsClient = Pick<
  BroodsAccountClient,
  | "deleteWorkspaceFile"
  | "execSandbox"
  | "listWorkspaceFilesPage"
  | "readWorkspaceFile"
  | "writeWorkspaceFile"
>;

export interface WorkspaceToolsOptions {
  workspaceId: string;
  /** Adds `run_bash` on this persistent sandbox, under the reservation it runs as. */
  sandbox?: { sandboxId: string; reservationKey: string };
  /** Keep only these tools. */
  only?: readonly WorkspaceToolName[];
}

/** LangChain.js's `tool` from `@langchain/core/tools`, or any factory with its shape. */
export type LangChainToolFactory<T> = (
  func: (input: WorkspaceToolInput) => Promise<string>,
  fields: { name: string; description: string; schema: InputSchema },
) => T;

/**
 * File and shell tools on one Broods workspace for an agent built outside Broods.
 * `run_bash` comes only with `sandbox`. Pass the result to `aiSdkTools` (AI SDK, Mastra)
 * or `langchainTools` (LangChain.js, LangGraph.js).
 */
export function workspaceTools(
  account: WorkspaceToolsClient,
  options: WorkspaceToolsOptions,
): WorkspaceTool[] {
  const { workspaceId, sandbox } = options;
  const tools: WorkspaceTool[] = [
    {
      name: "read_file",
      description: "Read a text file from the workspace.",
      inputSchema: schema({ path: "File path in the workspace" }),
      execute: async (input): Promise<string> =>
        (await readText(account, workspaceId, required(input.path, "path"))) ??
        `No such file: ${input.path}`,
    },
    {
      name: "write_file",
      description:
        "Write a text file to the workspace, creating folders and replacing what was there.",
      inputSchema: schema({
        path: "File path in the workspace",
        content: "The whole new content",
      }),
      execute: async (input): Promise<string> => {
        const path = required(input.path, "path");
        await account.writeWorkspaceFile(
          workspaceId,
          path,
          required(input.content, "content"),
        );

        return `Wrote ${path}`;
      },
    },
    {
      name: "delete_file",
      description: "Delete a file, or a folder and everything in it.",
      inputSchema: schema({ path: "File or folder path in the workspace" }),
      execute: async (input): Promise<string> => {
        const path = required(input.path, "path");
        const deleted = await account.deleteWorkspaceFile(workspaceId, path);

        return deleted ? `Deleted ${path}` : `No such file: ${path}`;
      },
    },
    {
      name: "list_files",
      description:
        "List one folder of the workspace; folders end with a slash. Omit path for the root.",
      inputSchema: schema({ path: "Folder path, empty for the root" }, []),
      execute: async (input): Promise<string> => {
        const folder = trimSlashes(input.path ?? "");
        const entries = await listAll(account, workspaceId, {
          prefix: folder ? `${folder}/` : undefined,
          delimiter: "/",
        });

        return (
          entries
            .map((entry): string =>
              entry.isFolder ? `${entry.path}/` : entry.path,
            )
            .join("\n") || "(empty)"
        );
      },
    },
    {
      name: "glob",
      description:
        "Find files whose path matches a glob, such as `src/**/*.ts`.",
      inputSchema: schema({ pattern: "Glob pattern" }),
      execute: async (input): Promise<string> => {
        const paths = await globPaths(
          account,
          workspaceId,
          required(input.pattern, "pattern"),
        );

        return paths.join("\n") || "No files match.";
      },
    },
    {
      name: "grep",
      description: `Search file contents for a regular expression; optionally only files matching a glob. Reads up to ${GREP_MAX_FILES} files.`,
      inputSchema: schema(
        { pattern: "Regular expression", path: "Glob of files to search" },
        ["pattern"],
      ),
      execute: async (input): Promise<string> =>
        await grep(
          account,
          workspaceId,
          new RegExp(required(input.pattern, "pattern")),
          input.path || "**",
        ),
    },
  ];
  if (sandbox) {
    tools.push({
      name: "run_bash",
      description:
        "Run a bash command in the sandbox and get its exit code, stdout and stderr.",
      inputSchema: schema({ command: "The bash command" }),
      execute: async (input): Promise<string> => {
        const result = await account.execSandbox(
          sandbox.sandboxId,
          sandbox.reservationKey,
          required(input.command, "command"),
        );

        return [
          `exit ${result.exitCode ?? "none"}${result.truncated ? " (output truncated)" : ""}`,
          result.stdout,
          result.stderr ? `stderr:\n${result.stderr}` : "",
        ]
          .filter(Boolean)
          .join("\n");
      },
    });
  }

  return options.only
    ? tools.filter(
        (entry): boolean => options.only?.includes(entry.name) === true,
      )
    : tools;
}

/** The tools as an AI SDK `ToolSet` for `generateText`, `streamText` or a Mastra agent. */
export function aiSdkTools(tools: readonly WorkspaceTool[]): ToolSet {
  return Object.fromEntries(
    tools.map((entry): [string, ToolSet[string]] => [
      entry.name,
      tool({
        description: entry.description,
        inputSchema: jsonSchema<WorkspaceToolInput>(entry.inputSchema),
        execute: (input: WorkspaceToolInput): Promise<string> =>
          entry.execute(input),
      }),
    ]),
  );
}

/** The tools for LangChain.js or LangGraph.js: pass `tool` from `@langchain/core/tools`. */
export function langchainTools<T>(
  tools: readonly WorkspaceTool[],
  factory: LangChainToolFactory<T>,
): T[] {
  return tools.map((entry): T =>
    factory((input): Promise<string> => entry.execute(input), {
      name: entry.name,
      description: entry.description,
      schema: entry.inputSchema,
    }),
  );
}

async function globPaths(
  account: WorkspaceToolsClient,
  workspaceId: string,
  pattern: string,
): Promise<string[]> {
  const glob = trimSlashes(pattern);
  const literal = glob
    .split("/")
    .findIndex((part): boolean => /[*?[{]/.test(part));
  const base = glob
    .split("/")
    .slice(0, literal === -1 ? undefined : literal)
    .join("/");
  const entries = await listAll(account, workspaceId, {
    prefix: base ? `${base}${literal === -1 ? "" : "/"}` : undefined,
  });

  return entries
    .filter(
      (entry): boolean => !entry.isFolder && matchesGlob(entry.path, glob),
    )
    .map((entry): string => entry.path);
}

async function grep(
  account: WorkspaceToolsClient,
  workspaceId: string,
  pattern: RegExp,
  glob: string,
): Promise<string> {
  const paths = await globPaths(account, workspaceId, glob);
  const matches: string[] = [];
  for (const path of paths.slice(0, GREP_MAX_FILES)) {
    const text = await readText(
      account,
      workspaceId,
      path,
      GREP_MAX_FILE_BYTES,
    );
    for (const [index, line] of (text ?? "").split("\n").entries()) {
      if (!pattern.test(line)) continue;
      matches.push(`${path}:${index + 1}:${line}`);
      if (matches.length >= GREP_MAX_MATCHES) {
        return `${matches.join("\n")}\n(stopped at ${GREP_MAX_MATCHES} matches)`;
      }
    }
  }
  const skipped =
    paths.length > GREP_MAX_FILES
      ? `\n(searched the first ${GREP_MAX_FILES} of ${paths.length} files; narrow path)`
      : "";

  return (matches.join("\n") || "No matches.") + skipped;
}

async function listAll(
  account: WorkspaceToolsClient,
  workspaceId: string,
  options: { prefix?: string; delimiter?: "/" },
): Promise<Array<{ path: string; isFolder: boolean }>> {
  const entries: Array<{ path: string; isFolder: boolean }> = [];
  let cursor: string | undefined;
  do {
    const page = await account.listWorkspaceFilesPage(workspaceId, {
      ...options,
      limit: LISTING_PAGE,
      ...(cursor ? { cursor: cursor } : {}),
    });
    entries.push(...page.files);
    cursor = page.nextCursor;
  } while (cursor);

  return entries;
}

async function readText(
  account: WorkspaceToolsClient,
  workspaceId: string,
  path: string,
  maxBytes?: number,
): Promise<string | null> {
  const response = await account.readWorkspaceFile(
    workspaceId,
    trimSlashes(path),
    maxBytes ? { range: { start: 0, end: maxBytes - 1 } } : {},
  );

  return response ? await response.text() : null;
}

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`${name} is required`);

  return value;
}

function schema(
  fields: Partial<Record<keyof WorkspaceToolInput, string>>,
  requiredFields?: Array<keyof WorkspaceToolInput>,
): InputSchema {
  const properties: InputSchema["properties"] = {};
  for (const name of INPUT_FIELDS) {
    const description = fields[name];
    if (description) {
      properties[name] = { type: "string", description: description };
    }
  }

  return {
    type: "object",
    properties: properties,
    required:
      requiredFields ??
      INPUT_FIELDS.filter((name): boolean => Boolean(fields[name])),
    additionalProperties: false,
  };
}

function trimSlashes(path: string): string {
  return path.replace(/^\/+|\/+$/g, "");
}
