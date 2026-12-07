import { expect, test } from "bun:test";
import { checkNats } from "../src/shared/readiness.ts";

test("a NATS round trip that answers is ok", async () => {
  const answering = Promise.resolve({ flush: async (): Promise<void> => {} });

  expect(await checkNats(answering)).toBe("ok");
});

test("a NATS connection stuck reconnecting reads as down instead of hanging", async () => {
  const hanging = Promise.resolve({
    flush: (): Promise<void> => new Promise(() => {}),
  });

  expect(await checkNats(hanging)).toBe("down");
});

test("a NATS connection that never opens reads as down", async () => {
  expect(await checkNats(Promise.reject(new Error("CONNECTION_REFUSED")))).toBe(
    "down",
  );
});
