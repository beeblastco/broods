import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { NoObjectGeneratedError, simulateReadableStream, streamText } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { modelOutputFromModelConfig } from "../src/harness/provider.ts";
import type { AgentModelOutputConfig } from "../src/shared/domain/agent-config.ts";

const ANSWER = JSON.stringify({
  items: Array.from({ length: 60 }, (_, index) => ({
    id: index,
    note: `build ${index} "went out"`,
  })),
});
const OUTPUTS: AgentModelOutputConfig[] = [
  { type: "object", schema: { type: "object" } },
  { type: "json" },
];

const parse = spyOn(JSON, "parse");

beforeEach((): void => {
  parse.mockClear();
});

afterAll((): void => {
  parse.mockRestore();
});

describe.each(OUTPUTS)("streaming $type output", (output) => {
  // Counts what the SDK parses, so an SDK bump that parses every partial again fails here.
  test("does not parse the answer again on every delta", async (): Promise<void> => {
    const { deltas, result } = streamAnswer(output, ANSWER);

    expect((await deltas).join("")).toBe(ANSWER);
    const complete = await result.output;
    const parsedChars = parse.mock.calls.reduce(
      (total, [text]): number => total + text.length,
      0,
    );
    expect(parsedChars).toBe(ANSWER.length);
    expect(complete).toEqual(JSON.parse(ANSWER));
  });

  test("sends at most one frame per 16 characters, the first at once", async (): Promise<void> => {
    const frames = await streamAnswer(output, ANSWER).deltas;

    expect(frames[0]).toBe(ANSWER.slice(0, 4));
    expect(frames.length).toBeLessThanOrEqual(ANSWER.length / 16 + 2);
  });

  test("still rejects an answer that is not valid JSON", async (): Promise<void> => {
    const truncated = ANSWER.slice(0, -1);
    const { deltas, result } = streamAnswer(output, truncated);

    expect((await deltas).join("")).toBe(truncated);
    const error = await Promise.resolve(result.output).catch(
      (reason: unknown): unknown => reason,
    );
    expect(NoObjectGeneratedError.isInstance(error)).toBe(true);
  });
});

function streamAnswer(
  output: AgentModelOutputConfig,
  answer: string,
): {
  deltas: Promise<string[]>;
  result: ReturnType<typeof streamText>;
} {
  const pieces = answer.match(/.{1,4}/g) ?? [];
  const result = streamText({
    model: new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunkDelayInMs: null,
          chunks: [
            { type: "text-start" as const, id: "t1" },
            ...pieces.map((delta) => ({
              type: "text-delta" as const,
              id: "t1",
              delta: delta,
            })),
            { type: "text-end" as const, id: "t1" },
            {
              type: "finish" as const,
              finishReason: { unified: "stop" as const, raw: "stop" },
              usage: {
                inputTokens: {
                  total: 1,
                  noCache: 1,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: { total: 1, text: 1, reasoning: 0 },
              },
            },
          ],
        }),
      }),
    }),
    prompt: "Report the builds.",
    output: modelOutputFromModelConfig({ model: { output: output } }),
  });

  return { deltas: Array.fromAsync(result.textStream), result: result };
}
