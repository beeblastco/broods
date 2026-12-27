import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  jest,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import {
  cursorKey,
  openCursor,
  sealCursor,
} from "../src/observability-cursor.ts";
import { DeliverPolicy } from "nats.ws";
import type { NatsConnection } from "../../core/src/shared/nats.ts";
import type { ObservabilitySpanRow } from "../../../packages/broods/src/observability-contracts.ts";
import type {
  QuestionAnswer,
  WebSocketClientExecuteMessage,
} from "../../../packages/broods/src/websocket-contracts.ts";
import {
  buildCoreRunBody,
  cleanupAgentSocket,
  handleAgentMessage,
  parseGatewayMessage,
  stopActiveRun,
  watchUserTokenLifetime,
} from "../src/agent.ts";
import { RateLimiter } from "../src/rate-limiter.ts";
import { matchAgentWebSocketPath } from "../src/routes.ts";
import { resolveSocketScope } from "../src/upstream.ts";
import {
  cleanupObservabilitySocket,
  fetchTempoBackfill,
  handleObservabilityMessage,
  ALL_SANDBOXES,
  lokiBackfillQuery,
  lokiLogEntry,
  notifyObservabilityDrain,
  sandboxLogEntry,
  type ObservabilityGatewayData,
  type ObservabilityScope,
  openObservabilitySocket,
  quoteLabel,
  normalizeOtelId,
  relayNatsMessages,
  resetTempoTraceCacheForTests,
  tempoTraceRowsFromResponse,
} from "../src/observability.ts";
import {
  isSessionInitFrame,
  MAX_PENDING_TERMINAL_BYTES,
  openTerminalTicketWithSecrets,
  openTerminalUpstream,
  relayTerminalInput,
  TERMINAL_TICKET_REJECTED,
} from "../src/terminal.ts";
import {
  allowedOriginPatternsFromEnv,
  clientIp,
  gatewayLimitsFromEnv,
  isOriginAllowed,
  json,
  mapWithConcurrency,
  resolveRequestId,
  USER_TOKEN_HEADER,
  websocketToken,
  websocketUpgradeHeaders,
  websocketUserToken,
  withRequestId,
} from "../src/utils.ts";
import {
  USER_TOKEN_HEADER as CORE_USER_TOKEN_HEADER,
  USER_TOKEN_SUBPROTOCOL_PREFIX,
} from "../../../packages/convex/model/userToken.ts";
import { sealTerminalTicket } from "../../core/src/shared/terminal-ticket.ts";
import {
  createSubagentTaskId,
  scopedDirectEventId,
} from "../../core/src/shared/runtime-keys.ts";
import {
  RESPONSE_STREAM_MAX_AGE_MS,
  streamResponseSubject,
} from "../../core/src/shared/nats.ts";
import {
  isObservabilityClientMessage,
  MAX_OBSERVABILITY_BACKFILL,
} from "../../../packages/broods/src/observability-contracts.ts";

const originalEnvironment = process.env.DEPLOYMENT_ENVIRONMENT;

// Trace lookups are shared process-wide, and tests reuse trace ids with different spans.
beforeEach((): void => {
  resetTempoTraceCacheForTests();
  process.env.DEPLOYMENT_ENVIRONMENT = "test";
});
afterEach((): void => {
  jest.useRealTimers();
});
afterAll((): void => {
  if (originalEnvironment === undefined)
    delete process.env.DEPLOYMENT_ENVIRONMENT;
  else process.env.DEPLOYMENT_ENVIRONMENT = originalEnvironment;
});

const TEST_SCOPE: ObservabilityScope = {
  accountId: "acct-1",
  projectSlug: "shop",
  stageSlug: "dev",
  endpointIds: [],
  expiresAt: Number.MAX_SAFE_INTEGER,
};

test("builds the core direct API body from a websocket execute message", () => {
  const body = buildCoreRunBody({
    type: "execute",
    agentId: "agent_123",
    sessionId: "demo-session",
    eventId: "event_123",
    events: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
  });

  expect(body).toMatchObject({
    agentId: "agent_123",
    eventId: "event_123",
    conversationKey: "demo-session",
    events: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
  });
  expect(typeof body.connectionId).toBe("string");
});

test("supports input shorthand for websocket execute messages", () => {
  const body = buildCoreRunBody({
    type: "execute",
    agentId: "agent_123",
    eventId: "event_123",
    input: "hello",
  });

  expect(body).toMatchObject({
    agentId: "agent_123",
    eventId: "event_123",
    conversationKey: "event_123",
    events: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
  });
  expect(typeof body.connectionId).toBe("string");
});

test("sends question answers instead of events on an execute message", () => {
  const answers: [QuestionAnswer] = [
    { statusId: "async_tool_1", answers: { deploy_target: ["dev"] } },
  ];
  const message: WebSocketClientExecuteMessage = {
    type: "execute",
    agentId: "agent_123",
    sessionId: "demo-session",
    answers: answers,
  };
  const body = buildCoreRunBody(message);

  expect(body).toMatchObject({
    agentId: "agent_123",
    conversationKey: "demo-session",
    answers: answers,
  });
  expect(body.events).toBeUndefined();
  expect(parseGatewayMessage(JSON.stringify(message))).toEqual(message);
  expect(
    parseGatewayMessage(
      JSON.stringify({ type: "execute", agentId: "agent_123", answers: [] }),
    ),
  ).toBeNull();
});

test("refuses an agent id that is not one NATS subject token", (): void => {
  for (const agentId of ["*", ">", "agent.*", "other.agent", "agent one"]) {
    expect(
      parseGatewayMessage(
        JSON.stringify({
          type: "attach",
          requestId: "attach-1",
          agentId: agentId,
          conversationKey: "conversation-1",
          eventId: "event-1",
          runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        }),
      ),
    ).toBeNull();
    expect(
      parseGatewayMessage(
        JSON.stringify({ type: "execute", agentId: agentId, input: "hi" }),
      ),
    ).toBeNull();
  }
});

test("attaches virtual and private child streams through durable parent deployment authorization", async () => {
  for (const childKind of ["virtual", "private"] as const) {
    const fixture = gatewaySubagentFixture(childKind);
    const originalFetch = globalThis.fetch;
    const sent: Array<Record<string, unknown>> = [];
    const socket = gatewaySocket(sent);
    const connection = replayThenLiveConnection(fixture);
    // Core authorizes the child status read; the gateway only checks the returned ids match.
    globalThis.fetch = (async (_input, init) => {
      if (
        new Headers(init?.headers).get("authorization") !== "Bearer runtime-key"
      ) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
        });
      }

      return new Response(
        JSON.stringify({
          eventId: fixture.taskId,
          agentId: fixture.childAgentId,
          conversationKey: fixture.publicConversationKey,
          status: "processing",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      handleAgentMessage(
        socket,
        JSON.stringify({
          type: "attach",
          requestId: `attach-${childKind}`,
          agentId: fixture.childAgentId,
          conversationKey: fixture.publicConversationKey,
          eventId: fixture.taskId,
          runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        }),
        gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "1000" }),
        async () => connection as never,
      );

      await waitForGatewayMessage(
        sent,
        (message) =>
          message.type === "output" &&
          (message.data as { type?: unknown } | undefined)?.type === "done",
      );

      expect(sent[0]).toMatchObject({
        type: "attached",
        eventId: fixture.taskId,
        status: "processing",
      });
      expect(
        sent
          .filter((message) => message.type === "output")
          .map((message) => message.replay),
      ).toEqual([true, false]);
      expect(
        sent
          .filter((message) => message.type === "output")
          .map((message) => (message.data as { type: string }).type),
      ).toEqual(["reasoning-delta", "done"]);
    } finally {
      stopActiveRun(socket);
      globalThis.fetch = originalFetch;
    }
  }
});

test("an attach cursor resumes only with its event key", async (): Promise<void> => {
  const fixture = gatewaySubagentFixture("private");
  const originalFetch = globalThis.fetch;
  const sockets: ReturnType<typeof gatewaySocket>[] = [];
  const attach = (
    sent: Array<Record<string, unknown>>,
    afterCursor?: string,
  ): void => {
    const socket = gatewaySocket(sent);
    sockets.push(socket);
    handleAgentMessage(
      socket,
      JSON.stringify({
        type: "attach",
        requestId: "attach-cursor",
        agentId: fixture.childAgentId,
        conversationKey: fixture.publicConversationKey,
        eventId: fixture.taskId,
        runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        ...(afterCursor ? { afterCursor: afterCursor } : {}),
      }),
      gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "1000" }),
      async () => replayThenLiveConnection(fixture) as never,
    );
  };
  globalThis.fetch = Object.assign(
    async (): Promise<Response> =>
      Response.json({
        eventId: fixture.taskId,
        agentId: fixture.childAgentId,
        conversationKey: fixture.publicConversationKey,
        status: "processing",
      }),
    { preconnect: originalFetch.preconnect },
  );

  try {
    const first: Array<Record<string, unknown>> = [];
    attach(first);
    await waitForGatewayMessage(
      first,
      (message): boolean => message.type === "output",
    );
    const cursor = String(
      first.find((message): boolean => message.type === "output")?.cursor,
    );
    expect(cursor.split(":")).toHaveLength(4);

    const answers: unknown[] = [];
    for (const afterCursor of [
      cursor,
      cursor.slice(0, cursor.lastIndexOf(":")),
    ]) {
      const sent: Array<Record<string, unknown>> = [];
      attach(sent, afterCursor);
      await waitForGatewayMessage(
        sent,
        (message): boolean =>
          message.type === "attached" || message.type === "replay_unavailable",
      );
      answers.push(sent[0]?.type);
    }
    expect(answers).toEqual(["attached", "replay_unavailable"]);
  } finally {
    for (const socket of sockets) stopActiveRun(socket);
    globalThis.fetch = originalFetch;
  }
});

test("an attach polls core by run id, with no agent in the query", async () => {
  const originalFetch = globalThis.fetch;
  const sent: Array<Record<string, unknown>> = [];
  const socket = gatewaySocket(sent);
  const runId = "run_44444444444444444444444444444444";
  const polled: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    polled.push(requestUrl(input));

    return new Response(
      JSON.stringify({
        eventId: "attach-event",
        runId: runId,
        conversationKey: "someone-elses-conversation",
        status: "processing",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as unknown as typeof fetch;

  try {
    handleAgentMessage(
      socket,
      JSON.stringify({
        type: "attach",
        requestId: "attach-by-run-id",
        agentId: "agent_child",
        conversationKey: "requested-conversation",
        eventId: "attach-event",
        runId: runId,
      }),
      gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "1000" }),
      async () => {
        throw new Error("NATS must not be reached");
      },
    );

    await waitForGatewayMessage(
      sent,
      (message) => message.type === "replay_unavailable",
    );
    const polledUrl = new URL(String(polled[0]));
    expect(polledUrl.pathname).toBe(`/v1/runs/${runId}`);
    expect(polledUrl.search).toBe("");
  } finally {
    stopActiveRun(socket);
    globalThis.fetch = originalFetch;
  }
});

test("rejects an attach whose durable status conversation does not own the requested subject", async () => {
  const originalFetch = globalThis.fetch;
  const sent: Array<Record<string, unknown>> = [];
  const socket = gatewaySocket(sent);
  let natsRequested = false;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        eventId: "subagent-task",
        conversationKey: "different-conversation",
        status: "processing",
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    )) as unknown as typeof fetch;

  try {
    handleAgentMessage(
      socket,
      JSON.stringify({
        type: "attach",
        requestId: "attach-wrong-subject",
        agentId: "agent_private",
        conversationKey: "requested-conversation",
        eventId: "subagent-task",
        runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      }),
      gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "1000" }),
      async () => {
        natsRequested = true;
        throw new Error("NATS must not be reached");
      },
    );

    await waitForGatewayMessage(
      sent,
      (message) => message.type === "replay_unavailable",
    );
    expect(natsRequested).toBe(false);
    expect(sent).toContainEqual({
      type: "replay_unavailable",
      requestId: "attach-wrong-subject",
      eventId: "subagent-task",
      status: "processing",
      statusUrl: "/v1/runs/run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
  } finally {
    stopActiveRun(socket);
    globalThis.fetch = originalFetch;
  }
});

test("rejects an attach that names another agent than the run's own", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const socket = gatewaySocket(sent);
  let natsRequested = false;
  const respond = async (): Promise<Response> =>
    new Response(
      JSON.stringify({
        eventId: "victim-event",
        agentId: "agent_own",
        conversationKey: "shared-conversation",
        status: "processing",
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(respond, { preconnect: (): void => {} }),
  );

  try {
    handleAgentMessage(
      socket,
      JSON.stringify({
        type: "attach",
        requestId: "attach-wrong-agent",
        agentId: "agent_other",
        conversationKey: "shared-conversation",
        eventId: "victim-event",
        runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      }),
      gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "1000" }),
      async () => {
        natsRequested = true;
        throw new Error("NATS must not be reached");
      },
    );

    await waitForGatewayMessage(
      sent,
      (message) => message.type === "replay_unavailable",
    );
    expect(natsRequested).toBe(false);
    expect(sent).toContainEqual({
      type: "replay_unavailable",
      requestId: "attach-wrong-agent",
      eventId: "victim-event",
      status: "processing",
      statusUrl: "/v1/runs/run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
  } finally {
    stopActiveRun(socket);
    fetchSpy.mockRestore();
  }
});

test("keeps a zero-buffer processing attach open for future live frames", async () => {
  const originalFetch = globalThis.fetch;
  const sent: Array<Record<string, unknown>> = [];
  const socket = gatewaySocket(sent);
  const encoder = new TextEncoder();
  let consumerClosed = false;
  let consumerOptions:
    | { deliver_policy?: DeliverPolicy; opt_start_seq?: number }
    | undefined;
  const streamEvent = (sequence: number, data: Record<string, unknown>) => ({
    seq: sequence,
    data: encoder.encode(
      JSON.stringify({
        type: "stream",
        headers: {
          accountId: "acct_test",
          agentId: "agent_child",
          conversationKey: "child-conversation",
          eventId: "child-task",
          connectionId: "child-task",
        },
        data: data,
        sequence: sequence,
      }),
    ),
  });
  const connection = zeroBufferConnection(
    async () => ({
      [Symbol.asyncIterator]: async function* () {
        await Bun.sleep(50);
        yield streamEvent(21, { type: "text-delta", text: "future" });
        yield streamEvent(22, { type: "done" });
      },
      close: async () => {
        consumerClosed = true;
      },
    }),
    (options) => {
      consumerOptions = options;
    },
  );
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        eventId: "child-task",
        agentId: "agent_child",
        conversationKey: "child-conversation",
        status: "processing",
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    )) as unknown as typeof fetch;

  try {
    handleAgentMessage(
      socket,
      JSON.stringify({
        type: "attach",
        requestId: "attach-live",
        agentId: "agent_child",
        conversationKey: "child-conversation",
        eventId: "child-task",
        runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      }),
      gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "1000" }),
      async () => connection as never,
    );

    await waitForGatewayMessage(
      sent,
      (message) =>
        message.type === "output" &&
        (message.data as { type?: unknown } | undefined)?.type === "done",
    );
    expect(sent[0]).toMatchObject({
      type: "attached",
      requestId: "attach-live",
      status: "processing",
    });
    expect(consumerOptions).toMatchObject({
      deliver_policy: DeliverPolicy.StartSequence,
      opt_start_seq: 21,
    });
    expect(
      sent
        .filter((message) => message.type === "output")
        .map((message) => ({
          replay: message.replay,
          type: (message.data as { type: string }).type,
        })),
    ).toEqual([
      { replay: false, type: "text-delta" },
      { replay: false, type: "done" },
    ]);
    await waitForCondition(
      () => consumerClosed,
      100,
      () => "consumer close",
    );
    expect(
      sent.filter(
        (message) =>
          message.type === "done" ||
          (message.type === "error" && message.eventId === "child-task"),
      ),
    ).toHaveLength(0);
  } finally {
    stopActiveRun(socket);
    globalThis.fetch = originalFetch;
  }
});

test("finishes buffered replay before applying terminal tail grace", async () => {
  jest.useFakeTimers();
  const originalFetch = globalThis.fetch;
  const sent: Array<Record<string, unknown>> = [];
  const socket = gatewaySocket(sent);
  const encoder = new TextEncoder();
  let consumerClosed = false;
  const streamEvent = (sequence: number, data: Record<string, unknown>) => ({
    seq: sequence,
    data: encoder.encode(
      JSON.stringify({
        type: "stream",
        headers: {
          accountId: "acct_test",
          agentId: "agent_child",
          conversationKey: "child-conversation",
          eventId: "child-task",
          connectionId: "child-task",
        },
        data: data,
        sequence: sequence,
      }),
    ),
  });
  const connection = zeroBufferConnection(
    async () => ({
      [Symbol.asyncIterator]: async function* () {
        yield streamEvent(10, { type: "text-delta", text: "first" });
        await Bun.sleep(2_100);
        if (consumerClosed) return;
        yield streamEvent(11, { type: "text-delta", text: "last" });
        yield streamEvent(12, { type: "done" });
      },
      close: async () => {
        consumerClosed = true;
      },
    }),
    undefined,
    { bufferedCount: 3, firstSequence: 10, lastSequence: 12 },
  );
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        eventId: "child-task",
        agentId: "agent_child",
        conversationKey: "child-conversation",
        status: "completed",
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    )) as unknown as typeof fetch;

  try {
    handleAgentMessage(
      socket,
      JSON.stringify({
        type: "attach",
        requestId: "attach-buffered-terminal",
        agentId: "agent_child",
        conversationKey: "child-conversation",
        eventId: "child-task",
        runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      }),
      gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "4000" }),
      async () => connection as never,
    );

    await waitForGatewayMessage(
      sent,
      (message) =>
        message.type === "output" &&
        (message.data as { type?: unknown } | undefined)?.type === "done",
      1_600,
    );
    expect(
      sent
        .filter((message) => message.type === "output")
        .map((message) => (message.data as { type: string }).type),
    ).toEqual(["text-delta", "text-delta", "done"]);
    expect(
      sent.filter(
        (message) => message.type === "done" || message.type === "error",
      ),
    ).toHaveLength(0);
    await waitForCondition(
      () => consumerClosed,
      100,
      () => "consumer close",
    );
  } finally {
    stopActiveRun(socket);
    globalThis.fetch = originalFetch;
  }
});

test("replays a fresh buffered attach from its own subject, not the shared stream head", async () => {
  const originalFetch = globalThis.fetch;
  const sent: Array<Record<string, unknown>> = [];
  const socket = gatewaySocket(sent);
  const encoder = new TextEncoder();
  const consumerOptions: Array<Record<string, unknown>> = [];
  const streamEvent = (sequence: number, data: Record<string, unknown>) => ({
    seq: sequence,
    data: encoder.encode(
      JSON.stringify({
        type: "stream",
        headers: {
          accountId: "acct_test",
          agentId: "agent_child",
          conversationKey: "child-conversation",
          eventId: "child-task",
          connectionId: "child-task",
        },
        data: data,
        sequence: sequence,
      }),
    ),
  });
  // The shared stream's oldest retained frame (seq 2) is another conversation's; ours start at 10.
  const connection = zeroBufferConnection(
    async () => ({
      [Symbol.asyncIterator]: async function* () {
        yield streamEvent(10, { type: "text-delta", text: "first" });
        yield streamEvent(12, { type: "done" });
      },
      close: async () => {},
    }),
    (options) => {
      consumerOptions.push(options);
    },
    { bufferedCount: 2, firstSequence: 2, lastSequence: 12 },
  );
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        eventId: "child-task",
        agentId: "agent_child",
        conversationKey: "child-conversation",
        status: "completed",
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    )) as unknown as typeof fetch;

  try {
    handleAgentMessage(
      socket,
      JSON.stringify({
        type: "attach",
        requestId: "attach-foreign-head",
        agentId: "agent_child",
        conversationKey: "child-conversation",
        eventId: "child-task",
        runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      }),
      gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "4000" }),
      async () => connection as never,
    );

    await waitForGatewayMessage(
      sent,
      (message) => message.type === "attached",
      1_600,
    );
    const attached = sent.find((message) => message.type === "attached");
    expect(attached?.replayFromCursor).toBeUndefined();
    expect(attached?.replayThroughCursor).toContain(":12:");
    expect(consumerOptions[0]?.opt_start_seq).toBeUndefined();
  } finally {
    stopActiveRun(socket);
    globalThis.fetch = originalFetch;
  }
});

