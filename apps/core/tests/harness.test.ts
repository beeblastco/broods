import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from "bun:test";
import { createServer as createHttpsServer, type Server } from "node:https";
import { requestBodyText } from "./helpers/http.ts";
import { loopbackTransport, TLS_CERT, TLS_KEY } from "./helpers/tls.ts";
import type {
  LanguageModel,
  ModelMessage,
  SystemModelMessage,
  TextStreamPart,
  ToolSet,
} from "ai";
import * as actualAi from "ai";
import * as actualAnthropic from "@ai-sdk/anthropic";
import { MockLanguageModelV4 } from "ai/test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type { ProviderOptions } from "@ai-sdk/provider-utils";
import * as actualOpenAI from "@ai-sdk/openai";
import * as actualOpenAICompatible from "@ai-sdk/openai-compatible";
import type {
  AgentLoopOptions,
  AgentLoopStream,
} from "../src/harness/harness.ts";
import type { CompactionResult } from "../src/harness/compaction.ts";
import { pruneSessionMessages } from "../src/harness/pruning.ts";
import type { SystemContextSnapshot } from "../src/harness/session.ts";
import type { AgentConfig } from "../src/shared/domain/agent-config.ts";
import type { PrincipalLink } from "../src/shared/domain/principal.ts";
import {
  setStorageForTests,
  type Storage,
  type TaskUsageInput,
} from "../src/shared/storage.ts";
import type {
  ResolvedAgentSandbox,
  ResolvedWorkspace,
} from "../src/shared/workspaces.ts";

// The mocks below patch these namespaces in place, so hold the real ones.
const realStreamText = actualAi.streamText;
const realCreateAnthropic = actualAnthropic.createAnthropic;
const realCreateOpenAI = actualOpenAI.createOpenAI;
const ORIGINAL_ENV = { ...process.env };
const ORIGINAL_STDOUT_WRITE = process.stdout.write.bind(process.stdout);
const originalFetch = globalThis.fetch;
const googleModelMock = mock((modelId: string) => ({
  provider: "google",
  modelId: modelId,
}));
const createGoogleMock = mock((_options: unknown) => googleModelMock);
const openAIModelMock = mock((modelId: string) => ({
  provider: "openai",
  modelId: modelId,
}));
const openAIChatModelMock = mock((modelId: string) => ({
  provider: "custom.chat",
  modelId: modelId,
}));
const openAIProviderMock = Object.assign(openAIModelMock, {
  chat: openAIChatModelMock,
});
const createOpenAIMock = mock((_options: unknown) => openAIProviderMock);
const openAICompatibleModelMock = mock((modelId: string) => ({
  provider: "custom.chat",
  modelId: modelId,
}));
const createOpenAICompatibleMock = mock(
  (_options: unknown) => openAICompatibleModelMock,
);
const anthropicModelMock = mock((modelId: string) => ({
  provider: "anthropic",
  modelId: modelId,
}));
const createAnthropicMock = mock((_options: unknown) => anthropicModelMock);
const bedrockModelMock = mock((modelId: string) => ({
  provider: "bedrock",
  modelId: modelId,
}));
const createBedrockMock = mock((_options: unknown) => bedrockModelMock);
const gatewayModelMock = mock((modelId: string) => ({
  provider: "vercel",
  modelId: modelId,
}));
const createGatewayMock = mock((_options: unknown) => gatewayModelMock);
const minimaxModelMock = mock((modelId: string) => ({
  provider: "minimax",
  modelId: modelId,
}));
const createMinimaxMock = mock((_options: unknown) => minimaxModelMock);
type StreamTextScenario =
  | "empty"
  | "error-then-empty"
  | "error-no-finish"
  | "context-overflow"
  | "hard-throw"
  | "approval-request"
  | "automatic-approval"
  | "structured-output"
  | "tool-run"
  | "delivery-tool-then-empty"
  | "multi-step-text"
  | "real-approval"
  | "real-two-step"
  | "silent-endpoint";
let streamTextScenario: StreamTextScenario = "empty";
const NO_FINISH_ERRORS: Partial<Record<StreamTextScenario, string>> = {
  "error-no-finish": "provider failed",
  "context-overflow": "prompt is too long",
};
let twoStepModelInUse: MockLanguageModelV4 | undefined;
let twoStepAnswerDelayMs = 20;
let weatherDelayMs = 0;
let silentEndpointModel: LanguageModel | undefined;

let weatherExecutions = 0;
const weatherTool = actualAi.tool({
  inputSchema: actualAi.jsonSchema<{ city: string }>({
    type: "object",
    properties: { city: { type: "string" } },
    required: ["city"],
  }),
  execute: async ({ city }): Promise<{ city: string; tempC: number }> => {
    weatherExecutions++;
    await Bun.sleep(weatherDelayMs);

    return { city: city, tempC: 31 };
  },
});

const streamTextMock = mock(
  (options: {
    messages: ModelMessage[];
    model: LanguageModel;
    prepareStep?: (args: {
      messages: unknown[];
      responseMessages: unknown[];
    }) => Promise<{
      instructions?: SystemModelMessage[];
      messages?: unknown[];
    }>;
    onStepStart?: (args: {
      stepNumber: number;
      model: { provider: string; modelId: string };
      messages: unknown[];
      tools?: Record<string, unknown>;
      activeTools?: string[];
      metadata?: Record<string, unknown>;
    }) => Promise<void>;
    onToolExecutionStart?: (args: {
      toolCall: { toolCallId: string; toolName: string; input?: unknown };
    }) => Promise<void>;
    onToolExecutionEnd?: (args: {
      toolCall: { toolCallId: string; toolName: string; input?: unknown };
      toolExecutionMs: number;
      toolOutput:
        | { type: "tool-result"; output: unknown }
        | { type: "tool-error"; error: unknown };
    }) => Promise<void>;
    onChunk?: unknown;
    onError(args: { error: unknown }): Promise<void>;
    onEnd(args: {
      response?: { id: string; modelId: string; timestamp: Date };
      responseMessages: unknown[];
      text: string;
      finishReason: string;
      usage: {
        inputTokens: number;
        outputTokens: number;
        totalTokens: number;
      };
      steps: Array<{ content: unknown[]; usage?: { inputTokens?: number } }>;
      toolCalls: unknown[];
      rawFinishReason?: string;
      totalUsage?: {
        inputTokens: number;
        outputTokens: number;
        totalTokens: number;
      };
      request?: Record<string, unknown>;
      providerMetadata?: Record<string, unknown>;
      metadata?: Record<string, unknown>;
    }): Promise<void>;
    onStepEnd?(args: {
      stepNumber: number;
      model: { provider: string; modelId: string };
      finishReason: string;
      rawFinishReason?: string;
      usage: {
        inputTokens: number;
        outputTokens: number;
        totalTokens: number;
      };
      toolCalls: unknown[];
      toolResults: unknown[];
      warnings?: unknown[];
      request: Record<string, unknown>;
      response: {
        messages: unknown[];
        id: string;
        modelId: string;
        timestamp: Date;
        headers?: Record<string, string>;
      };
      providerMetadata?: Record<string, unknown>;
      metadata?: Record<string, unknown>;
      text?: string;
      reasoningText?: string;
    }): Promise<void>;
    output?: unknown;
    stopWhen?: unknown;
    instructions?: unknown;
    providerOptions?: ProviderOptions;
    tools?: unknown;
    toolApproval?: unknown;
  }) => {
    if (
      streamTextScenario === "real-two-step" ||
      streamTextScenario === "real-approval"
    ) {
      twoStepModelInUse = twoStepModel(streamTextScenario === "real-approval");

      return realStreamText({
        ...(options as Parameters<typeof realStreamText>[0]),
        model: twoStepModelInUse,
        tools: { weather: weatherTool },
      });
    }

    if (streamTextScenario === "silent-endpoint" && silentEndpointModel) {
      return realStreamText({
        ...(options as Parameters<typeof realStreamText>[0]),
        model: silentEndpointModel,
        tools: { weather: weatherTool },
      });
    }

    let consumed = false;
    const stream = new ReadableStream({
      start: async function (controller) {
        if (streamTextScenario === "hard-throw") {
          controller.error(new Error("stream transport failed"));

          return;
        }

        if (streamTextScenario === "error-then-empty") {
          await options.onError({ error: new Error("provider failed") });
          controller.enqueue({
            type: "error",
            error: new Error("provider failed"),
          });
        }

        const noFinishError = NO_FINISH_ERRORS[streamTextScenario];
        if (noFinishError !== undefined) {
          // Like the real AI SDK: an error before any step completes fires onError but skips onEnd.
          const error = new Error(noFinishError);
          await options.onError({ error: error });
          controller.enqueue({ type: "error", error: error });
          controller.close();

          return;
        }

        if (streamTextScenario === "approval-request") {
          const approvalPart = {
            type: "tool-approval-request",
            approvalId: "approval-1",
            toolCall: {
              type: "tool-call",
              toolCallId: "tool-call-1",
              toolName: "bash",
              input: { shell: "rm file.txt" },
            },
          };
          await options.onEnd({
            responseMessages: [
              {
                role: "assistant",
                content: [
                  {
                    type: "tool-approval-request",
                    approvalId: "approval-1",
                    toolCallId: "tool-call-1",
                  },
                ],
              },
            ],
            text: "   ",
            finishReason: "tool-calls",
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            steps: [{ content: [approvalPart], usage: { inputTokens: 10 } }],
            toolCalls: [],
          });
          controller.enqueue({
            type: "tool-approval-request",
            approvalId: "approval-1",
            toolCallId: "tool-call-1",
          });
          controller.enqueue({ type: "finish", finishReason: "tool-calls" });
          controller.close();

          return;
        }

        // The SDK resolved this approval itself; its response ships in the same run.
        if (streamTextScenario === "automatic-approval") {
          const approvalPart = {
            type: "tool-approval-request",
            approvalId: "approval-auto-1",
            isAutomatic: true,
            toolCall: {
              type: "tool-call",
              toolCallId: "tool-call-1",
              toolName: "bash",
              input: { shell: "ls" },
            },
          };
          await options.onEnd({
            responseMessages: [
              {
                role: "assistant",
                content: [
                  {
                    type: "tool-call",
                    toolCallId: "tool-call-1",
                    toolName: "bash",
                    input: { shell: "ls" },
                  },
                  {
                    type: "tool-approval-request",
                    approvalId: "approval-auto-1",
                    toolCallId: "tool-call-1",
                  },
                ],
              },
            ],
            text: "listed the files",
            finishReason: "stop",
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            steps: [{ content: [approvalPart], usage: { inputTokens: 10 } }],
            toolCalls: [],
          });
          controller.enqueue({ type: "text-delta", text: "listed the files" });
          controller.enqueue({ type: "finish", finishReason: "stop" });
          controller.close();

          return;
        }

        if (streamTextScenario === "structured-output") {
          await options.onStepStart?.({
            stepNumber: 0,
            model: { provider: "google", modelId: "gemini-custom" },
            messages: [{ role: "user", content: "hello" }],
            tools: options.tools as Record<string, unknown> | undefined,
            metadata: { run: "test" },
          });
          await options.onStepEnd?.({
            stepNumber: 0,
            model: { provider: "google", modelId: "gemini-custom" },
            finishReason: "stop",
            rawFinishReason: "STOP",
            usage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 },
            toolCalls: [],
            toolResults: [],
            warnings: [],
            request: {},
            response: {
              messages: [{ role: "assistant", content: '{"answer":"done"}' }],
              id: "response-1",
              modelId: "gemini-custom",
              timestamp: new Date("2024-01-02T03:04:05.000Z"),
              headers: {
                "x-request-id": "request-1",
                authorization: "redacted",
              },
            },
            providerMetadata: { google: { safetyRatings: [] } },
            metadata: { run: "test" },
          });
          await options.onEnd({
            // Structured output parsing reads the response metadata.
            response: {
              id: "response-1",
              modelId: "gemini-custom",
              timestamp: new Date("2024-01-02T03:04:05.000Z"),
            },
            responseMessages: [
              { role: "assistant", content: '{"answer":"done"}' },
            ],
            text: '{"answer":"done"}',
            finishReason: "stop",
            rawFinishReason: "STOP",
            usage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 },
            totalUsage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 },
            steps: [],
            toolCalls: [],
            request: {},
            providerMetadata: { google: { safetyRatings: [] } },
            metadata: { run: "test" },
          });
          controller.enqueue({ type: "finish", finishReason: "stop" });
          controller.close();

          return;
        }

        if (streamTextScenario === "tool-run") {
          const toolCall = {
            type: "tool-call",
            toolCallId: "tool-call-1",
            toolName: "bash",
            input: { shell: "ls" },
          };
          await options.onStepStart?.({
            stepNumber: 0,
            model: { provider: "google", modelId: "gemini-custom" },
            messages: [{ role: "user", content: "hello" }],
            tools: options.tools as Record<string, unknown> | undefined,
            metadata: { run: "test" },
          });
          await options.onToolExecutionStart?.({
            toolCall: toolCall,
          });
          await options.onToolExecutionEnd?.({
            toolCall: toolCall,
            toolExecutionMs: 12,
            toolOutput: {
              type: "tool-result",
              output: { type: "text", value: "file.txt" },
            },
          });
          await options.onStepEnd?.({
            stepNumber: 0,
            model: { provider: "google", modelId: "gemini-custom" },
            finishReason: "stop",
            rawFinishReason: "STOP",
            usage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 },
            toolCalls: [toolCall],
            toolResults: [
              {
                type: "tool-result",
                toolCallId: "tool-call-1",
                toolName: "bash",
                output: { type: "text", value: "file.txt" },
              },
            ],
            warnings: [],
            request: {},
            response: {
              messages: [{ role: "assistant", content: "done" }],
              id: "response-1",
              modelId: "gemini-custom",
              timestamp: new Date("2024-01-02T03:04:05.000Z"),
            },
            metadata: { run: "test" },
          });
          await options.onEnd({
            responseMessages: [{ role: "assistant", content: "done" }],
            text: "done",
            finishReason: "stop",
            rawFinishReason: "STOP",
            usage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 },
            totalUsage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 },
            steps: [],
            toolCalls: [toolCall],
          });
          controller.enqueue({ type: "finish", finishReason: "stop" });
          controller.close();

          return;
        }

        if (streamTextScenario === "delivery-tool-then-empty") {
          const toolCall = {
            type: "tool-call",
            toolCallId: "tool-call-1",
            toolName: "send-message",
            input: { conversationKey: "acct:test:other", message: "hi" },
          };
          await options.onToolExecutionStart?.({
            toolCall: toolCall,
          });
          await options.onToolExecutionEnd?.({
            toolCall: toolCall,
            toolExecutionMs: 12,
            toolOutput: {
              type: "tool-result",
              output: { type: "text", value: "Message queued." },
            },
          });
          await options.onEnd({
            responseMessages: [],
            text: "",
            finishReason: "stop",
            rawFinishReason: "STOP",
            usage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 },
            totalUsage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 },
            steps: [],
            toolCalls: [toolCall],
          });
          controller.enqueue({ type: "finish", finishReason: "stop" });
          controller.close();

          return;
        }

        if (streamTextScenario === "multi-step-text") {
          await options.onStepEnd?.({
            stepNumber: 0,
            model: { provider: "google", modelId: "gemini-custom" },
            finishReason: "tool-calls",
            rawFinishReason: "TOOL_CALLS",
            usage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 },
            toolCalls: [],
            toolResults: [],
            warnings: [],
            request: {},
            response: {
              messages: [{ role: "assistant", content: "Let me try again:" }],
              id: "response-1",
              modelId: "gemini-custom",
              timestamp: new Date("2024-01-02T03:04:05.000Z"),
            },
            text: "Let me try again:",
          });
          await options.onStepEnd?.({
            stepNumber: 1,
            model: { provider: "google", modelId: "gemini-custom" },
            finishReason: "stop",
            rawFinishReason: "STOP",
            usage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 },
            toolCalls: [],
            toolResults: [],
            warnings: [],
            request: {},
            response: {
              messages: [{ role: "assistant", content: "Final answer only." }],
              id: "response-2",
              modelId: "gemini-custom",
              timestamp: new Date("2024-01-02T03:04:06.000Z"),
            },
            text: "Final answer only.",
          });
          await options.onEnd({
            responseMessages: [
              {
                role: "assistant",
                content: "Let me try again:\n\nFinal answer only.",
              },
            ],
            text: "Let me try again:\n\nFinal answer only.",
            finishReason: "stop",
            rawFinishReason: "STOP",
            // A harness turn total also counts calls no step reported.
            usage: { inputTokens: 30, outputTokens: 12, totalTokens: 42 },
            totalUsage: { inputTokens: 30, outputTokens: 12, totalTokens: 42 },
            steps: [],
            toolCalls: [],
          });
          controller.enqueue({ type: "finish", finishReason: "stop" });
          controller.close();

          return;
        }

        await options.onEnd({
          responseMessages: [],
          text: "   ",
          finishReason: "stop",
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          steps: [],
          toolCalls: [],
        });
        controller.enqueue({ type: "finish", finishReason: "stop" });
        controller.close();
      },
    });

    return {
      stream: stream,
      consumeStream: async function () {
        if (consumed) {
          return;
        }

        consumed = true;
        const reader = stream.getReader();
        while (!(await reader.read()).done) {}
      },
    };
  },
);

