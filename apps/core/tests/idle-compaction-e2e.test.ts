import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import type {
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { stopAllIdleCompactions } from "../src/harness/idle-compaction.ts";
import { runtime } from "../src/shared/convex/runtime.ts";
import type { AgentConfig } from "../src/shared/domain/agent-config.ts";
import {
  setStorageForTests,
  type Storage,
  type TaskUsageInput,
} from "../src/shared/storage.ts";

let currentModel!: MockLanguageModelV4;

void mock.module("@ai-sdk/anthropic", () => ({
  createAnthropic: () => () => currentModel,
}));

// Load the harness after registering the mock provider.
const { Session } = await import("../src/harness/session.ts");
const { runAgentLoop } = await import("../src/harness/harness.ts");

function makeStream(
  text: string,
  inputTokens: number,
): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream<LanguageModelV4StreamPart>({
    start: (controller): void => {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id: "t1" });
      controller.enqueue({ type: "text-delta", id: "t1", delta: text });
      controller.enqueue({ type: "text-end", id: "t1" });
      controller.enqueue({
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
        usage: {
          inputTokens: {
            total: inputTokens,
            noCache: inputTokens,
            cacheRead: 0,
            cacheWrite: inputTokens,
          },
          outputTokens: {
            total: 25,
            text: 25,
            reasoning: 0,
          },
        },
      });
      controller.close();
    },
  });
}

function makeGenerateResult(
  text: string,
  cachedTokens: number,
  uncachedTokens: number,
): LanguageModelV4GenerateResult {
  return {
    content: [{ type: "text", text: text }],
    finishReason: { unified: "stop", raw: "end_turn" },
    usage: {
      inputTokens: {
        total: cachedTokens + uncachedTokens,
        noCache: uncachedTokens,
        cacheRead: cachedTokens,
        cacheWrite: uncachedTokens,
      },
      outputTokens: {
        total: 120,
        text: 120,
        reasoning: 0,
      },
    },
    warnings: [],
  };
}

const originalQuery = runtime.query.bind(runtime);
const originalMutate = runtime.mutate.bind(runtime);
const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
  process.env.IDLE_COMPACTION_MAX_DELAY_MS = "25";
  stopAllIdleCompactions();
});

afterEach(() => {
  stopAllIdleCompactions();
  runtime.query = originalQuery;
  runtime.mutate = originalMutate;
  setStorageForTests(null);
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  Object.assign(process.env, ORIGINAL_ENV);
});