test("closes a zero-frame attach after durable completion and emits one terminal frame", async () => {
  jest.useFakeTimers();
  const originalFetch = globalThis.fetch;
  const sent: Array<Record<string, unknown>> = [];
  const socket = gatewaySocket(sent);
  let consumerClosed = false;
  let statusReads = 0;
  const connection = zeroBufferConnection(async () => ({
    [Symbol.asyncIterator]: async function* () {
      for (;;) {
        if (consumerClosed) break;
        await Bun.sleep(10);
      }
    },
    close: async () => {
      consumerClosed = true;
    },
  }));
  globalThis.fetch = (async () => {
    statusReads += 1;

    return new Response(
      JSON.stringify({
        eventId: "child-task",
        agentId: "agent_child",
        conversationKey: "child-conversation",
        status: statusReads === 1 ? "processing" : "completed",
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as unknown as typeof fetch;

  try {
    handleAgentMessage(
      socket,
      JSON.stringify({
        type: "attach",
        requestId: "attach-empty",
        agentId: "agent_child",
        conversationKey: "child-conversation",
        eventId: "child-task",
        runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      }),
      gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "1000" }),
      async () => connection as never,
    );

    await waitForGatewayMessage(
      sent,
      (message) => message.type === "done",
      700,
    );
    expect(consumerClosed).toBe(true);
    expect(sent.filter((message) => message.type === "done")).toHaveLength(1);
    expect(sent).toContainEqual({
      type: "status",
      requestId: "attach-empty",
      eventId: "child-task",
      status: "completed",
      statusUrl: "/v1/runs/run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    expect(sent.some((message) => message.type === "error")).toBe(false);
  } finally {
    stopActiveRun(socket);
    globalThis.fetch = originalFetch;
  }
});

test("backs off status polls while an attached run stays quiet", async () => {
  jest.useFakeTimers();
  const originalFetch = globalThis.fetch;
  const sent: Array<Record<string, unknown>> = [];
  const socket = gatewaySocket(sent);
  let consumerClosed = false;
  const polledAt: number[] = [];
  const connection = zeroBufferConnection(async () => ({
    [Symbol.asyncIterator]: async function* () {
      for (;;) {
        if (consumerClosed) break;
        await Bun.sleep(10);
      }
    },
    close: async () => {
      consumerClosed = true;
    },
  }));
  globalThis.fetch = (async () => {
    polledAt.push(Date.now());

    return new Response(
      JSON.stringify({
        eventId: "child-task",
        agentId: "agent_child",
        conversationKey: "child-conversation",
        status: "processing",
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as unknown as typeof fetch;

  try {
    handleAgentMessage(
      socket,
      JSON.stringify({
        type: "attach",
        requestId: "attach-quiet",
        agentId: "agent_child",
        conversationKey: "child-conversation",
        eventId: "child-task",
        runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      }),
      gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "1000" }),
      async () => connection as never,
    );

    // One status read up front, then the polls back off: 500 ms, then 1000 ms.
    await waitForCondition(
      () => polledAt.length >= 3,
      600,
      () => `three status reads, saw ${polledAt.length}`,
    );
    const gaps = polledAt
      .slice(1)
      .map((at, index) => at - (polledAt[index] ?? at));
    // A gap may run one 5 ms clock step over: the poll lands on the step after its timer.
    expect(gaps).toHaveLength(2);
    for (const [index, expected] of [500, 1000].entries()) {
      expect(gaps[index]).toBeGreaterThanOrEqual(expected);
      expect(gaps[index]).toBeLessThanOrEqual(expected + 5);
    }
  } finally {
    stopActiveRun(socket);
    globalThis.fetch = originalFetch;
  }
}, 10_000);

test("a slow client gets every frame, and nothing queues for it while it is behind", async (): Promise<void> => {
  const { sequences, queuedWhileBehind, closed } = await followOver({
    bytesPerSecond: 50_000,
  });

  expect(sequences).toEqual(Array.from({ length: 21 }, (_, i) => i + 1));
  expect(queuedWhileBehind).toBe(0);
  expect(closed).toBe(false);
});

test("the wait follows a backpressure limit smaller than one frame", async (): Promise<void> => {
  const { sequences, closed } = await followOver({
    bytesPerSecond: 50_000,
    backpressureBytes: 64 * 1024,
  });

  expect(sequences).toHaveLength(21);
  expect(closed).toBe(false);
});

test("a client that takes nothing is cut off", async (): Promise<void> => {
  const { sequences, queuedWhileBehind, closed } = await followOver({
    bytesPerSecond: 0,
  });

  expect(closed).toBe(true);
  expect(sequences.length).toBeLessThan(21);
  expect(queuedWhileBehind).toBe(0);
});

test("a client that takes a few bytes now and then is cut off after the stream's maximum age", async (): Promise<void> => {
  const { sequences, closed, elapsedMs } = await followOver({
    bytesPerSecond: 200,
  });

  expect(closed).toBe(true);
  expect(sequences.length).toBeLessThan(21);
  expect(elapsedMs).toBeGreaterThan(RESPONSE_STREAM_MAX_AGE_MS);
  expect(elapsedMs).toBeLessThan(RESPONSE_STREAM_MAX_AGE_MS + 5_000);
});

test("no reader is open while the next frame is looked up", async (): Promise<void> => {
  const { sequences, queuedWhileBehind } = await followOver({
    bytesPerSecond: 50_000,
    lookupMs: 100,
  });

  expect(sequences).toHaveLength(21);
  expect(queuedWhileBehind).toBe(0);
});

test.each(["before the lookup", "after the lookup"] as const)(
  "a client is cut off, not skipped ahead, when its next frame ages out %s",
  async (agesOut): Promise<void> => {
    const { sequences, closed } = await followOver({
      bytesPerSecond: 50_000,
      agesOut: agesOut,
    });

    expect(closed).toBe(true);
    expect(sequences).toEqual(sequences.map((_, i) => i + 1));
    expect(sequences.length).toBeLessThan(21);
  },
);

test("a client is cut off, not told done, when the run ended and its next frame takes too long to look up", async (): Promise<void> => {
  const { sequences, types, closed } = await followOver({
    bytesPerSecond: 50_000,
    lookupMs: 25_000,
  });

  expect(types).not.toContain("done");
  expect(closed).toBe(true);
  expect(sequences.length).toBeLessThan(21);
});

test.each([false, true])(
  "a client is cut off, not told done, when a reopened reader delivers nothing, live %p",
  async (live): Promise<void> => {
    const { sequences, types, closed } = await followOver({
      bytesPerSecond: 50_000,
      agesOut: "inside the reader",
      live: live,
    });

    expect(types).not.toContain("done");
    expect(closed).toBe(true);
    expect(sequences.length).toBeLessThan(21);
  },
);

test("a client is cut off, not told done, when the run ends in the last moment of its wait", async (): Promise<void> => {
  const { sequences, types, closed } = await followOver({
    // The status read answers after 3,010 ms, and the wait wakes at 3,020 ms.
    bytesPerSecond: (_sent, sinceSendMs): number =>
      sinceSendMs > 3_012 ? 1_000_000_000 : 0,
    backpressureBytes: 256 * 1024,
    agesOut: "inside the reader",
    laterStatus: "completed",
    live: true,
  });

  expect(types).not.toContain("done");
  expect(closed).toBe(true);
  expect(sequences.length).toBeLessThan(21);
});

test("a client is cut off, not told done, when the reader never delivers what the run retained", async (): Promise<void> => {
  const { types, closed } = await followOver({
    bytesPerSecond: 50_000,
    reader: "delivers nothing",
  });

  expect(types).toEqual(["attached"]);
  expect(closed).toBe(true);
});

test("a client is cut off, not told done, when a frame finds no room as its reader closes", async (): Promise<void> => {
  const { sequences, types, closed, elapsedMs } = await followOver({
    bytesPerSecond: 20_000,
    backpressureBytes: 256 * 1024,
    onlyFrame: "then a late one",
  });

  expect(sequences).toEqual([1]);
  expect(types).not.toContain("done");
  expect(closed).toBe(true);
  // At once: the client needs 5 seconds to make room.
  expect(elapsedMs).toBeLessThan(4_000);
});

test("a client gets the rest of a run that ended while its next frame was looked up", async (): Promise<void> => {
  const { sequences, types, closed } = await followOver({
    bytesPerSecond: 50_000,
    live: true,
    lookupMs: 4_000,
  });

  expect(sequences).toHaveLength(21);
  expect(types.at(-1)).toBe("done");
  expect(closed).toBe(false);
});

test("a client gets the rest of a run that ended while the snapshots failed", async (): Promise<void> => {
  const { sequences, types, closed } = await followOver({
    bytesPerSecond: 50_000,
    live: true,
    lookupMs: 4_000,
    snapshotsFail: true,
  });

  expect(sequences).toHaveLength(21);
  expect(types.at(-1)).toBe("done");
  expect(closed).toBe(false);
});

test("a client that got an error frame is still cut off when output after it is lost", async (): Promise<void> => {
  const { types, closed } = await followOver({
    bytesPerSecond: 50_000,
    agesOut: "inside the reader",
    errorFirst: true,
  });

  expect(types).toContain("error");
  expect(types).not.toContain("done");
  expect(closed).toBe(true);
});

test("a run whose reader never opens ends with done", async (): Promise<void> => {
  const { types, closed } = await followOver({
    bytesPerSecond: 50_000,
    reader: "never opens",
  });

  expect(types).toEqual(["attached", "done"]);
  expect(closed).toBe(false);
});

test("a client that has all of its run stays connected while another event of the conversation streams", async (): Promise<void> => {
  const { sequences, types, closed } = await followOver({
    bytesPerSecond: 10_000_000,
    onlyFrame: "then other events",
  });

  expect(sequences).toEqual([1]);
  expect(types.at(-1)).toBe("done");
  expect(closed).toBe(false);
});

// With no frames left, the snapshot answers the last sequence of the whole stream.
test("a run with no frames left ends with done while other conversations publish", async (): Promise<void> => {
  const { types, closed } = await followOver({
    bytesPerSecond: 50_000,
    othersPublish: true,
  });

  expect(types.at(-1)).toBe("done");
  expect(closed).toBe(false);
});

// Both halves of the 20 ms wait, because either of the two waits may wake first.
test.each([0, 10])(
  "no status frame follows done when both waited for the client, phase %i ms",
  async (phaseMs): Promise<void> => {
    const { types } = await followOver({
      // One frame per wait, so only `done` is left when the client stops reading for 8 seconds.
      backpressureBytes: 64 * 1024,
      bytesPerSecond: (sent, sinceSendMs): number =>
        sent < 20 || sinceSendMs > 8_000 + phaseMs ? 10_000_000 : 0,
      laterStatus: "completed",
    });

    expect(types.at(-1)).toBe("done");
  },
);

test("does not duplicate a streamed error when durable failure arrives without done", async () => {
  jest.useFakeTimers();
  const originalFetch = globalThis.fetch;
  const sent: Array<Record<string, unknown>> = [];
  const socket = gatewaySocket(sent);
  const encoder = new TextEncoder();
  let consumerClosed = false;
  let statusReads = 0;
  const connection = zeroBufferConnection(async () => ({
    [Symbol.asyncIterator]: async function* () {
      yield {
        seq: 21,
        data: encoder.encode(
          JSON.stringify({
            type: "stream",
            headers: {
              accountId: "acct_test",
              agentId: "agent_child",
              conversationKey: "child-conversation",
              eventId: "child-task",
              connectionId: "child-task",
            },
            data: { type: "error", error: "child failed" },
            sequence: 1,
          }),
        ),
      };
      for (;;) {
        if (consumerClosed) break;
        await Bun.sleep(10);
      }
    },
    close: async () => {
      consumerClosed = true;
    },
  }));
  globalThis.fetch = (async () => {
    statusReads += 1;

    return new Response(
      JSON.stringify({
        eventId: "child-task",
        agentId: "agent_child",
        conversationKey: "child-conversation",
        status: statusReads === 1 ? "processing" : "failed",
        error: "child failed",
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as unknown as typeof fetch;

  try {
    handleAgentMessage(
      socket,
      JSON.stringify({
        type: "attach",
        requestId: "attach-failed",
        agentId: "agent_child",
        conversationKey: "child-conversation",
        eventId: "child-task",
        runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      }),
      gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "1000" }),
      async () => connection as never,
    );

    await waitForCondition(
      () => consumerClosed,
      1600,
      () => "consumer close",
    );
    const closedAt = Date.now();
    // Long enough for a second error to go out.
    await waitForCondition((): boolean => Date.now() - closedAt >= 100);
    expect(
      sent.filter(
        (message) =>
          message.type === "output" &&
          (message.data as { type?: unknown } | undefined)?.type === "error",
      ),
    ).toHaveLength(1);
    expect(sent.filter((message) => message.type === "error")).toHaveLength(0);
    expect(sent.filter((message) => message.type === "done")).toHaveLength(0);
  } finally {
    stopActiveRun(socket);
    globalThis.fetch = originalFetch;
  }
}, 10_000);

test("closes a zero-frame queued execute consumer after durable completion", async () => {
  jest.useFakeTimers();
  const originalFetch = globalThis.fetch;
  const sent: Array<Record<string, unknown>> = [];
  const socket = gatewaySocket(sent);
  let consumerClosed = false;
  const connection = zeroBufferConnection(async () => ({
    [Symbol.asyncIterator]: async function* () {
      for (;;) {
        if (consumerClosed) break;
        await Bun.sleep(10);
      }
    },
    close: async () => {
      consumerClosed = true;
    },
  }));
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      return new Response(
        JSON.stringify({
          eventId: "queued-task",
          conversationKey: "queued-conversation",
          status: "queued",
          runId: "run_3333333333333333333333333333cccc",
          statusUrl: "/v1/runs/run_3333333333333333333333333333cccc",
        }),
        {
          status: 202,
          headers: { "Content-Type": "application/json" },
        },
      );
    }

    return new Response(
      JSON.stringify({
        eventId: "queued-task",
        conversationKey: "queued-conversation",
        status: "completed",
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as unknown as typeof fetch;

  try {
    handleAgentMessage(
      socket,
      JSON.stringify({
        type: "execute",
        agentId: "agent_child",
        sessionId: "queued-conversation",
        eventId: "queued-task",
        input: "continue",
      }),
      gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "1000" }),
      async () => connection as never,
    );

    await waitForGatewayMessage(
      sent,
      (message) => message.type === "done",
      700,
    );
    expect(consumerClosed).toBe(true);
    expect(sent.filter((message) => message.type === "done")).toHaveLength(1);
    expect(sent.some((message) => message.type === "error")).toBe(false);
  } finally {
    stopActiveRun(socket);
    globalThis.fetch = originalFetch;
  }
});

test("falls back to durable attach status when NATS consumer creation fails", async () => {
  const originalFetch = globalThis.fetch;
  const sent: Array<Record<string, unknown>> = [];
  const socket = gatewaySocket(sent);
  let statusReads = 0;
  const connection = zeroBufferConnection(async () => {
    throw new Error("consumer unavailable");
  });
  globalThis.fetch = (async () => {
    statusReads += 1;

    return new Response(
      JSON.stringify({
        eventId: "child-task",
        agentId: "agent_child",
        conversationKey: "child-conversation",
        status: statusReads === 1 ? "processing" : "completed",
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as unknown as typeof fetch;

  try {
    handleAgentMessage(
      socket,
      JSON.stringify({
        type: "attach",
        requestId: "attach-nats-unavailable",
        agentId: "agent_child",
        conversationKey: "child-conversation",
        eventId: "child-task",
        runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      }),
      gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "1000" }),
      async () => connection as never,
    );

    await waitForGatewayMessage(
      sent,
      (message) => message.type === "done",
      300,
    );
    expect(sent.filter((message) => message.type === "done")).toHaveLength(1);
    expect(sent.some((message) => message.type === "error")).toBe(false);
  } finally {
    stopActiveRun(socket);
    globalThis.fetch = originalFetch;
  }
});

test("falls back to durable queued status when NATS consumer creation fails", async () => {
  const originalFetch = globalThis.fetch;
  const sent: Array<Record<string, unknown>> = [];
  const socket = gatewaySocket(sent);
  const connection = zeroBufferConnection(async () => {
    throw new Error("consumer unavailable");
  });
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      return new Response(
        JSON.stringify({
          eventId: "queued-task",
          conversationKey: "queued-conversation",
          status: "queued",
          runId: "run_3333333333333333333333333333cccc",
        }),
        {
          status: 202,
          headers: { "Content-Type": "application/json" },
        },
      );
    }

    return new Response(
      JSON.stringify({
        eventId: "queued-task",
        conversationKey: "queued-conversation",
        status: "completed",
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as unknown as typeof fetch;

  try {
    handleAgentMessage(
      socket,
      JSON.stringify({
        type: "execute",
        agentId: "agent_child",
        sessionId: "queued-conversation",
        eventId: "queued-task",
        input: "continue",
      }),
      gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "1000" }),
      async () => connection as never,
    );

    await waitForGatewayMessage(
      sent,
      (message) => message.type === "done",
      300,
    );
    expect(sent.filter((message) => message.type === "done")).toHaveLength(1);
    expect(sent.some((message) => message.type === "error")).toBe(false);
  } finally {
    stopActiveRun(socket);
    globalThis.fetch = originalFetch;
  }
});

test("parses only valid gateway websocket messages", () => {
  expect(parseGatewayMessage("{not json")).toBeNull();
  expect(parseGatewayMessage(JSON.stringify({ type: "cancel" }))).toEqual({
    type: "cancel",
  });
  expect(
    parseGatewayMessage(
      JSON.stringify({ type: "execute", agentId: "agent_123", input: "hello" }),
    ),
  ).toMatchObject({ type: "execute", agentId: "agent_123" });
  expect(
    parseGatewayMessage(JSON.stringify({ type: "execute", agentId: "   " })),
  ).toBeNull();
  expect(
    parseGatewayMessage(
      JSON.stringify({
        type: "control",
        requestId: "request-2",
        eventId: "event-2",
        mode: "steer",
        input: "change direction",
      }),
    ),
  ).toMatchObject({ type: "control", mode: "steer" });
  expect(
    parseGatewayMessage(
      JSON.stringify({
        type: "control",
        requestId: "request-default",
        eventId: "event-default",
        input: "steer by default",
      }),
    ),
  ).toEqual({
    type: "control",
    requestId: "request-default",
    eventId: "event-default",
    input: "steer by default",
  });
  expect(
    parseGatewayMessage(
      JSON.stringify({
        type: "attach",
        requestId: "attach-1",
        agentId: "agent_123",
        conversationKey: "conversation-1",
        eventId: "event-1",
        runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        afterCursor: "ws-responses:generation:42",
      }),
    ),
  ).toMatchObject({
    type: "attach",
    afterCursor: "ws-responses:generation:42",
  });
});

test("rejects invalid agent websocket messages and closes the socket", () => {
  const sent: unknown[] = [];
  const closes: Array<[number, string]> = [];
  const socket = {
    data: {
      kind: "agent-test",
      corePath: "/v1/agents/agent_1",
      token: "runtime-key",
      coreBaseUrl: "https://core.example",
      accountId: "account-1",
    },
    send: (value: string) => sent.push(JSON.parse(value)),
    close: (code: number, reason: string) => closes.push([code, reason]),
  } as unknown as Bun.ServerWebSocket<
    import("../src/agent.ts").AgentTestGatewayData
  >;

  handleAgentMessage(
    socket,
    "{not json",
    gatewayLimitsFromEnv({}),
    async () => {
      throw new Error("NATS should not be reached");
    },
  );

  expect(sent).toEqual([{ type: "error", error: "Invalid WebSocket message" }]);
  expect(closes).toEqual([[1003, "invalid message"]]);
});

test("rejects a second active agent run on the same websocket", () => {
  const originalFetch = globalThis.fetch;
  const sent: unknown[] = [];
  const socket = {
    data: {
      kind: "agent-test",
      corePath: "/v1/agents/agent_1",
      token: "runtime-key",
      coreBaseUrl: "https://core.example",
      accountId: "account-1",
    },
    send: (value: string) => sent.push(JSON.parse(value)),
    close: () => {},
  } as unknown as Bun.ServerWebSocket<
    import("../src/agent.ts").AgentTestGatewayData
  >;

  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(new Error("aborted")),
      );
    })) as typeof fetch;

  try {
    const message = JSON.stringify({
      type: "execute",
      agentId: "agent_123",
      eventId: "event_1",
      input: "hello",
    });
    handleAgentMessage(
      socket,
      message,
      gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "10000" }),
      async () => {
        throw new Error("NATS should not be reached");
      },
    );
    handleAgentMessage(socket, message, gatewayLimitsFromEnv({}), async () => {
      throw new Error("NATS should not be reached");
    });

    expect(sent).toContainEqual({
      type: "error",
      error: "A run is already active on this WebSocket",
    });
  } finally {
    stopActiveRun(socket);
    globalThis.fetch = originalFetch;
  }
});

test("a cancelled run's cleanup leaves the next run on the socket alone", async (): Promise<void> => {
  const originalFetch = globalThis.fetch;
  const sent: Array<Record<string, unknown>> = [];
  const socket = gatewaySocket(sent);
  const signals: AbortSignal[] = [];
  globalThis.fetch = ((
    _input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> =>
    new Promise<Response>((_resolve, reject): void => {
      signals.push(init!.signal!);
      init?.signal?.addEventListener("abort", (): void =>
        reject(new Error("aborted")),
      );
    })) as typeof fetch;
  const execute = (eventId: string): void =>
    handleAgentMessage(
      socket,
      JSON.stringify({
        type: "execute",
        agentId: "agent_1",
        eventId: eventId,
        input: "hi",
      }),
      gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "10000" }),
      async (): Promise<never> =>
        zeroBufferConnection(async () => ({
          [Symbol.asyncIterator]: async function* (): AsyncGenerator<never> {},
          close: async (): Promise<void> => {},
        })) as never,
    );

  try {
    execute("first");
    await waitForCondition((): boolean => signals.length === 1);
    handleAgentMessage(
      socket,
      JSON.stringify({ type: "cancel" }),
      gatewayLimitsFromEnv({}),
      idleNats,
    );
    execute("second");
    await waitForCondition((): boolean => signals.length === 2);
    // The first run's rejected fetch has settled and its cleanup has run.
    await Bun.sleep(10);

    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);
    execute("third");
    expect(sent).toContainEqual({
      type: "error",
      error: "A run is already active on this WebSocket",
    });
  } finally {
    stopActiveRun(socket);
    globalThis.fetch = originalFetch;
  }
});

test("a started turn streams from its own start and polls core in-cluster", async (): Promise<void> => {
  const originalFetch = globalThis.fetch;
  const sent: Array<Record<string, unknown>> = [];
  const socket = gatewaySocket(sent);
  const polled: string[] = [];
  let consumerOptions: { opt_start_seq?: number } | undefined;
  const connection = zeroBufferConnection(
    async () => ({
      [Symbol.asyncIterator]: async function* (): AsyncGenerator<never> {},
      close: async (): Promise<void> => {},
    }),
    (options): void => {
      consumerOptions = options;
    },
  );
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    if (init?.method === "POST") {
      return Response.json(
        {
          eventId: "direct-task",
          conversationKey: "direct-conversation",
          status: "processing",
          statusUrl:
            "https://gateway.broods.app/v1/runs/run_5555555555555555555555555555eeee",
          nats: {
            accountId: "acct_test",
            agentId: "agent_child",
            conversationKey: "direct-conversation",
          },
        },
        { status: 202 },
      );
    }
    polled.push(requestUrl(input));

    return Response.json({ eventId: "direct-task", status: "completed" });
  }) as unknown as typeof fetch;

  try {
    handleAgentMessage(
      socket,
      JSON.stringify({
        type: "execute",
        agentId: "agent_child",
        sessionId: "direct-conversation",
        eventId: "direct-task",
        input: "go",
      }),
      gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "1000" }),
      async (): Promise<never> => connection as never,
    );

    await waitForGatewayMessage(
      sent,
      (message): boolean => message.type === "done",
    );
    // The snapshot was taken before the POST, whose last sequence is 20.
    expect(consumerOptions?.opt_start_seq).toBe(21);
    expect(polled[0]).toBe(
      "https://core.example/v1/runs/run_5555555555555555555555555555eeee",
    );
  } finally {
    stopActiveRun(socket);
    globalThis.fetch = originalFetch;
  }
});

test("a refused start keeps core's error code on the WebSocket error frame", async (): Promise<void> => {
  const originalFetch = globalThis.fetch;
  const sent: Array<Record<string, unknown>> = [];
  const socket = gatewaySocket(sent);
  globalThis.fetch = (async (): Promise<Response> =>
    Response.json(
      {
        error: {
          message: "Conversation is busy.",
          type: "conflict_error",
          code: "conversation_busy",
        },
      },
      { status: 409 },
    )) as unknown as typeof fetch;

  try {
    handleAgentMessage(
      socket,
      JSON.stringify({
        type: "execute",
        agentId: "agent_child",
        sessionId: "busy-conversation",
        input: "go",
      }),
      gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "1000" }),
      async (): Promise<never> =>
        zeroBufferConnection(async () => ({
          [Symbol.asyncIterator]: async function* (): AsyncGenerator<never> {},
          close: async (): Promise<void> => {},
        })) as never,
    );

    await waitForGatewayMessage(
      sent,
      (message): boolean => message.type === "error",
    );
    expect(sent.find((message) => message.type === "error")).toEqual({
      type: "error",
      status: 409,
      error: "Conversation is busy.",
      code: "conversation_busy",
      errorType: "conflict_error",
    });
  } finally {
    stopActiveRun(socket);
    globalThis.fetch = originalFetch;
  }
});