await mock.module("@ai-sdk/google", () => ({
  createGoogle: createGoogleMock,
  createGoogleGenerativeAI: createGoogleMock,
}));

await mock.module("@ai-sdk/openai", () => ({
  createOpenAI: createOpenAIMock,
}));

// Keep the real exports: togetherai, cerebras, ... import their chat model class from here.
await mock.module("@ai-sdk/openai-compatible", () => ({
  ...actualOpenAICompatible,
  createOpenAICompatible: createOpenAICompatibleMock,
}));

await mock.module("@ai-sdk/anthropic", () => ({
  createAnthropic: createAnthropicMock,
}));

await mock.module("@ai-sdk/amazon-bedrock", () => ({
  createAmazonBedrock: createBedrockMock,
}));

await mock.module("@ai-sdk/gateway", () => ({
  createGateway: createGatewayMock,
}));

await mock.module("@ai-sdk/minimax", () => ({
  createMiniMax: createMinimaxMock,
}));

await mock.module("ai", () => ({
  ...actualAi,
  streamText: streamTextMock,
}));

beforeEach(() => {
  setStorageForTests(usageStorage([]));
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  process.stdout.write = ORIGINAL_STDOUT_WRITE;
  globalThis.fetch = originalFetch;
  setStorageForTests(null);
  streamTextScenario = "empty";
  twoStepAnswerDelayMs = 20;
  weatherDelayMs = 0;
  streamTextMock.mockClear();
  googleModelMock.mockClear();
  createGoogleMock.mockClear();
  openAIModelMock.mockClear();
  openAIChatModelMock.mockClear();
  createOpenAIMock.mockClear();
  openAICompatibleModelMock.mockClear();
  createOpenAICompatibleMock.mockClear();
  anthropicModelMock.mockClear();
  createAnthropicMock.mockClear();
  bedrockModelMock.mockClear();
  createBedrockMock.mockClear();
  gatewayModelMock.mockClear();
  createGatewayMock.mockClear();
  minimaxModelMock.mockClear();
  createMinimaxMock.mockClear();
});

