import type { FinishReason, TextStreamPart, ToolSet } from "ai";

type StreamPart = TextStreamPart<ToolSet>;

export function finishStep(finishReason: FinishReason): StreamPart {
  return {
    type: "finish-step",
    finishReason: finishReason,
    rawFinishReason: finishReason,
    providerMetadata: undefined,
    response: { id: "response-1", timestamp: new Date(0), modelId: "test" },
    usage: {
      inputTokens: undefined,
      inputTokenDetails: {
        noCacheTokens: undefined,
        cacheReadTokens: undefined,
        cacheWriteTokens: undefined,
      },
      outputTokens: undefined,
      outputTokenDetails: {
        textTokens: undefined,
        reasoningTokens: undefined,
      },
      totalTokens: undefined,
    },
    performance: {
      effectiveOutputTokensPerSecond: 0,
      outputTokensPerSecond: undefined,
      inputTokensPerSecond: undefined,
      effectiveTotalTokensPerSecond: 0,
      stepTimeMs: 0,
      responseTimeMs: 0,
      toolExecutionMs: {},
      timeToFirstOutputMs: undefined,
    },
  };
}

export async function* streamParts(
  parts: StreamPart[],
): AsyncGenerator<StreamPart> {
  yield* parts;
}

export function textDelta(text: string): StreamPart {
  return { type: "text-delta", id: "text-1", text: text };
}