test("a runtime key runs a public agent of its stage on the agent socket", async (): Promise<void> => {
  const { frames, consumers, credentials } =
    await runtimeKeyExecute("agent_public");

  expect(frames).toEqual([
    { type: "meta", sessionId: "chat-1", taskId: "event-1" },
    {
      type: "ack",
      requestId: "event-1",
      eventId: "event-1",
      status: "completed",
    },
    { type: "done" },
  ]);
  expect(credentials).toEqual(["Bearer bsk_runtime"]);
  expect(consumers).toBe(0);
});

test("a runtime key is refused a private agent, and nothing of it is read", async (): Promise<void> => {
  const { frames, consumers } = await runtimeKeyExecute("agent_private");

  expect(frames.at(-1)).toEqual({
    type: "error",
    status: 403,
    error: "Agent agent_private is not publicly accessible.",
    code: "public_access_disabled",
  });
  expect(consumers).toBe(0);
});

test("a runtime key is refused another stage's agent, and nothing of it is read", async (): Promise<void> => {
  const { frames, consumers } = await runtimeKeyExecute("agent_staging");

  expect(frames.at(-1)).toEqual({
    type: "error",
    status: 404,
    error: "Agent not found",
  });
  expect(consumers).toBe(0);
});

test("a runtime key cannot attach to a private agent's run", async (): Promise<void> => {
  const sent: Array<Record<string, unknown>> = [];
  const socket = gatewaySocket(sent);
  socket.data.token = "bsk_runtime";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = runtimeKeyCore([]);
  let natsRequested = false;

  try {
    handleAgentMessage(
      socket,
      JSON.stringify({
        type: "attach",
        requestId: "attach-private",
        agentId: "agent_private",
        conversationKey: "chat-1",
        eventId: "event-1",
        runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      }),
      gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "1000" }),
      async (): Promise<never> => {
        natsRequested = true;
        throw new Error("NATS must not be reached");
      },
    );

    await waitForGatewayMessage(
      sent,
      (message): boolean => message.type === "replay_unavailable",
    );
    expect(natsRequested).toBe(false);
  } finally {
    stopActiveRun(socket);
    globalThis.fetch = originalFetch;
  }
});

test("an attach naming another event of the run's conversation replays nothing", async (): Promise<void> => {
  const sent: Array<Record<string, unknown>> = [];
  const socket = gatewaySocket(sent);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (): Promise<Response> =>
      Response.json({
        eventId: "event-1",
        agentId: "agent_public",
        conversationKey: "chat-1",
        status: "processing",
      }),
    { preconnect: originalFetch.preconnect },
  );
  let natsRequested = false;

  try {
    handleAgentMessage(
      socket,
      JSON.stringify({
        type: "attach",
        requestId: "attach-sibling",
        agentId: "agent_public",
        conversationKey: "chat-1",
        eventId: "event-2",
        runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      }),
      gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "1000" }),
      async (): Promise<never> => {
        natsRequested = true;
        throw new Error("NATS must not be reached");
      },
    );

    await waitForGatewayMessage(
      sent,
      (message): boolean => message.type === "replay_unavailable",
    );
    expect(natsRequested).toBe(false);
  } finally {
    stopActiveRun(socket);
    globalThis.fetch = originalFetch;
  }
});

test("ignores invalid gateway limit overrides", () => {
  expect(
    gatewayLimitsFromEnv({
      GATEWAY_MAX_CONNECTIONS: "500",
      GATEWAY_MAX_PAYLOAD_BYTES: "bad",
      GATEWAY_BACKPRESSURE_BYTES: "-1",
      GATEWAY_IDLE_TIMEOUT_SECONDS: "60",
      GATEWAY_RUN_START_TIMEOUT_MS: "2500",
    }),
  ).toEqual({
    maxConnections: 500,
    maxPayloadBytes: 1024 * 1024,
    backpressureBytes: 1024 * 1024,
    idleTimeoutSeconds: 60,
    runStartTimeoutMs: 2500,
  });
});

test("caps gateway idle timeout at Bun's supported maximum", () => {
  expect(
    gatewayLimitsFromEnv({
      GATEWAY_IDLE_TIMEOUT_SECONDS: "300",
    }).idleTimeoutSeconds,
  ).toBe(255);
});

test("parses agent websocket paths so the upgrade can bind the key's endpoint scope", () => {
  expect(matchAgentWebSocketPath("/v1/agents/env_123/ws")).toEqual({
    endpointId: "env_123",
  });
  expect(
    matchAgentWebSocketPath(
      "/v1/projects/demo/stages/development/agents/env_123/ws",
    ),
  ).toEqual({
    projectSlug: "demo",
    stageSlug: "development",
    endpointId: "env_123",
  });
  expect(
    matchAgentWebSocketPath(
      "/v1/projects/demo/stages/dev%20stage/agents/stage%20123/ws",
    ),
  ).toEqual({
    projectSlug: "demo",
    stageSlug: "dev stage",
    endpointId: "stage 123",
  });
  expect(matchAgentWebSocketPath("/v1/agents/env_123")).toBeNull();
  expect(
    matchAgentWebSocketPath("/v1/projects/demo/observability/ws"),
  ).toBeNull();
  expect(
    matchAgentWebSocketPath("/v1/projects/demo/stages/development/ws"),
  ).toBeNull();
});

test("each socket asks core for its own scope", async (): Promise<void> => {
  const calls: string[] = [];
  const answer = async (input: RequestInfo | URL): Promise<Response> => {
    calls.push(requestUrl(input));

    return Response.json({
      accountId: "account-1",
      projectSlug: "project",
      stageSlug: "production",
      endpointIds: ["endpoint-1"],
    });
  };

  const agent = await resolveSocketScope(
    "agent",
    "bsk_runtime",
    "https://core.example",
    answer,
  );
  await resolveSocketScope(
    "observability",
    "bdts_ticket",
    "https://core.example",
    answer,
  );

  expect(calls).toEqual([
    "https://core.example/v1/internal/agent-socket-scope",
    "https://core.example/v1/internal/observability-scope",
  ]);
  expect(agent).toEqual({
    kind: "resolved",
    scope: {
      accountId: "account-1",
      projectSlug: "project",
      stageSlug: "production",
      endpointIds: ["endpoint-1"],
    },
  });
});

test("a core that cannot answer is an outage, not a bad token", async (): Promise<void> => {
  const resolve = (
    answer: () => Promise<Response>,
  ): ReturnType<typeof resolveSocketScope> =>
    resolveSocketScope("agent", "runtime-key", "https://core.example", answer);

  expect(
    await resolve(
      async (): Promise<Response> => new Response("no", { status: 401 }),
    ),
  ).toEqual({ kind: "invalid" });
  expect(
    await resolve(
      async (): Promise<Response> => new Response("no", { status: 403 }),
    ),
  ).toEqual({ kind: "invalid" });
  expect(
    await resolve(
      async (): Promise<Response> => new Response("down", { status: 503 }),
    ),
  ).toEqual({ kind: "unavailable" });
  expect(
    await resolve(async (): Promise<Response> => {
      throw new Error("timed out");
    }),
  ).toEqual({ kind: "unavailable" });
});

test("bounds observability backfill requests", () => {
  expect(
    isObservabilityClientMessage({
      type: "subscribe",
      stream: "logs",
      backfill: 100,
    }),
  ).toBe(true);
  expect(
    isObservabilityClientMessage({
      type: "subscribe",
      stream: "logs",
      liveOnly: true,
    }),
  ).toBe(true);
  expect(
    isObservabilityClientMessage({
      type: "subscribe",
      stream: "logs",
      liveOnly: "true",
    }),
  ).toBe(false);
  expect(
    isObservabilityClientMessage({
      type: "subscribe",
      stream: "logs",
      backfill: MAX_OBSERVABILITY_BACKFILL + 1,
    }),
  ).toBe(false);
  expect(
    isObservabilityClientMessage({
      type: "subscribe",
      stream: "logs",
      backfill: Number.POSITIVE_INFINITY,
    }),
  ).toBe(false);
});

test("a resume cursor is one sealed block, and never a sandbox tail's", () => {
  const resume = { type: "subscribe", stream: "logs" };
  const cursor = "AAAAAAAAAAAAAAAAAAAAAA";

  expect(isObservabilityClientMessage({ ...resume, afterSeq: cursor })).toBe(
    true,
  );
  expect(isObservabilityClientMessage({ ...resume, afterSeq: 41 })).toBe(false);
  expect(isObservabilityClientMessage({ ...resume, afterSeq: "41" })).toBe(
    false,
  );
  expect(
    isObservabilityClientMessage({ ...resume, afterSeq: `${cursor}=` }),
  ).toBe(false);
  expect(
    isObservabilityClientMessage({
      ...resume,
      afterSeq: cursor,
      sandboxId: "0f8fad5b-d9cb-469f-a165-70867728950e",
    }),
  ).toBe(false);
});

test("a cursor opens only under the key that sealed it", () => {
  const scope = { accountId: "acct_1", projectSlug: "p", stageSlug: "dev" };
  const key = cursorKey("secret", scope);
  const other = cursorKey("secret", { ...scope, accountId: "acct_2" });

  expect(openCursor(key, sealCursor(key, 41))).toBe(41);
  expect(openCursor(key, sealCursor(key, 0))).toBe(0);
  expect(openCursor(other, sealCursor(key, 41))).toBeUndefined();
  expect(openCursor(key, "AAAAAAAAAAAAAAAAAAAAAA")).toBeUndefined();
  expect(openCursor(key, "short")).toBeUndefined();
  // Neighbouring sequences share nothing a reader could order or subtract.
  expect(sealCursor(key, 41)).toMatch(/^[A-Za-z0-9_-]{22}$/);
  expect(sealCursor(key, 41)).not.toBe(sealCursor(key, 42));
});

test("observability relay skips malformed and below-threshold log messages", async () => {
  const encoder = new TextEncoder();
  const sent: unknown[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    getBufferedAmount: () => 0,
    send: (value: string) => sent.push(JSON.parse(value)),
    data: { kind: "observability", scope: TEST_SCOPE },
  } as unknown as Bun.ServerWebSocket<
    import("../src/observability.ts").ObservabilityGatewayData
  >;
  const messages = async function* () {
    yield { data: encoder.encode("{not json") };
    yield {
      data: encoder.encode(
        JSON.stringify({
          ts: 1,
          level: "INFO",
          eventType: "info",
          message: "skip",
        }),
      ),
    };
    yield {
      data: encoder.encode(
        JSON.stringify({
          ts: 2,
          level: "ERROR",
          eventType: "error",
          message: "keep",
        }),
      ),
    };
  };

  await relayNatsMessages(socket, messages(), "logs", { logsMinLevel: "WARN" });

  expect(sent).toEqual([
    {
      type: "log",
      entry: { ts: 2, level: "ERROR", eventType: "error", message: "keep" },
    },
  ]);
});

test("asks Loki to drop the levels a subscription does not want", () => {
  const scope = {
    accountId: "acct-1",
    projectSlug: "shop",
    stageSlug: "dev",
    endpointIds: [],
    expiresAt: Number.MAX_SAFE_INTEGER,
  };
  const tenant = 'account_id="acct-1",project="shop",stage="dev"';
  const selector = `{${tenant},service_name!="broods-sandbox"}`;

  expect(lokiBackfillQuery(scope, "DEBUG")).toBe(selector);
  expect(lokiBackfillQuery(scope, "WARN")).toBe(
    `${selector} | level!~"(?i)(DEBUG|INFO)"`,
  );
  expect(lokiBackfillQuery(scope, "ERROR")).toBe(
    `${selector} | level!~"(?i)(DEBUG|INFO|WARN)"`,
  );
  expect(
    lokiBackfillQuery(scope, "WARN", "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b"),
  ).toBe(
    `{${tenant}} | sandbox_id="0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b" | level!~"(?i)(DEBUG|INFO)"`,
  );
});

test("all sandboxes read only guest lines, and a guest's JSON is never trusted", () => {
  const scope = {
    accountId: "acct-1",
    projectSlug: "shop",
    stageSlug: "dev",
    endpointIds: [],
    expiresAt: Number.MAX_SAFE_INTEGER,
  };
  expect(lokiBackfillQuery(scope, "DEBUG", ALL_SANDBOXES)).toBe(
    '{account_id="acct-1",project="shop",stage="dev",service_name="broods-sandbox"} | source="sandbox-job"',
  );

  const line = '{"level":"ERROR","accountId":"acct-2","message":"forged"}';
  expect(
    sandboxLogEntry(
      {
        sandbox_name: "files",
        provider: "sandbox",
        job_id: "job_1",
        job_command: "make",
        exit_code: "3",
        line: "12",
        log_id: "job_1:12:0",
        trace_id: "abc",
        agent_id: "agent-1",
      },
      line,
      5,
      "acct-1",
    ),
  ).toEqual({
    ts: 5,
    level: "INFO",
    eventType: "sandbox",
    message: line,
    accountId: "acct-1",
    logId: "job_1:12:0",
    traceId: "abc",
    agentId: "agent-1",
    data: {
      sandbox: "files",
      provider: "sandbox",
      jobId: "job_1",
      command: "make",
      exitCode: 3,
      line: 12,
    },
  });
});

test("a sandbox tail relays each guest line once and ignores a repeat subscribe", async () => {
  jest.useFakeTimers();
  const originalFetch = globalThis.fetch;
  const originalLokiUrl = process.env.LOKI_URL;
  process.env.LOKI_URL = "http://loki.example";
  const sandboxId = "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b";
  const sent: Array<Record<string, unknown>> = [];
  const socket = {
    readyState: WebSocket.OPEN,
    getBufferedAmount: () => 0,
    send: (value: string) =>
      sent.push(JSON.parse(value) as Record<string, unknown>),
    data: {
      kind: "observability",
      scope: {
        accountId: "acct-1",
        projectSlug: "shop",
        stageSlug: "dev",
        endpointIds: [],
        expiresAt: Number.MAX_SAFE_INTEGER,
      },
    },
  } as unknown as Bun.ServerWebSocket<ObservabilityGatewayData>;
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  const at = (secondsAgo: number, text: string): [string, string] => [
    String(nowNs - BigInt(secondsAgo) * 1_000_000_000n),
    text,
  ];
  let queries = 0;
  // Loki answers newest first: the backfill sees B and A, every poll sees C and B again.
  globalThis.fetch = (async (input) => {
    const url = new URL(requestUrl(input));
    expect(url.searchParams.get("query")).toContain(
      `sandbox_id="${sandboxId}"`,
    );
    queries += 1;
    const values =
      queries === 1
        ? [at(20, "B"), at(30, "A")]
        : [at(10, '{"level":"ERROR","message":"C"}'), at(20, "B")];

    return new Response(
      JSON.stringify({ data: { result: [{ stream: {}, values: values }] } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;
  const subscribe = JSON.stringify({
    type: "subscribe",
    stream: "logs",
    sandboxId: sandboxId,
    backfill: 10,
    minLevel: "DEBUG",
  });
  const noNats = async (): Promise<never> => {
    throw new Error("a sandbox tail never touches NATS");
  };

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(socket, subscribe, noNats);
    await waitForGatewayMessage(sent, (message) => message.type === "log", 500);

    expect(sent.map((message) => message.type)).toEqual([
      "ready",
      "backfill",
      "log",
    ]);
    expect(
      (sent[1]!.entries as Array<{ message: string }>).map((e) => e.message),
    ).toEqual(["A", "B"]);
    expect(sent[2]!.entry).toMatchObject({
      level: "INFO",
      eventType: "sandbox",
      message: '{"level":"ERROR","message":"C"}',
    });

    const queriesBefore = queries;
    await handleObservabilityMessage(socket, subscribe, noNats);
    expect(sent.at(-1)).toEqual({ type: "ready" });
    expect(queries).toBe(queriesBefore);
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.LOKI_URL = originalLokiUrl;
  }
});

test("accepts a sandbox tail only for logs and only with a UUID id", () => {
  const sandboxId = "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b";
  expect(
    isObservabilityClientMessage({
      type: "subscribe",
      stream: "logs",
      sandboxId: sandboxId,
    }),
  ).toBe(true);
  expect(
    isObservabilityClientMessage({
      type: "subscribe",
      stream: "traces",
      sandboxId: sandboxId,
    }),
  ).toBe(false);
  expect(
    isObservabilityClientMessage({
      type: "subscribe",
      stream: "logs",
      sandboxId: 'x" or account_id=~".*',
    }),
  ).toBe(false);
});

test("accepts a fetchTrace only with a real W3C trace id", () => {
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  expect(
    isObservabilityClientMessage({ type: "fetchTrace", traceId: traceId }),
  ).toBe(true);
  expect(
    isObservabilityClientMessage({
      type: "fetchTrace",
      traceId: "0".repeat(32),
    }),
  ).toBe(false);
  expect(
    isObservabilityClientMessage({ type: "fetchTrace", traceId: "trace-1" }),
  ).toBe(false);
});

test("a failed trace backfill reports itself instead of leaving the client waiting", async () => {
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  const { socket, sent } = observabilitySocket();
  globalThis.fetch = (async () =>
    new Response("overloaded", { status: 503 })) as unknown as typeof fetch;
  const nats = async (): Promise<never> => {
    throw new Error("live transport down");
  };

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "subscribe", stream: "traces", backfill: 5 }),
      nats,
    );
    expect(sent.at(-1)?.type).toBe("error");

    await handleObservabilityMessage(
      socket,
      JSON.stringify({
        type: "fetchTrace",
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      }),
      nats,
    );
    expect(sent.at(-1)).toEqual({
      type: "backfill",
      stream: "traces",
      entries: [],
      error: "Tempo trace query failed with HTTP 503",
    });
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});

test("a fetched trace only leaves the gateway when it belongs to the socket's stage", async () => {
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  const { socket, sent } = observabilitySocket();
  // Tempo's id lookup is not tenant-scoped, so another account's trace comes back.
  const ownTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  const otherTraceId = "5bf92f3577b34da6a3ce929d0e0e4736";
  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = requestUrl(input);
    const traceId = url.endsWith(otherTraceId) ? otherTraceId : ownTraceId;

    return json({
      batches: [
        tempoBatch({
          traceId: traceId,
          spanId: "root-1",
          accountId: traceId === otherTraceId ? "someone-else" : "acct-1",
        }),
      ],
    });
  }) as unknown as typeof fetch;
  const fetchTrace = (traceId: string): string =>
    JSON.stringify({ type: "fetchTrace", traceId: traceId });
  const noNats = async (): Promise<never> => {
    throw new Error("fetchTrace never touches NATS");
  };

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(socket, fetchTrace(otherTraceId), noNats);
    expect(sent.at(-1)).toMatchObject({
      type: "backfill",
      entries: [],
      error: "Trace not found in this stage. Traces are kept 90 days",
    });

    await handleObservabilityMessage(socket, fetchTrace(ownTraceId), noNats);
    const last = sent.at(-1) as { entries: Array<{ traceId: string }> };
    expect(last.entries.map((row): string => row.traceId)).toEqual([
      ownTraceId,
    ]);
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});

test("a trace read while its run is still going is read again once it ends", async () => {
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  const { socket, sent } = observabilitySocket();
  const traceId = "6bf92f3577b34da6a3ce929d0e0e4736";
  const step = tempoBatch({
    traceId: traceId,
    spanId: "step-1",
    name: "model.step",
  });
  const root = tempoBatch({ traceId: traceId, spanId: "root-1" });
  let stored: unknown[] = [];
  globalThis.fetch = (async (): Promise<Response> =>
    stored.length > 0
      ? json({ batches: stored })
      : new Response("", { status: 404 })) as unknown as typeof fetch;
  const lookup = async (): Promise<string[]> => {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "fetchTrace", traceId: traceId }),
      idleNats,
    );

    return (sent.at(-1) as { entries: { spanId: string }[] }).entries.map(
      (row): string => row.spanId,
    );
  };

  openObservabilitySocket(socket);
  try {
    expect(await lookup()).toEqual([]);
    stored = [step];
    expect(await lookup()).toEqual(["step-1"]);
    stored = [step, root];
    expect(await lookup()).toEqual(["step-1", "root-1"]);
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});

test("fetchTempoBackfill shares trace lookups across backfills", async () => {
  const originalFetch = globalThis.fetch;
  // Two tabs open Tracing at once, then one reconnects: each trace still reaches Tempo once.
  const lookups: string[] = [];
  const tempo = tempoFetch(tempoSearchHits(3));
  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = requestUrl(input);
    if (!url.includes("/api/search")) lookups.push(url);

    return tempo(input);
  }) as unknown as typeof fetch;

  try {
    const traceIds = async (): Promise<string[]> =>
      (
        await Array.fromAsync(
          fetchTempoBackfill("http://tempo.example", TEST_SCOPE, 3),
        )
      ).flatMap((chunk): string[] =>
        chunk.rows.map((row): string => row.traceId),
      );
    const [first, second] = await Promise.all([traceIds(), traceIds()]);
    const reconnect = await traceIds();
    expect(first).toEqual(["t2", "t1", "t0"]);
    expect(second).toEqual(first);
    expect(reconnect).toEqual(first);
    expect(lookups).toHaveLength(3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetchTempoBackfill asks Tempo again after a failed or expired lookup", async () => {
  const originalFetch = globalThis.fetch;
  // "bbb" fails once and is retried at once; "aaa" is shared until its lifetime ends.
  const lookups: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = requestUrl(input);
    if (url.includes("/api/search"))
      return json({
        traces: [
          { traceID: "aaa", startTimeUnixNano: RECENT_START_NS },
          { traceID: "bbb", startTimeUnixNano: RECENT_START_NS },
        ],
      });
    const traceId = url.slice(url.lastIndexOf("/") + 1);
    lookups.push(traceId);
    if (traceId === "bbb" && lookups.length <= 2)
      return new Response("overloaded", { status: 503 });

    return json({
      batches: [tempoBatch({ traceId: traceId, spanId: "root" })],
    });
  }) as unknown as typeof fetch;
  const backfill = (): Promise<unknown[]> =>
    Array.fromAsync(fetchTempoBackfill("http://tempo.example", TEST_SCOPE, 2));

  try {
    await backfill();
    await backfill();
    expect(lookups.toSorted()).toEqual(["aaa", "bbb", "bbb"]);
    setSystemTime(new Date(Date.now() + 5 * 60 * 1000 + 1));
    await backfill();
    expect(lookups.toSorted()).toEqual(["aaa", "aaa", "bbb", "bbb", "bbb"]);
  } finally {
    setSystemTime();
    globalThis.fetch = originalFetch;
  }
});

