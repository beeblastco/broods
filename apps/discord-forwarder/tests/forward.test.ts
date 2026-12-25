import { afterEach, describe, expect, it, jest, spyOn } from "bun:test";
import { discordForwarderToken } from "../../core/src/shared/discord-wire.ts";
import type { MessageCreate } from "../src/discord.ts";
import { forwardMessageCreate, type ForwardTarget } from "../src/forward.ts";
import { tokenHint } from "../src/log.ts";

const MESSAGE: MessageCreate = {
  id: "message-1",
  channel_id: "channel-1",
  content: "ship it",
  guild_id: "guild-1",
  // No `bot` flag, which is what Discord sends for a human author.
  author: { id: "user-1", username: "ada" },
};

const TARGETS: ForwardTarget[] = [
  {
    agentId: "agent-1",
    agentName: "support",
    webhookUrl: "https://gateway.example.com/v1/webhooks/account-1/discord",
  },
  {
    agentId: "agent-2",
    agentName: "triage",
    webhookUrl:
      "https://gateway.example.com/v1/webhooks/account-1/dev/e1/discord",
  },
];

const realFetch = globalThis.fetch;

interface Capture {
  body: unknown;
  headers: Record<string, string>;
  url: string;
}

function captureFetch(status = 200): Capture[] {
  const calls: Capture[] = [];
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    calls.push({
      body: JSON.parse(typeof init?.body === "string" ? init.body : ""),
      headers: (init?.headers ?? {}) as Record<string, string>,
      url: input instanceof Request ? input.url : input.toString(),
    });

    return new Response("", { status: status });
  }) as typeof fetch;

  return calls;
}

afterEach((): void => {
  jest.useRealTimers();
  globalThis.fetch = realFetch;
});

describe("forwarding a gateway message", () => {
  it("posts the payload verbatim under the shape core accepts", async () => {
    const calls = captureFetch();
    await forwardMessageCreate(MESSAGE, null, "token-a", [TARGETS[0]!]);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(TARGETS[0]!.webhookUrl);
    expect(calls[0]!.body).toEqual({
      type: "GATEWAY_MESSAGE_CREATE",
      data: MESSAGE,
    });
  });

  it("authenticates with the derived credential, never the bot token", async () => {
    const calls = captureFetch();
    await forwardMessageCreate(MESSAGE, null, "token-a", [TARGETS[0]!]);

    expect(calls[0]!.headers["x-discord-gateway-token"]).toBe(
      discordForwarderToken("token-a"),
    );
    expect(Object.values(calls[0]!.headers)).not.toContain("token-a");
  });

  it("settles a 401 without retrying it on the raw bot token", async () => {
    const calls = captureFetch(401);
    await forwardMessageCreate(MESSAGE, null, "token-a", [TARGETS[0]!]);

    expect(
      calls.map((call) => call.headers["x-discord-gateway-token"]),
    ).toEqual([discordForwarderToken("token-a")]);
  });

  it("adds the thread object Discord leaves out", async () => {
    const calls = captureFetch();
    await forwardMessageCreate(
      { ...MESSAGE, channel_id: "thread-1" },
      { id: "thread-1", parent_id: "channel-1" },
      "token-a",
      [TARGETS[0]!],
    );

    expect(calls[0]!.body).toMatchObject({
      data: {
        channel_id: "thread-1",
        thread: { id: "thread-1", parent_id: "channel-1" },
      },
    });
  });

  it("fans one event out to every webhook the token serves", async () => {
    const calls = captureFetch();
    await forwardMessageCreate(MESSAGE, null, "token-a", TARGETS);

    expect(calls.map((call) => call.url)).toEqual(
      TARGETS.map((target) => target.webhookUrl),
    );
  });

  it("posts once when two agents share a webhook URL", async (): Promise<void> => {
    const calls = captureFetch();
    await forwardMessageCreate(MESSAGE, null, "token-a", [
      ...TARGETS,
      { ...TARGETS[0]!, agentId: "agent-3" },
    ]);

    expect(calls.map((call): string => call.url)).toEqual(
      TARGETS.map((target): string => target.webhookUrl),
    );
  });

  it("logs a refusal under the bot token's own hint", async (): Promise<void> => {
    captureFetch(401);
    const log = spyOn(console, "log").mockImplementation((): void => {});
    await forwardMessageCreate(MESSAGE, null, "token-a", [TARGETS[0]!]);
    const line = String(log.mock.calls[0]?.[0]);
    log.mockRestore();

    expect(JSON.parse(line)).toMatchObject({ tokenHint: tokenHint("token-a") });
  });

  it("retries a 5xx and a network error until core answers", async (): Promise<void> => {
    const seen = scriptFetch([503, "reset", 200]);
    await withoutWaiting(
      forwardMessageCreate(MESSAGE, null, "token-a", [TARGETS[0]!]),
    );

    expect(seen.calls).toBe(3);
  });

  it("stops after three attempts", async (): Promise<void> => {
    const seen = scriptFetch([500, 500, 500, 500]);
    await withoutWaiting(
      forwardMessageCreate(MESSAGE, null, "token-a", [TARGETS[0]!]),
    );

    expect(seen.calls).toBe(3);
  });

  it("retries a 408 and a 429 like a 5xx", async (): Promise<void> => {
    const seen = scriptFetch([408, 429, 200]);
    await withoutWaiting(
      forwardMessageCreate(MESSAGE, null, "token-a", [TARGETS[0]!]),
    );

    expect(seen.calls).toBe(3);
  });

  it("waits as long as Retry-After asks instead of the backoff", async (): Promise<void> => {
    const delays: number[] = [];
    const sleep = spyOn(Bun, "sleep").mockImplementation(
      async (ms: number | Date): Promise<void> => {
        delays.push(Number(ms));
      },
    );
    const seen = scriptFetch([
      new Response("", { headers: { "retry-after": "2" }, status: 429 }),
      200,
    ]);
    try {
      await forwardMessageCreate(MESSAGE, null, "token-a", [TARGETS[0]!]);
    } finally {
      sleep.mockRestore();
    }

    expect(seen.calls).toBe(2);
    expect(delays).toEqual([2_000]);
  });

  it("does not retry a 4xx", async (): Promise<void> => {
    const seen = scriptFetch([403]);
    await forwardMessageCreate(MESSAGE, null, "token-a", [TARGETS[0]!]);

    expect(seen.calls).toBe(1);
  });
});

function scriptFetch(statuses: readonly (number | "reset" | Response)[]): {
  calls: number;
} {
  const seen = { calls: 0 };
  globalThis.fetch = (async (): Promise<Response> => {
    const status = statuses[seen.calls] ?? 200;
    seen.calls += 1;
    if (status === "reset") throw new Error("connection reset");
    if (status instanceof Response) return status;

    return new Response("", { status: status });
  }) as unknown as typeof fetch;

  return seen;
}

async function withoutWaiting(work: Promise<void>): Promise<void> {
  jest.useFakeTimers();
  let done = false;
  void work.finally((): void => {
    done = true;
  });
  for (;;) {
    if (done) break;
    jest.advanceTimersByTime(5_000);
    await Promise.resolve();
  }

  await work;
}
