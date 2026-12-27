import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  jest,
  spyOn,
  test,
} from "bun:test";
import { PathParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type {
  ObservabilityClientMessage,
  ObservabilityServerMessage,
  ObservabilitySpanRow,
} from "../../../packages/broods/src/observability-contracts";
import { useObservabilityStream } from "../app/hooks/useObservabilityStream";

const ABNORMAL = 1006;
const REVOKED = 4401;
// The gateway blocks an address at GATEWAY_AUTH_FAILURES_PER_MINUTE failed logins.
const AUTH_FAILURES_PER_MINUTE = 20;
const STUBBED = [
  "window",
  "document",
  "WebSocket",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

const originals = STUBBED.map(
  (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
);
const originalBaseUrl = process.env.NEXT_PUBLIC_BROODS_BASE_URL;
const browserWindow = Object.assign(new EventTarget(), {
  HTMLIFrameElement: class {},
});
let gatewayUp = true;
let sockets: FakeSocket[] = [];
let subscribes: ObservabilityClientMessage[] = [];
let traces: ReturnType<typeof useObservabilityStream> | undefined;
let unmount = (): void => {};

// Answers as the gateway does while it is up, and refuses the handshake while it is not.
class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;

  constructor() {
    sockets.push(this);
    setTimeout((): void => {
      if (!gatewayUp) {
        this.drop(ABNORMAL);

        return;
      }
      this.readyState = FakeSocket.OPEN;
      this.onopen?.();
    }, 0);
  }

  close(): void {
    this.readyState = 3;
  }

  drop(code: number): void {
    this.readyState = 3;
    this.onclose?.({ code: code, reason: "" });
  }

  send(raw: string): void {
    const message = JSON.parse(raw) as ObservabilityClientMessage;
    if (message.type !== "subscribe") return;
    subscribes.push(message);
    if (message.stream === "traces") return;
    this.onmessage?.({ data: JSON.stringify({ type: "ready", seq: "seq-1" }) });
    if (message.backfill === undefined) return;
    this.onmessage?.({
      data: JSON.stringify({
        type: "backfill",
        stream: message.stream,
        entries: [],
      }),
    });
  }
}

beforeAll(() => {
  process.env.NEXT_PUBLIC_BROODS_BASE_URL = "http://localhost:3999";
  const values = [browserWindow, fakeNode(9), FakeSocket, true];
  STUBBED.forEach((name, index) =>
    Object.defineProperty(globalThis, name, {
      value: values[index],
      configurable: true,
      writable: true,
    }),
  );
});

afterEach(() => {
  unmount();
  jest.useRealTimers();
});

afterAll(() => {
  if (originalBaseUrl === undefined)
    delete process.env.NEXT_PUBLIC_BROODS_BASE_URL;
  else process.env.NEXT_PUBLIC_BROODS_BASE_URL = originalBaseUrl;
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

test("the live stream redials as the network returns and resumes without its history", () => {
  mountStream();
  expect(subscribes[0]).toHaveProperty("backfill", 200);

  gatewayUp = false;
  dropLast(ABNORMAL);
  // Redials at 3 s and 9 s are refused, which leaves the next one at 21 s.
  advance(10_000);
  expect(sockets.length).toBe(3);

  gatewayUp = true;
  goOnline();
  expect(sockets.length).toBe(4);
  // A second event finds that socket still connecting.
  goOnline();
  advance(60_000);
  goOnline();
  expect(sockets.length).toBe(4);
  expect(subscribes.length).toBe(2);
  expect(subscribes[1]).toHaveProperty("afterSeq", "seq-1");
  expect(subscribes[1]).not.toHaveProperty("backfill");
});

test("a flapping network stays under the gateway's failed login limit", () => {
  mountStream();
  gatewayUp = false;
  dropLast(ABNORMAL);

  for (let second = 0; second < 60; second++) {
    goOnline();
    advance(1_000);
  }

  expect(sockets.length - 1).toBeLessThan(AUTH_FAILURES_PER_MINUTE);
});

test("a revoked or unmounted stream ignores the network returning", () => {
  mountStream();
  dropLast(REVOKED);
  goOnline();
  advance(120_000);
  expect(sockets.length).toBe(1);

  unmount();
  const added = spyOn(browserWindow, "addEventListener");
  const removed = spyOn(browserWindow, "removeEventListener");
  mountStream();
  dropLast(ABNORMAL);
  unmount();
  expect(added.mock.calls.map(([type]) => type)).toEqual(["online"]);
  expect(removed.mock.calls).toEqual(added.mock.calls);
  goOnline();
  advance(120_000);
  expect(sockets.length).toBe(1);
});

test.each([
  { order: "running tasks first", early: ["done", "old", "new"] },
  { order: "the replay first", early: [] },
])(
  "with $order, only a task Tempo holds a step of becomes a row, and the button counts the rest",
  ({ order, early }) => {
    mountStream(Traces, order);
    const message = subscribes[0];
    const range = message?.type === "subscribe" ? message.range : undefined;
    const row = (
      traceId: string,
      status: ObservabilitySpanRow["status"],
      kind: ObservabilitySpanRow["kind"] = "task",
    ): ObservabilitySpanRow => ({
      traceId: traceId,
      spanId: kind,
      name: kind,
      kind: kind,
      startTimeMs: Date.now(),
      endTimeMs: 0,
      durationMs: 0,
      status: status,
      attributes: {},
    });
    const live = (...entries: ObservabilitySpanRow[]): void =>
      receive(entries.map((entry) => ({ type: "span", entry: entry })));
    const history = (more: boolean, ...entries: ObservabilitySpanRow[]): void =>
      receive([
        {
          type: "backfill",
          stream: "traces",
          entries: entries,
          range: range,
          ...(more ? { more: true } : {}),
        },
      ]);
    const replay = (): void =>
      live(
        row("done", "running"),
        row("old", "running"),
        row("done", "ok"),
        row("new", "running"),
      );

    receive([{ type: "ready" }]);
    live(...early.map((traceId) => row(traceId, "running")));
    if (early.length === 0) replay();
    // The finished task counts as new too, until its history arrives.
    expect(shown()).toEqual({ rows: [], button: 3 });

    history(true, row("done", "ok"));
    expect(shown()).toEqual({ rows: ["done ok"], button: 2 });
    history(true, row("old", "ok", "model.step"));
    const settled = { rows: ["done ok", "old running"], button: 1 };
    expect(shown()).toEqual(settled);

    if (early.length > 0) replay();
    history(false);
    expect(shown()).toEqual(settled);
    act(() => traces?.showNew());
    expect(shown()).toEqual({
      rows: ["done ok", "new running", "old running"],
      button: 0,
    });
  },
);

function advance(ms: number): void {
  act(() => {
    jest.advanceTimersByTime(ms);
  });
}

function dropLast(code: number): void {
  act(() => sockets.at(-1)?.drop(code));
}

// The little of a DOM node that react-dom reads to mount a component with no output.
function fakeNode(nodeType: number, ownerDocument?: Document): object {
  return {
    nodeType: nodeType,
    tagName: "DIV",
    ownerDocument: ownerDocument,
    addEventListener: (): void => {},
    removeEventListener: (): void => {},
  };
}

function goOnline(): void {
  act(() => {
    browserWindow.dispatchEvent(new Event("online"));
  });
}

function mountStream(component: () => null = Stream, projectId = "p1"): void {
  jest.useFakeTimers();
  gatewayUp = true;
  sockets = [];
  subscribes = [];
  const root = createRoot(fakeNode(1, document) as HTMLElement);
  act(() =>
    root.render(
      createElement(
        PathParamsContext.Provider,
        { value: { projectId: projectId } },
        createElement(component),
      ),
    ),
  );
  advance(1_000);
  unmount = (): void => {
    act(() => root.unmount());
    unmount = (): void => {};
  };
}

function receive(messages: ObservabilityServerMessage[]): void {
  act(() => {
    for (const message of messages)
      sockets.at(-1)?.onmessage?.({ data: JSON.stringify(message) });
  });
  advance(1_000);
}

// The task rows in the list and the number on "Show N new runs".
function shown(): { rows: string[]; button: number | undefined } {
  return {
    rows: (traces?.entries ?? [])
      .flatMap((entry) =>
        "spanId" in entry && entry.kind === "task"
          ? [`${entry.traceId} ${entry.status}`]
          : [],
      )
      .sort(),
    button: traces?.newCount,
  };
}

function Stream(): null {
  useObservabilityStream({
    stream: "logs",
    projectSlug: "demo",
    stageSlug: "dev",
    apiKey: "stage-ticket",
    backfill: 200,
  });

  return null;
}

function Traces(): null {
  traces = useObservabilityStream({
    stream: "traces",
    projectSlug: "demo",
    stageSlug: "dev",
    apiKey: "stage-ticket",
    backfill: 50,
    rangeMs: 3_600_000,
  });

  return null;
}
