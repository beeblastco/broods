import { afterEach, expect, jest, setSystemTime, spyOn, test } from "bun:test";
import { BroodsAccountClient } from "../src/account.ts";
import {
  fetchObservabilityLogs,
  fetchObservabilityLogPage,
  fetchObservabilitySpans,
  fetchObservabilityTrace,
  revealObservabilityTrace,
  subscribeObservabilityLogs,
  withoutSealedFields,
} from "../src/observability-client.ts";
import {
  isObservabilityClientMessage,
  SEALED_EMPTY_CHARS,
  type ObservabilityLogEntry,
  type ObservabilityServerMessage,
  type ObservabilitySpanRow,
} from "../src/observability-contracts.ts";

class FakeObservabilitySocket {
  static instances: FakeObservabilitySocket[] = [];
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  sent: string[] = [];

  constructor(readonly url: string) {
    FakeObservabilitySocket.instances.push(this);
    queueMicrotask((): void => {
      this.readyState = 1;
      this.onopen?.({});
    });
  }

  send(value: string): void {
    this.sent.push(value);
  }

  close(code = 1000, reason = "closed"): void {
    this.readyState = 3;
    this.onclose?.({ code: code, reason: reason });
  }

  emit(message: ObservabilityServerMessage): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

const originalWebSocket = globalThis.WebSocket;

afterEach((): void => {
  jest.useRealTimers();
  setSystemTime();
  FakeObservabilitySocket.instances = [];
  globalThis.WebSocket = originalWebSocket;
});

test("reconnects transient log sockets and de-duplicates overlap backfill", async (): Promise<void> => {
  jest.useFakeTimers();
  globalThis.WebSocket = FakeObservabilitySocket as unknown as typeof WebSocket;
  const controller = new AbortController();
  const stream = subscribeObservabilityLogs(
    {
      baseUrl: "https://app.example",
      credential: async (): Promise<string> => "secret-key",
      project: "demo",
      stage: "development",
    },
    { backfill: 100, signal: controller.signal },
  );
  const firstEntry: ObservabilityLogEntry = {
    ts: 1,
    level: "INFO",
    eventType: "agent.started",
    message: "first",
  };
  const secondEntry: ObservabilityLogEntry = {
    ts: 2,
    level: "INFO",
    eventType: "agent.finished",
    message: "second",
  };

  const first = stream.next();
  await flushMicrotasks();
  FakeObservabilitySocket.instances[0]!.emit({
    type: "log",
    entry: firstEntry,
  });
  expect((await first).value).toEqual(firstEntry);

  const second = stream.next();
  FakeObservabilitySocket.instances[0]!.close(1006, "gateway restart");
  await advance(550);
  expect(FakeObservabilitySocket.instances).toHaveLength(2);
  FakeObservabilitySocket.instances[1]!.emit({
    type: "backfill",
    stream: "logs",
    entries: [firstEntry, secondEntry],
  });
  expect((await second).value).toEqual(secondEntry);

  controller.abort();
  await stream.return(undefined);
});

test("a subscription names one sandbox or all of them, for logs only", (): void => {
  const accepts = (fields: Record<string, unknown>): boolean =>
    isObservabilityClientMessage({
      type: "subscribe",
      stream: "logs",
      ...fields,
    });

  expect(accepts({ allSandboxes: true })).toBe(true);
  expect(accepts({ allSandboxes: "yes" })).toBe(false);
  expect(accepts({ allSandboxes: true, stream: "traces" })).toBe(false);
  expect(
    accepts({
      allSandboxes: true,
      sandboxId: "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b",
    }),
  ).toBe(false);
});

test("reports each reconnect and gives up after a minute down", async (): Promise<void> => {
  jest.useFakeTimers();
  globalThis.WebSocket = FakeObservabilitySocket as unknown as typeof WebSocket;
  const attempts: string[] = [];
  const stream = subscribeObservabilityLogs(
    {
      baseUrl: "https://app.example",
      credential: async (): Promise<string> => "secret-key",
      project: "demo",
      stage: "development",
    },
    {
      onReconnect: (attempt: number, reason: string): void => {
        attempts.push(`${attempt}: ${reason}`);
      },
    },
  );
  const result = stream.next();
  await flushMicrotasks();
  FakeObservabilitySocket.instances[0]!.close(1006, "gateway down");
  await flushMicrotasks();
  expect(attempts).toEqual(["1: Observability WebSocket closed: gateway down"]);

  setSystemTime(new Date(Date.now() + 61_000));
  await advance(550);
  FakeObservabilitySocket.instances[1]!.close(1006, "gateway down");

  await expect(result).rejects.toThrow(
    "Gave up reconnecting to the live logs after 60 s. Last error: Observability WebSocket closed: gateway down",
  );
  expect(attempts).toHaveLength(1);
});

test("keeps reconnecting past a minute down when asked to", async (): Promise<void> => {
  jest.useFakeTimers();
  globalThis.WebSocket = FakeObservabilitySocket as unknown as typeof WebSocket;
  const controller = new AbortController();
  const stream = subscribeObservabilityLogs(
    {
      baseUrl: "https://app.example",
      credential: async (): Promise<string> => "secret-key",
      project: "demo",
      stage: "development",
    },
    { keepReconnecting: true, signal: controller.signal },
  );
  const result = stream.next();
  await flushMicrotasks();
  FakeObservabilitySocket.instances[0]!.close(1006, "gateway down");

  setSystemTime(new Date(Date.now() + 61_000));
  await advance(550);
  FakeObservabilitySocket.instances[1]!.close(1006, "gateway down");
  await advance(1_050);
  expect(FakeObservabilitySocket.instances).toHaveLength(3);

  controller.abort();
  await result;
});

test("reconnects a socket the gateway never answers", async (): Promise<void> => {
  jest.useFakeTimers();
  globalThis.WebSocket = FakeObservabilitySocket as unknown as typeof WebSocket;
  const controller = new AbortController();
  const attempts: string[] = [];
  const stream = subscribeObservabilityLogs(
    {
      baseUrl: "https://app.example",
      credential: async (): Promise<string> => "secret-key",
      project: "demo",
      stage: "development",
    },
    {
      signal: controller.signal,
      onReconnect: (attempt: number, reason: string): void => {
        attempts.push(`${attempt}: ${reason}`);
      },
    },
  );
  const result = stream.next();
  await flushMicrotasks();
  expect(FakeObservabilitySocket.instances[0]!.sent).toHaveLength(1);
  await advance(15_000);
  expect(attempts).toEqual([
    "1: The observability gateway did not answer within 15 s.",
  ]);

  controller.abort();
  await result;
});

test("requests live-only logs when no backfill is requested", async (): Promise<void> => {
  globalThis.WebSocket = FakeObservabilitySocket as unknown as typeof WebSocket;
  const controller = new AbortController();
  const stream = subscribeObservabilityLogs(
    {
      baseUrl: "https://app.example",
      credential: async (): Promise<string> => "secret-key",
      project: "demo",
      stage: "development",
    },
    { signal: controller.signal },
  );

  const pending = stream.next();
  await Bun.sleep(0);

  expect(JSON.parse(FakeObservabilitySocket.instances[0]!.sent[0]!)).toEqual({
    type: "subscribe",
    stream: "logs",
    liveOnly: true,
  });

  controller.abort();
  await stream.return(undefined);
  await pending;
});

test("does not include the credential in connection errors", async (): Promise<void> => {
  globalThis.WebSocket = FakeObservabilitySocket as unknown as typeof WebSocket;
  const stream = subscribeObservabilityLogs({
    baseUrl: "https://app.example",
    credential: async (): Promise<string> => "do-not-leak",
    project: "demo",
    stage: "development",
  });
  const result = stream.next();
  await Bun.sleep(0);
  FakeObservabilitySocket.instances[0]!.emit({
    type: "error",
    error: "Unauthorized",
  });

  await expect(result).rejects.toThrow("Unauthorized");
  await expect(result).rejects.not.toThrow("do-not-leak");
});

async function flushMicrotasks(): Promise<void> {
  for (let turn = 0; turn < 50; turn++) await Promise.resolve();
}

async function advance(ms: number): Promise<void> {
  await flushMicrotasks();
  jest.advanceTimersByTime(ms);
  await flushMicrotasks();
}

const traceOptions = {
  baseUrl: "https://app.example",
  credential: async (): Promise<string> => "ticket",
  project: "demo",
  stage: "development",
};
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";

test("fetches one trace by id and closes its socket", async (): Promise<void> => {
  globalThis.WebSocket = FakeObservabilitySocket as unknown as typeof WebSocket;
  const pending = fetchObservabilityTrace(traceOptions, TRACE_ID);
  await Bun.sleep(0);
  const socket = FakeObservabilitySocket.instances[0]!;
  expect(socket.url).toBe(
    "wss://app.example/v1/projects/demo/stages/development/observability/ws",
  );
  expect(JSON.parse(socket.sent[0]!)).toEqual({
    type: "fetchTrace",
    traceId: TRACE_ID,
  });
  const span: ObservabilitySpanRow = {
    traceId: TRACE_ID,
    spanId: "00f067aa0ba902b7",
    name: "task",
    kind: "task",
    startTimeMs: 1,
    endTimeMs: 2,
    durationMs: 1,
    status: "error",
    error: "boom",
  };
  socket.emit({ type: "backfill", stream: "traces", entries: [span] });

  expect(await pending).toEqual([span]);
  expect(socket.readyState).toBe(3);
});

test("a backfill that fails partway keeps its rows and says why, with no live consumer", async (): Promise<void> => {
  globalThis.WebSocket = FakeObservabilitySocket as unknown as typeof WebSocket;
  const pending = fetchObservabilitySpans(traceOptions, 5);
  await Bun.sleep(0);
  const socket = FakeObservabilitySocket.instances[0]!;
  expect(JSON.parse(socket.sent[0]!)).toMatchObject({
    type: "subscribe",
    stream: "traces",
    historyOnly: true,
  });
  const span: ObservabilitySpanRow = {
    traceId: TRACE_ID,
    spanId: "00f067aa0ba902b7",
    name: "task",
    kind: "task",
    startTimeMs: 1,
    endTimeMs: 2,
    durationMs: 1,
    status: "ok",
  };
  socket.emit({
    type: "backfill",
    stream: "traces",
    entries: [span],
    more: true,
  });
  socket.emit({
    type: "backfill",
    stream: "traces",
    entries: [],
    error: "1 trace could not be loaded",
  });

  expect(await pending).toEqual({
    rows: [span],
    error: "1 trace could not be loaded",
  });
});

test("an empty sealed text reads as empty, and a reveal never asks core for it", async (): Promise<void> => {
  const empty = "e".repeat(SEALED_EMPTY_CHARS);
  const step: ObservabilitySpanRow = {
    traceId: "a".repeat(32),
    spanId: "step",
    name: "model.step",
    kind: "model.step",
    startTimeMs: 1,
    endTimeMs: 2,
    durationMs: 1,
    status: "error",
    error: "error: hmac-sha256:01",
    attributes: {
      "error.sealed": empty,
      "model.reasoning": "hmac-sha256:02",
      "model.reasoning.sealed": `${empty}text`,
      "model.response": "hmac-sha256:01",
      "model.response.sealed": empty,
    },
  };
  const shown = withoutSealedFields(step);
  expect(shown.error).toBe("error: hmac-sha256:01");
  expect(shown.attributes).toEqual({
    "model.reasoning": "hmac-sha256:02",
    "model.response": "",
  });

  const core = spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ revealed: { "model.reasoning": "why" } }),
  );
  try {
    const opened = await revealObservabilityTrace(
      {
        baseUrl: "https://broods.test",
        credential: async (): Promise<string> => "ticket",
      },
      step.traceId,
      [step, { ...step, attributes: { "model.response.sealed": empty } }],
    );
    expect(opened.revealed).toBe(1);
    expect(opened.spans[0]?.attributes).toEqual({
      "model.reasoning": "why",
      "model.response": "",
    });
    expect(core.mock.calls.map(([, init]): unknown => init?.body)).toEqual([
      JSON.stringify({
        spanId: step.spanId,
        sealed: { "model.reasoning": `${empty}text` },
      }),
    ]);
  } finally {
    core.mockRestore();
  }
});

