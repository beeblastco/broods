import { expect, test } from "bun:test";
import type { NatsConnection } from "nats";
import { checkNats } from "../src/shared/readiness.ts";

test("a NATS round trip that answers is ok", async () => {
  expect(await checkNats(natsWhoseFlush(async (): Promise<void> => {}))).toBe(
    "ok",
  );
});

test("a NATS connection stuck reconnecting reads as down instead of hanging", async () => {
  const hanging = natsWhoseFlush((): Promise<void> => new Promise(() => {}));

  expect(await checkNats(hanging)).toBe("down");
});

test("a NATS connect that throws before returning a promise reads as down", async () => {
  const unconfigured = (): Promise<NatsConnection> => {
    throw new Error("Gateway requires NATS_URL");
  };

  expect(await checkNats(unconfigured)).toBe("down");
});

function natsWhoseFlush(
  flush: () => Promise<void>,
): () => Promise<NatsConnection> {
  return async (): Promise<NatsConnection> =>
    ({ flush: flush }) as unknown as NatsConnection;
}
