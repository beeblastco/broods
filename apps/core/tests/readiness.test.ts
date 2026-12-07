import { expect, spyOn, test } from "bun:test";
import { checkNats, checkUrl } from "../src/shared/readiness.ts";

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

test("a NATS connection stuck reconnecting reads as down instead of hanging", async () => {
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

test("a URL whose body cannot be cancelled reads as down instead of throwing", async () => {
  const body = new ReadableStream({
    cancel: (): void => {
      throw new Error("cancel failed");
    },
  });
  const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(body),
  );

  expect(await checkUrl("https://convex.example/version")).toBe("down");
  fetchSpy.mockRestore();
});