describe("runAgentLoop", () => {
  it("injects durable steering only through the next AI SDK prepareStep boundary", async () => {
    installHarnessEnv();
    const { runAgentLoop } = await import("../src/harness/harness.ts");
    const appendIngressEvents = mock(async () => []);
    const sender: PrincipalLink[] = [
      { kind: "user", id: "U1", channel: "slack" },
    ];
    const stepBoundary = mock(async () => ({
      renewal: "renewed",
      steering: {
        eventId: "owner",
        events: [{ role: "user", content: "new direction" }],
        delivery: { kind: "http" },
        requestedMode: "steer",
        appliedMode: "steer",
        appliedToEventId: "owner",
        contributingEventIds: ["steer-1"],
        ownerGeneration: 3,
        principalChain: sender,
      },
    }));
    const startedBy: unknown[] = [];
    const steeredBy: unknown[] = [];
    const stream = await runAgentLoop(
      {
        conversationKey: "acct:test:agent:test:api:conversation",
        eventId: "owner",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({}),
        resolvedWorkspaces: () => [],
        sandboxes: () => [],
        environmentText: () => "<environment>",
        persistModelMessages: async () => [],
        stepBoundary: stepBoundary,
        appendIngressEvents: appendIngressEvents,
        steeredBy: (steer: { principalChain?: unknown }): PrincipalLink[] => {
          steeredBy.push(steer.principalChain);

          return sender;
        },
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "original" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        provider: { google: { apiKey: "google-key" } },
        model: { provider: "google", modelId: "gemini-test" },
      },
      undefined,
      {
        hooks: {
          hasHooksFor: (): boolean => false,
          runMutation: async (): Promise<undefined> => undefined,
          setStartedBy: (chain): void => {
            startedBy.push(chain);
          },
        },
      },
    );

    const prepareStep = streamTextMock.mock.calls.at(-1)?.[0].prepareStep;
    expect(prepareStep).toBeFunction();
    const prepared = await prepareStep!({
      responseMessages: [],
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "call-1",
              toolName: "bash",
              input: {},
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call-1",
              toolName: "bash",
              output: { type: "text", value: "done" },
            },
          ],
        },
      ],
    });
    expect(prepared.messages?.at(-1)).toEqual({
      role: "user",
      content: "new direction",
    });
    expect(stepBoundary).toHaveBeenCalledTimes(1);
    expect(appendIngressEvents).toHaveBeenCalledWith([
      { role: "user", content: "new direction" },
    ]);
    // The run decides from the steer's sender whom later hooks may trust.
    expect(steeredBy).toStrictEqual([sender]);
    expect(startedBy).toStrictEqual([sender]);
    await stream.consumeStream();
  });

  it("hands the run's hooks the chain of whoever started it", async () => {
    installHarnessEnv();
    const { runAgentLoop } = await import("../src/harness/harness.ts");
    const hookDispatcher = await import("../src/harness/hook-dispatcher.ts");
    const created = spyOn(hookDispatcher, "createAgentHookDispatcher");
    const chain: PrincipalLink[] = [
      { kind: "user", id: "user_01", channel: "mcp" },
      { kind: "api", keyKind: "account" },
    ];
    try {
      const stream = await runAgentLoop(
        {
          conversationKey: "acct:test:agent:test:api:conversation",
          eventId: "owner",
          accountId: "acct_test",
          principal: {
            kind: "agent",
            accountId: "acct_test",
            agentId: "agent_test",
            chain: chain,
          },
          startedBy: chain,
          policyContext: () => ({}),
          filesystemNamespace: () => "fs-test",
          resolvedWorkspaces: () => [],
          sandboxes: () => [],
          environmentText: () => "<environment>",
          persistModelMessages: async () => [],
          stepBoundary: async () => ({ renewal: "renewed", steering: null }),
          loadRefreshedSystemPromptParts: async () => ({
            systemContextSnapshot: { cursor: null, messages: [] },
            system: [],
          }),
        } as never,
        {
          messages: [{ role: "user", content: "hi" }],
          system: [],
          ephemeralSystem: [],
          systemContextSnapshot: { cursor: null, messages: [] },
        },
        {
          provider: { google: { apiKey: "google-key" } },
          model: { provider: "google", modelId: "gemini-test" },
        },
      );

      expect(created.mock.calls[0]?.[2]).toEqual(chain);
      await stream.consumeStream();
    } finally {
      created.mockRestore();
    }
  });

  it("adds subagent results and questions at the next step boundary", async () => {
    installHarnessEnv();
    const { runAgentLoop } = await import("../src/harness/harness.ts");
    const question = {
      role: "user" as const,
      content: [{ type: "text" as const, text: "Subagent question" }],
    };
    const stream = await runAgentLoop(
      {
        conversationKey: "acct:test:agent:test:api:conversation",
        eventId: "owner",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({}),
        resolvedWorkspaces: () => [],
        sandboxes: () => [],
        environmentText: () => "<environment>",
        persistModelMessages: async () => [],
        stepBoundary: async () => ({ renewal: "renewed", steering: null }),
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "original" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        provider: { google: { apiKey: "google-key" } },
        model: { provider: "google", modelId: "gemini-test" },
      },
      {
        onFinalText: async () => {},
        onErrorText: async () => {},
      },
      {
        subagentWatch: {
          takeParentMessages: async () => [question],
        },
      },
    );

    const prepareStep = streamTextMock.mock.calls.at(-1)?.[0].prepareStep;
    const prepared = await prepareStep!({
      responseMessages: [],
      messages: [{ role: "user", content: "original" }],
    });
    expect(prepared.messages).toEqual([
      { role: "user", content: "original" },
      question,
    ]);
    await stream.consumeStream();
  });

  it("stops before the next model call when the owner requests a boundary stop", async () => {
    installHarnessEnv();
    const { runAgentLoop } = await import("../src/harness/harness.ts");
    const appendIngressEvents = mock(async () => []);
    await runAgentLoop(
      {
        conversationKey: "acct:test:agent:test:api:conversation",
        eventId: "owner",
        appendIngressEvents: appendIngressEvents,
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({}),
        resolvedWorkspaces: () => [],
        sandboxes: () => [],
        environmentText: () => "<environment>",
        stepBoundary: async () => ({ renewal: "stopped", steering: null }),
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "original" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        provider: { google: { apiKey: "google-key" } },
        model: { provider: "google", modelId: "gemini-test" },
      },
    );

    const prepareStep = streamTextMock.mock.calls.at(-1)?.[0].prepareStep;
    await expect(
      prepareStep!({
        responseMessages: [],
        messages: [{ role: "user", content: "original" }],
      }),
    ).rejects.toThrow("Stopped by user at the model boundary");
    expect(appendIngressEvents).not.toHaveBeenCalled();
  });

  it("executes one approved call and stores a separate denial through the SDK", async () => {
    installHarnessEnv();
    const { Session } = await import("../src/harness/session.ts");
    weatherExecutions = 0;
    const history: ModelMessage[] = [
      { role: "user", content: "weather?" },
      {
        role: "assistant",
        content: ["a", "b"].flatMap((id) => [
          {
            type: "tool-call" as const,
            toolName: "weather",
            toolCallId: id,
            input: { city: "Hanoi" },
          },
          {
            type: "tool-approval-request" as const,
            approvalId: id,
            toolCallId: id,
          },
        ]),
      },
    ];
    for (const [id, replay] of [
      ["a", false],
      ["b", false],
      ["a", true],
      ["b", true],
    ] as const) {
      const session = new Session({
        eventId: "answer",
        accountId: "acct",
        agentId: "agent",
        conversationKey: "conversation",
        agentConfig: { skills: { enabled: false } },
        ownerGeneration: 3,
        hasHistory: false,
      });
      await session.stageModelMessages(history);
      const approved = id === "a";
      const answer = {
        role: "tool" as const,
        content: [
          {
            type: "tool-approval-response" as const,
            approvalId: id,
            approved: replay || approved,
          },
        ],
      };
      const turn = session.createTurnContext([], [answer]);
      if (replay) {
        await expect(turn).rejects.toThrow(
          "This approval was already answered.",
        );
        continue;
      }
      history.push(answer);
      const saved: ModelMessage[] = [];
      const stream = await startTwoStepTurn(
        undefined,
        {},
        async (messages) => {
          saved.push(...messages);

          return { renewal: "renewed", steering: null };
        },
        "real-approval",
        (await turn).messages,
      );
      await stream.consumeStream();
      expect(saved).toMatchObject([
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: id,
              output: approved
                ? { type: "json", value: { city: "Hanoi", tempC: 31 } }
                : { type: "execution-denied" },
            },
          ],
        },
      ]);
      expect(stream.didFail()).toBe(false);
      expect(weatherExecutions).toBe(1);
      history.push(...saved, { role: "assistant", content: "done" });
    }
  });

  it("stores every step of a tool turn", async () => {
    installHarnessEnv();
    streamTextScenario = "real-two-step";
    const { runAgentLoop } = await import("../src/harness/harness.ts");
    const persisted: ModelMessage[] = [];
    const persistModelMessages = mock(
      async (messages: ModelMessage[]): Promise<string[]> => {
        persisted.push(...messages);

        return [];
      },
    );

    const stream = await runAgentLoop(
      {
        conversationKey: "direct:conversation",
        eventId: "direct-event",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({}),
        resolvedWorkspaces: () => [],
        sandboxes: () => [],
        environmentText: () => "<environment>",
        persistModelMessages: persistModelMessages,
        stepBoundary: async (messages: ModelMessage[]) => {
          await persistModelMessages(messages);

          return { renewal: "renewed", steering: null };
        },
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "weather in Hanoi?" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        provider: { google: { apiKey: "google-key" } },
        model: { provider: "google", modelId: "gemini-test" },
      },
      { onFinalText: async () => {}, onErrorText: async () => {} },
    );
    await stream.consumeStream();

    expect(stream.didFail()).toBe(false);
    expect(persisted.map((message): string => message.role)).toEqual([
      "assistant",
      "tool",
      "assistant",
    ]);
    const first = persisted[0]?.content;
    expect(
      Array.isArray(first) && first.some((part) => part.type === "tool-call"),
    ).toBe(true);
    // prepareStep stored step 0 before the second model call; onEnd stored only the rest.
    expect(
      persistModelMessages.mock.calls.map((call) => call[0].length),
    ).toEqual([0, 2, 1]);
  });

  it("aborts and fails the run when the caller stops reading", async () => {
    const { readAgentFullStream } = await import("../src/harness/harness.ts");
    const stream = await startTwoStepTurn();
    for await (const chunk of readAgentFullStream(stream)) {
      if ((chunk as { type?: string }).type === "text-delta") break;
    }

    expect(stream.didFail()).toBe(true);
    expect(stream.failureText()).toBe("Caller stopped reading the stream");
    expect(twoStepModelInUse?.doStreamCalls).toHaveLength(1);
    expect(twoStepModelInUse?.doStreamCalls[0]?.abortSignal?.aborted).toBe(
      true,
    );
  });

  it("saves a step under the same keys after a boundary whose reply was lost", async (): Promise<void> => {
    const persistModelMessages = mock(
      async (..._args: unknown[]): Promise<string[]> => [],
    );
    // The second boundary commits in Convex, but core never gets the reply.
    const stepBoundary = mock(
      async (
        ...args: unknown[]
      ): Promise<{ renewal: string; steering: null }> => {
        if ((args[0] as ModelMessage[]).length > 0) {
          throw new Error("reply lost");
        }

        return { renewal: "renewed", steering: null };
      },
    );
    const stream = await startTwoStepTurn(
      persistModelMessages,
      {},
      stepBoundary,
    );
    await stream.consumeStream();

    const boundary = stepBoundary.mock.calls.at(-1);
    const last = persistModelMessages.mock.calls.at(-1);
    expect((boundary?.[0] as ModelMessage[]).length).toBe(2);
    expect(
      (last?.[1] as { dedupeKeys: string[] }).dedupeKeys.slice(0, 2),
    ).toEqual((boundary?.[1] as { dedupeKeys: string[] }).dedupeKeys);
  });

  it("winds down with a tool-free last step near the deadline", async (): Promise<void> => {
    const stepBoundary = mock(
      async (
        ..._args: unknown[]
      ): Promise<{ renewal: string; steering: null }> => ({
        renewal: "renewed",
        steering: null,
      }),
    );
    const stream = await startTwoStepTurn(
      undefined,
      { deadlineMs: Date.now() + 60_000 },
      stepBoundary,
    );
    await stream.consumeStream();

    // After the step that crossed the line, one last tool-free step; steers stay queued.
    expect(twoStepModelInUse?.doStreamCalls).toHaveLength(2);
    expect(twoStepModelInUse?.doStreamCalls[0]?.toolChoice).not.toEqual({
      type: "none",
    });
    const call = twoStepModelInUse?.doStreamCalls[1];
    expect(call?.toolChoice).toEqual({ type: "none" });
    expect(JSON.stringify(call?.prompt)).toContain("This turn is out of time");
    expect(stepBoundary.mock.calls.at(-1)?.[1]).toMatchObject({
      claimSteering: false,
    });
    expect(stream.didFail()).toBe(false);
  });

  it("keeps a pass open when a child result is queued for the parent", async (): Promise<void> => {
    const writes: TaskUsageInput[] = [];
    setStorageForTests(usageStorage(writes));
    const stream = await startTwoStepTurn(undefined, {
      subagentWatch: {
        hasQueuedResults: true,
        takeParentMessages: async () => [],
      },
    });
    await stream.consumeStream();
    expect(writes[0]?.waiting).toBe(true);
  });

  it("yields at the step boundary near the deadline when the pool runs it on", async (): Promise<void> => {
    const writes: TaskUsageInput[] = [];
    setStorageForTests(usageStorage(writes));
    const stream = await startTwoStepTurn(undefined, {
      deadlineMs: Date.now() + 60_000,
      canYield: true,
    });
    await stream.consumeStream();

    expect(twoStepModelInUse?.doStreamCalls).toHaveLength(1);
    expect(twoStepModelInUse?.doStreamCalls[0]?.toolChoice).not.toEqual({
      type: "none",
    });
    expect(stream.yielded()).toBe(true);
    expect(writes[0]?.waiting).toBe(true);
    expect(stream.didFail()).toBe(false);
    expect(stream.finalResponse()).toBeUndefined();
  });

  it("fails the run when the model sends nothing within the chunk timeout", async () => {
    process.env.MODEL_FIRST_CHUNK_TIMEOUT_MS = "300";
    // The mock stream ignores the abort a real provider fetch honours, so the test waits it out.
    twoStepAnswerDelayMs = 1_200;
    const stream = await startTwoStepTurn();
    await stream.consumeStream();

    expect(stream.didFail()).toBe(true);
    expect(stream.failureText()).toBe(
      "The model sent no output for 1s, so the run was stopped",
    );
    expect(twoStepModelInUse?.doStreamCalls).toHaveLength(2);
    expect(twoStepModelInUse?.doStreamCalls[1]?.abortSignal?.aborted).toBe(
      true,
    );
  });

  it("fails the run when the worker pool aborts it", async () => {
    weatherDelayMs = 900;
    const slot = new AbortController();
    const stream = await startTwoStepTurn(undefined, {
      abortSignal: slot.signal,
    });
    setTimeout(
      () => slot.abort(new Error("I ran out of time on this turn.")),
      100,
    );
    await stream.consumeStream();

    expect(stream.didFail()).toBe(true);
    expect(stream.failureText()).toBe("I ran out of time on this turn.");
    expect(twoStepModelInUse?.doStreamCalls).toHaveLength(1);
    expect(twoStepModelInUse?.doStreamCalls[0]?.abortSignal?.aborted).toBe(
      true,
    );
  });

  it("does not count a slow tool as a silent model", async () => {
    process.env.MODEL_FIRST_CHUNK_TIMEOUT_MS = "300";
    process.env.MODEL_CHUNK_TIMEOUT_MS = "300";
    weatherDelayMs = 900;
    const stream = await startTwoStepTurn();
    await stream.consumeStream();

    expect(stream.didFail()).toBe(false);
    expect(twoStepModelInUse?.doStreamCalls).toHaveLength(2);
  });

  const silenceFailure =
    "The model sent no output for 1s, so the run was stopped";
  // A stream error is the run's failure; the watchdog only ends the stream.
  it.each([
    ["nothing", "", silenceFailure],
    ["only keep-alive comments", ": keep-alive\n\n", silenceFailure],
    [
      "only empty deltas",
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "" } }] })}\n\n`,
      silenceFailure,
    ],
    [
      "only events that are not chat chunks",
      'data: {"type":"ping"}\n\n',
      "Type validation failed",
    ],
  ])(
    "fails the run when an endpoint answers a tool step, then streams %s",
    async (_shape, beat, failure): Promise<void> => {
      process.env.MODEL_FIRST_CHUNK_TIMEOUT_MS = "300";
      process.env.MODEL_CHUNK_TIMEOUT_MS = "300";
      const endpoint = await silentEndpoint(beat);
      try {
        const stream = await startTwoStepTurn(
          undefined,
          {},
          undefined,
          "silent-endpoint",
        );
        await stream.consumeStream();

        expect(stream.failureText()).toStartWith(failure);
        expect(endpoint.calls()).toBe(2);
        await endpoint.cancelled;
      } finally {
        await endpoint.close();
      }
    },
    5_000,
  );

  it("keeps the run alive when a reader that drains on its own leaves early", async () => {
    const { readAgentFullStream } = await import("../src/harness/harness.ts");
    const stream = await startTwoStepTurn();
    // Like a channel adapter that cannot post the stream: stop on the first delta, then drain.
    for await (const chunk of readAgentFullStream(stream, false)) {
      if ((chunk as { type?: string }).type === "text-delta") break;
    }
    await stream.consumeStream();

    expect(stream.didFail()).toBe(false);
    expect(twoStepModelInUse?.doStreamCalls).toHaveLength(2);
  });

  it("drops raw provider chunks so consumers only see stream parts", async () => {
    const { readAgentFullStream } = await import("../src/harness/harness.ts");
    const parts: TextStreamPart<ToolSet>[] = [
      { type: "raw", rawValue: { type: "tool_progress" } },
      { type: "text-delta", id: "t1", text: "hi" },
      { type: "raw", rawValue: { type: "message_stop" } },
      { type: "text-end", id: "t1" },
    ];
    const stream = {
      stream: actualAi.simulateReadableStream({ chunks: parts }),
      ensureFinalized: async (): Promise<void> => {},
    };

    const seen: unknown[] = [];
    for await (const chunk of readAgentFullStream(stream)) seen.push(chunk);

    expect(seen).toEqual([parts[1], parts[3]]);
  });

  it("keeps a finished run completed when the reader leaves during onEnd", async () => {
    const writes: TaskUsageInput[] = [];
    setStorageForTests(usageStorage(writes));
    const { readAgentFullStream } = await import("../src/harness/harness.ts");
    // A slow store keeps onEnd running after the last chunk is out.
    const stream = await startTwoStepTurn(async (): Promise<string[]> => {
      await Bun.sleep(30);

      return [];
    });
    for await (const chunk of readAgentFullStream(stream)) {
      if ((chunk as { type?: string }).type === "finish") break;
    }

    expect(stream.didFail()).toBe(false);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ status: "completed", stepCount: 2 });
  });

  it("closes the stream without waiting for the usage write", async () => {
    const order: string[] = [];
    const written = Promise.withResolvers<void>();
    const store = usageStorage([]);
    store.taskUsage.record = async function (): Promise<void> {
      await Bun.sleep(30);
      order.push("usage");
      written.resolve();
    };
    setStorageForTests(store);
    const stream = await startTwoStepTurn();
    await stream.consumeStream();
    order.push("closed");
    await written.promise;

    expect(order).toEqual(["closed", "usage"]);
  });

  it("meters the steps an aborted run finished", async () => {
    const writes: TaskUsageInput[] = [];
    setStorageForTests(usageStorage(writes));
    const { readAgentFullStream } = await import("../src/harness/harness.ts");
    const stream = await startTwoStepTurn();
    let stepsStarted = 0;
    for await (const chunk of readAgentFullStream(stream)) {
      if ((chunk as { type?: string }).type !== "start-step") continue;
      stepsStarted += 1;
      if (stepsStarted === 2) break;
    }

    expect(stream.didFail()).toBe(true);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      status: "failed",
      stepCount: 1,
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    });
  });

  it("meters the steps a run stopped at the step boundary finished", async () => {
    const writes: TaskUsageInput[] = [];
    setStorageForTests(usageStorage(writes));
    let boundaries = 0;
    const stream = await startTwoStepTurn(undefined, {}, async () => {
      boundaries += 1;

      return {
        renewal: boundaries === 1 ? "renewed" : "stopped",
        steering: null,
      };
    });
    await stream.consumeStream();

    expect(stream.failureText()).toBe("Stopped by user at the model boundary");
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      status: "failed",
      stepCount: 1,
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    });
  });

  it("meters the turn total when it counts more than the steps", async () => {
    const writes: TaskUsageInput[] = [];
    setStorageForTests(usageStorage(writes));
    const stream = await startTwoStepTurn(
      undefined,
      {},
      undefined,
      "multi-step-text",
    );
    await stream.consumeStream();

    expect(writes[0]).toMatchObject({ inputTokens: 30, totalTokens: 42 });
  });

  it("sends the error hook when the model finishes with empty text", async () => {
    installHarnessEnv();
    const { runAgentLoop } = await import("../src/harness/harness.ts");
    const persistModelMessages = mock(async () => {});
    const onErrorText = mock(async () => {});

    const stream = await runAgentLoop(
      {
        conversationKey: "tg:7495331456",
        eventId: "tg:900151472",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({}),
        resolvedWorkspaces: () => [],
        sandboxes: () => [],
        environmentText: () => "<environment>",
        persistModelMessages: persistModelMessages,
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "hello" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        provider: {
          google: {
            apiKey: "google-key",
          },
        },
        model: {
          provider: "google",
          modelId: "gemini-test",
        },
      },
      {
        onFinalText: async () => {
          throw new Error("unexpected final text");
        },
        onErrorText: onErrorText,
      },
    );

    await stream.consumeStream();

    expect(stream.didFail()).toBe(true);
    expect(stream.failureText()).toBe(
      "Model returned empty response (finishReason: stop, steps: 0, toolCalls: 0)",
    );
    expect(onErrorText).toHaveBeenCalledWith(
      "Model returned empty response (finishReason: stop, steps: 0, toolCalls: 0)",
    );
    expect(streamTextMock.mock.calls[0]?.[0]).not.toHaveProperty("tools");
    expect(streamTextMock.mock.calls[0]?.[0]).not.toHaveProperty(
      "providerOptions",
    );
    expect(typeof streamTextMock.mock.calls[0]?.[0].onChunk).toBe("function");
    expect(typeof streamTextMock.mock.calls[0]?.[0].onToolExecutionStart).toBe(
      "function",
    );
    expect(typeof streamTextMock.mock.calls[0]?.[0].onToolExecutionEnd).toBe(
      "function",
    );
  });

  it("finishes cleanly when a delivery tool succeeded and the final text is empty", async () => {
    installHarnessEnv();
    streamTextScenario = "delivery-tool-then-empty";
    const { runAgentLoop } = await import("../src/harness/harness.ts");
    const onFinalText = mock(async () => {});
    const onErrorText = mock(async () => {});

    const stream = await runAgentLoop(
      {
        conversationKey: "tg:7495331456",
        eventId: "tg:900151472",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({}),
        resolvedWorkspaces: () => [],
        sandboxes: () => [],
        environmentText: () => "<environment>",
        persistModelMessages: async () => {},
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "hello" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        provider: {
          google: {
            apiKey: "google-key",
          },
        },
        model: {
          provider: "google",
          modelId: "gemini-test",
        },
      },
      {
        onFinalText: onFinalText,
        onErrorText: onErrorText,
      },
    );

    await stream.consumeStream();

    expect(stream.didFail()).toBe(false);
    expect(onErrorText).not.toHaveBeenCalled();
    expect(onFinalText).toHaveBeenCalledWith("");
  });

  it("sends configured lifecycle webhooks for agent events", async () => {
    installHarnessEnv();
    // Delivery opens its own pinned socket, so the hook's name resolves to the test loopback.
    const delivered: HookDelivery[] = [];
    const { server, port } = await startHookServer(delivered);
    const { runAgentLoop } = await import("../src/harness/harness.ts");

    const stream = await runAgentLoop(
      {
        accountId: "acct_test",
        agentId: "agent_test",
        conversationKey: "direct:conversation",
        eventId: "direct-event",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({ accountId: "acct_test" }),
        resolvedWorkspaces: () => [],
        sandboxes: () => [],
        environmentText: () => "<environment>",
        persistModelMessages: async () => [],
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "hello" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        provider: {
          google: {
            apiKey: "google-key",
          },
        },
        model: {
          provider: "google",
          modelId: "gemini-test",
        },
        hooks: {
          webhooks: [
            {
              enabled: true,
              url: `https://public.test:${port}/agent-events`,
              secret: "hook-secret",
              events: ["agent.started", "agent.failed"],
            },
          ],
        },
      },
      undefined,
      { webhookTransport: loopbackTransport() },
    );

    await stream.consumeStream();
    server.close();

    expect(delivered).toHaveLength(2);
    const payloads = delivered.map((entry) => JSON.parse(entry.body));
    expect(payloads.map((payload) => payload.type)).toEqual([
      "agent.started",
      "agent.failed",
    ]);
    expect(payloads[0]).toMatchObject({
      accountId: "acct_test",
      agentId: "agent_test",
      eventId: "direct-event",
      conversationKey: "direct:conversation",
      payload: {
        modelProvider: "google",
        modelId: "gemini-test",
        messageCount: 1,
      },
    });
    expect(delivered[0]?.path).toBe("/agent-events");
    expect(delivered[0]?.contentType).toBe("application/json");
    expect(delivered[0]?.signature).toMatch(/^sha256=[0-9a-f]{64}$/);
  });

  it.each([
    ["an empty response", "empty"],
    ["a provider error then empty text", "error-then-empty"],
    ["a provider error with no finish", "error-no-finish"],
    ["a hard stream failure", "hard-throw"],
  ] as const)("runs the onError code hook once on %s", async (_, scenario) => {
    const fired: Array<{ event: string; error: unknown }> = [];
    const stream = await startTwoStepTurn(
      undefined,
      {
        hooks: {
          hasHooksFor: (event) => event === "agent.failed",
          setStartedBy: (): void => {},
          runMutation: async (event, payload) => {
            fired.push({ event: event, error: payload.error });

            return undefined;
          },
        },
      },
      undefined,
      scenario,
    );

    const thrown = await Promise.resolve(stream.consumeStream()).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(thrown).toEqual(
      scenario === "hard-throw"
        ? new Error("stream transport failed")
        : undefined,
    );

    expect(stream.didFail()).toBe(true);
    expect(fired).toEqual([
      { event: "agent.failed", error: stream.failureText() },
    ]);
  });

  it("keeps the provider error when the stream also finishes with empty text", async () => {
    streamTextScenario = "error-then-empty";
    installHarnessEnv();
    const { runAgentLoop } = await import("../src/harness/harness.ts");
    const onErrorText = mock(async () => {});

    const stream = await runAgentLoop(
      {
        conversationKey: "direct:conversation",
        eventId: "direct-event",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({}),
        resolvedWorkspaces: () => [],
        sandboxes: () => [],
        environmentText: () => "<environment>",
        persistModelMessages: async () => [],
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "hello" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        provider: {
          google: {
            apiKey: "google-key",
          },
        },
        model: {
          provider: "google",
          modelId: "gemini-test",
        },
      },
      {
        onFinalText: async () => {
          throw new Error("unexpected final text");
        },
        onErrorText: onErrorText,
      },
    );

    await stream.consumeStream();

    expect(stream.didFail()).toBe(true);
    expect(stream.failureText()).toBe("provider failed");
    expect(onErrorText).toHaveBeenCalledTimes(1);
    expect(onErrorText).toHaveBeenCalledWith("provider failed");
  });

  it("marks a hard stream termination as failed when no completion hook runs", async () => {
    streamTextScenario = "hard-throw";
    installHarnessEnv();
    const usageWrites: TaskUsageInput[] = [];
    setStorageForTests(usageStorage(usageWrites));
    const { runAgentLoop } = await import("../src/harness/harness.ts");
    const stream = await runAgentLoop(
      {
        conversationKey: "direct:conversation",
        eventId: "direct-event",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({}),
        resolvedWorkspaces: () => [],
        sandboxes: () => [],
        environmentText: () => "<environment>",
        persistModelMessages: async () => [],
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "hello" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        provider: { google: { apiKey: "google-key" } },
        model: { provider: "google", modelId: "gemini-test" },
      },
    );

    await expect(stream.consumeStream()).rejects.toThrow(
      "stream transport failed",
    );
    expect(stream.didFail()).toBe(true);
    expect(stream.failureText()).toBe("stream transport failed");
    expect(usageWrites[0]?.status).toBe("failed");
  });

  it("finalizes via ensureFinalized when a caller drains stream and onEnd never fires", async () => {
    // The channel streamer drains stream without consumeStream, and the SDK skips onEnd here,
    // so only ensureFinalized() keeps the task's span from spinning "running" forever.
    streamTextScenario = "error-no-finish";
    installHarnessEnv();
    const usageWrites: TaskUsageInput[] = [];
    setStorageForTests(usageStorage(usageWrites));
    const { runAgentLoop } = await import("../src/harness/harness.ts");
    const onErrorText = mock(async () => {});

    const stream = await runAgentLoop(
      {
        conversationKey: "direct:conversation",
        eventId: "direct-event",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({}),
        resolvedWorkspaces: () => [],
        sandboxes: () => [],
        environmentText: () => "<environment>",
        persistModelMessages: async () => [],
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "hello" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        provider: { google: { apiKey: "google-key" } },
        model: { provider: "google", modelId: "gemini-test" },
      },
      {
        onFinalText: async () => {},
        onErrorText: onErrorText,
      },
    );

    const reader = stream.stream.getReader();
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }

    expect(onErrorText).toHaveBeenCalledWith("provider failed");
    expect(usageWrites).toHaveLength(0);

    await stream.ensureFinalized(true);

    expect(stream.didFail()).toBe(true);
    expect(usageWrites[0]?.status).toBe("failed");

    await stream.ensureFinalized(true);
    expect(usageWrites).toHaveLength(1);
  });

  it("settles the run as failed when its policies fail to load", async () => {
    installHarnessEnv();
    const usageWrites: TaskUsageInput[] = [];
    setStorageForTests({
      ...usageStorage(usageWrites),
      agentPolicies: {
        getById: async () => {
          throw new Error("Convex unavailable");
        },
      },
    } as unknown as Storage);
    const { runAgentLoop } = await import("../src/harness/harness.ts");

    await expect(
      runAgentLoop(
        {
          accountId: "account_1",
          conversationKey: "direct:conversation",
          eventId: "direct-event",
          filesystemNamespace: () => "fs-test",
          policyContext: () => ({ accountId: "account_1" }),
          resolvedWorkspaces: () => [],
          sandboxes: () => [],
          environmentText: () => "<environment>",
        } as never,
        {
          messages: [{ role: "user", content: "hello" }],
          system: [],
          ephemeralSystem: [],
          systemContextSnapshot: { cursor: null, messages: [] },
        },
        {
          provider: { google: { apiKey: "google-key" } },
          model: { provider: "google", modelId: "gemini-test" },
          policies: ["policy_1"],
        },
      ),
    ).rejects.toThrow("Convex unavailable");
    await Bun.sleep(0);

    expect(usageWrites.map((write) => write.status)).toEqual(["failed"]);
  });

  it("treats tool approval requests as pending work instead of empty responses", async () => {
    streamTextScenario = "approval-request";
    installHarnessEnv();
    const { runAgentLoop } = await import("../src/harness/harness.ts");
    const persistModelMessages = mock(async () => {});
    const onErrorText = mock(async () => {});
    const onApprovalRequired = mock(async () => {});

    const stream = await runAgentLoop(
      {
        conversationKey: "direct:conversation",
        eventId: "direct-event",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({}),
        resolvedWorkspaces: () => [],
        sandboxes: (): ResolvedAgentSandbox[] => [
          {
            name: "agent-sandbox",
            sandbox: { provider: "lambda", permissionMode: "ask" },
          },
        ],
        environmentText: () => "<environment>",
        persistModelMessages: persistModelMessages,
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "delete a file" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        provider: {
          google: {
            apiKey: "google-key",
          },
        },
        model: {
          provider: "google",
          modelId: "gemini-test",
        },
      },
      {
        onFinalText: async () => {
          throw new Error("unexpected final text");
        },
        onErrorText: onErrorText,
        onApprovalRequired: onApprovalRequired,
      },
    );

    await stream.consumeStream();

    expect(stream.didFail()).toBe(false);
    expect(stream.failureText()).toBeNull();
    expect(onApprovalRequired).toHaveBeenCalledWith([
      {
        approvalId: "approval-1",
        toolCallId: "tool-call-1",
        toolName: "bash",
        input: { shell: "rm file.txt" },
      },
    ]);
    expect(onErrorText).not.toHaveBeenCalled();
    expect(persistModelMessages).toHaveBeenCalledWith(
      [
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "tool-call-1",
              toolName: "bash",
              input: { shell: "rm file.txt" },
            },
            {
              type: "tool-approval-request",
              approvalId: "approval-1",
              toolCallId: "tool-call-1",
            },
          ],
        },
      ],
      { dedupeKeys: expect.any(Array) },
    );
    const toolApproval = streamTextMock.mock.calls[0]?.[0].toolApproval as (
      event: unknown,
    ) => Promise<unknown>;
    expect(typeof toolApproval).toBe("function");
    await expect(
      toolApproval({
        toolCall: {
          type: "tool-call",
          toolCallId: "t",
          toolName: "bash",
          input: {},
        },
        tools: streamTextMock.mock.calls[0]?.[0].tools,
        toolsContext: {},
        runtimeContext: {},
        messages: [],
      }),
    ).resolves.toBe("user-approval");
    expect(streamTextMock.mock.calls[0]?.[0].instructions).toEqual([]);
  });

  it("does not gate the turn on approvals the SDK already resolved", async (): Promise<void> => {
    streamTextScenario = "automatic-approval";
    installHarnessEnv();
    const { runAgentLoop } = await import("../src/harness/harness.ts");
    const persistModelMessages = mock(async (): Promise<void> => {});
    const onErrorText = mock(async (): Promise<void> => {});
    const onApprovalRequired = mock(async (): Promise<void> => {});
    const onFinalText = mock(async (): Promise<void> => {});

    const stream = await runAgentLoop(
      {
        conversationKey: "direct:conversation",
        eventId: "direct-event",
        filesystemNamespace: (): string => "fs-test",
        policyContext: () => ({}),
        resolvedWorkspaces: (): ResolvedWorkspace[] => [],
        sandboxes: (): ResolvedAgentSandbox[] => [
          {
            name: "agent-sandbox",
            sandbox: { provider: "lambda", permissionMode: "bypass" },
          },
        ],
        environmentText: () => "<environment>",
        persistModelMessages: persistModelMessages,
        loadRefreshedSystemPromptParts: async (): Promise<{
          systemContextSnapshot: SystemContextSnapshot;
          system: SystemModelMessage[];
        }> => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "list the files" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        provider: { google: { apiKey: "google-key" } },
        model: { provider: "google", modelId: "gemini-test" },
      },
      {
        onFinalText: onFinalText,
        onErrorText: onErrorText,
        onApprovalRequired: onApprovalRequired,
      },
    );

    await stream.consumeStream();

    // Pending would persist a denial for an answered approvalId on a channel turn,
    // and the next model call rejects that history with AI_InvalidToolApprovalError.
    expect(onApprovalRequired).not.toHaveBeenCalled();
    expect(onErrorText).not.toHaveBeenCalled();
    expect(stream.didFail()).toBe(false);
    expect(onFinalText).toHaveBeenCalled();
    // The request part still belongs in history so the SDK can pair it later.
    expect(persistModelMessages).toHaveBeenCalledWith(
      [
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "tool-call-1",
              toolName: "bash",
              input: { shell: "ls" },
            },
            {
              type: "tool-approval-request",
              approvalId: "approval-auto-1",
              toolCallId: "tool-call-1",
            },
          ],
        },
      ],
      { dedupeKeys: expect.any(Array) },
    );
  });

  it("passes agent model config into streamText", async () => {
    installHarnessEnv();
    const { runAgentLoop } = await import("../src/harness/harness.ts");

    const stream = await runAgentLoop(
      {
        conversationKey: "direct:conversation",
        eventId: "direct-event",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({}),
        resolvedWorkspaces: () => [],
        sandboxes: () => [],
        environmentText: () => "<environment>",
        persistModelMessages: async () => {},
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "hello" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        provider: {
          google: {
            apiKey: "google-key",
          },
        },
        model: {
          provider: "google",
          modelId: "gemini-custom",
          temperature: 0.2,
          maxOutputTokens: 2048,
          reasoning: "low",
          maxRetries: 1,
          timeout: {
            totalMs: 600_000,
            stepMs: 120_000,
            firstChunkMs: 30_000,
            chunkMs: 10_000,
            toolMs: 60_000,
            tools: { bashMs: 300_000 },
          },
          providerOptions: {
            google: {
              thinkingConfig: {
                thinkingLevel: "low",
              },
            },
          },
        },
      },
    );

    await stream.consumeStream();

    expect(googleModelMock).toHaveBeenCalledWith("gemini-custom");
    expect(createGoogleMock).toHaveBeenCalledWith({
      apiKey: "google-key",
      fetch: expect.any(Function),
    });
    expect(streamTextMock.mock.calls[0]?.[0]).toMatchObject({
      model: { provider: "google", modelId: "gemini-custom" },
      temperature: 0.2,
      maxOutputTokens: 2048,
      reasoning: "low",
      maxRetries: 1,
      // The AI SDK enforces every timeout field itself, so it arrives as set.
      timeout: {
        totalMs: 600_000,
        stepMs: 120_000,
        firstChunkMs: 30_000,
        chunkMs: 10_000,
        toolMs: 60_000,
        tools: { bashMs: 300_000 },
      },
      providerOptions: {
        google: {
          thinkingConfig: {
            thinkingLevel: "low",
          },
        },
      },
    });
  });

  it("passes OpenAI and Anthropic providerOptions through directly", async () => {
    installHarnessEnv();
    const { runAgentLoop } = await import("../src/harness/harness.ts");

    const baseSession = {
      conversationKey: "direct:conversation",
      eventId: "direct-event",
      filesystemNamespace: () => "fs-test",
      policyContext: () => ({}),
      resolvedWorkspaces: () => [],
      sandboxes: () => [],
      environmentText: () => "<environment>",
      persistModelMessages: async () => {},
      loadRefreshedSystemPromptParts: async () => ({
        systemContextSnapshot: { cursor: null, messages: [] },
        system: [],
      }),
    } as never;
    const turnContext = {
      messages: [{ role: "user" as const, content: "hello" }],
      system: [],
      ephemeralSystem: [],
      systemContextSnapshot: { cursor: null, messages: [] },
    };

    const openAIStream = await runAgentLoop(baseSession, turnContext, {
      provider: {
        openai: {
          apiKey: "openai-key",
        },
      },
      model: {
        provider: "openai",
        modelId: "gpt-5-mini",
        providerOptions: {
          openai: {
            reasoningEffort: "high",
            reasoningSummary: "detailed",
          },
        },
      },
    });
    await openAIStream.consumeStream();

    expect(streamTextMock.mock.calls[0]?.[0]).toMatchObject({
      providerOptions: {
        openai: {
          reasoningEffort: "high",
          reasoningSummary: "detailed",
        },
      },
    });

    const anthropicStream = await runAgentLoop(baseSession, turnContext, {
      provider: {
        anthropic: {
          apiKey: "anthropic-key",
        },
      },
      model: {
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
        providerOptions: {
          anthropic: {
            thinking: {
              type: "enabled",
              budgetTokens: 12000,
            },
            effort: "low",
          },
        },
      },
    });
    await anthropicStream.consumeStream();

    expect(streamTextMock.mock.calls[1]?.[0]).toMatchObject({
      providerOptions: {
        anthropic: {
          thinking: {
            type: "enabled",
            budgetTokens: 12000,
          },
          effort: "low",
        },
      },
    });
  });

  it("marks the system prompt and the stored history so the next Anthropic run reads them from cache", async () => {
    const config: AgentConfig = {
      provider: { anthropic: { apiKey: "anthropic-key" } },
      model: { provider: "anthropic", modelId: "claude-opus-5-5" },
    };
    const firstRun: ModelMessage[] = [
      { role: "user", content: "check the build" },
    ];
    const secondRun: ModelMessage[] = [
      ...firstRun,
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "bash",
            input: { command: "make" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "bash",
            output: { type: "text", value: "ok" },
          },
        ],
      },
      { role: "assistant", content: "The build passes." },
      { role: "user", content: "thanks" },
    ];
    const breakpoint = { type: "ephemeral" };

    const first = await providerRequestBody(firstRun, config);
    const second = await providerRequestBody(secondRun, config);

    // Automatic caching still covers the tail within a run.
    expect(first.cache_control).toEqual(breakpoint);
    // This run's ephemeral system is never stored, so the mark goes before it.
    expect(first.system).toEqual([
      { type: "text", text: "You are a support agent." },
      { type: "text", text: "Memory index.", cache_control: breakpoint },
      { type: "text", text: "Reply in Dutch." },
    ]);
    expect(first.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "check the build", cache_control: breakpoint },
          { type: "text", text: "<environment>" },
        ],
      },
    ]);
    // The first run's marked prefix is byte-identical in the second, after pruning its tool call.
    expect(second.system).toEqual(first.system);
    expect(second.messages).toEqual([
      {
        role: "user",
        content: [{ type: "text", text: "check the build" }],
      },
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: '[called bash {"command":"make"}; call and result pruned from history]',
          },
          { type: "text", text: "The build passes." },
        ],
      },
      {
        role: "user",
        content: [
          { type: "text", text: "thanks", cache_control: breakpoint },
          { type: "text", text: "<environment>" },
        ],
      },
    ]);
  });

  it("marks the system prompt and the stored history so the next OpenAI run reads them from cache", async () => {
    const config: AgentConfig = {
      provider: { openai: { apiKey: "openai-key" } },
      model: { provider: "openai", modelId: "gpt-6-luna" },
    };
    const firstRun: ModelMessage[] = [
      { role: "user", content: "check the build" },
    ];
    const secondRun: ModelMessage[] = [
      ...firstRun,
      { role: "assistant", content: "The build passes." },
      { role: "user", content: "thanks" },
    ];
    const breakpoint = { mode: "explicit" };

    const first = await providerRequestBody(firstRun, config);
    const second = await providerRequestBody(secondRun, config);

    // OpenAI's own breakpoint ends the latest message; these mark what the next run resends.
    expect(first.input).toEqual([
      { role: "developer", content: "You are a support agent." },
      {
        role: "developer",
        content: [
          {
            type: "input_text",
            text: "Memory index.",
            prompt_cache_breakpoint: breakpoint,
          },
        ],
      },
      { role: "developer", content: "Reply in Dutch." },
      {
        role: "user",
        content: [
          {
            type: "input_text",
            text: "check the build",
            prompt_cache_breakpoint: breakpoint,
          },
          { type: "input_text", text: "<environment>" },
        ],
      },
    ]);
    expect((second.input as unknown[])[3]).toEqual({
      role: "user",
      content: [{ type: "input_text", text: "check the build" }],
    });
  });

  it("marks the tool result that ends an OpenAI tool continuation", async () => {
    const body = await providerRequestBody(
      [
        { role: "user", content: "check the build" },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "call-1",
              toolName: "bash",
              input: { command: "make" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call-1",
              toolName: "bash",
              output: { type: "text", value: "ok" },
            },
          ],
        },
      ],
      {
        provider: { openai: { apiKey: "openai-key" } },
        model: { provider: "openai", modelId: "gpt-6-luna" },
      },
    );

    expect((body.input as unknown[]).slice(-2)).toEqual([
      {
        type: "function_call_output",
        call_id: "call-1",
        output: [
          {
            type: "input_text",
            text: "ok",
            prompt_cache_breakpoint: { mode: "explicit" },
          },
        ],
      },
      {
        role: "user",
        content: [{ type: "input_text", text: "<environment>" }],
      },
    ]);
  });

  it("leaves OpenAI models before GPT-5.6 unmarked", async () => {
    const call = await firstStepCall([{ role: "user", content: "hello" }], {
      provider: { openai: { apiKey: "openai-key" } },
      model: { provider: "openai", modelId: "gpt-5-mini" },
    });

    expect(JSON.stringify(call)).not.toContain("promptCacheBreakpoint");
  });

  it("leaves messages unmarked on providers without Anthropic caching", async () => {
    const call = await firstStepCall([{ role: "user", content: "hello" }], {
      provider: { openai: { apiKey: "openai-key" } },
      model: { provider: "openai", modelId: "gpt-5-mini" },
    });

    expect(call).toMatchObject({
      instructions: [
        { role: "system", content: "You are a support agent." },
        { role: "system", content: "Memory index." },
        { role: "system", content: "Reply in Dutch." },
      ],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "hello" },
            { type: "text", text: "<environment>" },
          ],
        },
      ],
    });
    expect(JSON.stringify(call)).not.toContain("cacheControl");
  });

  it("passes structured output config into streamText and returns parsed output", async () => {
    streamTextScenario = "structured-output";
    installHarnessEnv();
    const { runAgentLoop } = await import("../src/harness/harness.ts");
    const onFinalText = mock(async (_response: unknown) => {});

    const stream = await runAgentLoop(
      {
        conversationKey: "direct:conversation",
        eventId: "direct-event",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({}),
        resolvedWorkspaces: () => [],
        sandboxes: () => [],
        environmentText: () => "<environment>",
        persistModelMessages: async () => {},
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "hello" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        provider: {
          google: {
            apiKey: "google-key",
          },
        },
        model: {
          provider: "google",
          modelId: "gemini-custom",
          output: {
            type: "object",
            name: "Answer",
            schema: {
              type: "object",
              properties: {
                answer: { type: "string" },
              },
              required: ["answer"],
              additionalProperties: false,
            },
          },
        },
      },
      {
        onFinalText: onFinalText,
        onErrorText: async (error) => {
          throw new Error(error);
        },
      },
    );

    await stream.consumeStream();

    expect(streamTextMock.mock.calls[0]?.[0]).toHaveProperty("output");
    expect(stream.hasStructuredOutput()).toBe(true);
    expect(stream.finalResponse()).toEqual({ answer: "done" });
    expect(onFinalText).toHaveBeenCalledWith({ answer: "done" });
  });

  it("uses the last non-empty step text for final channel output", async () => {
    streamTextScenario = "multi-step-text";
    installHarnessEnv();
    const { runAgentLoop } = await import("../src/harness/harness.ts");
    const onFinalText = mock(async (_response: unknown) => {});

    const stream = await runAgentLoop(
      {
        conversationKey: "direct:conversation",
        eventId: "direct-event",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({}),
        resolvedWorkspaces: () => [],
        sandboxes: () => [],
        environmentText: () => "<environment>",
        persistModelMessages: async () => {},
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "hello" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        provider: {
          google: {
            apiKey: "google-key",
          },
        },
        model: {
          provider: "google",
          modelId: "gemini-custom",
        },
      },
      {
        onFinalText: onFinalText,
        onErrorText: async (error) => {
          throw new Error(error);
        },
      },
    );

    await stream.consumeStream();

    expect(stream.finalResponse()).toBe("Final answer only.");
    expect(onFinalText).toHaveBeenCalledWith("Final answer only.");
  });

  it("emits structured CloudWatch telemetry for model invocations and steps", async () => {
    streamTextScenario = "structured-output";
    installHarnessEnv();
    const lines: string[] = [];
    process.stdout.write = ((chunk: string | Uint8Array) => {
      lines.push(
        typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"),
      );

      return true;
    }) as typeof process.stdout.write;
    const { runAgentLoop } = await import("../src/harness/harness.ts");

    const stream = await runAgentLoop(
      {
        accountId: "acct_test",
        agentId: "agent_test",
        endpointId: "env-1234",
        projectSlug: "project-one",
        stageSlug: "development",
        conversationKey: "direct:conversation",
        eventId: "direct-event",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({ accountId: "acct_test" }),
        resolvedWorkspaces: () => [],
        sandboxes: () => [],
        environmentText: () => "<environment>",
        persistModelMessages: async () => {},
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "hello" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        provider: {
          google: {
            apiKey: "google-key",
          },
        },
        model: {
          provider: "google",
          modelId: "gemini-custom",
        },
      },
    );

    await stream.consumeStream();

    const logs = lines.map((line) => JSON.parse(line));
    expect(logs.map((log) => log.eventType).filter(Boolean)).toEqual([
      "model.invocation.started",
      "model.step.finished",
      "model.invocation.finished",
    ]);
    expect(
      logs.find((log) => log.eventType === "model.invocation.started"),
    ).toMatchObject({
      message:
        "Agent loop started: google/gemini-custom with 1 message(s), 0 tool(s)",
      accountId: "acct_test",
      agentId: "agent_test",
      conversationKey: "direct:conversation",
      eventId: "direct-event",
      modelProvider: "google",
      modelId: "gemini-custom",
      messageCount: 1,
      enabledTools: [],
    });
    expect(
      logs.find((log) => log.eventType === "model.step.finished"),
    ).toMatchObject({
      message: expect.stringContaining(
        "Agent step 0 finished: stop, 0 tool call(s), 4 in / 6 out / 10 total token(s),",
      ),
      accountId: "acct_test",
      agentId: "agent_test",
      conversationKey: "direct:conversation",
      eventId: "direct-event",
      modelProvider: "google",
      modelId: "gemini-custom",
      usage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 },
      responseMetadata: {
        id: "response-1",
        modelId: "gemini-custom",
        timestamp: "2024-01-02T03:04:05.000Z",
      },
      providerMetadata: {
        google: {
          safetyRatings: [],
        },
      },
    });
    expect(
      typeof logs.find((log) => log.eventType === "model.step.finished")
        .durationMs,
    ).toBe("number");
    expect(
      logs.find((log) => log.eventType === "model.invocation.finished"),
    ).toMatchObject({
      message: expect.stringContaining(
        "Model invocation finished: stop, 0 step(s), 0 tool call(s), 4 in / 6 out / 10 total token(s),",
      ),
      usage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 },
      accountId: "acct_test",
      endpointId: "env-1234",
    });
    const startedTraceId = logs.find(
      (log) => log.eventType === "model.invocation.started",
    ).traceId;
    expect(
      logs.find((log) => log.eventType === "model.invocation.finished").traceId,
    ).toBe(startedTraceId);
    expect(
      logs.find((log) => log.eventType === "model.step.finished")
        .responseMetadata,
    ).not.toHaveProperty("headers");
  });

  it("logs aggregate tool usage metadata for monitoring", async () => {
    streamTextScenario = "tool-run";
    installHarnessEnv();
    const lines: string[] = [];
    process.stdout.write = ((chunk: string | Uint8Array) => {
      lines.push(
        typeof chunk === "string"
          ? chunk.trim()
          : Buffer.from(chunk).toString("utf8").trim(),
      );

      return true;
    }) as typeof process.stdout.write;
    const { runAgentLoop } = await import("../src/harness/harness.ts");

    const stream = await runAgentLoop(
      {
        accountId: "acct_test",
        agentId: "agent_test",
        conversationKey: "direct:conversation",
        eventId: "direct-event",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({ accountId: "acct_test" }),
        resolvedWorkspaces: () => [],
        sandboxes: () => [],
        environmentText: () => "<environment>",
        persistModelMessages: async () => {},
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "hello" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        provider: {
          google: {
            apiKey: "google-key",
          },
        },
        model: {
          provider: "google",
          modelId: "gemini-custom",
        },
      },
    );

    await stream.consumeStream();

    const logs = lines.map((line) => JSON.parse(line));
    expect(
      logs.find((log) => log.eventType === "tool.call.finished"),
    ).toMatchObject({
      message: "Tool call finished: bash in 12ms",
      accountId: "acct_test",
      agentId: "agent_test",
      eventId: "direct-event",
      toolName: "bash",
      toolCallId: "tool-call-1",
      durationMs: 12,
    });
    expect(
      logs.find((log) => log.eventType === "model.invocation.finished"),
    ).toMatchObject({
      toolsUsed: ["bash"],
      toolUsage: {
        bash: 1,
      },
      toolCalls: [
        {
          toolCallId: "tool-call-1",
          toolName: "bash",
          stepNumber: 0,
          durationMs: 12,
          success: true,
        },
      ],
    });
  });

  it("uses agent maxTurn for the model loop limit", async () => {
    installHarnessEnv();
    const { runAgentLoop } = await import("../src/harness/harness.ts");

    const stream = await runAgentLoop(
      {
        conversationKey: "direct:conversation",
        eventId: "direct-event",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({}),
        resolvedWorkspaces: () => [],
        sandboxes: () => [],
        environmentText: () => "<environment>",
        persistModelMessages: async () => [],
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "hello" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        agent: {
          maxTurn: 7,
        },
        provider: {
          google: {
            apiKey: "google-key",
          },
        },
        model: {
          provider: "google",
          modelId: "gemini-test",
        },
      },
    );

    await stream.consumeStream();

    expect(streamTextMock.mock.calls[0]?.[0].stopWhen).toHaveLength(3);
  });

  it("drops the step-count stop when maxTurn is 0", async () => {
    installHarnessEnv();
    const { runAgentLoop } = await import("../src/harness/harness.ts");

    const stream = await runAgentLoop(
      {
        conversationKey: "direct:conversation",
        eventId: "direct-event",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({}),
        resolvedWorkspaces: () => [],
        sandboxes: () => [],
        environmentText: () => "<environment>",
        persistModelMessages: async () => [],
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "hello" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        agent: {
          maxTurn: 0,
        },
        provider: {
          google: {
            apiKey: "google-key",
          },
        },
        model: {
          provider: "google",
          modelId: "gemini-test",
        },
      },
    );

    await stream.consumeStream();

    expect(streamTextMock.mock.calls[0]?.[0].stopWhen).toHaveLength(2);
  });

  it("exposes skill tools only when skills are enabled", async () => {
    installHarnessEnv();
    const { runAgentLoop } = await import("../src/harness/harness.ts");
    const loadSkillPrompt = mock(async () => ({
      prompt: '<loaded-skill path="acct_test/support-flow">',
      bytes: 120,
    }));

    const stream = await runAgentLoop(
      {
        accountId: "acct_test",
        agentId: "agent_test",
        conversationKey: "direct:conversation",
        eventId: "direct-event",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({ accountId: "acct_test" }),
        resolvedWorkspaces: () => [],
        sandboxes: () => [],
        environmentText: () => "<environment>",
        persistModelMessages: async () => [],
        loadSkillPrompt: loadSkillPrompt,
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "hello" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        skills: {
          enabled: true,
          allowed: ["acct_test/support-flow"],
        },
        provider: {
          google: {
            apiKey: "google-key",
          },
        },
        model: {
          provider: "google",
          modelId: "gemini-test",
        },
      },
    );

    await stream.consumeStream();

    const tools = streamTextMock.mock.calls[0]?.[0].tools as Record<
      string,
      {
        execute(input: unknown): Promise<unknown>;
        needsApproval?: boolean;
      }
    >;
    expect(tools.load_skill).toBeDefined();
    const loadSkillTool = tools.load_skill!;
    await expect(
      loadSkillTool.execute({
        path: "acct_test/support-flow",
        resources: [],
      }),
    ).resolves.toBe('<loaded-skill path="acct_test/support-flow">');
    expect(loadSkillPrompt).toHaveBeenCalledWith(
      ["acct_test/support-flow"],
      "acct_test/support-flow",
      [],
    );
  });

  it("does not expose load_skill when no skills are configured", async () => {
    installHarnessEnv();
    const { runAgentLoop } = await import("../src/harness/harness.ts");

    const stream = await runAgentLoop(
      {
        conversationKey: "direct:conversation",
        eventId: "direct-event",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({}),
        resolvedWorkspaces: () => [],
        sandboxes: () => [],
        environmentText: () => "<environment>",
        persistModelMessages: async () => [],
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "hello" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        skills: {
          enabled: true,
        },
        provider: {
          google: {
            apiKey: "google-key",
          },
        },
        model: {
          provider: "google",
          modelId: "gemini-test",
        },
      },
    );

    await stream.consumeStream();

    expect(streamTextMock.mock.calls[0]?.[0]).not.toHaveProperty("tools");
  });

  it("forwards turn ephemeral system messages into subagent dispatch", async () => {
    installHarnessEnv();
    const { runAgentLoop } = await import("../src/harness/harness.ts");
    const dispatchSubagents = mock(async () => ({
      tasks: [
        {
          taskId: "subagent_1",
          agentId: "virtual_subagent_1",
          name: "Virtual subagent",
          conversationKey: "subagent-subagent_1",
          runId: "run_1111111111111111111111111111aaaa",
          statusPath: "/v1/runs/run_1111111111111111111111111111aaaa",
          status: "running" as const,
        },
      ],
    }));
    const ephemeralSystem = [
      { role: "system" as const, content: "Use the request-local style." },
    ];

    const stream = await runAgentLoop(
      {
        conversationKey: "direct:conversation",
        eventId: "direct-event",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({}),
        resolvedWorkspaces: () => [],
        sandboxes: () => [],
        environmentText: () => "<environment>",
        persistModelMessages: async () => [],
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "delegate this" }],
        system: ephemeralSystem,
        ephemeralSystem: ephemeralSystem,
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        subagent: {
          enabled: true,
        },
        provider: {
          google: {
            apiKey: "google-key",
          },
        },
        model: {
          provider: "google",
          modelId: "gemini-test",
        },
      },
      undefined,
      {
        dispatchSubagents: dispatchSubagents,
      },
    );

    await stream.consumeStream();

    const tools = streamTextMock.mock.calls[0]?.[0].tools as Record<
      string,
      {
        execute(
          input: unknown,
          options: { messages: unknown[] },
        ): Promise<unknown>;
      }
    >;
    expect(tools.run_subagent).toBeDefined();
    await tools.run_subagent!.execute(
      {
        tasks: [{ prompt: "research" }],
      },
      {
        messages: [
          { role: "user", content: "parent" },
          {
            role: "assistant",
            content: [
              { type: "reasoning", text: "internal scratch work" },
              { type: "text", text: "waiting for subagents" },
            ],
          },
        ],
      },
    );
    expect(dispatchSubagents).toHaveBeenCalledWith(
      [{ prompt: "research" }],
      [
        { role: "user", content: "parent" },
        {
          role: "assistant",
          content: [{ type: "text", text: "waiting for subagents" }],
        },
      ],
      ephemeralSystem,
    );
  });

  it("creates an OpenAI provider from agent provider config", async () => {
    installHarnessEnv();
    const { runAgentLoop } = await import("../src/harness/harness.ts");

    const stream = await runAgentLoop(
      {
        conversationKey: "direct:conversation",
        eventId: "direct-event",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({}),
        resolvedWorkspaces: () => [],
        sandboxes: () => [],
        environmentText: () => "<environment>",
        persistModelMessages: async () => {},
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "hello" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        provider: {
          openai: {
            apiKey: "openai-key",
            project: "project-id",
          },
        },
        model: {
          provider: "openai",
          modelId: "gpt-5.4",
        },
      },
    );

    await stream.consumeStream();

    expect(googleModelMock).not.toHaveBeenCalled();
    expect(createOpenAIMock).toHaveBeenCalledWith({
      apiKey: "openai-key",
      project: "project-id",
      fetch: expect.any(Function),
    });
    expect(openAIModelMock).toHaveBeenCalledWith("gpt-5.4");

    // Bun drops a fetch whose socket is silent for 300s; model requests turn that timer off.
    const inits: BunFetchRequestInit[] = [];
    globalThis.fetch = (async (_input, init) => {
      inits.push(init ?? {});

      return new Response("ok");
    }) as typeof fetch;
    const [settings] = createOpenAIMock.mock.calls[0] as [
      { fetch: typeof fetch },
    ];
    await settings.fetch("https://api.openai.com/v1/responses", {
      method: "POST",
    });
    expect(inits[0]?.timeout).toBe(false);
    expect(streamTextMock.mock.calls[0]?.[0]).toMatchObject({
      model: { provider: "openai", modelId: "gpt-5.4" },
    });
  });

  it("creates a custom OpenAI-compatible provider from agent provider config", async () => {
    installHarnessEnv();
    const { runAgentLoop } = await import("../src/harness/harness.ts");

    const stream = await runAgentLoop(
      {
        conversationKey: "direct:conversation",
        eventId: "direct-event",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({}),
        resolvedWorkspaces: () => [],
        sandboxes: () => [],
        environmentText: () => "<environment>",
        persistModelMessages: async () => {},
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
      } as never,
      {
        messages: [{ role: "user", content: "hello" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        provider: {
          custom: {
            apiKey: "custom-key",
            base_url: "https://llm.example/v1",
            headers: { "X-Tenant": "tenant-1" },
          },
        },
        model: {
          provider: "custom",
          modelId: "gpt-oss-120b",
        },
      },
    );

    await stream.consumeStream();

    expect(createOpenAICompatibleMock).toHaveBeenCalledWith({
      supportsMultiPartToolContent: true,
      apiKey: "custom-key",
      baseURL: "https://llm.example/v1",
      fetch: expect.any(Function),
      headers: { "X-Tenant": "tenant-1" },
      name: "custom",
      includeUsage: true,
    });
    expect(createOpenAIMock).not.toHaveBeenCalled();
    expect(openAICompatibleModelMock).toHaveBeenCalledWith("gpt-oss-120b");
    expect(streamTextMock.mock.calls[0]?.[0]).toMatchObject({
      model: { provider: "custom.chat", modelId: "gpt-oss-120b" },
    });
  });

  it("routes Cloudflare through AI Gateway once gatewayId is set", async () => {
    const { resolveConfiguredModel } =
      await import("../src/harness/provider.ts");

    resolveConfiguredModel({
      provider: {
        cloudflare: {
          apiKey: "cf-token",
          accountId: "acct",
          gatewayId: "gw",
          headers: {
            Authorization: "Bearer upstream",
            "cf-aig-authorization": "Bearer other",
          },
        },
      },
      model: { provider: "cloudflare", modelId: "openai/gpt-5-mini" },
    });

    expect(createOpenAICompatibleMock).toHaveBeenCalledWith({
      name: "cloudflare",
      baseURL: "https://gateway.ai.cloudflare.com/v1/acct/gw/compat",
      headers: {
        Authorization: "Bearer upstream",
        "cf-aig-authorization": "Bearer cf-token",
      },
      fetch: expect.any(Function),
      includeUsage: true,
    });
    expect(openAICompatibleModelMock).toHaveBeenCalledWith("openai/gpt-5-mini");
  });

  it("throws when model provider or provider apiKey is missing", async () => {
    installHarnessEnv();
    const { runAgentLoop } = await import("../src/harness/harness.ts");
    const session = {
      conversationKey: "direct:conversation",
      eventId: "direct-event",
      filesystemNamespace: () => "fs-test",
      policyContext: () => ({}),
      resolvedWorkspaces: () => [],
      sandboxes: () => [],
      environmentText: () => "<environment>",
      persistModelMessages: async () => {},
      loadRefreshedSystemPromptParts: async () => ({
        systemContextSnapshot: { cursor: null, messages: [] },
        system: [],
      }),
    } as never;
    const turn = {
      messages: [{ role: "user", content: "hello" }],
      system: [],
      ephemeralSystem: [],
      systemContextSnapshot: { cursor: null, messages: [] },
    } as never;

    await expect(runAgentLoop(session, turn, {})).rejects.toThrow(
      "config.model.provider is required",
    );
    await expect(
      runAgentLoop(session, turn, {
        model: {
          provider: "openai",
          modelId: "gpt-5.4",
        },
      }),
    ).rejects.toThrow("config.provider.openai is required");
    await expect(
      runAgentLoop(session, turn, {
        provider: {
          openai: {},
        },
        model: {
          provider: "openai",
          modelId: "gpt-5.4",
        },
      }),
    ).rejects.toThrow("config.provider.openai.apiKey is required");
    await expect(
      runAgentLoop(session, turn, {
        provider: { bedrock: { apiKey: "  ", region: "eu-west-1" } },
        model: { provider: "bedrock", modelId: "anthropic.claude" },
      }),
    ).rejects.toThrow("config.provider.bedrock.apiKey is required");
  });

  it("creates Bedrock and Vercel providers from agent provider config", async () => {
    installHarnessEnv();
    const { runAgentLoop } = await import("../src/harness/harness.ts");

    const baseSession = {
      conversationKey: "direct:conversation",
      eventId: "direct-event",
      filesystemNamespace: () => "fs-test",
      policyContext: () => ({}),
      resolvedWorkspaces: () => [],
      sandboxes: () => [],
      environmentText: () => "<environment>",
      persistModelMessages: async () => {},
      loadRefreshedSystemPromptParts: async () => ({
        systemContextSnapshot: { cursor: null, messages: [] },
        system: [],
      }),
    } as never;
    const turn = {
      messages: [{ role: "user", content: "hello" }],
      system: [],
      ephemeralSystem: [],
      systemContextSnapshot: { cursor: null, messages: [] },
    } as never;

    const bedrockApiKey = crypto.randomUUID();
    const gatewayApiKey = crypto.randomUUID();
    const bedrockStream = await runAgentLoop(baseSession, turn, {
      provider: {
        bedrock: {
          region: "us-east-1",
          apiKey: bedrockApiKey,
        },
      },
      model: {
        provider: "bedrock",
        modelId: "amazon.nova-lite-v1:0",
      },
    });
    await bedrockStream.consumeStream();

    expect(createBedrockMock).toHaveBeenCalledWith({
      region: "us-east-1",
      apiKey: bedrockApiKey,
      fetch: expect.any(Function),
    });
    expect(bedrockModelMock).toHaveBeenCalledWith("amazon.nova-lite-v1:0");

    streamTextMock.mockClear();

    const gatewayStream = await runAgentLoop(baseSession, turn, {
      provider: {
        vercel: {
          apiKey: gatewayApiKey,
        },
      },
      model: {
        provider: "vercel",
        modelId: "openai/gpt-5.4",
        providerOptions: {
          openai: {
            reasoningEffort: "low",
          },
        },
      },
    });
    await gatewayStream.consumeStream();

    expect(createGatewayMock).toHaveBeenCalledWith({
      apiKey: gatewayApiKey,
      fetch: expect.any(Function),
    });
    expect(gatewayModelMock).toHaveBeenCalledWith("openai/gpt-5.4");
    expect(streamTextMock.mock.calls[0]?.[0]).toMatchObject({
      model: { provider: "vercel", modelId: "openai/gpt-5.4" },
      providerOptions: {
        openai: {
          reasoningEffort: "low",
        },
      },
    });
  });
});

