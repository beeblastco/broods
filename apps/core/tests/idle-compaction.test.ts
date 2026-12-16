import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { tool, type LanguageModel, type ModelMessage, type ToolSet } from "ai";
import { z } from "zod";
import type { AgentConfig } from "../src/shared/domain/agent-config.ts";
import {
  DEFAULT_IDLE_COMPACTION_MIN_CONTEXT_LENGTH,
  idleCompactionDelayMs,
  shouldIdleCompact,
  stripToolExecutors,
  summarizeConversation,
  type CompactionPrefix,
} from "../src/harness/compaction.ts";
import {
  cancelIdleCompaction,
  notifyConversationIdle,
  scheduleIdleCompaction,
  stopAllIdleCompactions,
} from "../src/harness/idle-compaction.ts";
import { promptCacheTtlMsFromModelConfig } from "../src/harness/provider.ts";

const generateTextMock = mock(async (_options: unknown) => ({
  text: "Compacted summary.",
  finishReason: "stop",
  usage: {
    inputTokens: 45_000,
    outputTokens: 300,
    totalTokens: 45_300,
    inputTokenDetails: {
      cacheReadTokens: 44_500,
      cacheWriteTokens: 500,
    },
  },
  providerMetadata: undefined,
}));

const anthropicModelMock = mock(
  (modelId: string) =>
    ({ modelId: modelId, provider: "anthropic" }) as unknown as LanguageModel,
);
const createAnthropicMock = mock(() => anthropicModelMock);

void mock.module("ai", () => ({
  generateText: generateTextMock,
  tool: tool,
  wrapLanguageModel: ({ model }: { model: unknown }) => model,
}));

void mock.module("@ai-sdk/anthropic", () => ({
  createAnthropic: createAnthropicMock,
}));

const anthropicConfig: AgentConfig = {
  provider: { anthropic: { apiKey: "sk-ant-test" } },
  model: {
    provider: "anthropic",
    modelId: "claude-sonnet-5-5",
  },
  session: {
    autoCompaction: {
      idle: { enabled: true, minContextLength: 20_000 },
    },
  },
};

beforeEach(() => {
  generateTextMock.mockClear();
  anthropicModelMock.mockClear();
  createAnthropicMock.mockClear();
  stopAllIdleCompactions();
  delete process.env.IDLE_COMPACTION_MAX_DELAY_MS;
});

afterEach(() => {
  stopAllIdleCompactions();
  delete process.env.IDLE_COMPACTION_MAX_DELAY_MS;
});

