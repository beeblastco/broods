import { afterAll, afterEach, beforeAll, expect, jest, test } from "bun:test";
import { PathParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import {
  act,
  createElement,
  StrictMode,
  useEffect,
  useLayoutEffect,
} from "react";
import { createRoot } from "react-dom/client";
import type {
  ObservabilityClientMessage,
  ObservabilitySpanRow,
  ObservabilitySubscribeMessage,
} from "../../../packages/broods/src/observability-contracts";
import {
  historyEnd,
  useObservabilityStream,
} from "../app/hooks/useObservabilityStream";
import { STREAM_COMMIT_MS } from "../app/lib/perfReport";

const NOW = Date.parse("2026-09-15T10:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const REPLAY_WINDOW = 30 * MINUTE;
const PAGE_MS = 50;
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
  backfill?: number;
  rangeMs?: number;
  /** What the viewer reads: a full list keeps it. */
  open?: { current: readonly string[] };
  /** As `LoadMore` with the end of the list in view: loads what it may without a click. */
  endInView?: boolean;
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
let hasOlder = false;
let fetchTrace = (_traceId: string): boolean => false;
let historyStatus = "";
let onCommit = (): void => {};
let endButton: string | undefined;
let loadOlder = (): void => {};
let refresh = (): void => {};
let switchTo = (_view: View): void => {};
let unmount = (): void => {};

// Replays as the gateway does: after a cursor it can open, or else the last 30 minutes. One row a
// millisecond, then history: the newest rows stored, one a frame, and the closing frame.
class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  readyState = 0;
  /** Leaves what it is sent without an answer. */
  isMute = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  private next = 0;
  private nextTo: number | undefined;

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
    if (this.isMute) return;
    const message = JSON.parse(raw) as ObservabilityClientMessage;
    if (message.type === "fetchTrace") {
      const { traceId } = message;
      const stored = published.find(({ row }) => row.traceId === traceId);
      const entry = stored?.row ?? spanRow(traceId, 2 * HOUR);
      this.emit({ type: "backfill", stream: "traces", entries: [entry] });
    }
    if (message.type !== "subscribe") return;
    subscribes.push({ ...message });
    if (message.historyOnly) {
      setTimeout((): void => this.answerPage(message), PAGE_MS);

      return;
    }
    const cursor = Number(message.afterSeq);
    const recent = published.findIndex(
      ({ at }) => at >= Date.now() - REPLAY_WINDOW,
    );
    const oldest = recent === -1 ? published.length : recent;
    this.next = cursor <= published.length ? cursor : oldest;
    this.emit({ type: "ready", seq: String(this.next) });
    const until = message.range?.to ?? Date.now();
    const stored = published.filter(
      ({ at }) => at >= (message.range?.from ?? 0) && at <= until,
    );
    const page = message.backfill ? stored.slice(-message.backfill) : [];
    this.nextTo = page.length < stored.length ? page[0]?.at : undefined;
    this.pump(message, page);
  }

  // The newest stored rows before `range.to`, and where the page after them starts.
  private answerPage(message: ObservabilitySubscribeMessage): void {
    const { from = 0, to = 0 } = message.range ?? {};
    const stored = published.filter(({ at }) => at >= from && at < to);
    const page = stored.slice(-(message.backfill ?? 0));
    this.emit({
      type: "backfill",
      stream: "traces",
      range: message.range,
      entries: page.map(({ row }) => row),
      ...(page.length < stored.length ? { nextTo: page[0].at } : {}),
    });
  }

  emit(frame: object): void {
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
        ...(older ? { more: true } : { nextTo: this.nextTo }),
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
  onCommit = (): void => {};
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

test("frames that land between a commit and its effects lose no row", () => {
  startStage(0);
  openList({ rangeMs: HOUR });
  advance(1_000);
  const rows = Array.from({ length: 10 }, (_, id) => spanRow(`h${id}`, id));
  const frames = rows.map((row) => ({
    type: "backfill",
    stream: "traces",
    range: subscribes.at(-1)?.range,
    entries: [row],
    more: true,
  }));
  onCommit = (): void => {
    const frame = frames.shift();
    if (frame) sockets.at(-1)?.emit(frame);
  };
  act(() => onCommit());

  expect(held.map((row) => row.traceId)).toEqual(
    rows.map((row) => row.traceId),
  );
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

test("a list that dropped a row outside its range loads in full again, also after a reconnect", () => {
  // The second row started before the range, and nothing of its trace is listed yet.
  startStage(1);
  publish(1, 2 * HOUR);
  publish(1);
  openList({ rangeMs: HOUR });
  advance(1_000);
  act(() => sockets.at(-1)?.drop());
  advance(5_000);
  expect(subscribes.at(-1)).toHaveProperty("afterSeq", "3");
  publish(1);
  advance(1_000);
  unmount();
  openList({ rangeMs: HOUR });
  advance(1_000);
  expect(subscribes.at(-1)).not.toHaveProperty("afterSeq");
});

test("visits to a busy stage ask only for new rows and do not grow the list", () => {
  startStage(250);
  openList({ rangeMs: HOUR });
  advance(1_000);
  sent = 0;
  for (let visit = 0; visit < 12; visit++) {
    unmount();
    advance(MINUTE);
    publish(600);
    openList({ rangeMs: HOUR });
    advance(3_000);
  }
  expect(sent).toBe(12 * 600);
  expect(held.length).toBeLessThanOrEqual(5_000 + 2 * 50);
});

test("new rows join an open list by themselves, and are there when it is reopened", () => {
  startStage(0);
  openList({ rangeMs: HOUR });
  advance(1_000);
  publish(60);
  advance(1_000);
  expectEveryRow();
  unmount();
  openList({ rangeMs: HOUR });
  expectEveryRow();
});

test("rows a full list cuts while a page is on its way are still offered after it", () => {
  startStage(0);
  openList({ rangeMs: HOUR });
  advance(1_000);
  publishApart(5_100);
  advance(1_000);
  // In one task, as a click between a trim and its render: the page is asked from the older cut.
  act(() => {
    publishApart(10);
    jest.advanceTimersByTime(STREAM_COMMIT_MS);
    loadOlder();
  });
  const asked = subscribes.at(-1)?.range?.to ?? 0;
  const cut = held.at(-1)?.startTimeMs ?? 0;
  expect(cut).toBeGreaterThan(asked);

  for (let page = 0; hasOlder && page < 20; page++) {
    advance(PAGE_MS);
    act(() => loadOlder());
  }
  expect(hasOlder).toBe(false);
  expectEveryRow();
});

test("rows pushed out of a full list all come back by scrolling, also past looked-up ones", () => {
  startStage(0);
  openList({ rangeMs: HOUR });
  advance(1_000);
  publishApart(5_100);
  advance(1_000);
  expect(held).toHaveLength(5_000);
  for (const id of ["5", "6"]) act(() => void fetchTrace(`trace-${id}`));
  expect(held).toHaveLength(5_002);
  publishApart(1);
  advance(1_000);

  for (let page = 0; hasOlder && page < 20; page++) {
    act(() => loadOlder());
    advance(PAGE_MS);
  }
  expect(hasOlder).toBe(false);
  expectEveryRow();
});

test("the rows someone scrolled to stay in a full list until the reader leaves them", () => {
  startStage(0);
  publishApart(200);
  const open = { current: [] as string[] };
  openList({ rangeMs: HOUR, open: open });
  advance(1_000);
  publishApart(5_100);
  advance(1_000);
  act(() => loadOlder());
  advance(PAGE_MS);
  const read = held.slice(-50).map(({ traceId }) => traceId);
  const isListed = (traceId: string): boolean =>
    held.some((row) => row.traceId === traceId);
  open.current = read;
  publishApart(50);
  advance(2_000);
  expect(read.filter(isListed)).toHaveLength(50);

  // More rows than a whole list holds: only the ones in between make way, and all come back.
  publishApart(5_100);
  advance(2_000);
  expect(read.filter(isListed)).toHaveLength(50);
  expect(held.length).toBeLessThanOrEqual(5_000 + 100 + 50);
  const newestRead = held.at(-50)?.startTimeMs ?? 0;
  act(() => loadOlder());
  expect(subscribes.at(-1)?.range?.to).toBeGreaterThan(newestRead);

  open.current = [];
  advance(PAGE_MS);
  publishApart(50);
  advance(2_000);
  expect(read.filter(isListed)).toHaveLength(0);
  expect(hasOlder).toBe(true);
});

test("the button skips the rows a reader kept in a full list", () => {
  startStage(0);
  const open = { current: [] as string[] };
  openList({ rangeMs: HOUR, open: open });
  advance(1_000);
  publishApart(150);
  open.current = published.slice(100).map(({ row }) => row.traceId);
  publishApart(4_980);
  advance(2_000);
  // The limit falls between the kept rows, and the 100 before them are gone.
  expect(held).toHaveLength(4_980 + 50);
  act(() => loadOlder());

  expect(subscribes.at(-1)?.range?.to).toBe(published[99]!.at + 1);
});

test("a tab nobody touches never asks for the rows a full list cut, but a click does", () => {
  startStage(0);
  publishApart(200);
  openList({ rangeMs: HOUR, endInView: true });
  advance(1_000);
  for (let page = 0; hasOlder && page < 10; page++) advance(PAGE_MS);
  expectEveryRow();
  const pages = (): number =>
    subscribes.filter((message) => message.historyOnly).length;
  const walked = pages();
  for (let minute = 0; minute < 10; minute++) {
    publishApart(600);
    advance(MINUTE);
  }
  expect(pages()).toBe(walked);
  expect(held.length).toBeLessThanOrEqual(5_200);
  expect(endButton).toBe("Load older");

  let clicks = 0;
  while (endButton === "Load older" && clicks < 200) {
    act(() => loadOlder());
    advance(2_000);
    clicks += 1;
    expect(pages()).toBe(walked + clicks);
  }
  expect(clicks).toBeGreaterThan(1);
  expect(endButton).toBeUndefined();
  expectEveryRow();
});

test("one click loads one page of the last hour in a tab that was open for 8", () => {
  startStage(0);
  openList({ rangeMs: HOUR, endInView: true });
  advance(1_000);
  publish(5_000);
  advance(6_000);
  jest.setSystemTime(Date.now() + 8 * HOUR);
  publish(5_000);
  advance(6_000);
  expect(held).toHaveLength(5_000);
  const pages = (): ObservabilitySubscribeMessage[] =>
    subscribes.filter((message) => message.historyOnly);
  const walked = pages().length;
  expect(hasOlder).toBe(false);

  publish(200);
  advance(2_000);
  expect(endButton).toBe("Load older");
  act(() => loadOlder());
  expect(pages().at(-1)?.range?.from).toBe(Date.now() - HOUR);
  advance(10_000);
  expect(pages()).toHaveLength(walked + 1);
});

test("a trace lookup that never gets an answer does not let the list grow", () => {
  startStage(0);
  openList({ rangeMs: HOUR });
  advance(1_000);
  sockets.at(-1)!.isMute = true;
  act(() => expect(fetchTrace("trace-gone")).toBe(true));
  sockets.at(-1)!.isMute = false;
  publish(5_300);
  advance(6_000);
  expect(held).toHaveLength(5_000);
});

test("a list whose end is in view loads its whole range, also when it is full and rows keep coming", () => {
  startStage(0);
  publishApart(150);
  advance(40 * MINUTE);
  publishApart(5_100);
  openList({ backfill: 500, rangeMs: HOUR, endInView: true });
  advance(6_000);
  for (let page = 0; hasOlder && page < 20; page++) {
    publish(1);
    advance(PAGE_MS);
  }
  advance(100);
  expect(endButton).toBeUndefined();
  expectEveryRow();

  // Full again, it makes room for the rows that came meanwhile and no more.
  advance(5_000);
  expect(held.length).toBeGreaterThanOrEqual(150 + 5_100);
});

test("a page of cut rows never asks for more than 30 days", () => {
  startStage(0);
  openList({ rangeMs: 30 * 24 * HOUR });
  advance(HOUR);
  publishApart(5_100);
  advance(1_000);
  act(() => loadOlder());

  const { from = 0, to = 0 } = subscribes.at(-1)?.range ?? {};
  expect(subscribes.at(-1)).toHaveProperty("historyOnly", true);
  expect(from).toBe(Date.now() - 30 * 24 * HOUR);
  expect(to).toBeLessThanOrEqual(Date.now());
});

test("dropping looked-up runs from before the range offers no older page", () => {
  startStage(0);
  openList({ rangeMs: HOUR });
  advance(1_000);
  for (const traceId of ["old-1", "old-2"])
    act(() => expect(fetchTrace(traceId)).toBe(true));
  expect(held).toHaveLength(2);
  publish(5_001);
  advance(6_000);
  expect(held).toHaveLength(5_002);
  expect(hasOlder).toBe(false);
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

function List({
  agentId,
  backfill = 50,
  endInView,
  open,
  rangeMs,
}: View): null {
  const list = useObservabilityStream({
    stream: "traces",
    projectSlug: "demo",
    stageSlug: "dev",
    apiKey: "stage-ticket",
    backfill: backfill,
    rangeMs: rangeMs,
    agentId: agentId,
    open: open,
    shownFrom: rangeMs && Date.now() - rangeMs,
  });
  const end = historyEnd({ ...list, remaining: 0 });
  useLayoutEffect(() => onCommit());
  useEffect(() => {
    if (endInView && end.canLoad) list.loadOlder();
  });
  held = list.entries;
  endButton = end.button;
  hasOlder = list.hasOlder;
  historyStatus = list.history;
  fetchTrace = list.fetchTrace;
  loadOlder = list.loadOlder;
  refresh = list.refresh;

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
    published.push({
      at: Date.now(),
      row: spanRow(String(published.length), startedAgo),
    });
  }
}

// One row a millisecond, so every row has a time of its own to page by.
function publishApart(count: number): void {
  for (let index = 0; index < count; index++) {
    publish(1);
    advance(1);
  }
}

function spanRow(id: string, startedAgo: number): ObservabilitySpanRow {
  return {
    traceId: `trace-${id}`,
    spanId: `span-${id}`,
    name: "agent.task",
    kind: "task",
    startTimeMs: Date.now() - startedAgo,
    endTimeMs: Date.now(),
    durationMs: startedAgo,
    status: "ok",
    attributes: {},
  };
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
