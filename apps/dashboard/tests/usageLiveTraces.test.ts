import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { PathParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  ObservabilityClientMessage,
  ObservabilityServerMessage,
} from "../../../packages/broods/src/observability-contracts";
import { useLiveOverlay } from "../app/(main)/[projectId]/dashboard/components/TokensUsagePanel";
import type { ObservabilitySpanRow } from "../app/hooks/useObservabilityStream";
import { useTween } from "../app/hooks/useTween";
import { STREAM_COMMIT_MS } from "../app/lib/perfReport";

const CURSOR = "AAAAAAAAAAAAAAAAAAAAAA";
const GLOBALS = [
  "IS_REACT_ACT_ENVIRONMENT",
  "WebSocket",
  "cancelAnimationFrame",
  "document",
  "requestAnimationFrame",
  "window",
];

let saved: Array<PropertyDescriptor | undefined> = [];
let savedBaseUrl: string | undefined;
let frames: Array<(now: number) => void> = [];
let sockets: FakeSocket[] = [];
let shown: number[][] = [];
let running = 0;
let root: Root;

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  readonly sent: ObservabilityClientMessage[] = [];
  readyState = FakeSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;

  constructor() {
    sockets.push(this);
  }

  close(): void {
    this.readyState = 3;
  }

  send(message: string): void {
    this.sent.push(JSON.parse(message) as ObservabilityClientMessage);
  }
}

beforeEach(() => {
  frames = [];
  sockets = [];
  saved = GLOBALS.map((name) =>
    Object.getOwnPropertyDescriptor(globalThis, name),
  );
  savedBaseUrl = process.env.NEXT_PUBLIC_BROODS_BASE_URL;
  process.env.NEXT_PUBLIC_BROODS_BASE_URL = "http://127.0.0.1:9";
  const document = {
    nodeType: 9,
    activeElement: null,
    addEventListener: (): void => {},
    removeEventListener: (): void => {},
  };
  const values: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    WebSocket: FakeSocket,
    cancelAnimationFrame: (): void => void (frames = []),
    document: document,
    requestAnimationFrame: (step: (now: number) => void): number =>
      frames.push(step),
    window: {
      HTMLIFrameElement: class {},
      addEventListener: (): void => {},
      removeEventListener: (): void => {},
      document: document,
      matchMedia: (): { matches: boolean } => ({ matches: false }),
    },
  };
  for (const name of GLOBALS)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value: values[name],
      writable: true,
    });
  const container = {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
    addEventListener: (): void => {},
  };
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(() => root.unmount());
  if (savedBaseUrl === undefined)
    delete process.env.NEXT_PUBLIC_BROODS_BASE_URL;
  else process.env.NEXT_PUBLIC_BROODS_BASE_URL = savedBaseUrl;
  GLOBALS.forEach((name, i) => {
    const descriptor = saved[i];
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  });
});

test("a tween animates only when a number changed, and lands on the target", async () => {
  await tween([[0.2, 2]]);
  expect(frames).toHaveLength(0);

  await tween([[0.9, 5]]);
  expect(frames).toHaveLength(1);
  await frame(0);
  await frame(300);
  expect(shown[0][1]).toBeCloseTo(3.5);
  await frame(600);
  expect(shown).toEqual([[0.9, 5]]);
  expect(frames).toHaveLength(0);

  await tween([[0.9, 5]]);
  expect(frames).toHaveLength(0);
});

test("a stream without a backfill resumes after its cursor when the connection drops", async () => {
  await stream("ticket-1");
  const [first] = sockets;
  await act(() => {
    first.onopen?.();
    first.onmessage?.({ data: JSON.stringify({ type: "ready", seq: CURSOR }) });
    first.onclose?.({ code: 1006, reason: "" });
  });
  expect(first.sent).toEqual([{ type: "subscribe", stream: "traces" }]);

  await stream("ticket-2");
  const second = sockets[1];
  await act(() => second.onopen?.());
  expect(second.sent).toEqual([
    { type: "subscribe", stream: "traces", afterSeq: CURSOR },
  ]);
});

