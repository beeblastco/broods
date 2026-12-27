import { afterAll, afterEach, beforeAll, expect, jest, test } from "bun:test";
import { PathParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { act, createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type {
  ObservabilitySpanRow,
  ObservabilitySubscribeMessage,
} from "../../../packages/broods/src/observability-contracts";
import { useObservabilityStream } from "../app/hooks/useObservabilityStream";

const NOW = Date.parse("2026-09-15T10:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const REPLAY_WINDOW = 30 * MINUTE;
const STUBBED = [
  "window",
  "document",
  "WebSocket",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

interface Published {
  at: number;
  row: ObservabilitySpanRow;
}
interface View {
  agentId?: string;
  rangeMs?: number;
}

const originals = STUBBED.map(
  (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
);
const originalBaseUrl = process.env.NEXT_PUBLIC_BROODS_BASE_URL;
// The stage's live stream: a row's position is its cursor.
let published: Published[] = [];
let sent = 0;
let sockets: FakeSocket[] = [];
let subscribes: ObservabilitySubscribeMessage[] = [];
let stageKey = 0;
let held: ObservabilitySpanRow[] = [];
let historyStatus = "";
let newCount = 0;
let refresh = (): void => {};
let showNew = (): void => {};
let switchTo = (_view: View): void => {};
let unmount = (): void => {};

// Replays as the gateway does: after a cursor it can open, or else the last 30 minutes. One row a
// millisecond, then history: the newest rows stored, one a frame, and the closing frame.
class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  private next = 0;

  constructor() {
    sockets.push(this);
    setTimeout((): void => {
      this.readyState = FakeSocket.OPEN;
      this.onopen?.();
    }, 1);
  }

  close(): void {
    this.readyState = 3;
  }

  drop(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: "" });
  }

  send(raw: string): void {
    const message = JSON.parse(raw) as ObservabilitySubscribeMessage;
    subscribes.push({ ...message });
    const cursor = Number(message.afterSeq);
    const recent = published.findIndex(
      ({ at }) => at >= Date.now() - REPLAY_WINDOW,
    );
    const oldest = recent === -1 ? published.length : recent;
    this.next = cursor <= published.length ? cursor : oldest;
    this.emit({ type: "ready", seq: String(this.next) });
    const until = message.range?.to ?? Date.now();
    const stored = published.filter(({ at }) => at <= until);
    this.pump(message, message.backfill ? stored.slice(-message.backfill) : []);
  }

  private emit(frame: object): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  private pump(
    message: ObservabilitySubscribeMessage,
    history: Published[],
  ): void {
    if (this.readyState !== FakeSocket.OPEN) return;
    if (this.next === published.length && message.backfill !== undefined) {
      const older = history.shift();
      this.emit({
        type: "backfill",
        stream: "traces",
        range: message.range,
        entries: older ? [older.row] : [],
        more: older !== undefined,
      });
      if (!older) delete message.backfill;
    }
    if (this.next < published.length) {
      const { row } = published[this.next];
      this.next += 1;
      sent += 1;
      this.emit({ type: "span", entry: row, seq: String(this.next) });
    }
    setTimeout((): void => this.pump(message, history), 1);
  }
}

beforeAll(() => {
  process.env.NEXT_PUBLIC_BROODS_BASE_URL = "http://localhost:3999";
  const values = [
    Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }),
    fakeNode(9),
    FakeSocket,
    true,
  ];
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

test("a reopened list asks for its history again but not for the rows it holds", () => {
  startStage(300);
  openList({ rangeMs: HOUR });
  advance(1_000);
  expect(sent).toBe(300);
  unmount();

  publish(5);
  sent = 0;
  openList({ rangeMs: HOUR });
  advance(1_000);
  expect(sent).toBe(5);
  expect(subscribes.at(-1)).toMatchObject({
    afterSeq: "300",
    backfill: 50,
    stream: "traces",
  });
  expect(historyStatus).toBe("loaded");
  expect(subscribes.at(-1)?.range?.to).toBe(Date.now() - 1_000);
  expectEveryRow();
});

test("closing at any moment never loses a row", () => {
  for (let closeAfter = 0; closeAfter < 320; closeAfter += 7) {
    startStage(250);
    openList({ rangeMs: HOUR });
    advance(closeAfter);
    unmount();
    publish(3);
    openList({ rangeMs: HOUR });
    advance(closeAfter % 100);
    act(() => sockets.at(-1)?.drop());
    advance(5_000);
    expectEveryRow();
    unmount();
  }
});

test("a connection lost in the middle of history asks for all of it again", () => {
  startStage(10);
  advance(40 * MINUTE);
  publish(5);
  openList({ rangeMs: HOUR });
  advance(10);
  expect(historyStatus).toBe("loading");
  expect(held.length).toBeGreaterThan(5);
  expect(held.length).toBeLessThan(15);

  act(() => sockets.at(-1)?.drop());
  advance(5_000);
  expect(subscribes.at(-1)).toMatchObject({ backfill: 50 });
  expect(historyStatus).toBe("loaded");
  expectEveryRow();
});

test("only the same list within 30 minutes resumes, and Refresh never does", () => {
  startStage(50);
  openList({ rangeMs: HOUR });
  advance(1_000);
  for (const view of [
    { rangeMs: 24 * HOUR },
    { rangeMs: HOUR, agentId: "agent-1" },
  ]) {
    unmount();
    openList(view);
    advance(1_000);
    expect(subscribes.at(-1)).not.toHaveProperty("afterSeq");
    unmount();
    openList({ rangeMs: HOUR });
    advance(1_000);
    expect(subscribes.at(-1)).toHaveProperty("afterSeq", "50");
  }

  act(() => refresh());
  advance(1_000);
  expect(subscribes.at(-1)).not.toHaveProperty("afterSeq");
  unmount();
  advance(40 * MINUTE);
  openList({ rangeMs: HOUR });
  advance(1_000);
  expect(subscribes.at(-1)).not.toHaveProperty("afterSeq");
});

test("a list that dropped rows loads in full again", () => {
  startStage(2_100);
  openList({ rangeMs: HOUR });
  advance(3_000);
  unmount();
  openList({ rangeMs: HOUR });
  advance(3_000);
  expect(subscribes.at(-1)).not.toHaveProperty("afterSeq");
  unmount();

  // The second row started before the range, and nothing of its trace is listed yet.
  startStage(1);
  publish(1, 2 * HOUR);
  publish(1);
  openList({ rangeMs: HOUR });
  advance(1_000);
  unmount();
  openList({ rangeMs: HOUR });
  advance(1_000);
  expect(subscribes.at(-1)).not.toHaveProperty("afterSeq");
});

test("a reconnect does not forget that the list dropped rows", () => {
  startStage(2_100);
  openList({ rangeMs: HOUR });
  advance(3_000);
  expect(held).toHaveLength(2_000);
  act(() => showNew());
  act(() => sockets.at(-1)?.drop());
  advance(5_000);
  expect(subscribes.at(-1)).toHaveProperty("afterSeq", "2100");
  publish(1);
  advance(1_000);
  unmount();

  openList({ rangeMs: HOUR });
  advance(3_000);
  expectEveryRow();
});

test("a visit to a busy stage grows the list by one history page at most, and rows shown stay", () => {
  startStage(250);
  openList({ rangeMs: HOUR });
  advance(1_000);
  act(() => showNew());
  const shown = published.map(({ row }) => row.spanId);
  for (let visit = 0; visit < 12; visit++) {
    unmount();
    advance(MINUTE);
    publish(250);
    openList({ rangeMs: HOUR });
    advance(3_000);
  }
  const ids = held.map((row) => row.spanId);
  expect(ids.length).toBeLessThanOrEqual(250 + 2_000 + 12 * 50);
  expect(newCount).toBeLessThanOrEqual(2_000);
  expect(ids).toEqual(expect.arrayContaining(shown));

  // Rows were dropped, so opens load in full until the stage is calm again.
  expect(subscribes.at(-1)).not.toHaveProperty("afterSeq");
  unmount();
  advance(40 * MINUTE);
  publish(5);
  openList({ rangeMs: HOUR });
  advance(1_000);
  unmount();
  openList({ rangeMs: HOUR });
  advance(1_000);
  expect(subscribes.at(-1)).toHaveProperty("afterSeq", "3255");
});

test("rows held back come back held back, and only while they are not listed", () => {
  startStage(0);
  openList({ rangeMs: HOUR });
  advance(1_000);
  publish(60);
  advance(1_000);
  expect(newCount).toBe(60);
  unmount();
  openList({ rangeMs: HOUR });
  expect(newCount).toBe(60);

  // The history page lists the newest 50, so only the other 10 still wait.
  advance(1_000);
  expect(newCount).toBe(10);
  expectEveryRow();

  // Shown in another range, they are listed here too.
  switchTo({ rangeMs: 24 * HOUR });
  advance(1_000);
  act(() => showNew());
  switchTo({ rangeMs: HOUR });
  advance(1_000);
  expect(newCount).toBe(0);
  expectEveryRow();
});

test("rows held back do not come back once their run left the range", () => {
  startStage(0);
  openList({ rangeMs: HOUR });
  advance(1_000);
  publish(1, 50 * MINUTE);
  const { at, row } = published[0];
  published.push({ at: at, row: { ...row, spanId: "step", startTimeMs: at } });
  publish(60);
  advance(1_000);
  expect(newCount).toBe(61);
  unmount();

  advance(20 * MINUTE);
  openList({ rangeMs: HOUR });
  advance(1_000);
  expect(subscribes.at(-1)).toHaveProperty("afterSeq", "62");
  expect(newCount).toBe(10);
});

function advance(ms: number): void {
  act(() => {
    jest.advanceTimersByTime(ms);
  });
}

function expectEveryRow(): void {
  const ids = new Set(held.map((row) => row.spanId));
  const missing = published.filter(({ row }) => !ids.has(row.spanId));

  expect(missing).toEqual([]);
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

function List({ agentId, rangeMs }: View): null {
  const list = useObservabilityStream({
    stream: "traces",
    projectSlug: "demo",
    stageSlug: "dev",
    apiKey: "stage-ticket",
    backfill: 50,
    rangeMs: rangeMs,
    agentId: agentId,
  });
  held = [...list.entries, ...list.pending];
  historyStatus = list.history;
  newCount = list.newCount;
  refresh = list.refresh;
  showNew = list.showNew;

  return null;
}

function openList(view: View): void {
  const root = createRoot(fakeNode(1, document) as HTMLElement);
  switchTo = (next): void =>
    act(() =>
      root.render(
        createElement(
          StrictMode,
          null,
          createElement(
            PathParamsContext.Provider,
            { value: { projectId: `project-${stageKey}` } },
            createElement(List, next),
          ),
        ),
      ),
    );
  switchTo(view);
  unmount = (): void => {
    act(() => root.unmount());
    unmount = (): void => {};
  };
}

function publish(count: number, startedAgo = 0): void {
  for (let index = 0; index < count; index++) {
    const id = String(published.length);
    published.push({
      at: Date.now(),
      row: {
        traceId: `trace-${id}`,
        spanId: `span-${id}`,
        name: "agent.task",
        kind: "task",
        startTimeMs: Date.now() - startedAgo,
        endTimeMs: Date.now(),
        durationMs: startedAgo,
        status: "ok",
        attributes: {},
      },
    });
  }
}

// Each stage is its own project, so no list finds another test's cache.
function startStage(rows: number): void {
  jest.useFakeTimers({ now: NOW });
  stageKey += 1;
  published = [];
  sent = 0;
  sockets = [];
  subscribes = [];
  publish(rows);
}