describe("auto-compaction after a turn", () => {
  const compaction: CompactionResult = {
    messageCount: 4,
    modelCalls: 1,
    modelProvider: "google",
    modelId: "gemini-test",
    usage: {
      inputTokens: 100,
      outputTokens: 20,
      reasoningTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 5,
      totalTokens: 120,
    },
  };

  async function runCompactingTurn(options: {
    scenario: "real-two-step" | "approval-request" | "context-overflow";
    autoCompaction: { enabled?: boolean; maxContextLength?: number };
    compactConversation?: () => Promise<CompactionResult | null>;
  }): Promise<{ stream: AgentLoopStream; order: string[] }> {
    installHarnessEnv();
    streamTextScenario = options.scenario;
    const { runAgentLoop } = await import("../src/harness/harness.ts");
    const order: string[] = [];
    const stream = await runAgentLoop(
      {
        conversationKey: "direct:conversation",
        eventId: "direct-event",
        filesystemNamespace: () => "fs-test",
        policyContext: () => ({}),
        resolvedWorkspaces: () => [],
        sandboxes: (): ResolvedAgentSandbox[] =>
          options.scenario === "approval-request"
            ? [
                {
                  name: "agent-sandbox",
                  sandbox: { provider: "lambda", permissionMode: "ask" },
                },
              ]
            : [],
        environmentText: () => "<environment>",
        persistModelMessages: async (): Promise<string[]> => [],
        stepBoundary: async () => ({ renewal: "renewed", steering: null }),
        loadRefreshedSystemPromptParts: async () => ({
          systemContextSnapshot: { cursor: null, messages: [] },
          system: [],
        }),
        compactConversation: async (): Promise<CompactionResult | null> => {
          order.push("compact");

          return (
            options.compactConversation ??
            (async (): Promise<CompactionResult> => compaction)
          )();
        },
      } as never,
      {
        messages: [{ role: "user", content: "weather in Hanoi?" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      },
      {
        provider: { google: { apiKey: "google-key" } },
        model: { provider: "google", modelId: "gemini-test" },
        session: { autoCompaction: options.autoCompaction },
      },
      {
        onFinalText: async (): Promise<void> => {
          order.push("final");
        },
        onErrorText: async (): Promise<void> => {
          order.push("error");
        },
        onApprovalRequired: async (): Promise<void> => {
          order.push("approval");
        },
      },
    );
    await stream.consumeStream();

    return { stream: stream, order: order };
  }

  it("compacts once after the final reply, never between tool steps", async () => {
    // Both steps read 10 input tokens; only the end of the turn may act on it.
    const { stream, order } = await runCompactingTurn({
      scenario: "real-two-step",
      autoCompaction: { maxContextLength: 10 },
    });

    expect(stream.didFail()).toBe(false);
    expect(order).toEqual(["final", "compact"]);
  });

  it("counts the summary's tokens in the run's usage row", async (): Promise<void> => {
    const writes: TaskUsageInput[] = [];
    setStorageForTests(usageStorage(writes));
    await runCompactingTurn({
      scenario: "real-two-step",
      autoCompaction: { maxContextLength: 11 },
    });
    await runCompactingTurn({
      scenario: "real-two-step",
      autoCompaction: { maxContextLength: 10 },
    });
    const [plain, compacted] = writes;

    expect(writes).toHaveLength(2);
    expect(compacted).toMatchObject({
      inputTokens: plain!.inputTokens + 100,
      outputTokens: plain!.outputTokens + 20,
      cacheWriteTokens: plain!.cacheWriteTokens + 5,
      totalTokens: plain!.totalTokens + 120,
      stepCount: plain!.stepCount,
    });
  });

  it("does not compact below the threshold or when turned off", async () => {
    const below = await runCompactingTurn({
      scenario: "real-two-step",
      autoCompaction: { maxContextLength: 11 },
    });
    const off = await runCompactingTurn({
      scenario: "real-two-step",
      autoCompaction: { enabled: false, maxContextLength: 1 },
    });
    // The default threshold is 500000 tokens; this turn read 10.
    const byDefault = await runCompactingTurn({
      scenario: "real-two-step",
      autoCompaction: {},
    });

    expect(below.order).toEqual(["final"]);
    expect(off.order).toEqual(["final"]);
    expect(byDefault.order).toEqual(["final"]);
  });

  it("does not compact a turn that stopped on a tool approval", async () => {
    const { order } = await runCompactingTurn({
      scenario: "approval-request",
      autoCompaction: { maxContextLength: 1 },
    });

    expect(order).toEqual(["approval"]);
  });

  it("compacts after the provider refuses a turn for context length", async (): Promise<void> => {
    const refused = await runCompactingTurn({
      scenario: "context-overflow",
      autoCompaction: {},
    });
    const off = await runCompactingTurn({
      scenario: "context-overflow",
      autoCompaction: { enabled: false },
    });

    expect(refused.stream.failureText()).toBe("prompt is too long");
    expect(refused.order).toEqual(["error", "compact"]);
    expect(off.order).toEqual(["error"]);
  });

  it("keeps the turn's outcome when the compaction fails", async () => {
    const { stream, order } = await runCompactingTurn({
      scenario: "real-two-step",
      autoCompaction: { maxContextLength: 10 },
      compactConversation: () =>
        Promise.reject(new Error("summary model down")),
    });

    expect(stream.didFail()).toBe(false);
    expect(stream.failureText()).toBeNull();
    expect(order).toEqual(["final", "compact"]);
  });
});

describe("subagent policy input", () => {
  // A child's policy input must name the parent's place and person, or a role-scoped
  // deny never matches and a guest gets the withheld action done through a child.
  it("refuses a child tool call the parent's role-scoped policy denies", async () => {
    installHarnessEnv();
    setStorageForTests({
      ...usageStorage([]),
      agentPolicies: {
        getById: async () => ({
          accountId: "account_1",
          policyId: "policy_guests",
          name: "guests",
          document: {
            version: 1,
            mode: "enforce",
            rules: [
              {
                id: "deny-guest-read",
                effect: "deny",
                actions: ["workspace.read"],
                conditions: [
                  {
                    attribute: "userRoles",
                    operator: "contains",
                    value: "guest",
                  },
                ],
              },
            ],
          },
          status: "active",
          createdAt: "2026-07-02T00:00:00Z",
          updatedAt: "2026-07-02T00:00:00Z",
        }),
      },
    } as unknown as Storage);
    const policyInputs: Array<{ userRoles?: string[] }> = [];
    // Stands in for the rego on loopback: the deny fires only when the input names a guest.
    const opa = Bun.serve({
      port: 0,
      fetch: async function (request: Request): Promise<Response> {
        const body = (await request.json()) as {
          input: { userRoles?: string[] };
        };
        policyInputs.push(body.input);
        const denied = (body.input.userRoles ?? []).includes("guest");

        return Response.json({
          result: {
            allow: !denied,
            allowed: !denied,
            mode: "enforce",
            reason: denied
              ? "Denied by policy rule deny-guest-read"
              : "Allowed",
            matchedRuleIds: denied ? ["deny-guest-read"] : [],
            auditedRuleIds: [],
          },
        });
      },
    });
    const priorOpaBaseUrl = process.env.OPA_BASE_URL;
    process.env.OPA_BASE_URL = `http://127.0.0.1:${opa.port}`;
    try {
      const { Session } = await import("../src/harness/session.ts");
      const { SubagentCoordinator } =
        await import("../src/harness/subagents.ts");
      const parent = new Session({
        eventId: "event_parent",
        conversationKey: "acct:account_1:agent:agent_parent:slack:C_OPS",
        accountId: "account_1",
        agentId: "agent_parent",
        delivery: {
          kind: "channel",
          channelName: "slack",
          identity: {
            channelId: "C_OPS",
            userId: "U_GUEST",
            userRoles: ["guest"],
          },
          source: {},
        },
      });
      const coordinator = new SubagentCoordinator(
        parent,
        { subagent: { enabled: true } },
        Date.now() + 60_000,
      );
      const internals = coordinator as unknown as {
        createChildTurnContext(): Promise<unknown>;
        runTask(task: unknown): Promise<void>;
      };
      internals.createChildTurnContext = async () => ({
        messages: [{ role: "user", content: "run it" }],
        system: [],
        ephemeralSystem: [],
        systemContextSnapshot: { cursor: null, messages: [] },
      });

      // The mocked model says nothing, so the child task fails once the loop is built.
      await expect(
        internals.runTask({
          taskId: "subagent_1",
          eventId: "event_child",
          agentId: "agent_child",
          agentConfig: {
            provider: { google: { apiKey: "google-key" } },
            model: { provider: "google", modelId: "gemini-test" },
            policies: ["policy_guests"],
          },
          publicConversationKey: "subagent-subagent_1",
          conversationKey: "acct:account_1:agent:agent_child:api:subagent-1",
          prompt: "run it",
          inheritedContext: false,
          parentMessages: [],
          parentEphemeralSystem: [],
          persistent: false,
          resuming: false,
        }),
      ).rejects.toThrow("Model returned empty response");

      const toolApproval = streamTextMock.mock.calls.at(-1)?.[0]
        .toolApproval as (event: unknown) => Promise<{ type?: string }>;
      const status = await toolApproval({
        toolCall: {
          type: "tool-call",
          toolCallId: "call_1",
          toolName: "read",
          input: { path: "secrets/key.pem" },
        },
        messages: [],
      });

      expect(status.type).toBe("denied");
      expect(policyInputs.at(-1)).toMatchObject({
        delivery: "channel",
        channel: "slack",
        channelId: "C_OPS",
        userId: "U_GUEST",
        userRoles: ["guest"],
      });
    } finally {
      await opa.stop(true);
      if (priorOpaBaseUrl === undefined) delete process.env.OPA_BASE_URL;
      else process.env.OPA_BASE_URL = priorOpaBaseUrl;
    }
  });
});

function usageStorage(writes: TaskUsageInput[]): Storage {
  return {
    accounts: null as never,
    agents: null as never,
    budgets: null as never,
    agentDeployments: null as never,
    channelRecords: null as never,
    crons: null as never,
    dreams: null as never,
    sandboxConfigs: null as never,
    workspaceConfigs: null as never,
    agentPolicies: null as never,
    accountHooks: null as never,
    machineConnections: null as never,
    machineKeys: null as never,
    mcp: null as never,
    connections: null as never,
    roleSessions: null as never,
    accountApiKeys: null as never,
    taskUsage: {
      record: async function (input) {
        writes.push(input);
      },
    },
    auditLedger: {
      append: async (): Promise<void> => {},
      recordTraceReveal: async (): Promise<boolean> => false,
    },
  };
}

function installHarnessEnv(): void {
  process.env.MAX_AGENT_ITERATIONS = "3";
  process.env.FILESYSTEM_BUCKET_NAME = "filesystem-bucket";
}

async function startTwoStepTurn(
  persistModelMessages: () => Promise<string[]> = async () => [],
  loopOptions: AgentLoopOptions = {},
  stepBoundary: (
    messages: ModelMessage[],
    ...args: unknown[]
  ) => Promise<unknown> = async () => ({
    renewal: "renewed",
    steering: null,
  }),
  scenario: StreamTextScenario = "real-two-step",
  messages: ModelMessage[] = [{ role: "user", content: "weather in Hanoi?" }],
): Promise<AgentLoopStream> {
  installHarnessEnv();
  streamTextScenario = scenario;
  const { runAgentLoop } = await import("../src/harness/harness.ts");

  return runAgentLoop(
    {
      conversationKey: "direct:conversation",
      eventId: "direct-event",
      filesystemNamespace: () => "fs-test",
      policyContext: () => ({}),
      resolvedWorkspaces: () => [],
      sandboxes: () => [],
      environmentText: () => "<environment>",
      persistModelMessages: persistModelMessages,
      stepBoundary: stepBoundary,
      loadRefreshedSystemPromptParts: async () => ({
        systemContextSnapshot: { cursor: null, messages: [] },
        system: [],
      }),
    } as never,
    {
      messages: messages,
      system: [],
      ephemeralSystem: [],
      systemContextSnapshot: { cursor: null, messages: [] },
    },
    {
      provider: { google: { apiKey: "google-key" } },
      model: { provider: "google", modelId: "gemini-test" },
    },
    { onFinalText: async () => {}, onErrorText: async () => {} },
    loopOptions,
  );
}

function twoStepModel(approvedTurn = false): MockLanguageModelV4 {
  const usage = {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  };
  const step0 = actualAi.simulateReadableStream<LanguageModelV4StreamPart>({
    chunks: [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "t0" },
      { type: "text-delta", id: "t0", delta: "checking" },
      { type: "text-end", id: "t0" },
      {
        type: "tool-call",
        toolCallId: "call-1",
        toolName: "weather",
        input: JSON.stringify({ city: "Hanoi" }),
      },
      {
        type: "finish",
        finishReason: { unified: "tool-calls", raw: "tool_use" },
        usage: usage,
      },
    ],
  });
  const step1 = actualAi.simulateReadableStream<LanguageModelV4StreamPart>({
    // A reader that stops during step 0 must find the model still running.
    initialDelayInMs: twoStepAnswerDelayMs,
    chunks: [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "31C in Hanoi" },
      { type: "text-end", id: "t1" },
      {
        type: "finish",
        finishReason: { unified: "stop", raw: "stop" },
        usage: usage,
      },
    ],
  });

  return new MockLanguageModelV4({
    doStream: approvedTurn
      ? [{ stream: step1 }]
      : [{ stream: step0 }, { stream: step1 }],
  });
}

