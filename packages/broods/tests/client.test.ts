import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CORE_BASE_URL,
  BroodsClient,
  IngressAcceptedError,
} from "../src/client.ts";
import { requestUrl } from "./fixtures/request-url.ts";

afterEach((): void => {
  delete process.env.BROODS_DASHBOARD_URL;
  delete process.env.BROODS_TOKEN;
  delete process.env.BROODS_PROJECT;
  delete process.env.BROODS_STAGE;
  delete process.env.BROODS_BASE_URL;
  delete process.env.BROODS_HOST;
  delete process.env.BROODS_API_KEY;
});

test("client streams directly from core with apiKey auth", async (): Promise<void> => {
  const urls: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const client = new BroodsClient({
    apiKey: "test-key",
    fetch: async (input, init): Promise<Response> => {
      urls.push(requestUrl(input));
      bodies.push(
        JSON.parse(typeof init?.body === "string" ? init.body : "") as Record<
          string,
          unknown
        >,
      );
      expect(init?.headers).toMatchObject({
        Accept: "text/event-stream",
        Authorization: "Bearer test-key",
      });

      return new Response(
        [
          'data: {"type":"text-start","id":"0"}',
          'data: {"type":"text-delta","id":"0","text":"hi"}',
          'data: {"type":"text-end","id":"0"}',
          'data: {"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":0,"outputTokens":0,"totalTokens":0}}',
          "",
        ].join("\n\n"),
      );
    },
  });

  const result = await client.run({
    agentId: "agent_1",
    input: "hello",
  });

  expect(urls).toEqual([`${DEFAULT_CORE_BASE_URL}/v1/runs`]);
  expect(bodies[0]?.mode).toBeUndefined();
  expect(result.text).toBe("hi");
});

test("run reads every pass of a run, past a mid-stream finish, until the stream closes", async (): Promise<void> => {
  // A handed-on or resumed run streams a second pass after the first `finish`.
  const pass = (id: string, text: string): string[] => [
    `data: {"type":"text-start","id":"${id}"}`,
    `data: {"type":"text-delta","id":"${id}","text":"${text}"}`,
    `data: {"type":"text-end","id":"${id}"}`,
    'data: {"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":0,"outputTokens":0,"totalTokens":0}}',
  ];
  const client = new BroodsClient({
    apiKey: "test-key",
    fetch: async (): Promise<Response> =>
      new Response(
        [
          ...pass("0", "first "),
          ": keepalive",
          ...pass("1", "second"),
          "",
        ].join("\n\n"),
      ),
  });

  const result = await client.run({ agentId: "agent_1", input: "hello" });

  expect(result.text).toBe("first second");
  expect(
    result.events.filter((event): boolean => event.type === "finish"),
  ).toHaveLength(2);
});

