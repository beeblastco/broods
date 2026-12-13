import { describe, expect, it } from "bun:test";
import { generateText, isStepCount } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { SandboxExecResult, WorkspaceFilesPage } from "../src/account.ts";
import {
  aiSdkTools,
  langchainTools,
  workspaceTools,
  type WorkspaceToolInput,
} from "../src/tools.ts";

type GenerateResult = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>;

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

describe("workspaceTools", (): void => {
  it("lets an AI SDK agent write a file and read it back", async (): Promise<void> => {
    const { client, files } = fakeWorkspace();
    const calls: Array<[string, WorkspaceToolInput]> = [
      ["write_file", { path: "notes/plan.md", content: "ship it" }],
      ["read_file", { path: "notes/plan.md" }],
    ];
    let step = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async (): Promise<GenerateResult> => {
        const call = calls[step];
        step += 1;

        return call
          ? {
              content: [
                {
                  type: "tool-call" as const,
                  toolCallId: `call-${step}`,
                  toolName: call[0],
                  input: JSON.stringify(call[1]),
                },
              ],
              finishReason: { unified: "tool-calls" as const, raw: undefined },
              usage: USAGE,
              warnings: [],
            }
          : {
              content: [{ type: "text" as const, text: "done" }],
              finishReason: { unified: "stop" as const, raw: undefined },
              usage: USAGE,
              warnings: [],
            };
      },
    });

    const result = await generateText({
      model: model,
      prompt: "write the plan",
      tools: aiSdkTools(workspaceTools(client, { workspaceId: "ws_1" })),
      stopWhen: isStepCount(5),
    });

    expect(files.get("notes/plan.md")).toBe("ship it");
    expect(
      result.steps.flatMap((entry): unknown[] =>
        entry.toolResults.map((toolResult): unknown => toolResult.output),
      ),
    ).toEqual(["Wrote notes/plan.md", "ship it"]);
  });

  it("lists, globs and greps the workspace", async (): Promise<void> => {
    const { client } = fakeWorkspace({
      "src/a.ts": "const a = 1;\nexport const answer = 42;",
      "src/lib/b.ts": "export const b = answer;",
      "README.md": "answer here",
    });
    const run = toolRunner(workspaceTools(client, { workspaceId: "ws_1" }));

    expect(await run("list_files", {})).toBe("README.md\nsrc/");
    expect(await run("glob", { pattern: "src/**/*.ts" })).toBe(
      "src/a.ts\nsrc/lib/b.ts",
    );
    expect(await run("grep", { pattern: "answer", path: "src/**" })).toBe(
      "src/a.ts:2:export const answer = 42;\nsrc/lib/b.ts:1:export const b = answer;",
    );
    expect(await run("read_file", { path: "missing.txt" })).toBe(
      "No such file: missing.txt",
    );
  });

  it("adds run_bash only with a sandbox and keeps only the tools asked for", async (): Promise<void> => {
    const { client } = fakeWorkspace();
    expect(
      workspaceTools(client, { workspaceId: "ws_1" }).map(
        (entry): string => entry.name,
      ),
    ).not.toContain("run_bash");
    const tools = workspaceTools(client, {
      workspaceId: "ws_1",
      sandbox: { sandboxId: "sb_1", reservationKey: "key" },
      only: ["run_bash"],
    });

    expect(tools.map((entry): string => entry.name)).toEqual(["run_bash"]);
    expect(await toolRunner(tools)("run_bash", { command: "echo hi" })).toBe(
      "exit 0\nran: echo hi",
    );
  });

  it("hands LangChain's tool factory a JSON schema per tool", (): void => {
    const { client } = fakeWorkspace();
    const made = langchainTools(
      workspaceTools(client, { workspaceId: "ws_1", only: ["read_file"] }),
      (func, fields): Record<string, unknown> & typeof fields => ({
        func: func,
        ...fields,
      }),
    );

    expect(made).toHaveLength(1);
    expect(made[0]?.name).toBe("read_file");
    expect(made[0]?.schema.required).toEqual(["path"]);
  });
});

function toolRunner(
  tools: ReturnType<typeof workspaceTools>,
): (name: string, input: WorkspaceToolInput) => Promise<string> {
  return async (name, input): Promise<string> => {
    const found = tools.find((entry): boolean => entry.name === name);
    if (!found) throw new Error(`no tool ${name}`);

    return await found.execute(input);
  };
}

function fakeWorkspace(seed: Record<string, string> = {}): {
  client: Parameters<typeof workspaceTools>[0];
  files: Map<string, string>;
} {
  const files = new Map(Object.entries(seed));
  const client: Parameters<typeof workspaceTools>[0] = {
    deleteWorkspaceFile: async (_id, path): Promise<number> =>
      files.delete(path) ? 1 : 0,
    execSandbox: async (_id, _key, code): Promise<SandboxExecResult> => ({
      ok: true,
      runtime: "bash",
      exitCode: 0,
      stdout: `ran: ${code}`,
      stderr: "",
      durationMs: 1,
      truncated: false,
      provider: "sandbox",
    }),
    listWorkspaceFilesPage: async (
      _id,
      options,
    ): Promise<WorkspaceFilesPage> => {
      const prefix = options.prefix ?? "";
      const entries = new Map<string, boolean>();
      for (const path of [...files.keys()].sort()) {
        if (!path.startsWith(prefix)) continue;
        const rest = path.slice(prefix.length);
        const folder = options.delimiter ? rest.split("/")[0] : undefined;
        if (folder !== undefined && folder !== rest) {
          entries.set(`${prefix}${folder}`, true);
        } else {
          entries.set(path, false);
        }
      }

      return {
        files: [...entries].map(
          ([path, isFolder]): WorkspaceFilesPage["files"][number] => ({
            path: path,
            name: path.split("/").pop() ?? path,
            isFolder: isFolder,
          }),
        ),
      };
    },
    readWorkspaceFile: async (_id, path): Promise<Response | null> => {
      const text = files.get(path);

      return text === undefined ? null : new Response(text);
    },
    writeWorkspaceFile: async (_id, path, body): Promise<void> => {
      files.set(path, await new Response(body).text());
    },
  };

  return { client: client, files: files };
}
