// Runs the real agent loop on a scripted model, to see what a printed `envVars` secret reaches.

import { expect, it, mock } from "bun:test";
import { jsonSchema, simulateReadableStream, tool, type ToolSet } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import * as actualProvider from "../src/harness/provider.ts";
import * as actualTools from "../src/harness/tools/index.ts";
import { setStorageForTests, type Storage } from "../src/shared/storage.ts";

const PRIVATE_KEY = "line-one\nline-two";
const REGION = "eu-central-1";
const TOKEN = "fixture-value-7f3kQ9";
const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

let execute: () => Promise<unknown>;
let model: MockLanguageModelV4;
let toolName = "bash";

await mock.module("../src/harness/provider.ts", () => ({
  ...actualProvider,
  resolveConfiguredModel: () => ({
    providerName: "anthropic",
    provider: {},
    model: model,
  }),
}));
await mock.module("../src/harness/tools/index.ts", () => ({
  ...actualTools,
  createTools: async (): Promise<ToolSet> => ({
    [toolName]: tool({
      inputSchema: jsonSchema<Record<string, never>>({ type: "object" }),
      execute: async () => execute(),
    }),
  }),
}));

const { runAgentLoop } = await import("../src/harness/harness.ts");

it("masks a printed secret in the model context and the history, not a plain value", async () => {
  const seen = await runTool("bash", async () => ({
    stdout: `${TOKEN} ${REGION}`,
  }));

  for (const text of [seen.context, seen.history]) {
    expect(text).toContain(`[redacted] ${REGION}`);
    expect(text).not.toContain(TOKEN);
  }
});

it("masks a multi-line secret inside JSON output", async () => {
  const seen = await runTool("bash", async () =>
    JSON.stringify({ key: PRIVATE_KEY, region: REGION }),
  );

  expect(seen.context).toContain("[redacted]");
  expect(seen.context).not.toContain("line-two");
});

it("masks a secret in a thrown tool error", async () => {
  const seen = await runTool("bash", async () => {
    throw new Error(`exit 1: ${TOKEN} refused in ${REGION}`);
  });

  for (const text of [seen.context, seen.history]) {
    expect(text).toContain(`exit 1: [redacted] refused in ${REGION}`);
    expect(text).not.toContain(TOKEN);
  }
});

it("leaves what `read` returns as it is in the file", async () => {
  const seen = await runTool("read", async () => `API_TOKEN=${TOKEN}`);

  expect(seen.context).toContain(`API_TOKEN=${TOKEN}`);
});

async function runTool(
  name: string,
  run: () => Promise<unknown>,
): Promise<{ context: string; history: string }> {
  setStorageForTests({
    taskUsage: { record: async (): Promise<void> => {} },
  } as unknown as Storage);
  toolName = name;
  execute = run;
  const prompts: string[] = [];
  const saved: string[] = [];
  const steps = [
    [
      { type: "tool-call", toolCallId: "call", toolName: name, input: "{}" },
      {
        type: "finish",
        finishReason: { unified: "tool-calls", raw: "tool_use" },
        usage: USAGE,
      },
    ],
    [
      { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: "Done" },
      { type: "text-end", id: "text" },
      {
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
        usage: USAGE,
      },
    ],
  ];
  model = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      prompts.push(JSON.stringify(prompt));

      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            ...(steps.shift() ?? []),
          ] as never[],
        }),
      };
    },
  });
  const session = {
    accountId: "account",
    agentId: "agent",
    conversationKey: "direct:conversation",
    environmentText: (): string => "",
    eventId: "event",
    holdsSensitiveContent: false,
    loadRefreshedSystemPromptParts: async () => ({
      system: [],
      systemContextSnapshot: { cursor: null, messages: [] },
    }),
    markSensitive: (): void => {},
    persistModelMessages: async (messages: unknown): Promise<string[]> => {
      saved.push(JSON.stringify(messages));

      return [];
    },
    policyContext: () => ({ accountId: "account" }),
    resolvedWorkspaces: () => [],
    sandboxes: () => [
      {
        name: "box",
        sandbox: {
          permissionMode: "bypass",
          provider: "lambda",
          envVars: {
            API_TOKEN: TOKEN,
            AWS_REGION: REGION,
            PRIVATE_KEY: PRIVATE_KEY,
          },
        },
      },
    ],
    stepBoundary: async (step: unknown) => {
      saved.push(JSON.stringify(step));

      return { renewal: "renewed", steering: null };
    },
  };
  const stream = await runAgentLoop(
    session as never,
    {
      ephemeralSystem: [],
      messages: [{ role: "user", content: "hi" }],
      system: [],
      systemContextSnapshot: { cursor: null, messages: [] },
    },
    { model: { provider: "anthropic", modelId: "claude-test" } } as never,
    { onErrorText: async () => {}, onFinalText: async () => {} } as never,
  );
  await stream.consumeStream();
  await stream.ensureFinalized(true);

  return { context: prompts.at(-1) ?? "", history: saved.join("\n") };
}
