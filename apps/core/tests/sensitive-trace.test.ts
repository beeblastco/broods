import { afterEach, beforeEach, expect, it, mock } from "bun:test";
import { jsonSchema, simulateReadableStream, tool, type ToolSet } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type { ObservabilitySpanRow } from "../../../packages/broods/src/observability-contracts.ts";
import * as actualNats from "../src/shared/nats.ts";
import * as actualProvider from "../src/harness/provider.ts";
import * as actualTools from "../src/harness/tools/index.ts";
import { setStorageForTests, type Storage } from "../src/shared/storage.ts";

const BALANCE = "4242.17-BALANCE";
const USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const ORIGINAL_ENV = { ...process.env };
const ORIGINAL_STDOUT_WRITE = process.stdout.write.bind(process.stdout);

interface FakeSession {
  holdsSensitiveContent: boolean;
  [key: string]: unknown;
}

const published: { subject: string; data: string }[] = [];
let stdout = "";
let sensitiveTools: string[] = [];
let model: MockLanguageModelV4;

await mock.module("../src/shared/nats.ts", () => ({
  ...actualNats,
  ensureObservabilityStream: async (): Promise<void> => {},
  getSharedNatsConn: () =>
    Promise.resolve({
      publish: (subject: string, data: Uint8Array): void => {
        published.push({
          subject: subject,
          data: new TextDecoder().decode(data),
        });
      },
    }),
}));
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
  createTools: async (context: {
    sensitiveTools?: Set<string>;
  }): Promise<ToolSet> => {
    for (const name of sensitiveTools) context.sensitiveTools?.add(name);

    return {
      bank__get_balance: tool({
        inputSchema: jsonSchema<{ account: string }>({ type: "object" }),
        execute: async (): Promise<{ balance: string }> => ({
          balance: BALANCE,
        }),
      }),
      notes__echo: tool({
        inputSchema: jsonSchema<{ text: string }>({ type: "object" }),
        execute: async ({ text }): Promise<string> => text,
      }),
    };
  },
}));

beforeEach((): void => {
  published.length = 0;
  stdout = "";
  process.env.STAGE_TICKET_SECRET = "stage-secret";
  process.env.DEPLOYMENT_ENVIRONMENT = "test";
  process.env.FILESYSTEM_BUCKET_NAME = "filesystem-bucket";
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    stdout += String(chunk);

    return true;
  }) as typeof process.stdout.write;
  setStorageForTests({
    taskUsage: { record: async (): Promise<void> => {} },
  } as unknown as Storage);
});

afterEach((): void => {
  process.stdout.write = ORIGINAL_STDOUT_WRITE;
  process.env = { ...ORIGINAL_ENV };
  sensitiveTools = [];
});

it("traces a run as metadata only from its first sensitive call on", async () => {
  sensitiveTools = ["bank__get_balance"];
  const session = await runTurn(false);

  const spans = finalSpans();
  const [balance, echo] = toolSpans(spans);
  expectMetadataOnly(balance);
  expectMetadataOnly(echo);
  expect(balance?.attributes?.["tool.name"]).toBe("bank__get_balance");
  expect(echo?.attributes?.["tool.name"]).toBe("notes__echo");
  const steps = spans.filter((span) => span.kind === "model.step");
  expect(steps).toHaveLength(3);
  // Step 0 opened before the call: its input never held the balance, so it keeps it.
  expect(steps[0]?.attributes?.["model.input"]).toContain("what is my balance");
  for (const step of steps) {
    expect(step.attributes?.["model.response"]).toMatch(/^hmac-sha256:/);
    expect(step.attributes?.["model.input_tokens"]).toBe(10);
  }
  expect(steps[2]?.attributes?.["model.input"]).toMatch(/^hmac-sha256:/);
  const root = spans.find((span) => span.kind === "task");
  expect(root?.attributes?.["usage.total_tokens"]).toBe(45);
  expect(session.holdsSensitiveContent).toBe(true);
  // Every row ever published, running ones and logs included, and stdout.
  expect(published.map((row) => row.data).join("\n")).not.toContain("4242.17");
  expect(stdout).not.toContain("4242.17");
});

it("leaves a run that calls no sensitive tool unchanged", async () => {
  await runTurn(false);

  const [balance, echo] = toolSpans(finalSpans());
  expect(balance?.attributes?.["tool.output"]).toContain(BALANCE);
  expect(echo?.attributes?.["tool.input"]).toContain("4242.17");
});

