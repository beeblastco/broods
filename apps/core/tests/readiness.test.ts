import { expect, test } from "bun:test";
import { checkAnswer, checkNats } from "../src/shared/readiness.ts";

test("a JetStream round trip that answers is ok", async () => {
  const answering = Promise.resolve({
    jetstreamManager: async (): Promise<unknown> => ({}),
  });

  expect(await checkNats(answering)).toBe("ok");
});

test("NATS that answers without JetStream reads as down", async () => {
  const noJetStream = Promise.resolve({
    jetstreamManager: async (): Promise<unknown> => {
      throw new Error("JETSTREAM_NOT_ENABLED");
    },
  });

  expect(await checkNats(noJetStream)).toBe("down");
});

test("a JetStream request that stalls reads as down instead of hanging", async () => {
  const hanging = Promise.resolve({
    jetstreamManager: (): Promise<unknown> => new Promise(() => {}),
  });

  expect(await checkNats(hanging)).toBe("down");
});

test("a NATS connection that never opens reads as down", async () => {
  expect(await checkNats(Promise.reject(new Error("CONNECTION_REFUSED")))).toBe(
    "down",
  );
});

test("a check that throws before it starts reads as down", async () => {
  const missingEnv = (): Promise<unknown> => {
    throw new Error("CONVEX_URL is not set");
  };

  expect(await checkAnswer(missingEnv)).toBe("down");
});