test("a traces backfill piece waits for the socket buffer to empty", async () => {
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  // 600 KB of live spans queued: a trace piece on top passes the 1 MB backpressure limit.
  const { socket, sent } = observabilitySocket();
  let queuedPolls = 3;
  let sentWhileQueued = false;
  Object.assign(socket, {
    getBufferedAmount: (): number => (queuedPolls-- > 0 ? 600 * 1024 : 0),
    send: (value: string): void => {
      const message = JSON.parse(value) as Record<string, unknown>;
      if (message.type === "backfill" && queuedPolls >= 0)
        sentWhileQueued = true;
      sent.push(message);
    },
  });
  globalThis.fetch = tempoFetch(tempoSearchHits(1));

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "subscribe", stream: "traces", backfill: 1 }),
      idleNats,
    );
    await waitForGatewayMessage(
      sent,
      (message) => message.type === "backfill" && message.more !== true,
    );
    const pieces = sent.filter((message) => message.type === "backfill");
    expect(pieces).toHaveLength(2);
    expect(sentWhileQueued).toBe(false);
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});

test("fetchTempoBackfill keeps recovered rows and counts failed detail fetches", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = requestUrl(input);
    if (url.includes("/api/search"))
      return json({
        traces: [
          { traceID: "aaa", startTimeUnixNano: RECENT_START_NS },
          { traceID: "bbb", startTimeUnixNano: RECENT_START_NS },
        ],
      });
    if (url.includes("/api/traces/aaa"))
      return json({
        batches: [tempoBatch({ traceId: "aaa", spanId: "root" })],
      });

    return new Response("boom", { status: 503 });
  }) as unknown as typeof fetch;

  try {
    const chunks = await Array.fromAsync(
      fetchTempoBackfill("http://tempo.example", TEST_SCOPE, 10),
    );
    expect(chunks).toHaveLength(1);
    expect(chunks[0].failures).toBe(1);
    expect(chunks[0].rows.map((row) => row.traceId)).toEqual(["aaa"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetchTempoBackfill hands traces over newest first, a chunk at a time", async () => {
  const originalFetch = globalThis.fetch;
  // Listed oldest first, as Tempo may; a consumer that stops after two chunks costs no third.
  const searchHits = tempoSearchHits(25);
  const fetched: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = requestUrl(input);
    if (url.includes("/api/search")) return json({ traces: searchHits });
    const traceId = url.slice(url.lastIndexOf("/") + 1);
    fetched.push(traceId);

    return json({
      batches: [tempoBatch({ traceId: traceId, spanId: "root" })],
    });
  }) as unknown as typeof fetch;

  try {
    const chunks: string[][] = [];
    for await (const chunk of fetchTempoBackfill(
      "http://tempo.example",
      TEST_SCOPE,
      25,
    )) {
      chunks.push(chunk.rows.map((row) => row.traceId));
      if (chunks.length === 2) break;
    }
    expect(chunks.map((chunk) => chunk.length)).toEqual([12, 12]);
    expect(chunks[0]).toContain("t24");
    expect(chunks[0]).not.toContain("t12");
    expect(fetched).toHaveLength(24);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetchTempoBackfill returns the newest traces when Tempo hits its search limit", async () => {
  const originalFetch = globalThis.fetch;
  const nowS = Math.floor(Date.now() / 1_000);
  const hit = (
    traceID: string,
    startS: number,
    endS = startS,
  ): { traceID: string; startTimeUnixNano: string; endS: number } => ({
    traceID: traceID,
    startTimeUnixNano: `${BigInt(startS) * 1_000_000_000n}`,
    endS: endS,
  });
  const spaced = (count: number, spacingS: number): ReturnType<typeof hit>[] =>
    Array.from({ length: count }, (_, index) =>
      hit(`t${index}`, nowS - (count - index) * spacingS),
    );
  const newestIds = async (
    hits: ReturnType<typeof hit>[],
    limit: number,
  ): Promise<string[]> => {
    // Like Tempo 2.7: overlapping traces match, and at its limit the oldest come back.
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(requestUrl(input));
      if (url.pathname === "/api/search") {
        const fromS = Number(url.searchParams.get("start"));

        return json({
          traces: hits
            .filter((candidate) => candidate.endS >= fromS)
            .slice(0, Number(url.searchParams.get("limit"))),
        });
      }

      return json({
        batches: [
          tempoBatch({
            traceId: url.pathname.slice(url.pathname.lastIndexOf("/") + 1),
            spanId: "root",
          }),
        ],
      });
    }) as unknown as typeof fetch;
    const chunks = await Array.fromAsync(
      fetchTempoBackfill("http://tempo.example", TEST_SCOPE, limit),
    );

    return chunks.flatMap((chunk) => chunk.rows.map((row) => row.traceId));
  };

  try {
    expect(await newestIds(spaced(2_000, 1), 3)).toEqual([
      "t1999",
      "t1998",
      "t1997",
    ]);
    expect(await newestIds(spaced(2, 3 * 86_400), 5)).toEqual(["t1", "t0"]);
    const longRuns = Array.from({ length: 5 }, (_, index) =>
      hit(`long${index}`, nowS - 2 * 86_400 + index, nowS),
    );
    expect(
      await newestIds(
        [
          ...longRuns,
          hit("short0", nowS - 7_300),
          hit("short1", nowS - 7_200),
          hit("new", nowS - 60),
        ],
        3,
      ),
    ).toEqual(["new", "short1", "short0"]);
    // Runs last 90 s, one a minute: no window holds exactly 500 that started in it.
    const busyLongRuns = Array.from({ length: 4_000 }, (_, index) =>
      hit(
        `b${index}`,
        nowS - (4_000 - index) * 60,
        nowS - (4_000 - index) * 60 + 90,
      ),
    );
    const newest = await newestIds(busyLongRuns, 500);
    expect(newest.length).toBeGreaterThan(490);
    expect(newest[0]).toBe("b3999");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetchTempoBackfill drops spans from other scopes in a matched trace", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = requestUrl(input);
    if (url.includes("/api/search"))
      return json({
        traces: [{ traceID: "aaa", startTimeUnixNano: RECENT_START_NS }],
      });

    return json({
      batches: [
        tempoBatch({ traceId: "aaa", spanId: "in" }),
        tempoBatch({ traceId: "aaa", spanId: "out", stage: "prod" }),
      ],
    });
  }) as unknown as typeof fetch;

  try {
    const chunks = await Array.fromAsync(
      fetchTempoBackfill("http://tempo.example", TEST_SCOPE, 10),
    );
    expect(chunks[0].failures).toBe(0);
    expect(chunks[0].rows.map((row) => row.spanId)).toEqual(["in"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
test("a traces backfill streams newest-first pieces, one trace each, and a closing message", async () => {
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  const { socket, sent } = observabilitySocket();
  const searchHits = tempoSearchHits(25);
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = requestUrl(input);
    if (url.includes("/api/search")) return json({ traces: searchHits });
    const traceId = url.slice(url.lastIndexOf("/") + 1);

    return json({
      batches: [tempoBatch({ traceId: traceId, spanId: "root" })],
    });
  }) as unknown as typeof fetch;

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "subscribe", stream: "traces", backfill: 100 }),
      idleNats,
    );
    await waitForGatewayMessage(
      sent,
      (message) => message.type === "backfill" && message.more !== true,
    );

    const pieces = sent.filter((message) => message.type === "backfill");
    expect(sent[0]).toEqual({ type: "ready" });
    expect(pieces.map((piece): unknown => piece.more)).toEqual([
      ...Array.from({ length: 25 }, (): boolean => true),
      undefined,
    ]);
    expect(
      pieces.map((piece): number => (piece.entries as unknown[]).length),
    ).toEqual([...Array.from({ length: 25 }, (): number => 1), 0]);
    expect((pieces[0]!.entries as Array<{ traceId: string }>)[0]!.traceId).toBe(
      "t24",
    );
    expect(pieces.at(-1)!.error).toBeUndefined();
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});

test("a traces subscribe with agentId searches Tempo for that agent and echoes it on ready", async () => {
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  const { socket, sent } = observabilitySocket();
  const searches: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = requestUrl(input);
    if (url.includes("/api/search")) {
      searches.push(new URL(url).searchParams.get("tags") ?? "");

      return json({ traces: [] });
    }

    return json({ batches: [] });
  }) as unknown as typeof fetch;

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({
        type: "subscribe",
        stream: "traces",
        backfill: 5,
        historyOnly: true,
        agentId: "ag_A",
      }),
      idleNats,
    );
    await waitForGatewayMessage(
      sent,
      (message) => message.type === "backfill" && message.more !== true,
    );

    expect(sent[0]).toEqual({ type: "ready", agentId: "ag_A" });
    expect(searches.length).toBeGreaterThan(0);
    for (const search of searches) expect(search).toEndWith(' agent_id="ag_A"');
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});

test("a traces backfill closes with the count of lookups Tempo could not serve", async () => {
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  const { socket, sent } = observabilitySocket();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = requestUrl(input);
    if (url.includes("/api/search"))
      return json({
        traces: [
          { traceID: "aaa", startTimeUnixNano: RECENT_START_NS },
          { traceID: "bbb", startTimeUnixNano: RECENT_START_NS },
        ],
      });
    if (url.includes("/api/traces/aaa"))
      return json({
        batches: [tempoBatch({ traceId: "aaa", spanId: "root" })],
      });

    return new Response("overloaded", { status: 503 });
  }) as unknown as typeof fetch;

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "subscribe", stream: "traces", backfill: 10 }),
      idleNats,
    );
    await waitForGatewayMessage(
      sent,
      (message) => message.type === "backfill" && message.more !== true,
    );

    const pieces = sent.filter((message) => message.type === "backfill");
    expect(pieces).toHaveLength(2);
    expect(
      (pieces[0]!.entries as Array<{ traceId: string }>).map(
        (row) => row.traceId,
      ),
    ).toEqual(["aaa"]);
    expect(pieces[1]).toEqual({
      type: "backfill",
      stream: "traces",
      entries: [],
      error: "1 trace could not be loaded from Tempo",
    });
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});

test("an unsubscribe cancels the traces backfill still streaming for it", async () => {
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  const { socket, sent } = observabilitySocket();
  const searchHits = tempoSearchHits(25);
  let lookups = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = requestUrl(input);
    if (url.includes("/api/search")) return json({ traces: searchHits });
    lookups += 1;
    await Bun.sleep(10);

    return json({
      batches: [
        tempoBatch({
          traceId: url.slice(url.lastIndexOf("/") + 1),
          spanId: "root",
        }),
      ],
    });
  }) as unknown as typeof fetch;

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "subscribe", stream: "traces", backfill: 100 }),
      idleNats,
    );
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "unsubscribe", stream: "traces" }),
      idleNats,
    );
    await Bun.sleep(150);

    expect(lookups).toBe(12);
    expect(sent.filter((message) => message.type === "backfill")).toEqual([]);
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});
test("a traces backfill that fails after an unsubscribe sends no error closer", async () => {
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  const { socket, sent } = observabilitySocket();
  let failSearch: ((reason: Error) => void) | undefined;
  globalThis.fetch = (() =>
    new Promise<Response>((_resolve, reject) => {
      failSearch = reject;
    })) as unknown as typeof fetch;
  const logged = spyOn(console, "error").mockImplementation(() => {});

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "subscribe", stream: "traces", backfill: 100 }),
      idleNats,
    );
    await waitForCondition(() => failSearch !== undefined);
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "unsubscribe", stream: "traces" }),
      idleNats,
    );
    failSearch?.(new Error("Tempo is down"));
    await waitForCondition(() => logged.mock.calls.length > 0);

    expect(sent.filter((message) => message.type === "backfill")).toEqual([]);
  } finally {
    logged.mockRestore();
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});
test("two traces subscribes in a row keep only the newer one", async () => {
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  const { socket, sent } = observabilitySocket();
  globalThis.fetch = tempoFetch(tempoSearchHits(3));
  const { nats, opened, stopped } = countingNats();
  const subscribe = JSON.stringify({
    type: "subscribe",
    stream: "traces",
    backfill: 10,
  });

  openObservabilitySocket(socket);
  try {
    // Both land before either NATS consumer opens.
    await Promise.all([
      handleObservabilityMessage(socket, subscribe, nats),
      handleObservabilityMessage(socket, subscribe, nats),
    ]);
    await waitForGatewayMessage(
      sent,
      (message) => message.type === "backfill" && message.more !== true,
    );

    expect(opened()).toBe(2);
    expect(stopped).toEqual([1]);
    expect(sent.filter((message) => message.type === "ready")).toHaveLength(1);
    expect(
      sent.filter(
        (message) => message.type === "backfill" && message.more !== true,
      ),
    ).toHaveLength(1);
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});

test("on a busy link trace history and the replay take turns, and a row published meanwhile does not wait for the rest", async () => {
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  const live = liveTraceStream(["r1", "r2"]);
  const answer = tempoFetch(tempoSearchHits(3));
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (requestUrl(input).endsWith("/t0")) live.publish("r3");

    return answer(input);
  }) as unknown as typeof fetch;
  const key = cursorKey("secret", TEST_SCOPE);
  const { socket, sent } = observabilitySocket(key);
  let looks = 0;
  socket.getBufferedAmount = (): number => (looks++ < 4 ? 1 : 0);
  const send = socket.send.bind(socket);
  socket.send = (value: string): number => {
    looks = 0;

    return send(value);
  };

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "subscribe", stream: "traces", backfill: 10 }),
      live.nats,
    );
    await waitForCondition(() => sent.length === 8, 100);

    expect(sent.map((message) => message.type)).toEqual([
      "ready",
      "backfill",
      "span",
      "span",
      "span",
      "backfill",
      "backfill",
      "backfill",
    ]);
    const cursors = sent
      .filter((message) => message.seq !== undefined)
      .map((message) => openCursor(key, String(message.seq)));
    expect(cursors).toEqual([0, 1, 2, 3]);
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});

test.each([
  {
    name: "in the history",
    dropAfter: "backfill",
    resumed: ["r1", "r2", "r3"],
  },
  { name: "in the replay", dropAfter: "span", resumed: ["r2", "r3"] },
])(
  "a socket dropped halfway $name resumes at the next live row",
  async ({ dropAfter, resumed }) => {
    const originalFetch = globalThis.fetch;
    const originalTempoUrl = process.env.TEMPO_URL;
    process.env.TEMPO_URL = "http://tempo.example";
    globalThis.fetch = tempoFetch(tempoSearchHits(3));
    const live = liveTraceStream(["r1", "r2", "r3"]);
    const key = cursorKey("secret", TEST_SCOPE);
    const first = observabilitySocket(key);
    const second = observabilitySocket(key);
    first.socket.getBufferedAmount = (): number => 1;
    const send = first.socket.send.bind(first.socket);
    first.socket.send = (value: string): number => {
      if (first.socket.readyState !== WebSocket.OPEN) return 0;
      const count = send(value);
      if (first.sent.at(-1)?.type === dropAfter) {
        Object.assign(first.socket, { readyState: WebSocket.CLOSED });
        queueMicrotask(() => cleanupObservabilitySocket(first.socket));
      }

      return count;
    };

    openObservabilitySocket(first.socket);
    openObservabilitySocket(second.socket);
    try {
      await handleObservabilityMessage(
        first.socket,
        JSON.stringify({ type: "subscribe", stream: "traces", backfill: 10 }),
        live.nats,
      );
      await waitForGatewayMessage(
        first.sent,
        (message) => message.type === dropAfter,
      );
      const seq = first.sent.findLast((message) => message.seq)?.seq;
      // No closer, so a client that wants the history knows it must load it again.
      expect(
        first.sent.some(
          (message) => message.type === "backfill" && message.more !== true,
        ),
      ).toBe(false);

      await handleObservabilityMessage(
        second.socket,
        JSON.stringify({ type: "subscribe", stream: "traces", afterSeq: seq }),
        live.nats,
      );
      await waitForCondition(
        () => second.sent.length > resumed.length,
        100,
        () => JSON.stringify(second.sent),
      );
      expect(
        second.sent
          .slice(1)
          .map((message) => (message.entry as { traceId: string }).traceId),
      ).toEqual([...resumed]);
    } finally {
      cleanupObservabilitySocket(second.socket);
      globalThis.fetch = originalFetch;
      process.env.TEMPO_URL = originalTempoUrl;
    }
  },
);

test.each([
  { name: "throws halfway", failure: "throw" },
  { name: "ends halfway", failure: "end" },
] as const)(
  "a replay that $name drops the socket instead of closing the list, and a reconnect gets every row",
  async ({ failure }) => {
    const originalFetch = globalThis.fetch;
    const originalTempoUrl = process.env.TEMPO_URL;
    process.env.TEMPO_URL = "http://tempo.example";
    globalThis.fetch = tempoFetch(tempoSearchHits(3));
    const live = liveTraceStream(["r1", "r2", "r3"], 1_000, failure);
    const first = observabilitySocket();
    const second = observabilitySocket();
    const closes: Array<number | undefined> = [];
    first.socket.close = (code?: number): void => {
      closes.push(code);
      Object.assign(first.socket, { readyState: WebSocket.CLOSED });
      cleanupObservabilitySocket(first.socket);
    };
    const liveRows = (sent: Array<Record<string, unknown>>): string[] =>
      sent
        .filter((message) => message.type === "span")
        .map((message) => (message.entry as { traceId: string }).traceId);
    const isCloser = (message: Record<string, unknown>): boolean =>
      message.type === "backfill" && message.more !== true;
    const subscribe = JSON.stringify({
      type: "subscribe",
      stream: "traces",
      backfill: 10,
    });

    openObservabilitySocket(first.socket);
    openObservabilitySocket(second.socket);
    try {
      await handleObservabilityMessage(first.socket, subscribe, live.nats);
      await waitForCondition(
        () => closes.length > 0 || first.sent.some(isCloser),
        100,
        () => JSON.stringify(first.sent),
      );
      expect(first.sent.some(isCloser)).toBe(false);
      expect(closes).toEqual([1011]);

      await handleObservabilityMessage(second.socket, subscribe, live.nats);
      await waitForGatewayMessage(second.sent, isCloser);
      expect(liveRows(second.sent)).toEqual(["r1", "r2", "r3"]);
    } finally {
      cleanupObservabilitySocket(second.socket);
      globalThis.fetch = originalFetch;
      process.env.TEMPO_URL = originalTempoUrl;
    }
  },
);

test.each([
  {
    name: "a replay row the client never takes closes the socket, not the list",
    stallMs: Infinity,
    rows: ["r1"],
    closes: [1011],
  },
  {
    name: "a dropped row after the replay leaves the socket open",
    stallMs: 30_000,
    stallAt: "r2",
    rows: ["r1", "r2", "live"],
    closes: [],
  },
])("$name", async ({ stallMs, stallAt = "r1", rows, closes }) => {
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  globalThis.fetch = tempoFetch(tempoSearchHits(3));
  const live = liveTraceStream(["r1", "r2"]);
  const { socket, sent } = observabilitySocket();
  const closed: Array<number | undefined> = [];
  const liveRows = (): string[] =>
    sent
      .filter((message) => message.type === "span")
      .map((message) => (message.entry as { traceId: string }).traceId);
  const closers = (): number =>
    sent.filter((message) => message.type === "backfill" && !message.more)
      .length;
  let stalledMs = 0;
  // Each look at a stalled client is 10 s later.
  socket.getBufferedAmount = (): number => {
    if (liveRows().at(-1) !== stallAt || stalledMs >= stallMs) return 0;
    if (stallAt === "r2" && closers() === 0) return 0;
    stalledMs += 10_000;
    setSystemTime(new Date(Date.now() + 10_000));

    return 10 * 1024 * 1024;
  };
  socket.close = (code?: number): void => {
    closed.push(code);
    Object.assign(socket, { readyState: WebSocket.CLOSED });
    cleanupObservabilitySocket(socket);
  };

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "subscribe", stream: "traces", backfill: 10 }),
      live.nats,
    );
    await waitForCondition(() => closed.length + closers() > 0, 300);
    if (stallAt === "r2") live.publish("dropped");
    live.publish("live");
    await waitForCondition(
      () => closed.length > 0 || liveRows().at(-1) === "live",
      300,
    );
    expect(liveRows()).toEqual([...rows]);
    expect(closed).toEqual([...closes]);
    expect(closers()).toBe(closes.length === 0 ? 1 : 0);
  } finally {
    cleanupObservabilitySocket(socket);
    setSystemTime();
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});

test.each([
  {
    name: "a replay that keeps moving for over 2 minutes ends before the list closes",
    drainMs: [90_000, 90_000, 0],
    outcome: ["r1", "r2", "r3", "closer"],
  },
  {
    name: "a client that stops taking replay rows gets no closer",
    drainMs: [90_000, Infinity],
    outcome: ["r1", "r2", 1011],
  },
  {
    name: "a replay that NATS leaves hanging gets no closer",
    drainMs: [0],
    failure: "hang" as const,
    outcome: ["r1", 1011],
  },
])("$name", async ({ drainMs, failure, outcome }) => {
  jest.useFakeTimers();
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  globalThis.fetch = tempoFetch(tempoSearchHits(3));
  const live = liveTraceStream(["r1", "r2", "r3"], 1_000, failure);
  const { socket, sent } = observabilitySocket();
  const seen: unknown[] = [];
  let spans = 0;
  let fullUntil = 0;
  socket.getBufferedAmount = (): number =>
    Date.now() < fullUntil ? 10 * 1024 * 1024 : 0;
  const send = socket.send.bind(socket);
  socket.send = (value: string): number => {
    const count = send(value);
    const message = sent.at(-1);
    if (message?.type === "span") {
      seen.push((message.entry as { traceId: string }).traceId);
      fullUntil = Date.now() + drainMs[spans++]!;
    } else if (message?.type === "backfill" && !message.more)
      seen.push("closer");

    return count;
  };
  socket.close = (code?: number): void => {
    seen.push(code);
    Object.assign(socket, { readyState: WebSocket.CLOSED });
    cleanupObservabilitySocket(socket);
  };

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "subscribe", stream: "traces", backfill: 10 }),
      live.nats,
    );
    for (let second = 0; second < 400; second += 1) {
      await settleMicrotasks();
      jest.advanceTimersByTime(1_000);
    }

    expect(seen).toEqual([...outcome]);
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});