test("rejects with the gateway's reason when the trace is not in the stage", async (): Promise<void> => {
  globalThis.WebSocket = FakeObservabilitySocket as unknown as typeof WebSocket;
  const pending = fetchObservabilityTrace(traceOptions, TRACE_ID);
  await Bun.sleep(0);
  FakeObservabilitySocket.instances[0]!.emit({
    type: "backfill",
    stream: "traces",
    entries: [],
    error: "Trace not found in this stage",
  });

  await expect(pending).rejects.toThrow("Trace not found in this stage");
});

test("a zero-line log read returns at once, as the gateway sends no backfill for it", async (): Promise<void> => {
  globalThis.WebSocket = FakeObservabilitySocket as unknown as typeof WebSocket;

  const rows = await fetchObservabilityLogs(
    {
      baseUrl: "https://app.example",
      credential: async (): Promise<string> => "secret-key",
      project: "demo",
      stage: "development",
    },
    { limit: 0 },
  );

  expect(rows).toEqual([]);
  expect(FakeObservabilitySocket.instances).toHaveLength(0);
});

test("listRuns asks the gateway for one agent's runs, and filters here only on an older gateway", async (): Promise<void> => {
  globalThis.WebSocket = FakeObservabilitySocket as unknown as typeof WebSocket;
  const account = new BroodsAccountClient({
    baseUrl: "https://app.example",
    accountSecret: "secret-1",
    fetch: async (): Promise<Response> =>
      Response.json({
        token: "ticket",
        projectSlug: "demo",
        stageSlug: "development",
      }),
  });
  const run = (agentId: string, startTimeMs: number): ObservabilitySpanRow => ({
    traceId: `${TRACE_ID.slice(0, -2)}${startTimeMs}`.padEnd(32, "0"),
    spanId: "00f067aa0ba902b7",
    name: "task",
    kind: "task",
    agentId: agentId,
    startTimeMs: startTimeMs,
    endTimeMs: startTimeMs + 1,
    durationMs: 1,
    status: "ok",
  });
  const rows = [run("ag_B", 30), run("ag_B", 20), run("ag_A", 10)];
  const nextSocket = async (
    index: number,
  ): Promise<FakeObservabilitySocket> => {
    for (
      let tick = 0;
      tick < 20 && !FakeObservabilitySocket.instances[index]?.sent[0];
      tick++
    )
      await Bun.sleep(1);

    return FakeObservabilitySocket.instances[index]!;
  };
  const listAgentA = (): ReturnType<BroodsAccountClient["listRuns"]> =>
    account.listRuns(
      { project: "demo", stage: "development" },
      { agentId: "ag_A", limit: 2 },
    );

  const current = listAgentA();
  const filtered = await nextSocket(0);
  expect(JSON.parse(filtered.sent[0]!)).toMatchObject({
    agentId: "ag_A",
    backfill: 2,
  });
  filtered.emit({ type: "ready", agentId: "ag_A" });
  filtered.emit({ type: "backfill", stream: "traces", entries: [rows[2]!] });
  expect((await current).runs).toHaveLength(1);
  expect(FakeObservabilitySocket.instances).toHaveLength(1);

  FakeObservabilitySocket.instances = [];
  const older = listAgentA();
  const page = await nextSocket(0);
  page.emit({ type: "ready" });
  page.emit({ type: "backfill", stream: "traces", entries: rows.slice(0, 2) });
  const scan = await nextSocket(1);
  expect(JSON.parse(scan.sent[0]!)).toMatchObject({ backfill: 500 });
  scan.emit({ type: "ready" });
  scan.emit({ type: "backfill", stream: "traces", entries: rows });
  const { runs } = await older;
  expect(runs.map((summary): string | undefined => summary.agentId)).toEqual([
    "ag_A",
  ]);
});

