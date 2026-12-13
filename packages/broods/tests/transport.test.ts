import { expect, test } from "bun:test";

import { BroodsAccountClient } from "../src/account.ts";
import { BroodsTimeoutError, sendWithRetry } from "../src/transport.ts";

function scripted(statuses: number[]): {
  fetch: typeof fetch;
  methods: string[];
} {
  const methods: string[] = [];
  const fetchImpl = (async (
    _url: string,
    init?: RequestInit,
  ): Promise<Response> => {
    methods.push(init?.method ?? "GET");
    const status = statuses.shift() ?? 200;

    return Response.json(
      { agents: [] },
      { status: status, headers: status === 429 ? { "Retry-After": "0" } : {} },
    );
  }) as typeof fetch;

  return { fetch: fetchImpl, methods: methods };
}

test("a 429 then a 200 answers the 200 after one retry", async (): Promise<void> => {
  const { fetch, methods } = scripted([429, 200]);
  const client = new BroodsAccountClient({
    baseUrl: "http://broods.test",
    accountSecret: "bask_test",
    fetch: fetch,
  });

  expect(await client.listAgents()).toEqual([]);
  expect(methods).toEqual(["GET", "GET"]);
});

test("a POST is not repeated after a lost answer, only after a refusal", async (): Promise<void> => {
  const lost = scripted([502, 200]);
  const refused = scripted([503, 200]);

  const afterLost = await sendWithRetry(
    lost.fetch,
    "http://broods.test/v1/agents",
    { method: "POST", body: "{}" },
    {},
  );
  const afterRefusal = await sendWithRetry(
    refused.fetch,
    "http://broods.test/v1/agents",
    { method: "POST", body: "{}" },
    {},
  );

  expect([afterLost.status, lost.methods.length]).toEqual([502, 1]);
  expect([afterRefusal.status, refused.methods.length]).toEqual([200, 2]);
});

test("retries stop at the limit and answer the last response", async (): Promise<void> => {
  const { fetch, methods } = scripted([429, 429, 429, 429]);

  const response = await sendWithRetry(
    fetch,
    "http://broods.test",
    {},
    {
      retries: 1,
    },
  );

  expect([response.status, methods.length]).toEqual([429, 2]);
});

test("a request with no answer within timeoutMs aborts with BroodsTimeoutError", async (): Promise<void> => {
  const hanging = ((_url: string, init?: RequestInit): Promise<Response> =>
    new Promise((_resolve, reject): void => {
      init?.signal?.addEventListener("abort", (): void =>
        reject(init.signal?.reason),
      );
    })) as typeof fetch;
  const client = new BroodsAccountClient({
    baseUrl: "http://broods.test",
    accountSecret: "bask_test",
    fetch: hanging,
    retries: 0,
    timeoutMs: 50,
  });

  const started = Date.now();
  const error = await client
    .listAgents()
    .catch((caught: unknown): unknown => caught);

  expect(error).toBeInstanceOf(BroodsTimeoutError);
  expect(Date.now() - started).toBeLessThan(2_000);
});