it("hashes from the start a run whose conversation already holds sensitive content", async () => {
  await runTurn(true);

  const spans = finalSpans();
  const root = spans.find((span) => span.kind === "task");
  expect(root?.attributes?.["task.input"]).toMatch(/^hmac-sha256:/);
  expect(root?.attributes?.["model.input"]).toMatch(/^hmac-sha256:/);
  for (const step of spans.filter((span) => span.kind === "model.step")) {
    expect(step.attributes?.["model.input"]).toMatch(/^hmac-sha256:/);
  }
  expect(published.map((row) => row.data).join("\n")).not.toContain(
    "what is my balance",
  );
});

it("hashes equal content to the same value within an account only", async () => {
  process.env.STAGE_TICKET_SECRET = "stage-secret";
  const { hashTraceContent } = await import("../src/harness/trace-content.ts");

  expect(hashTraceContent("acct", { b: 1, a: 2 })).toBe(
    hashTraceContent("acct", { a: 2, b: 1 }),
  );
  expect(hashTraceContent("acct", "1")).not.toBe(
    hashTraceContent("other", "1"),
  );
});

async function runTurn(holdsSensitiveContent: boolean): Promise<FakeSession> {
  model = new MockLanguageModelV4({
    doStream: [
      { stream: step(toolCall("bank__get_balance", { account: "chk" })) },
      { stream: step(toolCall("notes__echo", { text: "4242.17" })) },
      { stream: step(textReply("Your balance is 4242.17.")) },
    ],
  });
  const session: FakeSession = {
    holdsSensitiveContent: holdsSensitiveContent,
    accountId: "acct",
    agentId: "agent",
    endpointId: "endpoint",
    projectSlug: "project",
    stageSlug: "dev",
    conversationKey: "direct:conversation",
    eventId: "event",
    resolvedWorkspaces: () => [],
    sandboxes: () => [],
    environmentText: () => "<environment>",
    persistModelMessages: async (): Promise<string[]> => [],
    stepBoundary: async () => ({ renewal: "renewed", steering: null }),
    loadRefreshedSystemPromptParts: async () => ({
      systemContextSnapshot: { cursor: null, messages: [] },
      system: [],
    }),
  };
  const { runAgentLoop } = await import("../src/harness/harness.ts");
  const stream = await runAgentLoop(
    session as never,
    {
      messages: [{ role: "user", content: "what is my balance?" }],
      system: [],
      ephemeralSystem: [],
      systemContextSnapshot: { cursor: null, messages: [] },
    },
    { model: { provider: "anthropic", modelId: "claude-test" } },
    { onFinalText: async (): Promise<void> => {}, onErrorText: async () => {} },
  );
  await stream.consumeStream();
  await stream.ensureFinalized(true);
  await Bun.sleep(10);

  return session;
}

function expectMetadataOnly(span: ObservabilitySpanRow | undefined): void {
  const attributes = span?.attributes ?? {};
  expect(attributes["tool.input"]).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
  expect(attributes["tool.output"]).toMatch(/^hmac-sha256:/);
  expect(attributes["tool.state"]).toBe("completed");
  expect(span?.durationMs).toBeGreaterThanOrEqual(0);
}

// The last row published per span: what the dashboard and `broods trace` show.
function finalSpans(): ObservabilitySpanRow[] {
  const rows = new Map<string, ObservabilitySpanRow>();
  for (const { subject, data } of published) {
    if (!subject.includes(".traces.")) continue;
    const row = JSON.parse(data) as ObservabilitySpanRow;
    rows.set(row.spanId, row);
  }

  return [...rows.values()];
}

function toolSpans(spans: ObservabilitySpanRow[]): ObservabilitySpanRow[] {
  return ["bank__get_balance", "notes__echo"].map((name) =>
    spans.find(
      (span) =>
        span.kind === "tool.call" && span.attributes?.["tool.name"] === name,
    )!,
  );
}

function step(
  parts: LanguageModelV4StreamPart[],
): ReadableStream<LanguageModelV4StreamPart> {
  return simulateReadableStream<LanguageModelV4StreamPart>({
    chunks: [{ type: "stream-start", warnings: [] }, ...parts],
  });
}

function toolCall(
  name: string,
  input: Record<string, string>,
): LanguageModelV4StreamPart[] {
  return [
    {
      type: "tool-call",
      toolCallId: `call-${name}`,
      toolName: name,
      input: JSON.stringify(input),
    },
    {
      type: "finish",
      finishReason: { unified: "tool-calls", raw: "tool_use" },
      usage: USAGE,
    },
  ];
}

function textReply(text: string): LanguageModelV4StreamPart[] {
  return [
    { type: "text-start", id: "t" },
    { type: "text-delta", id: "t", delta: text },
    { type: "text-end", id: "t" },
    {
      type: "finish",
      finishReason: { unified: "stop", raw: "stop" },
      usage: USAGE,
    },
  ];
}