describe("prompt cache TTL and idle delay", () => {
  it("derives 4.5m for default 5m Anthropic cache and 55m for 1h cache", () => {
    expect(promptCacheTtlMsFromModelConfig(anthropicConfig)).toBe(
      5 * 60 * 1_000,
    );
    expect(idleCompactionDelayMs(anthropicConfig)).toBe(270_000);

    const oneHour: AgentConfig = {
      ...anthropicConfig,
      model: {
        provider: "anthropic",
        modelId: "claude-sonnet-5-5",
        providerOptions: {
          anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } },
        },
      },
    };
    expect(promptCacheTtlMsFromModelConfig(oneHour)).toBe(60 * 60 * 1_000);
    expect(idleCompactionDelayMs(oneHour)).toBe(55 * 60 * 1_000);
  });

  it("handles custom Claude, OpenAI, disabled cacheControl, and unknown providers", () => {
    const customClaude: AgentConfig = {
      model: {
        provider: "custom",
        modelId: "anthropic/claude-sonnet-5-5",
        providerOptions: {
          openaiCompatible: { cache_control: { type: "ephemeral", ttl: "1h" } },
        },
      },
      session: { autoCompaction: { idle: { enabled: true } } },
    };
    expect(idleCompactionDelayMs(customClaude)).toBe(55 * 60 * 1_000);

    const openai: AgentConfig = {
      model: { provider: "openai", modelId: "gpt-5.6" },
      session: { autoCompaction: { idle: { enabled: true } } },
    };
    expect(idleCompactionDelayMs(openai)).toBe(270_000);

    const openai24h: AgentConfig = {
      model: {
        provider: "openai",
        modelId: "gpt-5.6",
        providerOptions: { openai: { promptCacheRetention: "24h" } },
      },
      session: { autoCompaction: { idle: { enabled: true } } },
    };
    expect(idleCompactionDelayMs(openai24h)).toBeUndefined();

    const cacheDisabled: AgentConfig = {
      ...anthropicConfig,
      model: {
        provider: "anthropic",
        modelId: "claude-sonnet-5-5",
        providerOptions: { anthropic: { cacheControl: false } },
      },
    };
    expect(idleCompactionDelayMs(cacheDisabled)).toBeUndefined();

    const google: AgentConfig = {
      model: { provider: "google", modelId: "gemini-2.5-pro" },
      session: { autoCompaction: { idle: { enabled: true } } },
    };
    expect(idleCompactionDelayMs(google)).toBeUndefined();
  });

  it("keeps idle compaction off unless opted in and honors autoCompaction.enabled and floor", () => {
    const noIdle: AgentConfig = {
      model: { provider: "anthropic", modelId: "claude-sonnet-5-5" },
    };
    expect(idleCompactionDelayMs(noIdle)).toBeUndefined();
    expect(shouldIdleCompact(noIdle, 100_000)).toBe(false);

    const masterOff: AgentConfig = {
      model: { provider: "anthropic", modelId: "claude-sonnet-5-5" },
      session: {
        autoCompaction: {
          enabled: false,
          idle: { enabled: true, minContextLength: 1 },
        },
      },
    };
    expect(shouldIdleCompact(masterOff, 100_000)).toBe(false);

    const defaultFloor: AgentConfig = {
      model: { provider: "anthropic", modelId: "claude-sonnet-5-5" },
      session: { autoCompaction: { idle: { enabled: true } } },
    };
    expect(
      shouldIdleCompact(
        defaultFloor,
        DEFAULT_IDLE_COMPACTION_MIN_CONTEXT_LENGTH - 1,
      ),
    ).toBe(false);
    expect(
      shouldIdleCompact(
        defaultFloor,
        DEFAULT_IDLE_COMPACTION_MIN_CONTEXT_LENGTH,
      ),
    ).toBe(true);

    const floorOnly: AgentConfig = {
      model: { provider: "anthropic", modelId: "claude-sonnet-5-5" },
      session: { autoCompaction: { idle: { minContextLength: 10_000 } } },
    };
    expect(shouldIdleCompact(floorOnly, 9_999)).toBe(false);
    expect(shouldIdleCompact(floorOnly, 10_000)).toBe(true);
  });

  it("caps derived delay with IDLE_COMPACTION_MAX_DELAY_MS without enabling unknown providers", () => {
    process.env.IDLE_COMPACTION_MAX_DELAY_MS = "1500";
    expect(idleCompactionDelayMs(anthropicConfig)).toBe(1500);
    expect(
      idleCompactionDelayMs({
        model: { provider: "google", modelId: "gemini-2.5-pro" },
        session: { autoCompaction: { idle: { enabled: true } } },
      }),
    ).toBeUndefined();
  });
});

