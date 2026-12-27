import { afterEach, beforeEach, expect, it, mock } from "bun:test";
import { APICallError } from "@ai-sdk/provider";
import { jsonSchema, simulateReadableStream, tool, type ToolSet } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import {
  SEALED_EMPTY_CHARS,
  type ObservabilitySpanRow,
} from "../../../packages/broods/src/observability-contracts.ts";
import * as actualNats from "../src/shared/nats.ts";
import * as actualProvider from "../src/harness/provider.ts";
import * as actualTools from "../src/harness/tools/index.ts";
import {
  openTraceContent,
  sealTraceContent,
  strictestSensitive,
  type SensitiveContent,
  type TraceSealScope,
} from "../src/harness/trace-content.ts";
import { setStorageForTests, type Storage } from "../src/shared/storage.ts";

const BALANCE = "4242.17-BALANCE";
const CUSTOMER_EMAIL = "jane@example.com";
const USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const ORIGINAL_ENV = { ...process.env };
const ORIGINAL_STDOUT_WRITE = process.stdout.write.bind(process.stdout);

interface FakeSession {
  holdsSensitiveContent: SensitiveContent | false;
  [key: string]: unknown;
}

const published: { subject: string; data: string }[] = [];
let stdout = "";
let sensitiveTools: [string, SensitiveContent][] = [];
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
    sensitiveTools?: Map<string, SensitiveContent>;
  }): Promise<ToolSet> => {
    for (const [name, mark] of sensitiveTools) {
      context.sensitiveTools?.set(name, mark);
    }

    return {
      bank__get_balance: tool({
        inputSchema: jsonSchema<{ account: string }>({ type: "object" }),
        execute: async (): Promise<{ balance: string }> => ({
          balance: BALANCE,
        }),
      }),
      bank__find_customer: tool({
        inputSchema: jsonSchema<{ id: string }>({ type: "object" }),
        execute: async (): Promise<string> => {
          throw Object.assign(
            new Error(`No such customer: ${CUSTOMER_EMAIL}`),
            { code: "resource_missing" },
          );
        },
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
  sensitiveTools = [["bank__get_balance", true]];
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
  // Sealed beside the hash, the text opens only for the span and attribute it was written for.
  const sealed = String(balance?.attributes?.["tool.output.sealed"]);
  const scope = sealScope(balance);
  expect(openTraceContent(scope, "tool.output", sealed)).toContain(BALANCE);
  expect(openTraceContent(scope, "tool.input", sealed)).toBeNull();
  expect(
    openTraceContent(
      sealScope(echo),
      "tool.input",
      String(echo?.attributes?.["tool.input.sealed"]),
    ),
  ).toContain("4242.17");
  expect(steps[2]?.attributes?.["model.input.sealed"]).toMatch(/^aes-256-gcm:/);
});

it("keeps only the hash once a run calls a hash-only tool", async () => {
  sensitiveTools = [["bank__get_balance", "hash-only"]];
  const session = await runTurn(false);

  const spans = finalSpans();
  expectMetadataOnly(toolSpans(spans)[0]);
  expect(session.holdsSensitiveContent).toBe("hash-only");
  const rows = published.map((row) => row.data).join("\n");
  expect(rows).toContain("hmac-sha256:");
  // Step 0 opened before the call; nothing recorded after it is sealed.
  const sealedAfter = spans.filter(
    (span) =>
      span.kind !== "model.step" ||
      span.attributes?.["agent.step_number"] !== 0,
  );
  expect(
    sealedAfter.flatMap((span) =>
      Object.keys(span.attributes ?? {}).filter((key) =>
        key.endsWith(".sealed"),
      ),
    ),
  ).toEqual([]);
});

it("opens sealed content only in its own account, stage, span and attribute", () => {
  process.env.STAGE_TICKET_SECRET = "stage-secret";
  const scope = {
    accountId: "acct",
    endpointId: "stage-0000abcd",
    traceId: "a".repeat(32),
    spanId: "b".repeat(16),
  };
  const sealed = sealTraceContent(scope, "tool.output", BALANCE);

  expect(openTraceContent(scope, "tool.output", sealed)).toBe(BALANCE);
  expect(sealed).not.toContain(BALANCE);
  expect(openTraceContent(scope, "tool.input", sealed)).toBeNull();
  expect(
    openTraceContent(
      { ...scope, spanId: "c".repeat(16) },
      "tool.output",
      sealed,
    ),
  ).toBeNull();
  expect(
    openTraceContent(
      { ...scope, traceId: "d".repeat(32) },
      "tool.output",
      sealed,
    ),
  ).toBeNull();
  // Same project and stage names, recreated: another stage id, so another endpoint.
  expect(
    openTraceContent(
      { ...scope, endpointId: "stage-0000ef01" },
      "tool.output",
      sealed,
    ),
  ).toBeNull();
  expect(
    openTraceContent({ ...scope, accountId: "other" }, "tool.output", sealed),
  ).toBeNull();
  expect(
    openTraceContent(scope, "tool.output", sealed.slice(0, -8)),
  ).toBeNull();
  process.env.STAGE_TICKET_SECRET = "rotated-secret";
  expect(openTraceContent(scope, "tool.output", sealed)).toBeNull();
});

it("opens the start of a value trace storage cut at 2048 bytes, and all of an uncut one", () => {
  process.env.STAGE_TICKET_SECRET = "stage-secret";
  const scope = {
    accountId: "acct",
    endpointId: "stage-0000abcd",
    traceId: "a".repeat(32),
    spanId: "b".repeat(16),
  };
  const text = `${BALANCE} ${"é€😀 mail ".repeat(3_000)}`;
  const sealed = sealTraceContent(scope, "tool.output", text);
  const open = (value: string): string | null =>
    openTraceContent(scope, "tool.output", value);

  expect(open(sealed)).toBe(text);
  const cut = open(sealed.slice(0, 2048)) ?? "";
  const kept = cut.replace(/\.\.\.\[truncated\]$/, "");
  expect(cut).not.toBe(kept);
  expect(text.startsWith(kept)).toBe(true);
  expect(Buffer.byteLength(kept)).toBeGreaterThan(1_470);
  // Chunks open only in their own place.
  const [first, second, ...rest] = sealed
    .slice("aes-256-gcm:".length)
    .split(",");
  expect(open(`aes-256-gcm:${[second, first, ...rest].join(",")}`)).toBeNull();
  const empty = sealTraceContent(scope, "tool.output", "");
  expect(open(empty)).toBe("");
  // The dashboard tells an empty value by its length alone.
  expect(empty).toHaveLength(SEALED_EMPTY_CHARS);
  expect(sealTraceContent(scope, "tool.output", "x").length).toBeGreaterThan(
    SEALED_EMPTY_CHARS,
  );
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

it("records a sensitive tool's error as its type and a hash, while the model sees the text", async () => {
  sensitiveTools = [["bank__find_customer", true]];
  await runTurn(false, [
    step(toolCall("bank__find_customer", { id: "cus_1" })),
    step(textReply("That customer does not exist.")),
  ]);

  const failed = finalSpans().find(
    (span) => span.attributes?.["tool.name"] === "bank__find_customer",
  );
  expect(failed?.attributes?.["tool.state"]).toBe("failed");
  expect(failed?.error).toMatch(/^resource_missing: hmac-sha256:[0-9a-f]{64}$/);
  // The message is sealed beside it, so a permitted reader still sees what went wrong.
  expect(
    openTraceContent(
      sealScope(failed),
      "error",
      String(failed?.attributes?.["error.sealed"]),
    ),
  ).toContain(CUSTOMER_EMAIL);
  const logs = published.filter((row) => !row.subject.includes(".traces."));
  expect(logs.map((row) => row.data).join("\n")).toContain(
    `Tool call failed: bank__find_customer in`,
  );
  expect(published.map((row) => row.data).join("\n")).not.toContain(
    CUSTOMER_EMAIL,
  );
  expect(stdout).toContain("resource_missing: hmac-sha256:");
  expect(stdout).not.toContain(CUSTOMER_EMAIL);
  expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain(
    `No such customer: ${CUSTOMER_EMAIL}`,
  );
});

it("hashes and seals a retried model attempt's error in a sensitive conversation", async () => {
  await runTurn(
    true,
    [step(textReply("OK"))],
    new APICallError({
      message: `Overloaded while reading ${CUSTOMER_EMAIL}`,
      url: "https://provider.test/v1",
      requestBodyValues: {},
      statusCode: 529,
      isRetryable: true,
    }),
  );

  const stepSpan = finalSpans().find((span) => span.kind === "model.step");
  expect(stepSpan?.attributes?.["model.attempt_errors"]).toMatch(
    /^hmac-sha256:/,
  );
  expect(
    openTraceContent(
      sealScope(stepSpan),
      "model.attempt_errors",
      String(stepSpan?.attributes?.["model.attempt_errors.sealed"]),
    ),
  ).toContain(CUSTOMER_EMAIL);
  expect(published.map((row) => row.data).join("\n")).not.toContain(
    CUSTOMER_EMAIL,
  );
});

it("types an error by its own fields, never its message", async () => {
  process.env.STAGE_TICKET_SECRET = "stage-secret";
  const { hashedErrorText } = await import("../src/harness/trace-content.ts");
  const type = (error: unknown): string =>
    hashedErrorText("acct", error, "text").split(":")[0]!;

  expect(type(Object.assign(new Error("x"), { code: -32602 }))).toBe("-32602");
  expect(type(new DOMException("late", "TimeoutError"))).toBe("TimeoutError");
  expect(type(new Error("resource_missing"))).toBe("error");
  expect(type(Object.assign(new Error("x"), { code: "a@b c" }))).toBe("error");
  expect(type({ code: "x".repeat(80) })).toHaveLength(64);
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

async function runTurn(
  holdsSensitiveContent: boolean,
  steps: ReadableStream<LanguageModelV4StreamPart>[] = [
    step(toolCall("bank__get_balance", { account: "chk" })),
    step(toolCall("notes__echo", { text: "4242.17" })),
    step(textReply("Your balance is 4242.17.")),
  ],
  firstAttemptError?: Error,
): Promise<FakeSession> {
  const results = steps.map((stream) => ({ stream: stream }));
  let failed = firstAttemptError === undefined;
  model = new MockLanguageModelV4({
    doStream: async () => {
      if (!failed) {
        failed = true;
        throw firstAttemptError;
      }

      return results.shift()!;
    },
  });
  const session: FakeSession = {
    holdsSensitiveContent: holdsSensitiveContent,
    markSensitive: (mark: SensitiveContent | false | undefined): void => {
      session.holdsSensitiveContent = strictestSensitive(
        session.holdsSensitiveContent,
        mark,
      );
    },
    accountId: "acct",
    agentId: "agent",
    endpointId: "endpoint",
    projectSlug: "project",
    stageSlug: "dev",
    conversationKey: "direct:conversation",
    eventId: "event",
    policyContext: () => ({ accountId: "acct" }),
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

function sealScope(span: ObservabilitySpanRow | undefined): TraceSealScope {
  return {
    accountId: "acct",
    endpointId: "endpoint",
    traceId: span?.traceId ?? "",
    spanId: span?.spanId ?? "",
  };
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