describe("idle compaction end-to-end", () => {
  it("compacts an idle conversation once with the warm prefix and meters cached usage", async () => {
    const streamCalls: LanguageModelV4CallOptions[] = [];
    const generateCalls: LanguageModelV4CallOptions[] = [];
    let compactCommitted!: () => void;
    const committedPromise = new Promise<void>((resolve) => {
      compactCommitted = resolve;
    });

    currentModel = new MockLanguageModelV4({
      provider: "anthropic",
      modelId: "claude-sonnet-5-5",
      doStream: async (options) => {
        streamCalls.push(options);

        return { stream: makeStream("Turn reply.", 30_000) };
      },
      doGenerate: async (options) => {
        generateCalls.push(options);

        return makeGenerateResult("Durable summary of turn 1.", 29_800, 200);
      },
    });

    const storedRows: Array<{ cursor: string; event: unknown }> = [];
    runtime.query = (async (name: string) => {
      if (name === "listConversationEvents") {
        return { page: [...storedRows], isDone: true, continueCursor: null };
      }

      return null;
    }) as typeof runtime.query;
    runtime.mutate = (async (
      name: string,
      args: { events?: Array<{ cursor: string; event: unknown }> },
    ) => {
      if (name === "appendConversationEvent") {
        storedRows.push(...(args.events ?? []));

        return null;
      }
      if (name === "appendIdleCompactionEvent") {
        storedRows.push(...(args.events ?? []));

        return true;
      }

      return null;
    }) as typeof runtime.mutate;

    const usageWrites: TaskUsageInput[] = [];
    setStorageForTests({
      taskUsage: {
        record: async (input: TaskUsageInput) => {
          usageWrites.push(input);
          if (input.stepCount === 0) compactCommitted();
        },
      },
    } as unknown as Storage);

    const agentConfig: AgentConfig = {
      provider: { anthropic: { apiKey: "sk-ant-test" } },
      model: { provider: "anthropic", modelId: "claude-sonnet-5-5" },
      agent: { system: "Be concise." },
      session: {
        autoCompaction: {
          idle: { enabled: true, minContextLength: 20_000 },
        },
      },
    };

    const session = new Session({
      eventId: "turn-1",
      conversationKey: "acct:a:agent:b:api:idle-e2e",
      accountId: "a",
      agentId: "b",
      agentConfig: agentConfig,
      persist: true,
    });
    const turnContext = await session.createTurnContext(
      [],
      [{ role: "user", content: "Long conversation message." }],
    );
    const loop = await runAgentLoop(session, turnContext, agentConfig);
    await loop.consumeStream();

    await committedPromise;

    expect(streamCalls).toHaveLength(1);
    expect(generateCalls).toHaveLength(1);
    // Idle compaction replays the exact system + message prefix and toolChoice of the chat turn.
    expect(
      generateCalls[0]!.prompt.slice(0, streamCalls[0]!.prompt.length),
    ).toEqual(streamCalls[0]!.prompt);
    expect(generateCalls[0]!.toolChoice).toEqual(streamCalls[0]!.toolChoice);
    expect(generateCalls[0]!.providerOptions?.anthropic?.cacheControl).toEqual({
      type: "ephemeral",
    });

    // Summary was persisted once as a system compaction message.
    const summaryRows = storedRows.filter(
      (row) =>
        typeof (row.event as { message?: { content?: unknown } }).message
          ?.content === "string" &&
        String(
          (row.event as { message: { content: string } }).message.content,
        ).startsWith("<session-compaction-summary>"),
    );
    expect(summaryRows).toHaveLength(1);

    // Usage row recorded cached input tokens for the idle compaction run.
    const compactionUsage = usageWrites.find(
      (row) => row.stepCount === 0 && row.cachedInputTokens === 29_800,
    );
    expect(compactionUsage).toBeDefined();
    expect(compactionUsage?.totalTokens).toBe(30_120);
    expect(generateCalls[0]!.tools).toEqual(streamCalls[0]!.tools);
    expect(JSON.stringify(generateCalls[0]!.prompt)).toContain("Turn reply.");

    const next = new Session({
      eventId: "turn-2",
      conversationKey: session.conversationKey,
      accountId: "a",
      agentId: "b",
      agentConfig: agentConfig,
      persist: true,
    });
    const context = await next.createTurnContext(
      [],
      [{ role: "user", content: "Follow up." }],
    );
    const followUp = await runAgentLoop(next, context, agentConfig);
    await followUp.consumeStream();
    const prompt = JSON.stringify(streamCalls[1]!.prompt);
    expect(prompt).toContain("Durable summary of turn 1.");
    expect(prompt).toContain("Follow up.");
    expect(prompt).not.toContain("Long conversation message.");
    expect(prompt).not.toContain("Turn reply.");
  });

  it("does nothing when idle compaction is not configured", async () => {
    const generateCalls: LanguageModelV4CallOptions[] = [];
    currentModel = new MockLanguageModelV4({
      provider: "anthropic",
      modelId: "claude-sonnet-5-5",
      doStream: async () => ({ stream: makeStream("Reply.", 30_000) }),
      doGenerate: async (options) => {
        generateCalls.push(options);

        return makeGenerateResult("Should not happen.", 0, 0);
      },
    });

    const storedRows: Array<{ cursor: string; event: unknown }> = [];
    runtime.query = (async (name: string) => {
      if (name === "listConversationEvents") {
        return { page: [...storedRows], isDone: true, continueCursor: null };
      }

      return null;
    }) as typeof runtime.query;
    runtime.mutate = (async (
      name: string,
      args: { events?: Array<{ cursor: string; event: unknown }> },
    ) => {
      if (name === "appendConversationEvent") {
        storedRows.push(...(args.events ?? []));
      }

      return null;
    }) as typeof runtime.mutate;

    const agentConfig: AgentConfig = {
      provider: { anthropic: { apiKey: "sk-ant-test" } },
      model: { provider: "anthropic", modelId: "claude-sonnet-5-5" },
    };

    const session = new Session({
      eventId: "turn-plain",
      conversationKey: "acct:a:agent:b:api:no-idle",
      accountId: "a",
      agentId: "b",
      agentConfig: agentConfig,
      persist: true,
    });
    const turnContext = await session.createTurnContext(
      [],
      [{ role: "user", content: "Hello." }],
    );
    const loop = await runAgentLoop(session, turnContext, agentConfig);
    await loop.consumeStream();

    await Bun.sleep(60);
    expect(generateCalls).toHaveLength(0);
  });

  it("aborts in-flight idle compaction when a new turn starts and completes the turn cleanly", async () => {
    let generateStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      generateStarted = resolve;
    });
    let generateAborted = false;
    let idleWrites = 0;

    currentModel = new MockLanguageModelV4({
      provider: "anthropic",
      modelId: "claude-sonnet-5-5",
      doStream: async () => ({ stream: makeStream("Reply.", 30_000) }),
      doGenerate: async (options) => {
        generateStarted();
        await new Promise<void>((_resolve, reject) => {
          options.abortSignal?.addEventListener("abort", () => {
            generateAborted = true;
            reject(new Error("aborted"));
          });
        });

        return makeGenerateResult("Unreachable", 0, 0);
      },
    });

    const storedRows: Array<{ cursor: string; event: unknown }> = [];
    runtime.query = (async (name: string) => {
      if (name === "listConversationEvents") {
        return { page: [...storedRows], isDone: true, continueCursor: null };
      }

      return null;
    }) as typeof runtime.query;
    runtime.mutate = (async (
      name: string,
      args: { events?: Array<{ cursor: string; event: unknown }> },
    ) => {
      if (name === "appendConversationEvent") {
        storedRows.push(...(args.events ?? []));

        return null;
      }
      if (name === "appendIdleCompactionEvent") {
        idleWrites += 1;

        return true;
      }

      return null;
    }) as typeof runtime.mutate;

    const agentConfig: AgentConfig = {
      provider: { anthropic: { apiKey: "sk-ant-test" } },
      model: { provider: "anthropic", modelId: "claude-sonnet-5-5" },
      session: {
        autoCompaction: {
          idle: { enabled: true, minContextLength: 20_000 },
        },
      },
    };

    const convKey = "acct:a:agent:b:api:idle-race";
    const turn1Session = new Session({
      eventId: "turn-1",
      conversationKey: convKey,
      accountId: "a",
      agentId: "b",
      agentConfig: agentConfig,
      persist: true,
    });
    const ctx1 = await turn1Session.createTurnContext(
      [],
      [{ role: "user", content: "First message" }],
    );
    const loop1 = await runAgentLoop(turn1Session, ctx1, agentConfig);
    await loop1.consumeStream();

    await startedPromise;

    const turn2Session = new Session({
      eventId: "turn-2",
      conversationKey: convKey,
      accountId: "a",
      agentId: "b",
      agentConfig: agentConfig,
      persist: true,
    });
    const ctx2 = await turn2Session.createTurnContext(
      [],
      [{ role: "user", content: "Second message during compaction" }],
    );
    const loop2 = await runAgentLoop(turn2Session, ctx2, agentConfig);
    const turn2Text = await loop2.text;

    expect(generateAborted).toBe(true);
    expect(idleWrites).toBe(0);
    expect(turn2Text).toBe("Reply.");
  });
});