describe("cache-reusing summarizeConversation", () => {
  it("replays instructions, stripped tools, and messages with cache providerOptions", async () => {
    const executeMock = mock(async () => "ran");
    const tools: ToolSet = {
      lookup: tool({
        description: "Look up a fact",
        inputSchema: z.object({ query: z.string() }),
        execute: executeMock,
      }),
    };
    const prefix: CompactionPrefix = {
      instructions: [{ role: "system", content: "You are a helpful agent." }],
      messages: [
        { role: "user", content: "Question 1" },
        { role: "assistant", content: "Answer 1" },
      ],
      tools: tools,
    };

    const result = await summarizeConversation({
      conversationKey: "acct:a:agent:b:tg:1",
      priorSummaries: [],
      messages: prefix.messages,
      agentConfig: anthropicConfig,
      prefix: prefix,
    });

    expect(result).not.toBeNull();
    expect(result?.usage.cachedInputTokens).toBe(44_500);
    expect(result?.usage.cacheWriteTokens).toBe(500);
    expect(generateTextMock).toHaveBeenCalledTimes(1);

    const call = generateTextMock.mock.calls[0]?.[0] as {
      instructions: Array<{ role: string; content: string }>;
      messages: ModelMessage[];
      tools?: Record<string, { execute?: unknown; description?: string }>;
      toolChoice?: unknown;
      providerOptions?: { anthropic?: { cacheControl?: { type: string } } };
    };
    expect(call.instructions).toEqual(prefix.instructions);
    expect(call.messages.slice(0, 2)).toEqual(prefix.messages);
    expect(call.messages[2]?.role).toBe("user");
    expect(call.messages[2]?.content).toEqual(
      expect.stringContaining("Do not call any tools."),
    );
    expect(call.tools?.lookup?.description).toBe("Look up a fact");
    expect(call.tools?.lookup?.execute).toBeUndefined();
    expect(call.toolChoice).toBeUndefined();
    expect(call.providerOptions?.anthropic?.cacheControl).toEqual({
      type: "ephemeral",
    });
    expect(executeMock).not.toHaveBeenCalled();
  });

  it("strips tool executors while preserving schema metadata", () => {
    const stripped = stripToolExecutors({
      ping: tool({
        description: "Ping",
        inputSchema: z.object({ host: z.string() }),
        execute: async () => "pong",
        needsApproval: true,
      }),
    });
    expect(stripped?.ping?.description).toBe("Ping");
    expect(stripped?.ping?.execute).toBeUndefined();
    expect(stripped?.ping?.needsApproval).toBeUndefined();
  });

  it("falls back to flat summarization when the cached call hits context length or requests tools", async () => {
    let attempt = 0;
    generateTextMock.mockImplementation(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("prompt is too long: maximum context length exceeded");
      }

      return {
        text: "Fallback summary.",
        finishReason: "stop",
        usage: {
          inputTokens: 1_000,
          outputTokens: 100,
          totalTokens: 1_100,
          inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 0 },
        },
        providerMetadata: undefined,
      };
    });

    const result = await summarizeConversation({
      conversationKey: "acct:a:agent:b:tg:2",
      priorSummaries: [],
      messages: [{ role: "user", content: "Hello" }],
      agentConfig: anthropicConfig,
      prefix: {
        instructions: [{ role: "system", content: "Sys" }],
        messages: [{ role: "user", content: "Hello" }],
      },
    });

    expect(result?.message.content).toContain("Fallback summary.");
    expect(generateTextMock).toHaveBeenCalledTimes(2);

    generateTextMock.mockClear();
    attempt = 0;
    generateTextMock.mockImplementation(async () => {
      attempt += 1;

      return {
        text: attempt === 1 ? "Let me look that up." : "Recovered summary.",
        finishReason: attempt === 1 ? "tool-calls" : "stop",
        usage: {
          inputTokens: 500,
          outputTokens: 50,
          totalTokens: 550,
          inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 0 },
        },
        providerMetadata: undefined,
      };
    });

    const recovered = await summarizeConversation({
      conversationKey: "acct:a:agent:b:tg:3",
      priorSummaries: [],
      messages: [{ role: "user", content: "Hello" }],
      agentConfig: anthropicConfig,
      prefix: {
        instructions: [{ role: "system", content: "Sys" }],
        messages: [{ role: "user", content: "Hello" }],
      },
    });

    expect(recovered?.message.content).toContain("Recovered summary.");
    expect(recovered?.modelCalls).toBe(2);
  });
});

describe("idle compaction scheduler", () => {
  it("waits for lease release before arming and fires once idle", async () => {
    let runs = 0;
    let resolveRun!: () => void;
    const ran = new Promise<void>((resolve) => {
      resolveRun = resolve;
    });
    scheduleIdleCompaction({
      conversationKey: "conv-1",
      delayMs: 15,
      waitForIdle: true,
      run: async () => {
        runs += 1;
        resolveRun();
      },
    });

    await Bun.sleep(40);
    expect(runs).toBe(0);

    notifyConversationIdle("conv-1");
    await ran;
    expect(runs).toBe(1);
  });

  it("cancels a pending timer when the conversation becomes active again", async () => {
    let runs = 0;
    scheduleIdleCompaction({
      conversationKey: "conv-2",
      delayMs: 30,
      waitForIdle: false,
      run: async () => {
        runs += 1;
      },
    });
    cancelIdleCompaction("conv-2");
    await Bun.sleep(60);
    expect(runs).toBe(0);
  });

  it("aborts an in-flight idle compaction when a new message arrives", async () => {
    let aborted = false;
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let doneResolve!: () => void;
    const done = new Promise<void>((resolve) => {
      doneResolve = resolve;
    });

    scheduleIdleCompaction({
      conversationKey: "conv-3",
      delayMs: 5,
      waitForIdle: false,
      run: async (signal) => {
        startedResolve();
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            resolve();
          });
        });
        doneResolve();
      },
    });

    await started;
    cancelIdleCompaction("conv-3");
    await done;
    expect(aborted).toBe(true);
  });
});