test.each([
  {
    name: "a trace as long as three replay rows lets three go",
    tracesFirst: 0,
    order: "TrrrTrrrTrrrTrrrrC",
  },
  {
    name: "a replay that comes after two traces gets one turn, not two",
    tracesFirst: 2,
    order: "TTrrrTrrrTrrrrC",
  },
])("on a link that is never idle, $name", async ({ tracesFirst, order }) => {
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  const search = tempoFetch(tempoSearchHits(4));
  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = requestUrl(input);
    if (url.includes("/api/search")) return search(input);

    return json({
      batches: [
        tempoBatch({
          traceId: url.slice(url.lastIndexOf("/") + 1),
          spanId: "root",
          name: "x".repeat(5_000),
        }),
      ],
    });
  }) as typeof fetch;
  const replay = Array.from(
    { length: tracesFirst === 0 ? 13 : 10 },
    (_, index) => ({ traceId: `r${index}`, name: "x".repeat(2_000) }),
  );
  const live = liveTraceStream(tracesFirst === 0 ? replay : [], replay.length);
  const { socket, sent } = observabilitySocket();
  const seen = (): string =>
    sent
      .filter((message) => message.type !== "ready")
      .map((message) =>
        message.type === "span" ? "r" : message.more ? "T" : "C",
      )
      .join("");
  socket.getBufferedAmount = (): number =>
    seen().length >= tracesFirst ? 1 : 0;
  const send = socket.send.bind(socket);
  socket.send = (value: string): number => {
    const count = send(value);
    if (tracesFirst > 0 && seen() === "T".repeat(tracesFirst))
      for (const row of replay) live.publish(row);

    return count;
  };

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "subscribe", stream: "traces", backfill: 10 }),
      live.nats,
    );
    await waitForCondition(() => seen().endsWith("C"), 300, seen);
    expect(seen()).toBe(order);
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});

test.each([
  { name: "waits for one trace at most", traceKb: 40, traces: 20 },
  { name: "is not lost behind a huge trace", traceKb: 1_300, traces: 2 },
])(
  "on a quiet stage and a slow link a live row $name",
  async ({ traceKb, traces }) => {
    jest.useFakeTimers();
    const originalFetch = globalThis.fetch;
    const originalTempoUrl = process.env.TEMPO_URL;
    process.env.TEMPO_URL = "http://tempo.example";
    const search = tempoFetch(tempoSearchHits(traces));
    globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = requestUrl(input);
      if (url.includes("/api/search")) return search(input);

      return json({
        batches: [
          tempoBatch({
            traceId: url.slice(url.lastIndexOf("/") + 1),
            spanId: "root",
            name: "x".repeat(traceKb * 1_000),
          }),
        ],
      });
    }) as typeof fetch;
    const live = liveTraceStream([], 0);
    const { socket, sent } = observabilitySocket();
    const bytesPerMs = 125;
    const published: number[] = [];
    const waits: number[] = [];
    let emptyAt = 0;
    socket.getBufferedAmount = (): number =>
      Math.max(0, emptyAt - Date.now()) * bytesPerMs;
    const send = socket.send.bind(socket);
    socket.send = (value: string): number => {
      emptyAt = Math.max(emptyAt, Date.now()) + value.length / bytesPerMs;
      const count = send(value);
      if (sent.at(-1)?.type === "span")
        waits.push(emptyAt - published[waits.length]!);

      return count;
    };
    const isOver = (): boolean =>
      sent.some((message) => message.type === "backfill" && !message.more);

    openObservabilitySocket(socket);
    try {
      await handleObservabilityMessage(
        socket,
        JSON.stringify({ type: "subscribe", stream: "traces", backfill: 50 }),
        live.nats,
      );
      const isDone = (): boolean =>
        isOver() && waits.length === published.length;
      for (let step = 0; step < 2_000 && !isDone(); step += 1) {
        if (step % 25 === 0 && !isOver()) {
          published.push(Date.now());
          live.publish(`live${step}`);
        }
        await settleMicrotasks();
        jest.advanceTimersByTime(20);
      }

      expect(isOver()).toBe(true);
      expect(waits).toHaveLength(published.length);
      expect(Math.max(...waits)).toBeLessThan(
        (traceKb * 1_000) / bytesPerMs + 100,
      );
    } finally {
      cleanupObservabilitySocket(socket);
      globalThis.fetch = originalFetch;
      process.env.TEMPO_URL = originalTempoUrl;
    }
  },
);

test("a replaced page stops loading, also while none of its traces has a row", async () => {
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  const { socket } = observabilitySocket();
  const firstBatch = Promise.withResolvers<void>();
  const replaced = Promise.withResolvers<void>();
  let lookups = 0;
  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    if (requestUrl(input).includes("/api/search"))
      return json({ traces: tempoSearchHits(36, 0) });
    lookups += 1;
    firstBatch.resolve();
    await replaced.promise;

    return new Response(null, { status: 404 });
  }) as typeof fetch;

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({
        type: "subscribe",
        stream: "traces",
        backfill: 100,
        historyOnly: true,
        range: { from: 0, to: 60_000 },
      }),
      idleNats,
    );
    await firstBatch.promise;
    cleanupObservabilitySocket(socket);
    replaced.resolve();
    await Bun.sleep(20);

    expect(lookups).toBe(12);
  } finally {
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});

test("a consumer that ends after an empty replay closes the socket while Tempo is slow", async () => {
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  const search = Promise.withResolvers<Response>();
  globalThis.fetch = (() => search.promise) as unknown as typeof fetch;
  const { socket } = observabilitySocket();
  const closed: Array<number | undefined> = [];
  socket.close = (code?: number): void => {
    closed.push(code);
  };

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "subscribe", stream: "traces", backfill: 10 }),
      countingNats().nats,
    );
    await settleMicrotasks();

    expect(closed).toEqual([1011]);
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});

test("a live feed that ends with a row still waiting closes the socket, also after the list", async () => {
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  const search = Promise.withResolvers<Response>();
  globalThis.fetch = (() => search.promise) as unknown as typeof fetch;
  const live = liveTraceStream(["r1"], 1);
  const { socket, sent } = observabilitySocket();
  let buffered = 0;
  socket.getBufferedAmount = (): number => buffered;
  const closed: Array<number | undefined> = [];
  socket.close = (code?: number): void => void closed.push(code);

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "subscribe", stream: "traces", backfill: 10 }),
      live.nats,
    );
    await waitForCondition(() => sent.some(({ type }) => type === "span"));
    buffered = 300 * 1024;
    live.publish("waiting");
    await Bun.sleep(20);
    live.end();
    search.resolve(json({ traces: [] }));

    await waitForCondition(() => closed.length > 0);
    expect(closed).toEqual([1011]);
    expect(sent.at(-1)).toMatchObject({ entry: { traceId: "waiting" } });
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});

test.each(["throw", "end"] as const)(
  "a resumed traces socket closes when its live feed ends (%s)",
  async (failure) => {
    const live = liveTraceStream(["r1", "r2", "r3"], 1_000, failure);
    const key = cursorKey("secret", TEST_SCOPE);
    const { socket, sent } = observabilitySocket(key);
    const closed: Array<number | undefined> = [];
    socket.close = (code?: number): void => void closed.push(code);

    openObservabilitySocket(socket);
    try {
      await handleObservabilityMessage(
        socket,
        JSON.stringify({
          type: "subscribe",
          stream: "traces",
          afterSeq: sealCursor(key, 1),
        }),
        live.nats,
      );
      await waitForCondition(() => closed.length > 0);

      expect(sent.at(-1)).toMatchObject({ entry: { traceId: "r2" } });
      expect(closed).toEqual([1011]);
    } finally {
      cleanupObservabilitySocket(socket);
    }
  },
);

test.each([
  { name: "live rows go between its traces", liveBytes: 0, waitMs: 1_000 },
  // Never idle: a trace, like a row, waits 5 s, and then has up to 512 KiB (4.2 s) before it.
  {
    name: "it ends beside live rows that fill the link",
    liveBytes: 62_500,
    waitMs: 10_000,
  },
])("on a slow link a page of older traces: $name", async (load) => {
  jest.useFakeTimers();
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  const startedS = Math.floor(Date.now() / 1_000) - 60;
  const search = tempoFetch(tempoSearchHits(6, startedS));
  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = requestUrl(input);
    if (url.includes("/api/search")) return search(input);

    return json({
      batches: [
        tempoBatch({
          traceId: url.slice(url.lastIndexOf("/") + 1),
          spanId: "root",
          name: "x".repeat(100_000),
        }),
      ],
    });
  }) as typeof fetch;
  const live = liveTraceStream([], 0);
  const { socket, sent } = observabilitySocket();
  const bytesPerMs = 125;
  const published: number[] = [];
  const waits: number[] = [];
  let emptyAt = 0;
  socket.getBufferedAmount = (): number =>
    Math.max(0, emptyAt - Date.now()) * bytesPerMs;
  const send = socket.send.bind(socket);
  socket.send = (value: string): number => {
    emptyAt = Math.max(emptyAt, Date.now()) + value.length / bytesPerMs;
    const count = send(value);
    if (sent.at(-1)?.type === "span")
      waits.push(emptyAt - published[waits.length]!);

    return count;
  };
  const isOver = (): boolean =>
    sent.some((message) => message.type === "backfill" && !message.more);

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "subscribe", stream: "traces" }),
      live.nats,
    );
    const page = handleObservabilityMessage(
      socket,
      JSON.stringify({
        type: "subscribe",
        stream: "traces",
        backfill: 10,
        historyOnly: true,
        range: { from: startedS * 1_000, to: Date.now() },
      }),
      live.nats,
    );
    for (let step = 0; step < 3_000 && !isOver(); step += 1) {
      if (step % 25 === 0) {
        published.push(Date.now());
        live.publish({
          traceId: `live${step}`,
          spanId: "root",
          name: "x".repeat(load.liveBytes),
        });
      }
      await settleMicrotasks();
      jest.advanceTimersByTime(20);
    }
    await page;

    expect(
      sent.filter((message) => message.type === "backfill" && message.more),
    ).toHaveLength(6);
    expect(isOver()).toBe(true);
    expect(Math.max(...waits)).toBeLessThan(load.waitMs);
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});

test("a list whose replay is empty closes once the client has read its history", async () => {
  jest.useFakeTimers();
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  globalThis.fetch = tempoFetch(tempoSearchHits(3));
  const { socket, sent } = observabilitySocket();
  const closed: Array<number | undefined> = [];
  let fullUntil = 0;
  socket.getBufferedAmount = (): number =>
    Date.now() < fullUntil ? 10 * 1024 * 1024 : 0;
  const send = socket.send.bind(socket);
  // Like a full uWebSockets buffer: nothing more is taken until the client has read it.
  socket.send = (value: string): number => {
    if (Date.now() < fullUntil) return 0;
    const count = send(value);
    if (sent.at(-1)?.type === "backfill") fullUntil = Date.now() + 30_000;

    return count;
  };
  socket.close = (code?: number): void => {
    closed.push(code);
  };

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "subscribe", stream: "traces", backfill: 10 }),
      idleNats,
    );
    for (let second = 0; second < 150; second += 1) {
      await settleMicrotasks();
      jest.advanceTimersByTime(1_000);
    }

    const pieces = sent.filter((message) => message.type === "backfill");
    expect(pieces.map((message) => message.more ?? false)).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(closed).toEqual([]);
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});

test.each([1, 2])(
  "an idle link gets the replay at once while Tempo hangs (subscribe %i)",
  async (subscribes) => {
    jest.useFakeTimers();
    const originalFetch = globalThis.fetch;
    const originalTempoUrl = process.env.TEMPO_URL;
    process.env.TEMPO_URL = "http://tempo.example";
    globalThis.fetch = (() =>
      new Promise<Response>(() => {})) as unknown as typeof fetch;
    const { socket, sent } = observabilitySocket(
      cursorKey("secret", TEST_SCOPE),
    );
    const spans = (): Array<[unknown, unknown, boolean]> =>
      sent
        .slice(sent.findLastIndex((message) => message.type === "ready"))
        .filter((message) => message.type === "span")
        .map(({ entry, seq }) => {
          const row = entry as Partial<ObservabilitySpanRow>;

          return [row.traceId, row.status, seq !== undefined];
        });

    openObservabilitySocket(socket);
    try {
      for (let count = 0; count < subscribes; count += 1)
        await handleObservabilityMessage(
          socket,
          JSON.stringify({ type: "subscribe", stream: "traces", backfill: 10 }),
          liveTraceStream([
            { traceId: "done", kind: "task", status: "running" },
            { traceId: "open", kind: "task", status: "running" },
            { traceId: "open", kind: "model.step", status: "running" },
            { traceId: "done", kind: "task", status: "ok" },
          ]).nats,
        );
      await settleMicrotasks();
      expect(spans().filter(([, , whole]) => whole)).toEqual([
        ["done", "running", true],
        ["open", "running", true],
        ["open", "running", true],
        ["done", "ok", true],
      ]);
    } finally {
      cleanupObservabilitySocket(socket);
      globalThis.fetch = originalFetch;
      process.env.TEMPO_URL = originalTempoUrl;
    }
  },
);

test("a running task passes the history traces a slow client has not read yet", async () => {
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  globalThis.fetch = tempoFetch(tempoSearchHits(3));
  const { socket, sent } = observabilitySocket();
  socket.getBufferedAmount = (): number => 300 * 1024;

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "subscribe", stream: "traces", backfill: 10 }),
      liveTraceStream([
        { traceId: "done", spanId: "root", kind: "task", status: "running" },
        { traceId: "open", spanId: "root", kind: "task", status: "running" },
        { traceId: "done", spanId: "root", kind: "task", status: "ok" },
      ]).nats,
    );
    await waitForCondition(() => sent.length === 2);
    await settleMicrotasks();
    expect(sent.slice(1).map((message) => message.entry)).toEqual([
      expect.objectContaining({ traceId: "open", status: "running" }),
    ]);
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});

test("no two senders use the same room when large traces and rows wake together", async () => {
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  globalThis.fetch = tempoFetch(tempoSearchHits(3));
  const { socket, sent } = observabilitySocket();
  const closes: Array<number | undefined> = [];
  let buffered = 1024 * 1024;
  const bufferedAtSend: number[] = [];
  socket.getBufferedAmount = (): number => buffered;
  socket.close = (code?: number): void => void closes.push(code);
  const send = socket.send.bind(socket);
  socket.send = (value: string): number => {
    if (JSON.parse(value).type !== "ready") {
      bufferedAtSend.push(buffered);
      buffered = 1024 * 1024;
    }

    return send(value);
  };
  const drained = setInterval(() => {
    buffered = 0;
    notifyObservabilityDrain(socket);
  }, 10);

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "subscribe", stream: "traces", backfill: 10 }),
      liveTraceStream(["r1", "r2", "r3", "r4"]).nats,
    );
    await waitForCondition(
      () =>
        closes.length > 0 ||
        sent.some((message) => message.type === "backfill" && !message.more),
      200,
    );
    expect(closes).toEqual([]);
    expect(Math.max(...bufferedAtSend)).toBe(0);
    expect(sent.filter((message) => message.type === "span")).toHaveLength(4);
  } finally {
    clearInterval(drained);
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});

test("a row published after the replay does not wait for the history still loading", async () => {
  jest.useFakeTimers();
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  const answer = tempoFetch(tempoSearchHits(30));
  let lookups = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (!requestUrl(input).includes("/api/search"))
      await new Promise((resolve) => setTimeout(resolve, 300));
    lookups += 1;

    return answer(input);
  }) as unknown as typeof fetch;
  const live = liveTraceStream(["r1"], 1);
  const { socket, sent } = observabilitySocket();
  const rows = (): unknown[] =>
    sent
      .filter((message) => message.type === "span")
      .map((message) => (message.entry as ObservabilitySpanRow).traceId);

  openObservabilitySocket(socket);
  try {
    void handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "subscribe", stream: "traces", backfill: 30 }),
      live.nats,
    );
    while (!sent.some((message) => message.more === true)) {
      jest.advanceTimersByTime(20);
      await settleMicrotasks();
    }
    live.publish("r2");
    for (let ms = 0; ms < 40; ms += 20) {
      jest.advanceTimersByTime(20);
      await settleMicrotasks();
    }

    expect(rows()).toEqual(["r1", "r2"]);
    expect(lookups).toBeLessThan(31);
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});

test("the history closes while new rows keep arriving faster than the client takes them", async () => {
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  const answer = tempoFetch(tempoSearchHits(5));
  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    if (!requestUrl(input).includes("/api/search")) await Bun.sleep(100);

    return answer(input);
  }) as typeof fetch;
  const live = liveTraceStream(["r1", "r2", "r3"], 3);
  const { socket, sent } = observabilitySocket();
  // The client reads 4 KiB a millisecond, and each live row brings 100 KiB and the next row.
  let emptyAt = 0;
  socket.getBufferedAmount = (): number =>
    Math.max(0, emptyAt - performance.now()) * 4 * 1024;
  const send = socket.send.bind(socket);
  socket.send = (value: string): number => {
    const count = send(value);
    if (sent.at(-1)?.type === "span") {
      emptyAt = Math.max(emptyAt, performance.now()) + 25;
      live.publish(`new-${sent.length}`);
    }

    return count;
  };

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "subscribe", stream: "traces", backfill: 10 }),
      live.nats,
    );
    await waitForCondition(
      () => sent.some((m) => m.type === "backfill" && m.more !== true),
      200,
      () => JSON.stringify(sent.map((message) => message.type)),
    );

    expect(
      sent.filter((message) => message.type === "span").length,
    ).toBeGreaterThanOrEqual(3);
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});

test.each([
  {
    name: "history row",
    dropsRow: true,
    tempo: tempoFetch(tempoSearchHits(3)),
  },
  {
    name: "closing message",
    dropsRow: false,
    tempo: tempoFetch(tempoSearchHits(3)),
  },
  {
    name: "closing error",
    dropsRow: false,
    tempo: async (): Promise<Response> => new Response("", { status: 500 }),
  },
])(
  "a $name the socket drops closes it, so the client loads the list again",
  async ({ dropsRow, tempo }) => {
    const originalFetch = globalThis.fetch;
    const originalTempoUrl = process.env.TEMPO_URL;
    process.env.TEMPO_URL = "http://tempo.example";
    globalThis.fetch = tempo as typeof fetch;
    const { socket, sent } = observabilitySocket();
    const closed: unknown[] = [];
    socket.close = (code?: number): void => void closed.push(code);
    const send = socket.send.bind(socket);
    socket.send = (value: string): number =>
      value.includes('"type":"backfill"') &&
      value.includes('"more":true') === dropsRow
        ? 0
        : send(value);

    openObservabilitySocket(socket);
    try {
      await handleObservabilityMessage(
        socket,
        JSON.stringify({ type: "subscribe", stream: "traces", backfill: 10 }),
        liveTraceStream(["r1"]).nats,
      );
      await waitForCondition(() => closed.length > 0, 1_000);

      expect(closed).toEqual([1011]);
      expect(
        sent.some((message) => message.type === "backfill" && !message.more),
      ).toBe(false);
    } finally {
      cleanupObservabilitySocket(socket);
      globalThis.fetch = originalFetch;
      process.env.TEMPO_URL = originalTempoUrl;
    }
  },
);

test("two logs subscribes in a row keep only the newer one", async () => {
  const { socket, sent } = observabilitySocket();
  const { nats, opened, stopped } = countingNats();
  const subscribe = JSON.stringify({ type: "subscribe", stream: "logs" });

  openObservabilitySocket(socket);
  try {
    // Both land before either NATS consumer opens.
    await Promise.all([
      handleObservabilityMessage(socket, subscribe, nats),
      handleObservabilityMessage(socket, subscribe, nats),
    ]);

    expect(opened()).toBe(2);
    expect(stopped).toEqual([1]);
    expect(sent.filter((message) => message.type === "ready")).toHaveLength(1);
  } finally {
    cleanupObservabilitySocket(socket);
  }
});
test("a sandbox tail replaced while its backfill is pending sends nothing from it", async () => {
  const originalFetch = globalThis.fetch;
  const originalLokiUrl = process.env.LOKI_URL;
  process.env.LOKI_URL = "http://loki.example";
  const { socket, sent } = observabilitySocket();
  const answers: Array<(response: Response) => void> = [];
  globalThis.fetch = (() =>
    new Promise<Response>((resolve) => {
      answers.push(resolve);
    })) as unknown as typeof fetch;
  const subscribe = (sandboxId: string): string =>
    JSON.stringify({
      type: "subscribe",
      stream: "logs",
      sandboxId: sandboxId,
      backfill: 10,
    });
  const noNats = async (): Promise<never> => {
    throw new Error("a sandbox tail never touches NATS");
  };
  const lokiRows = (text: string): Response =>
    json({
      data: {
        result: [
          {
            stream: {},
            values: [[String(BigInt(Date.now()) * 1_000_000n), text]],
          },
        ],
      },
    });

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      subscribe("0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b"),
      noNats,
    );
    await handleObservabilityMessage(
      socket,
      subscribe("1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"),
      noNats,
    );
    await waitForCondition(() => answers.length === 2);
    // The old tail's Loki answer lands after it was replaced.
    answers[0]?.(lokiRows("old"));
    answers[1]?.(lokiRows("new"));
    await waitForGatewayMessage(sent, (message) => message.type === "backfill");

    const backfills = sent.filter((message) => message.type === "backfill");
    expect(backfills).toHaveLength(1);
    expect(
      (backfills[0]!.entries as Array<{ message: string }>).map(
        (e) => e.message,
      ),
    ).toEqual(["new"]);
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.LOKI_URL = originalLokiUrl;
  }
});
// Mirrors LOKI_BACKFILL_STEPS.
const BACKFILL_STEP_HOURS = [1, 24, 720];

async function backfillStepHours(
  rowsPerStep: number,
  limit: number,
): Promise<{ hours: number[]; sent: Array<Record<string, unknown>> }> {
  const { socket, sent } = observabilitySocket();
  const hours: number[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const start = BigInt(new URL(requestUrl(input)).searchParams.get("start")!);
    hours.push(
      Math.round(
        Number((BigInt(Date.now()) * 1_000_000n - start) / 1_000_000n) /
          3_600_000,
      ),
    );
    const ns = String(BigInt(Date.now()) * 1_000_000n);

    return json({
      data: {
        result: [
          {
            stream: {},
            values: Array.from({ length: rowsPerStep }, (_value, index) => [
              ns,
              `line-${index}`,
            ]),
          },
        ],
      },
    });
  }) as unknown as typeof fetch;

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "subscribe", stream: "logs", backfill: limit }),
      idleNats,
    );
    await waitForGatewayMessage(sent, (message) => message.type === "backfill");

    return { hours: hours, sent: sent };
  } finally {
    cleanupObservabilitySocket(socket);
  }
}

test("a logs backfill stops at the first window that fills the page", async () => {
  const originalFetch = globalThis.fetch;
  const originalLokiUrl = process.env.LOKI_URL;
  process.env.LOKI_URL = "http://loki.example";
  try {
    const { hours, sent } = await backfillStepHours(5, 5);

    expect(hours).toEqual([BACKFILL_STEP_HOURS[0]]);
    expect(
      (
        sent.find((message) => message.type === "backfill")!
          .entries as unknown[]
      ).length,
    ).toBe(5);
  } finally {
    globalThis.fetch = originalFetch;
    process.env.LOKI_URL = originalLokiUrl;
  }
});