test("stream reports a busy accepted ingress without treating JSON as SSE", async (): Promise<void> => {
  const client = new BroodsClient({
    apiKey: "test-key",
    fetch: async (): Promise<Response> =>
      Response.json(
        {
          eventId: "steer-2",
          conversationKey: "conversation-1",
          status: "queued",
          requestedMode: "steer",
          runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          statusUrl:
            "https://gateway.broods.app/v1/runs/run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
        { status: 202 },
      ),
  });

  await expect(
    client.run({
      agentId: "agent_1",
      eventId: "steer-2",
      conversationKey: "conversation-1",
      mode: "steer",
      idempotencyKey: "operation-2",
      input: "change direction",
    }),
  ).rejects.toBeInstanceOf(IngressAcceptedError);
});

test("client accepts host as a shorthand for https baseUrl", async (): Promise<void> => {
  const urls: string[] = [];
  const client = new BroodsClient({
    host: "core.example",
    apiKey: "test-key",
    fetch: async (input): Promise<Response> => {
      urls.push(requestUrl(input));

      return new Response(
        'data: {"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":0,"outputTokens":0,"totalTokens":0}}\n\n',
      );
    },
  });

  await client.run({
    agentId: "agent_1",
    input: "hello",
  });

  expect(urls).toEqual(["https://core.example/v1/runs"]);
});

test("stageWebhookUrl marks the stage so a sibling cannot receive its traffic", (): void => {
  const client = new BroodsClient({ host: "hooks.example.com" });

  expect(client.accountWebhookUrl("account_1", "zalo")).toBe(
    "https://hooks.example.com/v1/webhooks/account_1/zalo",
  );
  expect(client.stageWebhookUrl("account_1", "stage-abcd1234", "zalo")).toBe(
    "https://hooks.example.com/v1/webhooks/account_1/dev/stage-abcd1234/zalo",
  );
});

test("client reads apiKey from the shared SDK environment variable", async (): Promise<void> => {
  process.env.BROODS_API_KEY = "env-key";
  const headers: HeadersInit[] = [];
  const client = new BroodsClient({
    fetch: async (_input, init): Promise<Response> => {
      headers.push(init?.headers ?? {});

      return new Response(
        'data: {"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":0,"outputTokens":0,"totalTokens":0}}\n\n',
      );
    },
  });

  await client.run({
    agentId: "agent_1",
    input: "hello",
  });

  expect(headers[0]).toMatchObject({
    Authorization: "Bearer env-key",
  });
});

test("client reads apiKey from package-local .env.local", async (): Promise<void> => {
  const originalCwd = process.cwd();
  const tempDir = mkdtempSync(join(tmpdir(), "broods-client-"));
  delete process.env.BROODS_API_KEY;
  writeFileSync(join(tempDir, ".env.local"), "BROODS_API_KEY=local-env-key\n");
  process.chdir(tempDir);

  try {
    const headers: HeadersInit[] = [];
    const client = new BroodsClient({
      fetch: async (_input, init): Promise<Response> => {
        headers.push(init?.headers ?? {});

        return new Response(
          'data: {"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":0,"outputTokens":0,"totalTokens":0}}\n\n',
        );
      },
    });

    await client.run({
      agentId: "agent_1",
      input: "hello",
    });

    expect(headers[0]).toMatchObject({
      Authorization: "Bearer local-env-key",
    });
  } finally {
    process.chdir(originalCwd);
    rmSync(tempDir, { recursive: true, force: true });
    delete process.env.BROODS_API_KEY;
  }
});

test("client starts async runs and exposes the run id for polling", async (): Promise<void> => {
  const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
  const client = new BroodsClient({
    baseUrl: "https://core.example",
    apiKey: "runtime-key",
    fetch: async (input, init): Promise<Response> => {
      calls.push({
        url: requestUrl(input),
        method: init?.method,
        body:
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });

      // Start and poll share the /v1/runs prefix, so dispatch on method.
      if (init?.method === "POST") {
        expect(init?.headers).toMatchObject({
          Authorization: "Bearer runtime-key",
        });

        return Response.json(
          {
            runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            eventId: "request-1",
            statusUrl:
              "https://core.example/v1/runs/run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          },
          { status: 202 },
        );
      }

      return Response.json({ status: "completed", response: "done" });
    },
  });

  const run = await client.runAsync({
    agentId: "agent_1",
    eventId: "request-1",
    conversationKey: "conversation-1",
    input: "hello",
  });
  const status = await run.poll();

  expect(run.runId).toBe("run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  expect(run.eventId).toBe("request-1");
  expect(run.agentId).toBe("agent_1");
  expect(status).toEqual({ status: "completed", response: "done" });
  expect(calls.map((call): string => call.url)).toEqual([
    "https://core.example/v1/runs",
    "https://core.example/v1/runs/run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  ]);
  expect(calls[0]?.body).toMatchObject({
    agentId: "agent_1",
    eventId: "request-1",
    conversationKey: "conversation-1",
  });
});

test("client starts async runs through generated scoped agent references", async (): Promise<void> => {
  const calls: Array<{ url: string; body?: unknown }> = [];
  const client = new BroodsClient({
    baseUrl: "https://gateway.example",
    apiKey: "runtime-key",
    fetch: async (input, init): Promise<Response> => {
      calls.push({
        url: requestUrl(input),
        body:
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });

      return Response.json(
        {
          runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          statusUrl:
            "https://gateway.example/v1/runs/run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
        { status: 202 },
      );
    },
  });

  await client.runAsync(
    {
      kind: "agent",
      name: "search",
      id: "agent_1",
      project: "demo",
      stage: "development",
      endpointId: "env_123",
      projectSlug: "demo",
      stageSlug: "development",
    },
    {
      eventId: "request-1",
      input: "hello",
    },
  );

  expect(calls[0]?.url).toBe(
    "https://gateway.example/v1/projects/demo/stages/development/agents/env_123",
  );
  expect(calls[0]?.body).toMatchObject({
    agentId: "agent_1",
    eventId: "request-1",
    background: true,
  });
});

test("runAsync rejects an accepted answer without a runId", async (): Promise<void> => {
  const client = new BroodsClient({
    baseUrl: "https://core.example",
    apiKey: "runtime-key",
    fetch: async (): Promise<Response> =>
      Response.json(
        {
          statusUrl:
            "https://core.example/v1/runs/run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
        { status: 202 },
      ),
  });

  await expect(
    client.runAsync({ agentId: "agent_1", input: "hello" }),
  ).rejects.toThrow("Async response missing runId");
});

test("client passes typed run overrides through async run bodies", async (): Promise<void> => {
  const bodies: unknown[] = [];
  const client = new BroodsClient({
    baseUrl: "https://core.example",
    apiKey: "runtime-key",
    fetch: async (_input, init): Promise<Response> => {
      bodies.push(
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      );

      return Response.json(
        {
          runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          statusUrl:
            "https://core.example/v1/runs/run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
        { status: 202 },
      );
    },
  });

  await client.runAsync({
    agentId: "agent_1",
    eventId: "request-1",
    events: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    system: {
      role: "system",
      content: "Use the deployment-local policy.",
      providerOptions: { openai: { cacheControl: { type: "ephemeral" } } },
    },
    model: {
      maxOutputTokens: 256,
      temperature: 0,
      providerOptions: {
        openai: { reasoningEffort: "medium", reasoningSummary: "auto" },
      },
    },
  });

  expect(bodies[0]).toMatchObject({
    agentId: "agent_1",
    eventId: "request-1",
    system: {
      role: "system",
      content: "Use the deployment-local policy.",
      providerOptions: { openai: { cacheControl: { type: "ephemeral" } } },
    },
    model: {
      maxOutputTokens: 256,
      temperature: 0,
      providerOptions: {
        openai: { reasoningEffort: "medium", reasoningSummary: "auto" },
      },
    },
  });
});

test("client defaults async conversation key to the generated event id", async (): Promise<void> => {
  const bodies: unknown[] = [];
  const client = new BroodsClient({
    baseUrl: "https://core.example",
    apiKey: "runtime-key",
    fetch: async (_input, init): Promise<Response> => {
      bodies.push(
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      );

      return Response.json(
        {
          runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          statusUrl:
            "https://core.example/v1/runs/run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
        { status: 202 },
      );
    },
  });

  await Promise.all([
    client.runAsync({ agentId: "agent_1", input: "hello" }),
    client.runAsync({ agentId: "agent_1", input: "hello" }),
  ]);

  const [first, second] = bodies as {
    conversationKey: string;
    eventId: string;
  }[];
  expect(first!.eventId).toStartWith("async-");
  expect(first!.conversationKey).toBe(first!.eventId);
  expect(second!.eventId).not.toBe(first!.eventId);
});

test("client rejects misrouted async SSE responses without dumping stream internals", async (): Promise<void> => {
  const client = new BroodsClient({
    baseUrl: "https://core.example",
    apiKey: "runtime-key",
    fetch: async (): Promise<Response> =>
      new Response(
        [
          'data: {"type":"start-step","request":{"body":{"contents":[{"role":"user","parts":[{"text":"secret conversation"}]}]}}}',
          "",
          'data: {"type":"reasoning-delta","text":"private model work"}',
          "",
        ].join("\n"),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      ),
  });

  await expect(
    client.runAsync({
      agentId: "agent_1",
      input: "hello",
    }),
  ).rejects.toThrow("server returned an SSE stream");
  await expect(
    client.runAsync({
      agentId: "agent_1",
      input: "hello",
    }),
  ).rejects.not.toThrow("secret conversation");
});

test("client polls async status by run id", async (): Promise<void> => {
  const urls: string[] = [];
  const client = new BroodsClient({
    baseUrl: "https://core.example",
    apiKey: "runtime-key",
    fetch: async (input): Promise<Response> => {
      urls.push(requestUrl(input));

      return Response.json({ status: "completed", response: { ok: true } });
    },
  });

  const status = await client.getAsyncStatus(
    "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  );

  expect(status).toEqual({ status: "completed", response: { ok: true } });
  expect(urls).toEqual([
    "https://core.example/v1/runs/run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  ]);
});

test("status polling keeps the API key on the client's own origin", async (): Promise<void> => {
  const runId = "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const urls: string[] = [];
  const client = new BroodsClient({
    baseUrl: "http://core.internal:8080",
    apiKey: "runtime-key",
    fetch: async (input, init): Promise<Response> => {
      urls.push(requestUrl(input));

      return init?.method === "POST"
        ? Response.json(
            {
              runId: runId,
              statusUrl: `https://public.example/v1/runs/${runId}`,
            },
            { status: 202 },
          )
        : Response.json({ status: "completed" });
    },
  });
  const ownUrl = `http://core.internal:8080/v1/runs/${runId}`;

  const run = await client.runAsync({ agentId: "agent_1", input: "hello" });
  await run.poll();
  await client.getAsyncStatus(ownUrl);

  await expect(client.getAsyncStatus(run.statusUrl)).rejects.toThrow(
    "Status URL is on https://public.example, not on this client's http://core.internal:8080. Pass the run id instead.",
  );
  await expect(
    client.getAsyncStatus(`http://core.internal:8080@evil.example/${runId}`),
  ).rejects.toThrow("Status URL is on http://evil.example");
  expect(urls).toEqual(["http://core.internal:8080/v1/runs", ownUrl, ownUrl]);
});

test("stream cancels the response body when the consumer stops early", async (): Promise<void> => {
  let canceled = 0;
  const body = new ReadableStream<Uint8Array>({
    start: (controller): void => {
      controller.enqueue(
        new TextEncoder().encode(
          'data: {"type":"text-delta","id":"0","text":"first"}\n\n',
        ),
      );
    },
    cancel: (): void => {
      canceled += 1;
    },
  });
  const client = new BroodsClient({
    apiKey: "test-key",
    fetch: async (): Promise<Response> =>
      new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
  });
  const stream = client.stream({ agentId: "agent_1", input: "hello" });
  expect((await stream.next()).value).toMatchObject({ text: "first" });
  await stream.return(undefined);
  expect(canceled).toBe(1);
  expect(body.locked).toBe(false);
});

test("run returns the structured-output frame as output", async (): Promise<void> => {
  const client = new BroodsClient({
    apiKey: "test-key",
    fetch: async (): Promise<Response> =>
      new Response(
        [
          'data: {"type":"text-delta","id":"0","text":"done"}',
          'data: {"type":"structured-output","output":{"answer":42}}',
          "",
        ].join("\n\n"),
      ),
  });

  const result = await client.run({ agentId: "agent_1", input: "hello" });

  expect(result.text).toBe("done");
  expect(result.output).toEqual({ answer: 42 });
  expect(result.events.map((part): string => part.type)).toEqual([
    "text-delta",
    "structured-output",
  ]);
});

test("run stops reading when its signal aborts", async (): Promise<void> => {
  const server = Bun.serve({
    port: 0,
    fetch: (): Response =>
      new Response(
        new ReadableStream({
          start: (controller): void => {
            controller.enqueue(
              new TextEncoder().encode(
                'data: {"type":"text-delta","id":"0","text":"hi"}\n\n',
              ),
            );
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      ),
  });
  const client = new BroodsClient({
    apiKey: "test-key",
    baseUrl: `http://127.0.0.1:${server.port}`,
  });
  const controller = new AbortController();
  setTimeout((): void => controller.abort(), 100);

  try {
    await expect(
      client.run({
        agentId: "agent_1",
        input: "hello",
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    await expect(
      client.run({
        agentId: "agent_1",
        input: "hello",
        signal: AbortSignal.abort(),
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    await server.stop(true);
  }
});

test("a refused run throws the server's status, code and message as fields", async (): Promise<void> => {
  const client = new BroodsClient({
    apiKey: "test-key",
    fetch: async (): Promise<Response> =>
      Response.json(
        {
          error: {
            message: "This agent needs a user token.",
            type: "permission_error",
            code: "user_token_required",
          },
        },
        { status: 403 },
      ),
  });

  await expect(
    client.run({ agentId: "agent_1", input: "hello" }),
  ).rejects.toMatchObject({
    name: "BroodsApiError",
    message:
      "Run failed: 403 This agent needs a user token. (user_token_required)",
    status: 403,
    code: "user_token_required",
    type: "permission_error",
    serverMessage: "This agent needs a user token.",
  });
});

test("a refused run keeps the error code in its message for older matchers", async (): Promise<void> => {
  const client = new BroodsClient({
    apiKey: "test-key",
    fetch: async (): Promise<Response> =>
      Response.json(
        { error: { message: "No.", code: "user_token_required" } },
        { status: 403 },
      ),
  });
  await expect(
    client.run({ agentId: "agent_1", input: "hello" }),
  ).rejects.toThrow(/Run failed: 403 .*user_token_required/);
});
