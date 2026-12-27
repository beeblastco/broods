import { expect, test } from "bun:test";
import type { WebSocketServerMessage } from "../../../packages/broods/src/websocket-contracts";
import { readAgentAnswer } from "../app/hooks/useAgentChat";
import frames from "./fixtures/testTabFrames.json";

// Server frames of a local-stack turn that reasons, calls ask_questions, then answers "OK".
const FRAMES = frames as WebSocketServerMessage[];

test("the Test tab folds core's stream parts into answer, reasoning and tool rows", async () => {
  const encoder = new TextEncoder();
  // As the hook's socket reader does: unwrap each output envelope and re-frame it as SSE.
  const body = new ReadableStream<Uint8Array>({
    start: function (controller) {
      for (const frame of FRAMES) {
        if (frame.type !== "output") continue;
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify(frame.data)}\n\n`),
        );
      }
      controller.close();
    },
  });
  const seen: number[] = [];

  const answer = await readAgentAnswer(body, (next) =>
    seen.push(next.trace.length),
  );

  expect(answer.text).toBe("OK");
  expect(answer.trace).toMatchObject([
    {
      kind: "reasoning",
      text: "Weighing the request. The user wants a tool call; I will check the notes first.",
    },
    {
      kind: "tool",
      name: "ask_questions",
      input: { questions: [{ id: "stage" }] },
      output: { blocking: false },
    },
  ]);
  // finish-step timings: the step's model time for reasoning, the tool's own run for the tool.
  expect(answer.trace.map((step) => Math.round(step.ms ?? -1))).toEqual([
    13, 41,
  ]);
  expect(seen.length).toBeGreaterThan(0);
});