test("a logs backfill widens to 30 days only while the page is short", async () => {
  const originalFetch = globalThis.fetch;
  const originalLokiUrl = process.env.LOKI_URL;
  process.env.LOKI_URL = "http://loki.example";
  try {
    const { hours, sent } = await backfillStepHours(2, 200);

    expect(hours).toEqual(BACKFILL_STEP_HOURS);
    // The widest step's rows are the answer, not a merge across the steps.
    expect(
      (
        sent.find((message) => message.type === "backfill")!
          .entries as unknown[]
      ).length,
    ).toBe(2);
  } finally {
    globalThis.fetch = originalFetch;
    process.env.LOKI_URL = originalLokiUrl;
  }
});

test("a timed-out logs backfill names Loki and its budget, and does not widen", async () => {
  const originalFetch = globalThis.fetch;
  const originalLokiUrl = process.env.LOKI_URL;
  process.env.LOKI_URL = "http://loki.example";
  const { socket, sent } = observabilitySocket();
  let queries = 0;
  globalThis.fetch = (async () => {
    queries += 1;
    throw new DOMException("The operation timed out.", "TimeoutError");
  }) as unknown as typeof fetch;

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "subscribe", stream: "logs", backfill: 200 }),
      idleNats,
    );
    await waitForGatewayMessage(sent, (message) => message.type === "backfill");

    expect(sent.find((message) => message.type === "backfill")).toMatchObject({
      stream: "logs",
      entries: [],
      error: "Loki query timed out after 5000ms",
    });
    expect(queries).toBe(1);
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.LOKI_URL = originalLokiUrl;
  }
});
test("a traces subscribe whose transport fails after it was replaced stays silent", async () => {
  const { socket, sent } = observabilitySocket();
  let failFirst: ((reason: Error) => void) | undefined;
  let calls = 0;
  const nats = async (): Promise<NatsConnection> => {
    calls += 1;
    if (calls === 1) {
      return new Promise<NatsConnection>((_resolve, reject) => {
        failFirst = reject;
      });
    }

    return idleNats();
  };
  const subscribe = JSON.stringify({ type: "subscribe", stream: "traces" });

  openObservabilitySocket(socket);
  try {
    const first = handleObservabilityMessage(socket, subscribe, nats);
    await handleObservabilityMessage(socket, subscribe, nats);
    failFirst?.(new Error("NATS is down"));
    await first;

    expect(sent).toEqual([{ type: "ready" }]);
  } finally {
    cleanupObservabilitySocket(socket);
  }
});
test("a traces backfill stops asking Tempo once the socket is gone", async () => {
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  const { socket, sent } = observabilitySocket();
  const searchHits = tempoSearchHits(25);
  let lookups = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = requestUrl(input);
    if (url.includes("/api/search")) return json({ traces: searchHits });
    lookups += 1;
    (socket as { readyState: number }).readyState = WebSocket.CLOSED;

    return json({
      batches: [
        tempoBatch({
          traceId: url.slice(url.lastIndexOf("/") + 1),
          spanId: "root",
        }),
      ],
    });
  }) as unknown as typeof fetch;

  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "subscribe", stream: "traces", backfill: 100 }),
      idleNats,
    );
    await Bun.sleep(100);

    expect(lookups).toBe(12);
    expect(sent.filter((message) => message.type === "backfill")).toEqual([]);
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});
test("reads a lowercase Loki level label as its real level", () => {
  expect(
    lokiLogEntry(
      { account_id: "acct-1", detected_level: "debug" },
      "s3.write start",
      1_700_000_000_000,
      "fallback",
    ).level,
  ).toBe("DEBUG");
});

test("defaults a Loki line with no eventType to its level, like the live stream", () => {
  expect(
    lokiLogEntry(
      { account_id: "acct-1" },
      JSON.stringify({ level: "ERROR", message: "Code hook execution failed" }),
      1_700_000_000_000,
      "fallback",
    ).eventType,
  ).toBe("error");
});

test("keeps core's log id from a Loki line or its OTLP metadata", () => {
  expect(
    lokiLogEntry(
      { account_id: "acct-1" },
      JSON.stringify({ logId: "line-1", message: "progress ." }),
      1_700_000_000_000,
      "fallback",
    ).logId,
  ).toBe("line-1");
  expect(
    lokiLogEntry(
      { account_id: "acct-1", logId: "line-2" },
      "progress .",
      1_700_000_000_000,
      "fallback",
    ).logId,
  ).toBe("line-2");
});

test("rehydrates Loki OTLP metadata for durable log history", () => {
  expect(
    lokiLogEntry(
      {
        account_id: "acct-1",
        endpoint_id: "endpoint-1",
        agent_id: "agent-1",
        conversation_key: "conversation-1",
        eventType: "service.agent.config.updated",
        level: "INFO",
        service_name: "broods-account-manage",
        trace_id: "trace-1",
        changedFields: '["modelId"]',
      },
      "Agent configuration updated",
      1_700_000_000_000,
      "fallback",
    ),
  ).toMatchObject({
    ts: 1_700_000_000_000,
    level: "INFO",
    eventType: "service.agent.config.updated",
    message: "Agent configuration updated",
    traceId: "trace-1",
    accountId: "acct-1",
    endpointId: "endpoint-1",
    agentId: "agent-1",
    conversationKey: "conversation-1",
    service: "broods-account-manage",
    data: { changedFields: '["modelId"]' },
  });
});

test("reconstructs full Tempo span trees with tenant attributes and errors", () => {
  const rows = tempoTraceRowsFromResponse({
    batches: [
      {
        resource: {
          attributes: [
            { key: "account_id", value: { stringValue: "acct-1" } },
            { key: "endpoint_id", value: { stringValue: "endpoint-1" } },
          ],
        },
        scopeSpans: [
          {
            spans: [
              {
                traceId: "trace-1",
                spanId: "root-1",
                name: "agent.task",
                startTimeUnixNano: "1000000000",
                endTimeUnixNano: "3000000000",
                attributes: [
                  { key: "agent_id", value: { stringValue: "agent-1" } },
                ],
                status: { code: 1 },
              },
              {
                traceId: "trace-1",
                spanId: "tool-1",
                parentSpanId: "root-1",
                name: "tool.call",
                startTimeUnixNano: "1500000000",
                endTimeUnixNano: "2000000000",
                status: { code: 2, message: "tool failed" },
              },
            ],
          },
        ],
      },
    ],
  });

  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({
    traceId: "trace-1",
    spanId: "root-1",
    kind: "task",
    endpointId: "endpoint-1",
    agentId: "agent-1",
    durationMs: 2_000,
    status: "ok",
  });
  expect(rows[1]).toMatchObject({
    spanId: "tool-1",
    parentSpanId: "root-1",
    kind: "tool.call",
    durationMs: 500,
    status: "error",
    error: "tool failed",
  });
});

test("keeps a root's waiting and needs_input state from task.state", () => {
  const rootSpan = (
    spanId: string,
    state: string,
  ): Record<string, unknown> => ({
    traceId: `trace-${spanId}`,
    spanId: spanId,
    name: "agent.task",
    startTimeUnixNano: "1000000000",
    endTimeUnixNano: "2000000000",
    attributes: [{ key: "task.state", value: { stringValue: state } }],
    status: { code: 1 },
  });
  const rows = tempoTraceRowsFromResponse({
    batches: [
      {
        scopeSpans: [
          {
            spans: [
              rootSpan("asked", "needs_input"),
              rootSpan("delegated", "waiting"),
              rootSpan("done", "completed"),
            ],
          },
        ],
      },
    ],
  });

  expect(rows.map((row) => row.status)).toEqual([
    "needs_input",
    "waiting",
    "ok",
  ]);
});

test("normalizes base64 Tempo ids to hex so backfill keys match live spans", () => {
  const traceHex = "2e4a86cf02516e0768dff2a96ae9eb12";
  const spanHex = "5bb16b70ae735d82";
  const traceB64 = Buffer.from(traceHex, "hex").toString("base64");
  const spanB64 = Buffer.from(spanHex, "hex").toString("base64");

  expect(normalizeOtelId(traceB64, 16)).toBe(traceHex);
  expect(normalizeOtelId(spanB64, 8)).toBe(spanHex);
  expect(normalizeOtelId(traceHex, 16)).toBe(traceHex);
  expect(normalizeOtelId("trace-1", 16)).toBe("trace-1");
  expect(normalizeOtelId("root-1", 8)).toBe("root-1");
});

test("reconstructs Tempo span trees from base64-encoded ids", () => {
  const rootHex = "1111111111111111";
  const childHex = "2222222222222222";
  const traceHex = "33333333333333333333333333333333";
  const rows = tempoTraceRowsFromResponse({
    batches: [
      {
        resource: { attributes: [] },
        scopeSpans: [
          {
            spans: [
              {
                traceId: Buffer.from(traceHex, "hex").toString("base64"),
                spanId: Buffer.from(childHex, "hex").toString("base64"),
                parentSpanId: Buffer.from(rootHex, "hex").toString("base64"),
                name: "tool.call",
                startTimeUnixNano: "1000000000",
                endTimeUnixNano: "1500000000",
                status: { code: 1 },
              },
            ],
          },
        ],
      },
    ],
  });

  expect(rows[0]).toMatchObject({
    traceId: traceHex,
    spanId: childHex,
    parentSpanId: rootHex,
    kind: "tool.call",
  });
});

test("maps phase span names to the phase kind on Tempo backfill", () => {
  const rows = tempoTraceRowsFromResponse({
    batches: [
      {
        resource: { attributes: [] },
        scopeSpans: [
          {
            spans: [
              {
                traceId: "trace-1",
                spanId: "phase-1",
                parentSpanId: "root-1",
                name: "phase.cold_start",
                startTimeUnixNano: "1000000000",
                endTimeUnixNano: "1500000000",
                attributes: [
                  { key: "phase.name", value: { stringValue: "Cold start" } },
                ],
                status: { code: 1 },
              },
            ],
          },
        ],
      },
    ],
  });

  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    spanId: "phase-1",
    parentSpanId: "root-1",
    kind: "phase",
    durationMs: 500,
    status: "ok",
    attributes: { "phase.name": "Cold start" },
  });
});

test("maps with bounded concurrency, preserves order, and isolates failures", async () => {
  let active = 0;
  let peak = 0;
  const results = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async (n) => {
    active += 1;
    peak = Math.max(peak, active);
    await Promise.resolve();
    active -= 1;
    if (n === 3) throw new Error("boom");

    return n * 10;
  });

  expect(peak).toBeLessThanOrEqual(2);
  expect(
    results.map((r) => (r.status === "fulfilled" ? r.value : r.reason.message)),
  ).toEqual([10, 20, "boom", 40, 50]);
});

test("opens a sealed terminal ticket with whichever stage secret verifies it", () => {
  const ticket = {
    url: "ws://sandbox-node.example:8080/v1/sandboxes/sb_1/pty",
    authorization: "Bearer bsk_live_key",
    accountId: "acct_1",
    expiresAt: Date.now() + 60_000,
  };
  const sealed = sealTerminalTicket(ticket, "prod-secret");

  expect(
    openTerminalTicketWithSecrets(sealed, ["dev-secret", "prod-secret"]),
  ).toEqual(ticket);
  expect(openTerminalTicketWithSecrets(sealed, ["dev-secret"])).toBeNull();
  expect(openTerminalTicketWithSecrets("", ["dev-secret"])).toBeNull();
  expect(
    openTerminalTicketWithSecrets("garbage-token", [
      "dev-secret",
      "prod-secret",
    ]),
  ).toBeNull();
});

test("recognizes only the MicroVM shell session_init metadata frame", () => {
  expect(isSessionInitFrame('{"type":"session_init","session_id":"abc"}')).toBe(
    true,
  );
  expect(isSessionInitFrame('{"type":"resize"}')).toBe(false);
  expect(isSessionInitFrame("$ echo hello")).toBe(false);
  expect(isSessionInitFrame("{not json")).toBe(false);
});

test("preserves the MicroVM shell auth header through the sealed ticket", () => {
  const ticket = {
    url: "wss://mvm-1.lambda-microvm.eu-west-1.on.aws",
    authorization: "jwe-shell-token",
    authorizationHeader: "X-aws-proxy-auth",
    accountId: "acct_1",
    expiresAt: Date.now() + 60_000,
  };

  expect(
    openTerminalTicketWithSecrets(sealTerminalTicket(ticket, "dev-secret"), [
      "dev-secret",
    ]),
  ).toEqual(ticket);
});

test("terminal relay closes sockets that exceed the pending input buffer", () => {
  const originalWebSocket = globalThis.WebSocket;
  const closes: Array<[number, string]> = [];

  class FakeWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    readyState = 0;
    binaryType = "arraybuffer";
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(_url: string, _options?: unknown) {}
    send(_chunk: unknown): void {}
    close(): void {
      this.readyState = FakeWebSocket.CLOSED;
    }
  }

  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  try {
    const socket = {
      readyState: FakeWebSocket.OPEN,
      data: {
        kind: "terminal",
        ticket: {
          url: "ws://sandbox.example/pty",
          authorization: "Bearer sandbox-token",
          accountId: "acct_1",
          expiresAt: Date.now() + 60_000,
        },
      },
      send: () => {},
      close: (code: number, reason: string) => closes.push([code, reason]),
    } as unknown as Bun.ServerWebSocket<
      import("../src/terminal.ts").TerminalGatewayData
    >;

    openTerminalUpstream(socket);
    relayTerminalInput(socket, Buffer.alloc(MAX_PENDING_TERMINAL_BYTES + 1));

    expect(closes).toEqual([[1009, "terminal input buffer exceeded"]]);
  } finally {
    globalThis.WebSocket = originalWebSocket;
  }
});

test("terminal relay ends cleanly only on a clean upstream close", () => {
  const originalWebSocket = globalThis.WebSocket;
  const closes: Array<[number, string]> = [];

  class FakeWebSocket {
    static OPEN = 1;
    static instances: FakeWebSocket[] = [];
    readyState = FakeWebSocket.OPEN;
    binaryType = "arraybuffer";
    onclose: ((event: { code: number; reason: string }) => void) | null = null;
    constructor(_url: string, _options?: unknown) {
      FakeWebSocket.instances.push(this);
    }
  }

  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  try {
    for (const code of [1011, 1001, 1000, 1005]) {
      const socket = {
        readyState: FakeWebSocket.OPEN,
        data: {
          kind: "terminal",
          ticket: {
            url: "ws://sandbox.example/pty",
            authorization: "Bearer sandbox-token",
            accountId: "acct_1",
            expiresAt: Date.now() + 60_000,
          },
        },
        send: () => {},
        close: (closeCode: number, reason: string) =>
          closes.push([closeCode, reason]),
      } as unknown as Bun.ServerWebSocket<
        import("../src/terminal.ts").TerminalGatewayData
      >;
      openTerminalUpstream(socket);
      FakeWebSocket.instances.at(-1)!.onclose?.({
        code: code,
        reason: "Terminal output failed",
      });
    }

    expect(closes).toEqual([
      [1011, "Terminal output failed"],
      [1011, "Terminal output failed"],
      [1000, "terminal session ended"],
      [1000, "terminal session ended"],
    ]);
  } finally {
    globalThis.WebSocket = originalWebSocket;
  }
});

test("attach reports a timeout while NATS is stalled, and frees the socket", async () => {
  const originalFetch = globalThis.fetch;
  const sent: Array<Record<string, unknown>> = [];
  const socket = gatewaySocket(sent);
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        eventId: "event-1",
        agentId: "agent_1",
        conversationKey: "conversation-1",
        status: "processing",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )) as unknown as typeof fetch;
  try {
    handleAgentMessage(
      socket,
      JSON.stringify({
        type: "attach",
        requestId: "attach-1",
        agentId: "agent_1",
        conversationKey: "conversation-1",
        eventId: "event-1",
        runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      }),
      gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "20" }),
      () => new Promise<never>(() => {}),
    );

    await waitForGatewayMessage(sent, (message) => message.type === "error");

    expect(sent).toEqual([{ type: "error", error: "Attach timed out" }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a terminal socket whose ticket did not verify is closed with a reason, and never dials upstream", () => {
  const originalWebSocket = globalThis.WebSocket;
  const closes: Array<[number, string]> = [];
  let dialed = 0;

  class FakeWebSocket {
    constructor(_url: string, _options?: unknown) {
      dialed += 1;
    }
  }

  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  try {
    const socket = {
      readyState: 1,
      data: { kind: "terminal", ticket: null },
      send: () => {},
      close: (code: number, reason: string) => closes.push([code, reason]),
    } as unknown as Bun.ServerWebSocket<
      import("../src/terminal.ts").TerminalGatewayData
    >;

    openTerminalUpstream(socket);
    relayTerminalInput(socket, "ls\n");

    expect(closes).toEqual([
      [TERMINAL_TICKET_REJECTED.code, TERMINAL_TICKET_REJECTED.reason],
    ]);
    expect(dialed).toBe(0);
  } finally {
    globalThis.WebSocket = originalWebSocket;
  }
});

test("terminal upstream filters only the first session_init frame", () => {
  const originalWebSocket = globalThis.WebSocket;
  const sent: unknown[] = [];

  class FakeWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    static instances: FakeWebSocket[] = [];
    readyState = FakeWebSocket.OPEN;
    binaryType = "arraybuffer";
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(_url: string, _options?: unknown) {
      FakeWebSocket.instances.push(this);
    }
    send(_chunk: unknown): void {}
    close(): void {
      this.readyState = FakeWebSocket.CLOSED;
    }
  }

  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  try {
    const socket = {
      readyState: FakeWebSocket.OPEN,
      data: {
        kind: "terminal",
        ticket: {
          url: "ws://sandbox.example/pty",
          authorization: "Bearer sandbox-token",
          accountId: "acct_1",
          expiresAt: Date.now() + 60_000,
        },
      },
      send: (value: unknown) => sent.push(value),
      close: () => {},
    } as unknown as Bun.ServerWebSocket<
      import("../src/terminal.ts").TerminalGatewayData
    >;

    openTerminalUpstream(socket);
    const upstream = FakeWebSocket.instances[0]!;
    upstream.onmessage?.({
      data: '{"type":"session_init","session_id":"abc"}',
    });
    upstream.onmessage?.({ data: "$ echo hello" });

    expect(sent).toEqual(["$ echo hello"]);
  } finally {
    globalThis.WebSocket = originalWebSocket;
  }
});

test("origin allow-list: defaults cover broods.app, wildcards, and non-browser clients", () => {
  const defaults = allowedOriginPatternsFromEnv({});
  expect(isOriginAllowed(null, defaults)).toBe(true);
  expect(isOriginAllowed("", defaults)).toBe(true);
  expect(isOriginAllowed("https://dashboard.broods.app", defaults)).toBe(true);
  expect(isOriginAllowed("https://dashboard.dev.broods.app", defaults)).toBe(
    true,
  );
  expect(isOriginAllowed("https://broods.app", defaults)).toBe(true);
  expect(isOriginAllowed("http://localhost:3000", defaults)).toBe(true);
  expect(isOriginAllowed("https://evil.example.com", defaults)).toBe(false);
  expect(isOriginAllowed("https://broods.app.evil.com", defaults)).toBe(false);
  expect(isOriginAllowed("not a url", defaults)).toBe(false);

  const custom = allowedOriginPatternsFromEnv({
    GATEWAY_ALLOWED_ORIGINS: "app.example.com, *.internal.example.com",
  });
  expect(isOriginAllowed("https://app.example.com", custom)).toBe(true);
  expect(isOriginAllowed("https://x.internal.example.com", custom)).toBe(true);
  expect(isOriginAllowed("https://dashboard.broods.app", custom)).toBe(false);
  expect(isOriginAllowed("https://anything.example", ["*"])).toBe(true);
});

test("rate limiter: bounds a window, probes without counting, and resets", async () => {
  const limiter = new RateLimiter(3, 50);
  expect(limiter.allow("ip-1")).toBe(true);
  expect(limiter.allow("ip-1")).toBe(true);
  expect(limiter.allow("ip-1")).toBe(true);
  expect(limiter.allow("ip-1")).toBe(false);
  expect(limiter.blocked("ip-1")).toBe(true);
  expect(limiter.blocked("ip-1")).toBe(true);
  expect(limiter.allow("ip-2")).toBe(true);
  expect(limiter.blocked("ip-2")).toBe(false);

  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(limiter.blocked("ip-1")).toBe(false);
  expect(limiter.allow("ip-1")).toBe(true);
});

test("websocket token reads the Authorization header and never the query param", () => {
  const url = new URL("https://gateway.example.com/ws?token=from-query");
  const withHeader = new Request(url, {
    headers: { authorization: "Bearer from-header" },
  });
  expect(websocketToken(withHeader)).toBe("from-header");
  expect(websocketToken(new Request(url))).toBe("");
});

test("client ip takes the rightmost forwarded hop, then the socket address", () => {
  const withForwarded = new Request("https://gateway.example.com/", {
    headers: { "x-forwarded-for": "198.51.100.1, 10.0.0.1" },
  });
  expect(clientIp(withForwarded, "127.0.0.1")).toBe("10.0.0.1");

  // A caller cannot mint a fresh bucket by prepending a hop or sending its own x-real-ip.
  const spoofed = new Request("https://gateway.example.com/", {
    headers: {
      "x-real-ip": "203.0.113.7",
      "x-forwarded-for": "203.0.113.9, 198.51.100.1, 10.0.0.1",
    },
  });
  expect(clientIp(spoofed, "127.0.0.1")).toBe("10.0.0.1");

  expect(
    clientIp(new Request("https://gateway.example.com/"), "127.0.0.1"),
  ).toBe("127.0.0.1");
  expect(clientIp(new Request("https://gateway.example.com/"), undefined)).toBe(
    "unknown",
  );
});