// Loopback chat completions: the first stream calls the weather tool, the second answers 200
// and then repeats `beat` every 50ms without a word of model output.
async function silentEndpoint(beat: string): Promise<{
  calls: () => number;
  cancelled: Promise<void>;
  close: () => Promise<void>;
}> {
  const { normalizeStreamDeltasMiddleware } =
    await import("../src/harness/provider.ts");
  const encoder = new TextEncoder();
  const toolStep = [
    {
      delta: {
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "call-1",
            type: "function",
            function: {
              name: "weather",
              arguments: JSON.stringify({ city: "Hanoi" }),
            },
          },
        ],
      },
    },
    { delta: {}, finish_reason: "tool_calls" },
  ]
    .map(
      (choice): string =>
        `data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\n\n`,
    )
    .join("");
  const cancelled = Promise.withResolvers<void>();
  let calls = 0;
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: (): Response => {
      calls += 1;
      let timer: ReturnType<typeof setInterval> | undefined;
      const body = new ReadableStream<Uint8Array>({
        start: (controller): void => {
          if (calls === 1) {
            controller.enqueue(encoder.encode(`${toolStep}data: [DONE]\n\n`));
            controller.close();

            return;
          }
          if (beat) {
            timer = setInterval((): void => {
              controller.enqueue(encoder.encode(beat));
            }, 50);
          }
        },
        cancel: (): void => {
          clearInterval(timer);
          cancelled.resolve();
        },
      });

      return new Response(body, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  silentEndpointModel = actualAi.wrapLanguageModel({
    model: new actualOpenAICompatible.OpenAICompatibleChatLanguageModel(
      "silent-model",
      {
        provider: "custom.chat",
        url: ({ path }): string => `${server.url.origin}/v1${path}`,
        includeUsage: true,
      },
    ),
    middleware: [normalizeStreamDeltasMiddleware],
  });

  return {
    calls: (): number => calls,
    cancelled: cancelled.promise,
    close: async (): Promise<void> => {
      silentEndpointModel = undefined;
      await server.stop(true);
    },
  };
}

describe("system prompt trace attributes", () => {
  it("records the joined instructions the provider is given, with real sizes", async () => {
    const { systemTraceAttributes } = await import("../src/harness/harness.ts");
    const system: SystemModelMessage[] = [
      { role: "system", content: "You are a helpful agent." },
      { role: "system", content: "<skills>\nload_skill first.\n</skills>" },
    ];

    expect(systemTraceAttributes(system, (value) => String(value))).toEqual({
      "model.system":
        "You are a helpful agent.\n\n<skills>\nload_skill first.\n</skills>",
      "model.system_part_count": 2,
      "model.system_chars": 60,
    });
  });

  it("reports the pre-truncation size so a capped payload is not read as small", async () => {
    const { systemTraceAttributes } = await import("../src/harness/harness.ts");
    const system: SystemModelMessage[] = [
      { role: "system", content: "x".repeat(100) },
    ];
    const attributes = systemTraceAttributes(system, (value) =>
      String(value).slice(0, 10),
    );

    expect(attributes["model.system"]).toBe("x".repeat(10));
    expect(attributes["model.system_chars"]).toBe(100);
  });
});

describe("task input trace attribute", () => {
  it("labels a run with its newest user message text, without media", async () => {
    const { latestUserText } = await import("../src/harness/harness.ts");
    const messages: ModelMessage[] = [
      { role: "user", content: "keep an eye on staging" },
      { role: "assistant", content: "Will do." },
      {
        role: "user",
        content: [
          { type: "text", text: "why did the deploy fail? " },
          { type: "image", image: new URL("https://example.com/log.png") },
          { type: "text", text: "post it in #eng\n" },
        ],
      },
      { role: "assistant", content: "Checking the logs." },
      { role: "tool", content: [] },
    ];

    expect(latestUserText(messages)).toBe(
      "why did the deploy fail? post it in #eng",
    );
    expect(latestUserText([{ role: "assistant", content: "hi" }])).toBe("");
  });
});

describe("tool.call span duration", () => {
  it("reports what the SDK timed, not how late the handler was scheduled", async () => {
    // On parallel calls that scheduling gap is model time, not tool time.
    const { toolSpanDurationMs } = await import("../src/harness/harness.ts");

    expect(toolSpanDurationMs(1_000, 6_000, 12)).toBe(12);
    expect(toolSpanDurationMs(1_000, 6_000, 0)).toBe(0);
    expect(toolSpanDurationMs(1_000, 6_000, undefined)).toBe(5_000);
    expect(toolSpanDurationMs(1_000, 6_000, Number.NaN)).toBe(5_000);
    expect(toolSpanDurationMs(6_000, 1_000, undefined)).toBe(0);
    expect(toolSpanDurationMs(1_000, 6_000, -12)).toBe(0);
  });
});

interface HookDelivery {
  body: string;
  contentType: string | undefined;
  path: string;
  signature: string | undefined;
}

async function startHookServer(
  delivered: HookDelivery[],
): Promise<{ port: number; server: Server }> {
  const server = createHttpsServer(
    { cert: TLS_CERT, key: TLS_KEY },
    (request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        delivered.push({
          body: Buffer.concat(chunks).toString("utf8"),
          contentType: request.headers["content-type"],
          path: request.url ?? "",
          signature: request.headers["x-webhook-signature"] as
            | string
            | undefined,
        });
        response.writeHead(200);
        response.end();
      });
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address !== "object") {
    throw new Error("hook server has no port");
  }

  return { port: address.port, server: server };
}

