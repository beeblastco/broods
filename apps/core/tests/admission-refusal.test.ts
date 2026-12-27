import { describe, expect, it } from "bun:test";
import {
  APICallError,
  RetryError,
  simulateReadableStream,
  type TextStreamPart,
  type ToolSet,
} from "ai";
import type { IngressAdmission } from "../src/harness/ingress.ts";
import type { DirectInboundEvent } from "../src/harness/integrations.ts";
import {
  directAdmissionResponse,
  pipeAgentStream,
} from "../src/harness/responses.ts";

const REFUSALS: IngressAdmission[] = [
  { outcome: "rejected" },
  { outcome: "capacity" },
  { outcome: "conflict" },
];

describe("admission refusals", () => {
  it("carry the same code and type in the SSE error frame as in the JSON envelope", async (): Promise<void> => {
    const event = {} as DirectInboundEvent;
    for (const admission of REFUSALS) {
      const json = directAdmissionResponse(event, admission, true);
      const sse = directAdmissionResponse(event, admission, false);
      const { error } = (await json.json()) as {
        error: { message: string; type: string; code: string };
      };
      const frame: unknown = JSON.parse(
        (await sse.text()).replace(/^data: /, ""),
      );

      expect(sse.status).toBe(json.status);
      expect(sse.headers.get("content-type")).toBe("text/event-stream");
      expect(sse.headers.get("retry-after")).toBe(
        json.headers.get("retry-after"),
      );
      expect(frame).toEqual({
        type: "error",
        error: error.message,
        code: error.code,
        errorType: error.type,
      });
    }
  });
});

describe("a user past their monthly run limit", () => {
  it("gets the limit and its reset as a JSON envelope, streamed run or not", async (): Promise<void> => {
    const event = {
      userRunLimit: { userId: "alice", limit: 1_000 },
    } as DirectInboundEvent;
    for (const jsonOnly of [true, false]) {
      const response = directAdmissionResponse(
        event,
        { outcome: "user_limit" },
        jsonOnly,
      );

      expect(response.status).toBe(429);
      expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(await response.json()).toMatchObject({
        error: {
          code: "user_run_limit",
          message:
            "You have reached your limit of 1,000 messages this month. It resets on the first of next month (UTC).",
        },
      });
    }
  });
});

describe("a streamed model failure", () => {
  it("reaches the client as its message, without the request body or response headers", async (): Promise<void> => {
    const callError = new APICallError({
      message: "Overloaded",
      url: "https://api.anthropic.com/v1/messages",
      requestBodyValues: { messages: [{ role: "user", content: "secret" }] },
      responseHeaders: { "x-request-id": "req_1" },
      statusCode: 529,
      isRetryable: true,
    });
    const parts: TextStreamPart<ToolSet>[] = [
      {
        type: "error",
        error: new RetryError({
          message: "Failed after 2 attempts. Last error: Overloaded",
          reason: "maxRetriesExceeded",
          errors: [callError, callError],
        }),
      },
    ];
    const sent: Record<string, unknown>[] = [];
    await pipeAgentStream(
      {
        stream: simulateReadableStream({ chunks: parts }),
        ensureFinalized: async (): Promise<void> => {},
        failureText: (): string => "Failed after 2 attempts.",
        finalResponse: (): undefined => undefined,
        hasStructuredOutput: (): boolean => false,
      },
      async (chunk): Promise<void> => {
        sent.push(chunk);
      },
    );

    expect(sent).toEqual([
      {
        type: "error",
        error: "Failed after 2 attempts. Last error: Overloaded",
      },
    ]);
  });
});