test.each([
  ["logs", "traces"],
  ["traces", "logs"],
])(
  "a shed row in %s stops the cursors of that subscription alone, so a resume brings it back",
  async (shedding, other) => {
    const { socket, sent } = observabilitySocket();
    const key = cursorKey("shed-secret", TEST_SCOPE);
    socket.data.cursorKey = key;
    let behind = false;
    let shedRow = 2;
    let start = 1;
    socket.getBufferedAmount = (): number => {
      if (!behind) return 0;
      // A span waits for the socket to drain before it is shed: let that wait run out at once.
      setSystemTime(new Date(Date.now() + 60_000));

      return 10 * 1024 * 1024;
    };
    const nats = async (): Promise<NatsConnection> =>
      zeroBufferConnection(
        async () => ({
          [Symbol.asyncIterator]: async function* () {
            for (let seq = start; seq <= 4; seq++) {
              behind = seq === shedRow;
              const row = { level: "INFO", message: `row ${seq}` };
              yield {
                seq: seq,
                data: new TextEncoder().encode(JSON.stringify(row)),
              };
            }
          },
          close: async () => {},
          stop: () => {},
        }),
        (options) => {
          start = options.opt_start_seq ?? 1;
        },
      ) as unknown as NatsConnection;
    // Each row that arrives, with the position its cursor opens to.
    const read = async (subscribe: object): Promise<unknown[]> => {
      sent.length = 0;
      await handleObservabilityMessage(
        socket,
        JSON.stringify({ type: "subscribe", ...subscribe }),
        nats,
      );
      const rows = (): typeof sent => sent.filter((frame) => "entry" in frame);
      await waitForCondition(
        () =>
          (rows().at(-1)?.entry as { message: string })?.message === "row 4",
      );

      return rows().map(({ entry, seq }) => [
        (entry as { message: string }).message,
        typeof seq === "string" ? openCursor(key, seq) : undefined,
      ]);
    };

    openObservabilitySocket(socket);
    try {
      expect(await read({ stream: shedding })).toEqual([
        ["row 1", 1],
        ["row 3", undefined],
        ["row 4", undefined],
      ]);
      shedRow = 0;
      expect(await read({ stream: other })).toEqual([
        ["row 1", 1],
        ["row 2", 2],
        ["row 3", 3],
        ["row 4", 4],
      ]);
      // A new subscribe starts clean.
      expect(
        await read({ stream: shedding, afterSeq: sealCursor(key, 1) }),
      ).toEqual([
        ["row 2", 2],
        ["row 3", 3],
        ["row 4", 4],
      ]);
    } finally {
      cleanupObservabilitySocket(socket);
      setSystemTime();
    }
  },
);

test.each([
  ["too many rows are", 10_001, "row 1"],
  ["too many bytes are", 100, "x".repeat(1024 * 1024)],
])(
  "observability relay stops waiting and sheds a log once %s queued",
  async (_reason, queued, message) => {
    const { socket, sent } = observabilitySocket();
    socket.getBufferedAmount = (): number =>
      sent.length > 0 ? 10 * 1024 * 1024 : 0;
    const messages = async function* () {
      for (const text of [message, "row 2"]) {
        const row = { level: "ERROR", message: text };
        yield { data: new TextEncoder().encode(JSON.stringify(row)) };
      }
    };
    let asked = 0;
    // The queue fills while the second row waits.
    const queue = Object.assign(messages(), {
      getPending: () => (asked++ === 0 ? 0 : queued),
    });

    const startedAt = Date.now();
    await relayNatsMessages(socket, queue, "logs", { logsMinLevel: "INFO" });
    expect(sent).toHaveLength(1);
    expect(asked).toBe(2);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  },
);

test("a row the socket refuses stops the cursors", async () => {
  const { socket, sent } = observabilitySocket();
  socket.data.cursorKey = cursorKey("shed-secret", TEST_SCOPE);
  const send = socket.send.bind(socket);
  socket.send = (data) => (send(data) === 1 ? 0 : 1);
  const messages = async function* () {
    for (const seq of [1, 2]) {
      yield { seq: seq, data: new TextEncoder().encode(`{"level":"INFO"}`) };
    }
  };

  await relayNatsMessages(socket, messages(), "logs", { logsMinLevel: "INFO" });
  expect(sent.map((frame) => "seq" in frame)).toEqual([true, false]);
});

test("a log below the level asked for does not wait for a slow socket", async () => {
  const { socket, sent } = observabilitySocket();
  let drainChecks = 0;
  socket.getBufferedAmount = (): number => {
    drainChecks += 1;

    return 0;
  };
  const messages = async function* () {
    yield { data: new TextEncoder().encode(JSON.stringify({ level: "INFO" })) };
  };

  await relayNatsMessages(socket, messages(), "logs", { logsMinLevel: "WARN" });
  expect(sent).toEqual([]);
  expect(drainChecks).toBe(0);
});

test.each(["logs", "traces"] as const)(
  "observability relay waits out %s backpressure instead of shedding",
  async (stream) => {
    const { socket, sent } = observabilitySocket();
    let drainChecks = 0;
    socket.getBufferedAmount = (): number =>
      drainChecks++ < 3 ? 10 * 1024 * 1024 : 0;
    const row = { level: "INFO", message: "row 1" };
    const messages = async function* () {
      yield { data: new TextEncoder().encode(JSON.stringify(row)) };
    };

    await relayNatsMessages(socket, messages(), stream, {
      logsMinLevel: "INFO",
    });
    expect(sent.map(({ entry }) => entry)).toEqual([row]);
  },
);

test("a relay that waited for a slow socket sends nothing once its subscription is replaced", async () => {
  const { socket, sent } = observabilitySocket();
  let buffered = 10 * 1024 * 1024;
  socket.getBufferedAmount = (): number => buffered;
  const row = { level: "INFO", message: "row 1" };
  const messages = async function* () {
    yield { data: new TextEncoder().encode(JSON.stringify(row)) };
  };

  openObservabilitySocket(socket);
  try {
    const relay = relayNatsMessages(socket, messages(), "logs", {
      logsMinLevel: "INFO",
    });
    await Bun.sleep(5);
    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "unsubscribe", stream: "logs" }),
      async () =>
        zeroBufferConnection(async () => messages() as never) as never,
    );
    buffered = 0;
    await relay;
    expect(sent).toEqual([]);
  } finally {
    cleanupObservabilitySocket(socket);
  }
});

test("a replaced subscribe lets go of its replay while the socket is still full", async () => {
  jest.useFakeTimers();
  const { socket } = observabilitySocket();
  socket.getBufferedAmount = (): number => 10 * 1024 * 1024;
  let released = false;
  const messages = async function* () {
    try {
      yield { data: new TextEncoder().encode("{}") };
    } finally {
      released = true;
    }
  };

  openObservabilitySocket(socket);
  try {
    void relayNatsMessages(
      socket,
      messages(),
      "traces",
      { logsMinLevel: "INFO" },
      { listing: true, rowRoom: () => 0 },
    );
    await settleMicrotasks();
    jest.advanceTimersByTime(20);
    await settleMicrotasks();
    expect(released).toBe(false);

    await handleObservabilityMessage(
      socket,
      JSON.stringify({ type: "subscribe", stream: "traces" }),
      liveTraceStream(["r1"]).nats,
    );
    jest.advanceTimersByTime(20);
    await settleMicrotasks();
    expect(released).toBe(true);
  } finally {
    cleanupObservabilitySocket(socket);
  }
});

function gatewaySocket(
  sent: Array<Record<string, unknown>>,
): Bun.ServerWebSocket<import("../src/agent.ts").AgentTestGatewayData> {
  return {
    data: {
      kind: "agent-test",
      corePath: "/v1/projects/demo/stages/development/agents/env-endpoint",
      token: "runtime-key",
      coreBaseUrl: "https://core.example",
      accountId: "acct_test",
    },
    send: (value: string) =>
      sent.push(JSON.parse(value) as Record<string, unknown>),
    close: () => {},
    getBufferedAmount: () => 0,
  } as unknown as Bun.ServerWebSocket<
    import("../src/agent.ts").AgentTestGatewayData
  >;
}

// Attaches to a finished run with 2 MB of frames retained, over a link of the given speed. Every
// frame queues in an open reader (nats.js); a send over the limit closes the socket (Bun).
async function followOver(link: {
  bytesPerSecond: number | ((sent: number, sinceSendMs: number) => number);
  backpressureBytes?: number;
  agesOut?: "before the lookup" | "after the lookup" | "inside the reader";
  errorFirst?: boolean;
  laterStatus?: string;
  live?: boolean;
  lookupMs?: number;
  onlyFrame?: "then a late one" | "then other events";
  reader?: "never opens" | "delivers nothing";
  othersPublish?: boolean;
  snapshotsFail?: boolean;
}): Promise<{
  elapsedMs: number;
  sequences: number[];
  types: string[];
  queuedWhileBehind: number;
  closed: boolean;
}> {
  jest.useFakeTimers();
  const originalFetch = globalThis.fetch;
  const limits = gatewayLimitsFromEnv({
    GATEWAY_RUN_START_TIMEOUT_MS: "1000",
    GATEWAY_BACKPRESSURE_BYTES: String(link.backpressureBytes ?? 1024 * 1024),
  });
  const snapshot = {
    bufferedCount: link.live ? 0 : 21,
    firstSequence: 1,
    lastSequence: link.live ? 0 : 21,
  };
  const openedAt = Date.now();
  if (link.onlyFrame) snapshot.lastSequence = 1;
  if (link.othersPublish) snapshot.bufferedCount = 0;
  if (link.othersPublish || link.onlyFrame === "then other events") {
    const first = snapshot.lastSequence;
    Object.defineProperty(snapshot, "lastSequence", {
      get: (): number => first + Math.floor((Date.now() - openedAt) / 100),
    });
  }
  const sequences: number[] = [];
  const types: string[] = [];
  let done = false;
  let closed = false;
  let queued = 0;
  let queuedWhileBehind = 0;
  let startSequence = 1;
  let closeReader = (): void => {};
  let buffered = 0;
  const startedAt = Date.now();
  let readAt = startedAt;
  let sentAt = startedAt;
  let statusReads = 0;
  const drain = (): number => {
    const speed =
      typeof link.bytesPerSecond === "number"
        ? link.bytesPerSecond
        : link.bytesPerSecond(sequences.length, Date.now() - sentAt);
    buffered -= ((Date.now() - readAt) / 1000) * speed;
    buffered = Math.max(0, buffered);
    readAt = Date.now();

    return buffered;
  };
  const socket = Object.assign(gatewaySocket([]), {
    getBufferedAmount: drain,
    send: (value: string): void => {
      if (drain() > limits.backpressureBytes) return socket.terminate();
      buffered += value.length;
      const frame = JSON.parse(value) as {
        type: string;
        data?: { type: string; sequence: number };
      };
      const type = frame.data?.type ?? frame.type;
      types.push(type);
      done = type === "done";
      if (!frame.data) return;
      sentAt = Date.now();
      sequences.push(frame.data.sequence);
    },
    terminate: (): void => {
      closed = true;
      stopActiveRun(socket);
    },
  });
  const typeOf = (seq: number): string => {
    if (seq === 1 && link.errorFirst) return "error";

    return seq === 21 && !link.onlyFrame ? "done" : "text-delta";
  };
  const connection = zeroBufferConnection(
    async () => ({
      [Symbol.asyncIterator]: async function* () {
        const first =
          startSequence > 1 && link.agesOut === "after the lookup"
            ? startSequence + 1
            : startSequence;
        let readerClosed = false;
        const closed = new Promise<void>((resolve): void => {
          closeReader = (): void => {
            readerClosed = link.onlyFrame !== "then a late one";
            resolve();
          };
        });
        try {
          if (
            link.othersPublish ||
            (startSequence > 1 && link.agesOut === "inside the reader")
          ) {
            snapshot.bufferedCount = 0;
            await closed;

            return;
          }
          if (link.reader === "delivers nothing") await closed;
          const last = link.onlyFrame === "then other events" ? Infinity : 21;
          for (let seq = first; seq <= last && !readerClosed; seq += 1) {
            queued = 21 - seq;
            if (seq > 1 && link.onlyFrame === "then a late one") await closed;
            // Each reaches the reader 600 ms after the snapshot counts it.
            if (seq > 1 && link.onlyFrame === "then other events")
              while (Date.now() < openedAt + (seq - 1) * 100 + 600)
                await Bun.sleep(5);
            yield {
              seq: seq,
              data: new TextEncoder().encode(
                JSON.stringify({
                  type: "stream",
                  headers: {
                    eventId:
                      seq > 1 && link.onlyFrame === "then other events"
                        ? "other-task"
                        : "child-task",
                  },
                  data: {
                    type: typeOf(seq),
                    text: "x".repeat(seq === 21 ? 0 : 100_000),
                    sequence: seq,
                  },
                }),
              ),
            };
          }
        } finally {
          queued = 0;
          if (link.agesOut === "before the lookup") snapshot.firstSequence = 22;
        }
      },
      close: async (): Promise<void> => closeReader(),
    }),
    (options): void => {
      if (link.reader === "never opens") throw new Error("no consumer");
      startSequence = options.opt_start_seq ?? 1;
      queued = 22 - startSequence;
      if (link.live && startSequence === 1)
        Object.assign(snapshot, { bufferedCount: 21, lastSequence: 21 });
      if (link.snapshotsFail && startSequence === 1)
        Object.defineProperty(snapshot, "bufferedCount", {
          get: (): never => {
            throw new Error("snapshot failed");
          },
        });
    },
    snapshot,
    link.lookupMs,
  );
  globalThis.fetch = (async (): Promise<Response> => {
    statusReads += 1;
    // Half a wait, so the status frame and the relay check the client at different times.
    await Bun.sleep(10);

    return Response.json({
      eventId: "child-task",
      agentId: "agent_child",
      conversationKey: "child-conversation",
      status:
        link.laterStatus && statusReads === 1 ? "processing" : "completed",
    });
  }) as unknown as typeof fetch;
  try {
    handleAgentMessage(
      socket,
      JSON.stringify({
        type: "attach",
        requestId: "attach-slow",
        agentId: "agent_child",
        conversationKey: "child-conversation",
        eventId: "child-task",
        runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      }),
      limits,
      async (): Promise<never> => connection as never,
    );
    await waitForCondition(
      (): boolean => {
        if (buffered > 0)
          queuedWhileBehind = Math.max(queuedWhileBehind, queued);

        return closed || done;
      },
      40_000,
      (): string => `the replay to end, saw ${sequences.length} frames`,
    );
    const endedAt = Date.now();
    // Long enough for a frame that waited beside the last one to go out.
    await waitForCondition((): boolean => Date.now() - endedAt >= 100);
  } finally {
    stopActiveRun(socket);
    globalThis.fetch = originalFetch;
  }

  return {
    elapsedMs: Date.now() - startedAt,
    sequences: sequences,
    types: types,
    queuedWhileBehind: queuedWhileBehind,
    closed: closed,
  };
}

// A runtime key of stage development: agent_public runs, agent_private is refused.
function runtimeKeyCore(credentials: string[]): typeof fetch {
  const refusal = (agentId: string): Response =>
    agentId === "agent_private"
      ? Response.json(
          {
            error: {
              message: `Agent ${agentId} is not publicly accessible.`,
              code: "public_access_disabled",
            },
          },
          { status: 403 },
        )
      : Response.json(
          { error: { message: "Agent not found" } },
          { status: 404 },
        );

  return Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      credentials.push(new Headers(init?.headers).get("authorization") ?? "");
      // A status read names no agent; the fixture's run is the private one's.
      if (init?.method !== "POST") return refusal("agent_private");
      const body = (await new Request(input, init).json()) as {
        agentId: string;
      };
      if (body.agentId !== "agent_public") return refusal(body.agentId);

      return Response.json(
        { eventId: "event-1", status: "completed" },
        { status: 202 },
      );
    },
    { preconnect: (): void => {} },
  );
}

async function runtimeKeyExecute(agentId: string): Promise<{
  consumers: number;
  credentials: string[];
  frames: Array<Record<string, unknown>>;
}> {
  const frames: Array<Record<string, unknown>> = [];
  const credentials: string[] = [];
  const socket = gatewaySocket(frames);
  socket.data.token = "bsk_runtime";
  let consumers = 0;
  const connection = zeroBufferConnection(
    async () => ({
      [Symbol.asyncIterator]: async function* (): AsyncGenerator<never> {},
      close: async (): Promise<void> => {},
    }),
    (): void => {
      consumers += 1;
    },
  );
  const originalFetch = globalThis.fetch;
  globalThis.fetch = runtimeKeyCore(credentials);
  try {
    handleAgentMessage(
      socket,
      JSON.stringify({
        type: "execute",
        agentId: agentId,
        sessionId: "chat-1",
        eventId: "event-1",
        input: "hi",
      }),
      gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "1000" }),
      async (): Promise<never> => connection as never,
    );
    await waitForGatewayMessage(
      frames,
      (message): boolean => message.type === "done" || message.type === "error",
    );
  } finally {
    stopActiveRun(socket);
    globalThis.fetch = originalFetch;
  }

  return { consumers: consumers, credentials: credentials, frames: frames };
}

// Oldest first, as Tempo may list them: t0 is the oldest.
// Inside the last hour, where a backfill without a range searches first.
const RECENT_START_NS = `${BigInt(Math.floor(Date.now() / 1_000) - 60) * 1_000_000_000n}`;

function tempoSearchHits(
  count: number,
  firstS = Math.floor(Date.now() / 1_000) - count - 1,
): Array<{ traceID: string; startTimeUnixNano: string }> {
  return Array.from({ length: count }, (_, index) => ({
    traceID: `t${index}`,
    startTimeUnixNano: `${BigInt(firstS + index + 1) * 1_000_000_000n}`,
  }));
}

function tempoBatch({
  traceId,
  spanId,
  accountId = TEST_SCOPE.accountId,
  stage = TEST_SCOPE.stageSlug,
  name = "agent.task",
}: {
  traceId: string;
  spanId: string;
  accountId?: string;
  stage?: string;
  name?: string;
}): unknown {
  return {
    resource: {
      attributes: [
        { key: "account_id", value: { stringValue: accountId } },
        { key: "project", value: { stringValue: TEST_SCOPE.projectSlug } },
        { key: "stage", value: { stringValue: stage } },
      ],
    },
    scopeSpans: [
      {
        spans: [
          {
            traceId: traceId,
            spanId: spanId,
            name: name,
            startTimeUnixNano: "1000000000",
            endTimeUnixNano: "2000000000",
            status: { code: 1 },
          },
        ],
      },
    ],
  };
}

const idleNats = async (): Promise<NatsConnection> =>
  zeroBufferConnection(async () => ({
    [Symbol.asyncIterator]: async function* () {
      await new Promise<never>(() => {});
    },
    close: async () => {},
    stop: () => {},
  })) as unknown as NatsConnection;

function countingNats(): {
  nats: () => Promise<NatsConnection>;
  opened: () => number;
  stopped: number[];
} {
  let opened = 0;
  const stopped: number[] = [];
  const nats = async (): Promise<NatsConnection> =>
    zeroBufferConnection(async () => {
      opened += 1;
      const consumer = opened;

      return {
        [Symbol.asyncIterator]: async function* () {},
        close: async () => {},
        stop: () => {
          stopped.push(consumer);
        },
      };
    }) as unknown as NatsConnection;

  return { nats: nats, opened: (): number => opened, stopped: stopped };
}

// A traces stream whose sequence 1 is the first trace id, open to rows published later. It reports
// a busy stage's backlog unless told otherwise, and `failure` breaks its first read once.
function liveTraceStream(
  published: Array<string | Partial<ObservabilitySpanRow>>,
  backlog = 1_000,
  failure?: "throw" | "end" | "hang",
): {
  nats: () => Promise<NatsConnection>;
  publish: (row: string | Partial<ObservabilitySpanRow>) => void;
  end: () => void;
} {
  const encoder = new TextEncoder();
  const rows = [...published];
  let ended = false;
  let pulls = 0;
  const nats = async (): Promise<NatsConnection> => {
    let start = 1;
    const connection = zeroBufferConnection(
      async () => {
        let stopped = false;
        pulls += 1;
        const broken = pulls === 1 ? failure : undefined;

        return {
          [Symbol.asyncIterator]: async function* () {
            for (let seq = start; !stopped;) {
              if (broken && seq > start) {
                if (broken === "throw") throw new Error("NATS is down");
                if (broken === "hang") await new Promise(() => {});

                return;
              }
              if (seq > rows.length) {
                if (ended) return;
                await Promise.resolve();
                await new Promise((resolve) => setTimeout(resolve, 5));
                continue;
              }
              const row = rows[seq - 1];
              yield {
                data: encoder.encode(
                  JSON.stringify(
                    typeof row === "string"
                      ? { traceId: row, spanId: "root" }
                      : row,
                  ),
                ),
                info: { pending: rows.length - seq },
                seq: seq,
              };
              seq += 1;
            }
          },
          close: async () => {},
          stop: () => {
            stopped = true;
          },
        };
      },
      ({ opt_start_seq }) => {
        start = opt_start_seq ?? 1;
      },
      { bufferedCount: backlog, firstSequence: 1, lastSequence: 20 },
    );

    return connection as unknown as NatsConnection;
  };

  return {
    nats: nats,
    publish: (traceId): void => void rows.push(traceId),
    end: (): void => {
      ended = true;
    },
  };
}

async function settleMicrotasks(): Promise<void> {
  for (let hop = 0; hop < 200; hop += 1) await Promise.resolve();
}

function requestUrl(input: RequestInfo | URL): string {
  return input instanceof Request ? input.url : input.toString();
}

function tempoFetch(hits: ReturnType<typeof tempoSearchHits>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = requestUrl(input);
    if (url.includes("/api/search")) return json({ traces: hits });

    return json({
      batches: [
        tempoBatch({
          traceId: url.slice(url.lastIndexOf("/") + 1),
          spanId: "root",
        }),
      ],
    });
  }) as unknown as typeof fetch;
}

function observabilitySocket(key?: Buffer): {
  socket: Bun.ServerWebSocket<ObservabilityGatewayData>;
  sent: Array<Record<string, unknown>>;
} {
  const sent: Array<Record<string, unknown>> = [];
  const socket = {
    readyState: WebSocket.OPEN,
    close: () => {},
    getBufferedAmount: () => 0,
    send: (value: string) =>
      sent.push(JSON.parse(value) as Record<string, unknown>),
    data: {
      kind: "observability",
      scope: TEST_SCOPE,
      cursorKey: key,
    },
  } as unknown as Bun.ServerWebSocket<ObservabilityGatewayData>;

  return { socket: socket, sent: sent };
}

function gatewaySubagentFixture(childKind: "private" | "virtual"): {
  account: { accountId: string };
  taskId: string;
  childAgentId: string;
  publicConversationKey: string;
} {
  const account = { accountId: "acct_test" };
  const parentEventId = scopedDirectEventId(
    account.accountId,
    "agent_parent",
    "parent-event",
  );
  const taskId = createSubagentTaskId(
    parentEventId,
    "019833ce-7f5d-7000-8000-000000000001",
  );
  const childAgentId =
    childKind === "virtual" ? `virtual_subagent_${taskId}` : "agent_private";

  return {
    account: account,
    taskId: taskId,
    childAgentId: childAgentId,
    publicConversationKey: "subagent-child",
  };
}