test("history waits past the connection deadline after the gateway acknowledges it", async (): Promise<void> => {
  jest.useFakeTimers();
  globalThis.WebSocket = FakeObservabilitySocket as unknown as typeof WebSocket;
  const pending = fetchObservabilityLogs(traceOptions, { limit: 50 });
  const result = pending.then(
    (rows): string => `rows:${rows.length}`,
    (error: Error): string => error.message,
  );
  await flushMicrotasks();
  const socket = FakeObservabilitySocket.instances[0]!;
  socket.emit({ type: "ready" });
  await advance(16_000);
  socket.emit({
    type: "backfill",
    stream: "logs",
    entries: [],
    error: "Loki query timed out after 15000ms",
  });
  expect(await result).toBe("Loki query timed out after 15000ms");
});

test("an acknowledged history request still has a finite deadline", async (): Promise<void> => {
  jest.useFakeTimers();
  globalThis.WebSocket = FakeObservabilitySocket as unknown as typeof WebSocket;
  const result = fetchObservabilityLogs(traceOptions, { limit: 50 }).catch(
    (error: Error): string => error.message,
  );
  await flushMicrotasks();
  const socket = FakeObservabilitySocket.instances[0]!;
  socket.emit({ type: "ready" });
  await advance(45_000);
  expect(await result).toBe(
    "The observability gateway did not answer within 45 s.",
  );
  expect(socket.readyState).toBe(3);
});

test.each([true, false])(
  "bounded log page capability echo: %s",
  async (supported: boolean): Promise<void> => {
    globalThis.WebSocket =
      FakeObservabilitySocket as unknown as typeof WebSocket;
    const range = { from: 1, to: 10000 };
    const pending = fetchObservabilityLogPage(
      {
        baseUrl: "https://app.example",
        credential: async (): Promise<string> => "ticket",
        project: "demo",
        stage: "dev",
      },
      { limit: 10, range: range, allSandboxes: true },
    );
    await flushMicrotasks();
    const socket = FakeObservabilitySocket.instances[0]!;
    expect(JSON.parse(socket.sent[0]!)).toMatchObject({
      allSandboxes: true,
      historyOnly: true,
      range: range,
    });
    socket.emit({
      type: "backfill",
      stream: "logs",
      entries: [],
      nextTo: 5000,
      ...(supported ? { range: range } : {}),
    });
    const result = await pending;
    if (supported) expect(result).toEqual({ rows: [], nextTo: 5000 });
    else {
      expect(result.error).toContain("does not support bounded history");
      expect(result.nextTo).toBeUndefined();
    }
  },
);