// Rendered to the wire by the real provider the config names.
async function providerRequestBody(
  history: ModelMessage[],
  config: AgentConfig,
): Promise<Record<string, unknown>> {
  const call = await firstStepCall(history, config);
  let body: Record<string, unknown> = {};
  const fetch = Object.assign(
    async (
      _input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      body = JSON.parse(requestBodyText(init?.body));

      return Response.json({ error: "stop" }, { status: 400 });
    },
    { preconnect: originalFetch.preconnect },
  );
  const modelId = config.model?.modelId ?? "";
  await realStreamText({
    model:
      config.model?.provider === "openai"
        ? realCreateOpenAI({ apiKey: "openai-key", fetch: fetch })(modelId)
        : realCreateAnthropic({ apiKey: "anthropic-key", fetch: fetch })(
            modelId,
          ),
    ...call,
    maxRetries: 0,
    onError: () => {},
  }).consumeStream();

  return body;
}

async function firstStepCall(
  history: ModelMessage[],
  config: AgentConfig,
): Promise<{
  instructions?: SystemModelMessage[];
  messages: ModelMessage[];
  providerOptions?: ProviderOptions;
}> {
  installHarnessEnv();
  streamTextMock.mockClear();
  const { runAgentLoop } = await import("../src/harness/harness.ts");
  const ephemeralSystem: SystemModelMessage[] = [
    { role: "system", content: "Reply in Dutch." },
  ];
  const system: SystemModelMessage[] = [
    { role: "system", content: "You are a support agent." },
    { role: "system", content: "Memory index." },
    ...ephemeralSystem,
  ];
  const stream = await runAgentLoop(
    {
      conversationKey: "direct:conversation",
      eventId: "direct-event",
      filesystemNamespace: () => "fs-test",
      policyContext: () => ({}),
      resolvedWorkspaces: () => [],
      sandboxes: () => [],
      environmentText: () => "<environment>",
      persistModelMessages: async () => {},
      stepBoundary: async () => ({ renewal: "renewed", steering: null }),
      loadRefreshedSystemPromptParts: async () => ({
        systemContextSnapshot: { cursor: null, messages: [] },
        system: system,
        storedSystemEnd: 1,
      }),
    } as never,
    {
      messages: pruneSessionMessages(history, config),
      system: system,
      ephemeralSystem: ephemeralSystem,
      systemContextSnapshot: { cursor: null, messages: [] },
    },
    config,
  );
  const call = streamTextMock.mock.calls[0]![0];
  const step = await call.prepareStep!({
    messages: call.messages,
    responseMessages: [],
  });
  await stream.consumeStream();

  return {
    instructions: step.instructions,
    messages: call.messages,
    providerOptions: call.providerOptions,
  };
}