function replayThenLiveConnection(
  fixture: ReturnType<typeof gatewaySubagentFixture>,
) {
  const encoder = new TextEncoder();
  const subject = streamResponseSubject(
    fixture.account.accountId,
    fixture.childAgentId,
    fixture.publicConversationKey,
  );
  const streamMessage = (sequence: number, data: Record<string, unknown>) => ({
    seq: sequence,
    data: encoder.encode(
      JSON.stringify({
        type: "stream",
        headers: {
          accountId: fixture.account.accountId,
          agentId: fixture.childAgentId,
          conversationKey: fixture.publicConversationKey,
          eventId: fixture.taskId,
          connectionId: fixture.taskId,
        },
        data: data,
        sequence: sequence,
      }),
    ),
  });
  const messages = [
    streamMessage(10, { type: "reasoning-delta", text: "thinking" }),
    streamMessage(11, { type: "done" }),
  ];

  return {
    jetstreamManager: async () => ({
      streams: {
        add: async () => {},
        getMessage: async () => ({ seq: 10, subject: subject }),
        info: async (
          _name: string,
          options?: { subjects_filter?: string },
        ) => ({
          created: "2026-07-24T00:00:00.000Z",
          state: {
            first_seq: 10,
            last_seq: 10,
            subjects: options?.subjects_filter ? { [subject]: 1 } : {},
          },
        }),
        update: async () => {},
      },
    }),
    jetstream: () => ({
      consumers: {
        get: async () => ({
          consume: async () => ({
            [Symbol.asyncIterator]: async function* () {
              for (const message of messages) {
                yield message;
              }
            },
            close: async () => {},
            closed: (): Promise<void> => new Promise<never>(() => {}),
          }),
          delete: async (): Promise<boolean> => true,
        }),
      },
    }),
  };
}

async function waitForGatewayMessage(
  sent: Array<Record<string, unknown>>,
  predicate: (message: Record<string, unknown>) => boolean,
  attempts = 100,
): Promise<void> {
  await waitForCondition(
    () => sent.some(predicate),
    attempts,
    () => `Timed out waiting for gateway message: ${JSON.stringify(sent)}`,
  );
}

// `sent.some()` never calls its predicate while `sent` is empty, hence this. Microtasks only:
// in bun 1.4.2 a queued setImmediate can stall a fake clock.
async function waitForCondition(
  condition: () => boolean,
  attempts = 100,
  describe: () => string = () => "condition",
): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (condition()) {
      return;
    }
    if (jest.isFakeTimers()) {
      for (let hop = 0; hop < 100; hop += 1) await Promise.resolve();
      jest.advanceTimersByTime(5);
    } else {
      await Bun.sleep(5);
    }
  }

  throw new Error(`Timed out waiting for ${describe()}`);
}

function zeroBufferConnection(
  consume: () => Promise<{
    [Symbol.asyncIterator](): AsyncIterator<{
      seq: number;
      data: Uint8Array;
    }>;
    close(): Promise<void>;
  }>,
  onConsumerOptions?: (options: {
    deliver_policy?: DeliverPolicy;
    opt_start_seq?: number;
  }) => void,
  snapshot = {
    bufferedCount: 0,
    firstSequence: 1,
    lastSequence: 20,
  },
  lookupMs = 0,
) {
  return {
    jetstreamManager: async () => ({
      streams: {
        add: async () => {},
        getMessage: async (
          _stream: string,
          query: { last_by_subj?: string; seq?: number },
        ) => {
          if (lookupMs > 0 && query.seq !== undefined)
            await Bun.sleep(lookupMs);
          if (query.seq !== undefined && query.seq < snapshot.firstSequence)
            throw new Error("no message found");

          return {
            seq: query.last_by_subj
              ? snapshot.lastSequence
              : snapshot.firstSequence,
            subject: "retained",
          };
        },
        info: async (
          _name: string,
          options?: { subjects_filter?: string },
        ) => ({
          created: "2026-07-24T00:00:00.000Z",
          state: {
            first_seq: snapshot.firstSequence,
            last_seq: snapshot.lastSequence,
            subjects: options?.subjects_filter
              ? { [options.subjects_filter]: snapshot.bufferedCount }
              : undefined,
          },
        }),
        update: async () => {},
      },
    }),
    jetstream: () => ({
      consumers: {
        get: async (
          _stream: string,
          options: {
            deliver_policy?: DeliverPolicy;
            opt_start_seq?: number;
          },
        ) => {
          onConsumerOptions?.(options);

          return {
            consume: async () => ({
              closed: (): Promise<void> => new Promise<never>(() => {}),
              ...(await consume()),
            }),
            delete: async (): Promise<boolean> => true,
            info: async (): Promise<{
              delivered: { stream_seq: number };
              num_pending: number;
            }> => ({
              delivered: { stream_seq: (options.opt_start_seq ?? 1) - 1 },
              num_pending: snapshot.bufferedCount,
            }),
          };
        },
      },
    }),
  };
}

test("websocket token reads the broods.token subprotocol", () => {
  const url = new URL("https://gateway.example.com/ws?token=from-query");
  const request = new Request(url, {
    headers: { "sec-websocket-protocol": "broods.v1, broods.token.from-proto" },
  });
  expect(websocketToken(request)).toBe("from-proto");
  expect(websocketUpgradeHeaders(request)).toEqual({
    "Sec-WebSocket-Protocol": "broods.v1",
  });
  expect(websocketUpgradeHeaders(new Request(url))).toBeUndefined();
});

test("a client that offers no subprotocol still upgrades", async () => {
  const server = Bun.serve({
    port: 0,
    fetch: (request, self): Response | undefined =>
      self.upgrade(request, { headers: websocketUpgradeHeaders(request) })
        ? undefined
        : new Response("no upgrade", { status: 400 }),
    websocket: {
      message: (): void => {},
      open: (socket): void => socket.close(1000, "ok"),
    },
  });
  try {
    const response = await fetch(`http://localhost:${server.port}/ws`, {
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": btoa("the sample nonce"),
      },
    });
    expect(response.status).toBe(101);
  } finally {
    await server.stop(true);
  }
});

test("observability selectors keep a hostile stage slug inside the string", () => {
  const scope = {
    accountId: "acct-1",
    projectSlug: "shop",
    stageSlug: 'dev"} or {stage=~".+',
    endpointIds: [],
    expiresAt: Number.MAX_SAFE_INTEGER,
  };
  expect(quoteLabel(scope.stageSlug)).toBe('"dev\\"} or {stage=~\\".+"');
  expect(lokiBackfillQuery(scope, "DEBUG")).toBe(
    '{account_id="acct-1",project="shop",stage="dev\\"} or {stage=~\\".+",service_name!="broods-sandbox"}',
  );
});

test("resolveRequestId reuses an inbound id only when it matches the issued shape", () => {
  expect(resolveRequestId("a1b2-c3_d4.e5")).toBe("a1b2-c3_d4.e5");
  expect(resolveRequestId("has spaces")).not.toBe("has spaces");
  expect(resolveRequestId("drop\ntable")).not.toContain("\n");
  expect(resolveRequestId("x".repeat(129))).toHaveLength(36);
  expect(resolveRequestId(null)).toHaveLength(36);
  expect(resolveRequestId("")).toHaveLength(36);
});

test("withRequestId stamps the header without replacing one already set", async () => {
  const stamped = withRequestId(new Response("body"), "req_1");
  expect(stamped.headers.get("x-request-id")).toBe("req_1");
  expect(await stamped.text()).toBe("body");

  const upstream = new Response("x", {
    headers: { "x-request-id": "req_upstream" },
  });
  expect(withRequestId(upstream, "req_2").headers.get("x-request-id")).toBe(
    "req_upstream",
  );
});

test("withRequestId preserves status and existing headers", () => {
  const source = new Response("no", {
    status: 429,
    headers: { "Retry-After": "30", "Content-Type": "application/json" },
  });
  const stamped = withRequestId(source, "req_3");

  expect(stamped.status).toBe(429);
  expect(stamped.headers.get("Retry-After")).toBe("30");
  expect(stamped.headers.get("Content-Type")).toBe("application/json");
  expect(stamped.headers.get("x-request-id")).toBe("req_3");
});

test("the gateway spells the user token header and subprotocol as core does", () => {
  expect(USER_TOKEN_HEADER).toBe(CORE_USER_TOKEN_HEADER);
  const request = new Request("https://gateway.example.com/ws", {
    headers: {
      "sec-websocket-protocol": `broods.v1, broods.token.bsk_key, ${USER_TOKEN_SUBPROTOCOL_PREFIX}buat_from-proto`,
    },
  });
  expect(websocketUserToken(request)).toBe("buat_from-proto");
  expect(websocketToken(request)).toBe("bsk_key");
  expect(
    websocketUserToken(
      new Request("https://gateway.example.com/ws", {
        headers: { [USER_TOKEN_HEADER]: " buat_from-header " },
      }),
    ),
  ).toBe("buat_from-header");
  expect(
    websocketUserToken(new Request("https://gateway.example.com/ws")),
  ).toBeUndefined();
});

test("the socket scope lookup carries the user token, and its namespace comes back", async (): Promise<void> => {
  const sent: Array<string | null> = [];
  const answer = async (
    _input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    sent.push(new Headers(init?.headers).get(USER_TOKEN_HEADER));

    return Response.json({
      accountId: "account-1",
      projectSlug: "project",
      stageSlug: "production",
      endpointIds: ["endpoint-1"],
      conversationPrefix: "bsu:alice:",
    });
  };

  const scope = await resolveSocketScope(
    "agent",
    "bsk_runtime",
    "https://core.example",
    answer,
    "buat_alice",
  );
  await resolveSocketScope(
    "agent",
    "bsk_runtime",
    "https://core.example",
    answer,
  );

  expect(sent).toEqual(["buat_alice", null]);
  expect(scope).toMatchObject({
    kind: "resolved",
    scope: { conversationPrefix: "bsu:alice:" },
  });
});

test("an agent socket closes when its user token dies, unless it closed first", async (): Promise<void> => {
  const closes: Array<[number | undefined, string | undefined]> = [];
  const socket = gatewaySocket([]);
  const close = (code?: number, reason?: string): void => {
    closes.push([code, reason]);
  };
  socket.close = close;
  socket.data.userTokenExpiresAt = Date.now() + 20;
  const closedFirst = gatewaySocket([]);
  closedFirst.close = close;
  closedFirst.data.userTokenExpiresAt = Date.now() + 20;
  const withoutToken = gatewaySocket([]);
  withoutToken.close = close;

  watchUserTokenLifetime(socket);
  watchUserTokenLifetime(closedFirst);
  watchUserTokenLifetime(withoutToken);
  cleanupAgentSocket(closedFirst);
  await Bun.sleep(60);

  expect(closes).toEqual([[4419, "User token expired"]]);
});

test("a user's run sends the token to core and streams from the user's namespace", async (): Promise<void> => {
  const frames: Array<Record<string, unknown>> = [];
  const socket = gatewaySocket(frames);
  socket.data.token = "bsk_runtime";
  socket.data.userToken = "buat_alice";
  socket.data.conversationPrefix = "bsu:alice:";
  const userTokens: Array<string | null> = [];
  const subjects: string[] = [];
  const base = zeroBufferConnection(async () => ({
    [Symbol.asyncIterator]: async function* (): AsyncGenerator<never> {},
    close: async (): Promise<void> => {},
  }));
  const connection = {
    ...base,
    jetstreamManager: async () => {
      const manager = await base.jetstreamManager();

      return {
        streams: {
          ...manager.streams,
          info: async (
            name: string,
            options?: { subjects_filter?: string },
          ) => {
            if (options?.subjects_filter)
              subjects.push(options.subjects_filter);

            return manager.streams.info(name, options);
          },
        },
      };
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      userTokens.push(new Headers(init?.headers).get(USER_TOKEN_HEADER));

      return Response.json(
        { eventId: "bsu:alice:event-1", status: "completed" },
        { status: 202 },
      );
    },
    { preconnect: (): void => {} },
  );
  try {
    handleAgentMessage(
      socket,
      JSON.stringify({
        type: "execute",
        agentId: "agent_public",
        sessionId: "chat-1",
        eventId: "event-1",
        input: "hi",
      }),
      gatewayLimitsFromEnv({ GATEWAY_RUN_START_TIMEOUT_MS: "1000" }),
      async (): Promise<never> => connection as never,
    );
    await waitForCondition((): boolean => subjects.length > 0);
  } finally {
    stopActiveRun(socket);
    globalThis.fetch = originalFetch;
  }

  expect(userTokens[0]).toBe("buat_alice");
  expect(subjects).toContain(
    streamResponseSubject("acct_test", "agent_public", "bsu:alice:chat-1"),
  );
  expect(subjects).not.toContain(
    streamResponseSubject("acct_test", "agent_public", "chat-1"),
  );
});

test("bounded log history queries once and continues without skipping timestamp ties", async () => {
  const originalFetch = globalThis.fetch;
  const originalLokiUrl = process.env.LOKI_URL;
  process.env.LOKI_URL = "http://loki.example";
  const { socket, sent } = observabilitySocket();
  const requests: URL[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requests.push(new URL(requestUrl(input)));
    return json({
      data: {
        result: [
          {
            stream: {},
            values: [
              ["9000000", "new"],
              ["8000000", "tie-a"],
              ["8000000", "tie-b"],
            ],
          },
        ],
      },
    });
  }) as typeof fetch;
  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({
        type: "subscribe",
        stream: "logs",
        backfill: 2,
        historyOnly: true,
        range: { from: 1, to: 10 },
      }),
      idleNats,
    );
    await waitForGatewayMessage(sent, (message) => message.type === "backfill");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.searchParams.get("start")).toBe("1000000");
    expect(requests[0]!.searchParams.get("end")).toBe("9999999");
    expect(requests[0]!.searchParams.get("limit")).toBe("3");
    expect(sent.find((message) => message.type === "backfill")).toMatchObject({
      nextTo: 9,
      entries: [{ message: "new" }],
    });
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.LOKI_URL = originalLokiUrl;
  }
});

test("bounded Tempo searches narrow a saturated unordered result before paging", async () => {
  const originalFetch = globalThis.fetch;
  const starts: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(requestUrl(input));
    starts.push(url.searchParams.get("start") ?? "");
    return json({
      traces:
        starts.length === 1
          ? [
              { traceID: "a", startTimeUnixNano: "1000000000" },
              { traceID: "b", startTimeUnixNano: "2000000000" },
            ]
          : [],
    });
  }) as typeof fetch;
  try {
    const pages = await Array.fromAsync(
      fetchTempoBackfill("http://tempo.example", TEST_SCOPE, 1, undefined, {
        from: 0,
        to: 3600000,
      }),
    );
    expect(starts).toEqual(["0", "1800"]);
    expect(pages).toEqual([{ rows: [], failures: 0, nextTo: 1800000 }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("an hour range off a whole second is one Tempo page with nothing older", async () => {
  const originalFetch = globalThis.fetch;
  const starts: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    starts.push(new URL(requestUrl(input)).searchParams.get("start") ?? "");

    return json({ traces: [] });
  }) as typeof fetch;
  try {
    const pages = await Array.fromAsync(
      fetchTempoBackfill("http://tempo.example", TEST_SCOPE, 50, undefined, {
        from: 500,
        to: 3_600_500,
      }),
    );
    expect(starts).toEqual(["0"]);
    expect(pages).toEqual([]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a sparse bounded sandbox page searches only one hour without starting a poll", async () => {
  const originalFetch = globalThis.fetch;
  const originalLokiUrl = process.env.LOKI_URL;
  process.env.LOKI_URL = "http://loki.example";
  const { socket, sent } = observabilitySocket();
  const requests: URL[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    requests.push(new URL(requestUrl(input)));

    return json({ data: { result: [] } });
  }) as typeof fetch;
  openObservabilitySocket(socket);
  try {
    const range = { from: 0, to: 86_400_000 };
    await handleObservabilityMessage(
      socket,
      JSON.stringify({
        type: "subscribe",
        stream: "logs",
        backfill: 10,
        historyOnly: true,
        range: range,
        sandboxId: "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b",
      }),
      async (): Promise<never> => {
        throw new Error("history opened live transport");
      },
    );
    await waitForGatewayMessage(sent, (message) => message.type === "backfill");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.searchParams.get("start")).toBe(
      String(82_800_000n * 1_000_000n),
    );
    expect(requests[0]!.searchParams.get("query")).toContain(
      'sandbox_id="0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b"',
    );
    expect(sent.find((message) => message.type === "backfill")).toMatchObject({
      entries: [],
      range: range,
      nextTo: 82_800_000,
    });
    await handleObservabilityMessage(
      socket,
      JSON.stringify({
        type: "subscribe",
        stream: "logs",
        backfill: 10,
        historyOnly: true,
        range: { from: 0, to: 82_800_000 },
        sandboxId: "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b",
      }),
      idleNats,
    );
    await waitForCondition(
      () => sent.filter((message) => message.type === "backfill").length === 2,
    );
    expect(requests).toHaveLength(2);
    expect(sent.filter((message) => message.type === "ready")).toHaveLength(1);
    await handleObservabilityMessage(
      socket,
      JSON.stringify({
        type: "subscribe",
        stream: "logs",
        backfill: 10,
        sandboxId: "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b",
      }),
      idleNats,
    );
    await waitForCondition(() => requests.length === 3);
    expect(sent.filter((message) => message.type === "ready")).toHaveLength(2);
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.LOKI_URL = originalLokiUrl;
  }
});

test("every sandbox's lines arrive in time order", async () => {
  const originalFetch = globalThis.fetch;
  const originalLokiUrl = process.env.LOKI_URL;
  process.env.LOKI_URL = "http://loki.example";
  const { socket, sent } = observabilitySocket();
  const stream = (job: string, stamps: number[]): object => ({
    stream: { source: "sandbox-job", job_id: job },
    values: stamps.map((ns) => [String(ns), `line ${ns}`]),
  });
  globalThis.fetch = (async (): Promise<Response> =>
    json({
      data: { result: [stream("a", [30, 10]), stream("b", [20])] },
    })) as unknown as typeof fetch;
  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({
        type: "subscribe",
        stream: "logs",
        backfill: 10,
        allSandboxes: true,
      }),
      idleNats,
    );
    await waitForGatewayMessage(sent, (message) => message.type === "backfill");

    expect(sent.find((message) => message.type === "backfill")).toMatchObject({
      entries: [
        { message: "line 10" },
        { message: "line 20" },
        { message: "line 30" },
      ],
    });
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.LOKI_URL = originalLokiUrl;
  }
});

test("bounded trace chunks and their closer echo the requested range", async () => {
  const originalFetch = globalThis.fetch;
  const originalTempoUrl = process.env.TEMPO_URL;
  process.env.TEMPO_URL = "http://tempo.example";
  const { socket, sent } = observabilitySocket();
  const range = { from: 0, to: 3000 };
  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    if (requestUrl(input).includes("/api/search"))
      return json({ traces: tempoSearchHits(1, 0) });

    return json({ batches: [tempoBatch({ traceId: "t0", spanId: "root" })] });
  }) as typeof fetch;
  openObservabilitySocket(socket);
  try {
    await handleObservabilityMessage(
      socket,
      JSON.stringify({
        type: "subscribe",
        stream: "traces",
        backfill: 10,
        historyOnly: true,
        range: range,
      }),
      idleNats,
    );
    await waitForGatewayMessage(
      sent,
      (message) => message.type === "backfill" && !message.more,
    );
    const pieces = sent.filter((message) => message.type === "backfill");
    expect(pieces).toHaveLength(2);
    expect(
      pieces.every(
        (message) => JSON.stringify(message.range) === JSON.stringify(range),
      ),
    ).toBe(true);
    expect(pieces[0]!.more).toBe(true);
  } finally {
    cleanupObservabilitySocket(socket);
    globalThis.fetch = originalFetch;
    process.env.TEMPO_URL = originalTempoUrl;
  }
});

test.each([
  {
    name: "a reader slower than the search budget gets every trace",
    traces: 30,
  },
  {
    name: "a Tempo that stops answering ends the page at the search budget",
    traces: 30,
    broken: true,
  },
])("$name", async ({ traces, broken = false }) => {
  const originalFetch = globalThis.fetch;
  const timeout = spyOn(AbortSignal, "timeout");
  const budget = new AbortController();
  timeout.mockImplementationOnce((): AbortSignal => budget.signal);
  const tempo = tempoFetch(tempoSearchHits(traces, 0));
  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    if (broken && !requestUrl(input).includes("/api/search"))
      throw new Error("Tempo is down");

    return await tempo(input);
  }) as typeof fetch;
  try {
    let seen = 0;
    const read = async (): Promise<number> => {
      for await (const chunk of fetchTempoBackfill(
        "http://tempo.example",
        TEST_SCOPE,
        traces,
        undefined,
        { from: 0, to: 60_000 },
      )) {
        seen += chunk.rows.length;
        budget.abort(new Error("out of time"));
      }

      return seen;
    };
    if (broken) await expect(read()).rejects.toThrow("out of time");
    else expect(await read()).toBe(traces);
  } finally {
    timeout.mockRestore();
    globalThis.fetch = originalFetch;
  }
});

test("overlapping older traces do not hide a complete page of starts inside the window", async () => {
  const originalFetch = globalThis.fetch;
  const limits: number[] = [];
  const summaries = [
    { traceID: "old-a", startTimeUnixNano: "1000000000" },
    { traceID: "old-b", startTimeUnixNano: "2000000000" },
    { traceID: "inside", startTimeUnixNano: "1500000000000" },
  ];
  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(requestUrl(input));
    if (url.pathname === "/api/search") {
      const limit = Number(url.searchParams.get("limit"));
      limits.push(limit);

      return json({ traces: summaries.slice(0, limit) });
    }

    return json({
      batches: [tempoBatch({ traceId: "inside", spanId: "root" })],
    });
  }) as typeof fetch;
  try {
    const chunks = await Array.fromAsync(
      fetchTempoBackfill("http://tempo.example", TEST_SCOPE, 1, undefined, {
        from: 1_000_000,
        to: 2_000_000,
      }),
    );
    expect(limits).toEqual([2, 4]);
    expect(
      chunks.flatMap((chunk) => chunk.rows).map((row) => row.traceId),
    ).toEqual(["inside"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("overlapping trace search fails without certifying a page at its summary cap", async () => {
  const originalFetch = globalThis.fetch;
  const limits: number[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(requestUrl(input));
    const limit = Number(url.searchParams.get("limit"));
    limits.push(limit);

    return json({
      traces: Array.from({ length: limit }, (_, index) => ({
        traceID: `old-${index}`,
        startTimeUnixNano: "1000000000",
      })),
    });
  }) as typeof fetch;
  try {
    await expect(
      Array.fromAsync(
        fetchTempoBackfill("http://tempo.example", TEST_SCOPE, 1, undefined, {
          from: 1_000_000,
          to: 2_000_000,
        }),
      ),
    ).rejects.toThrow("Too many overlapping traces");
    expect(limits).toEqual([2, 4, 8, 16, 32, 64, 128, 256, 501]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