test("a run gone quiet is looked up once, and its stored end replaces the running row", async () => {
  await stream("ticket-1");
  const [socket] = sockets;
  const now = Date.now();
  await act(() => {
    socket.onopen?.();
    receive(socket, { type: "ready", seq: CURSOR });
    receive(socket, live(run("lost", now - 120_000)));
    receive(socket, live(run("busy", now - 120_000)));
    receive(
      socket,
      live({ ...run("busy", now), kind: "tool.call", spanId: "t1" }),
    );
  });
  await act(() => Bun.sleep(STREAM_COMMIT_MS * 2));
  const lookups = [{ type: "fetchTrace", traceId: "lost" }];
  expect(socket.sent.slice(1)).toEqual(lookups);
  expect(running).toBe(2);

  const ended = { ...run("lost", now - 120_000), status: "ok" as const };
  await act(() =>
    receive(socket, { type: "backfill", stream: "traces", entries: [ended] }),
  );
  expect(running).toBe(1);
  expect(socket.sent.slice(1)).toEqual(lookups);
});

test("a run still going after its lookup is not asked for again at once", async () => {
  await stream("ticket-1");
  const [socket] = sockets;
  await act(() => {
    socket.onopen?.();
    receive(socket, { type: "ready", seq: CURSOR });
    receive(socket, live(run("slow", Date.now() - 120_000)));
  });
  await act(() => Bun.sleep(STREAM_COMMIT_MS * 2));
  await act(() =>
    receive(socket, {
      type: "backfill",
      stream: "traces",
      entries: [],
      error: "Trace not found",
    }),
  );
  expect(socket.sent.slice(1)).toEqual([
    { type: "fetchTrace", traceId: "slow" },
  ]);
});

test("a run without an end stops counting after 20 minutes on an idle stage", async () => {
  jest.useFakeTimers();
  try {
    await stream("ticket-1", "idle");
    const [socket] = sockets;
    await act(() => {
      socket.onopen?.();
      receive(socket, { type: "ready", seq: CURSOR });
      receive(socket, live(run("dead", Date.now())));
      jest.advanceTimersByTime(STREAM_COMMIT_MS * 2);
    });
    expect(running).toBe(1);

    await act(() => jest.advanceTimersByTime(21 * 60_000));
    expect(running).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

async function frame(now: number): Promise<void> {
  const [step] = frames.splice(0, 1);
  await act(() => step(now));
}

function live(entry: ObservabilitySpanRow): ObservabilityServerMessage {
  return { type: "span", entry: entry };
}

function receive(
  socket: FakeSocket,
  message: ObservabilityServerMessage,
): void {
  socket.onmessage?.({ data: JSON.stringify(message) });
}

function run(traceId: string, at: number): ObservabilitySpanRow {
  return {
    traceId: traceId,
    spanId: `${traceId}-root`,
    name: "agent.task",
    kind: "task",
    status: "running",
    startTimeMs: at,
    endTimeMs: at,
    durationMs: 0,
  };
}

async function stream(apiKey: string, stageSlug = "dev"): Promise<void> {
  await act(() =>
    root.render(
      createElement(
        PathParamsContext.Provider,
        { value: { projectId: "p1" } },
        createElement(StreamProbe, { apiKey: apiKey, stageSlug: stageSlug }),
      ),
    ),
  );
}

async function tween(target: number[][]): Promise<void> {
  await act(() => root.render(createElement(TweenProbe, { target: target })));
}

// Rows are cached per stage, so a test that counts from zero takes its own.
function StreamProbe({
  apiKey,
  stageSlug,
}: {
  apiKey: string;
  stageSlug: string;
}): null {
  running = useLiveOverlay("shop", stageSlug, apiKey).invocations;

  return null;
}

function TweenProbe({ target }: { target: number[][] }): null {
  shown = useTween(target);

  return null;
}
