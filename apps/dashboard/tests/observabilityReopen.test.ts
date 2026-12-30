import { afterAll, afterEach, beforeAll, expect, jest, test } from "bun:test";
import { PathParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import {
  act,
  createElement,
  StrictMode,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";
import { createRoot } from "react-dom/client";
import type {
  ObservabilityClientMessage,
  ObservabilitySpanRow,
  ObservabilitySubscribeMessage,
} from "../../../packages/broods/src/observability-contracts";
import { useLatestRef } from "../app/hooks/useLatestRef";
import {
  historyEnd,
  useObservabilityStream,
} from "../app/hooks/useObservabilityStream";

const NOW = Date.parse("2026-09-15T10:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const REPLAY_WINDOW = 30 * MINUTE;
const PAGE_MS = 50;
const NOTHING_OPEN: readonly string[] = [];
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
  /** Another one is a renewed ticket. */
  apiKey?: string;
  backfill?: number;
  /** What a sandbox's Logs always ask for: such a list never resumes. */
  minLevel?: "DEBUG";
  rangeMs?: number;
  window?: { from: number; to: number };
  /** What the viewer reads: a full list keeps it. */
  open?: readonly string[];
  /** As `LoadMore` with the end of the list in view. */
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
// Steps that only history has: an older page brings them with their run.
let storedSteps: ObservabilitySpanRow[] = [];
let held: ObservabilitySpanRow[] = [];
let hasOlder = false;
let fetchTrace = (_traceId: string): boolean => false;
let historyStatus = "";
let streamStatus = "";
let isLiveDown = false;
let fetchTraceDelayMs = 0;
let shownError: string | null = null;
let onCommit = (): void => {};
let endNote: string | undefined;
let loadOlder = (): void => {};
let refresh = (): void => {};
let switchTo = (_view: View): void => {};
let unmount = (): void => {};

// Replays as the gateway does: after a cursor it can open, or else the last 30 minutes. One row a
// millisecond, then history: the newest rows stored, one run a frame, and the closing frame.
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
      const reply = (): void => {
        if (this.readyState === FakeSocket.OPEN)
          this.emit({ type: "backfill", stream: "traces", entries: [entry] });
      };
      if (fetchTraceDelayMs > 0) setTimeout(reply, fetchTraceDelayMs);
      else reply();
    }
    if (message.type !== "subscribe") return;
    subscribes.push({ ...message });
    if (isLiveDown) {
      this.emit({ type: "error", error: "Live transport is down" });

      return;
    }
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
      entries: page.flatMap(({ row }) => [
        row,
        ...storedSteps.filter((step) => step.traceId === row.traceId),
      ]),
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
      const older = history.splice(
        0,
        history.findLastIndex(
          ({ row }) => row.traceId === history[0].row.traceId,
        ) + 1,
      );
      this.emit({
        type: "backfill",
        stream: "traces",
        range: message.range,
        entries: older.map(({ row }) => row),
        ...(older.length > 0 ? { more: true } : { nextTo: this.nextTo }),
      });
      if (older.length === 0) delete message.backfill;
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
  isLiveDown = false;
  fetchTraceDelayMs = 0;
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

test("a list opened without a live feed says so steadily and fills once the feed is back", () => {
  startStage(20);
  isLiveDown = true;
  openList({ rangeMs: HOUR });
  advance(10);
  const shown: string[] = [];
  onCommit = (): void => {
    shown.push(`${streamStatus}/${historyStatus}: ${shownError}`);
  };
  act(() => {
    expect(fetchTrace("linked-run")).toBe(true);
  });
  const before = sockets.length;
  advance(5 * MINUTE);
  // 3, 6, 12, 24 and 48 seconds apart, then at most once a minute.
  expect(sockets.length - before).toBe(8);
  expect(new Set(shown)).toEqual(
    new Set(["error/failed: Live transport is down"]),
  );
  expect(held.map((row) => row.traceId)).toEqual(["trace-linked-run"]);

  isLiveDown = false;
  advance(MINUTE + 1_000);
  expect(streamStatus).toBe("live");
  expect(shownError).toBeNull();
  expect(historyStatus).toBe("loaded");
  expectEveryRow();
  expect(held.map((row) => row.traceId)).toContain("trace-linked-run");
  const settled = sockets.length;
  advance(5 * MINUTE);
  expect(sockets).toHaveLength(settled);
});

test("a slow run lookup finishes before a quiet redial replaces its socket", () => {
  startStage(10);
  isLiveDown = true;
  fetchTraceDelayMs = 4_000;
  openList({ rangeMs: HOUR });
  advance(10);
  const before = sockets.length;
  act(() => {
    expect(fetchTrace("slow-run")).toBe(true);
  });
  advance(5_000);
  expect(held.map((row) => row.traceId)).toEqual(["trace-slow-run"]);
  expect(sockets.length).toBe(before);
  advance(2_000);
  expect(sockets.length).toBe(before + 1);
});

test("Refresh, another range and a drop leave one redial, not two", () => {
  startStage(20);
  isLiveDown = true;
  openList({ rangeMs: HOUR });
  advance(10);
  for (const [dialNow, act_] of [
    [true, (): void => void act(() => refresh())],
    [true, (): void => switchTo({ rangeMs: 24 * HOUR })],
    [false, (): void => void act(() => sockets.at(-1)?.drop())],
  ] as const) {
    const opened = sockets.length;
    act_();
    if (dialNow) expect(sockets.length).toBe(opened + 1);
    advance(10);
    const before = sockets.length;
    advance(MINUTE);
    expect(sockets.length - before).toBeLessThanOrEqual(4);
  }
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

test("a live step of a listed run is taken, also when it started before the range", () => {
  startStage(1);
  openList({ rangeMs: HOUR });
  advance(1_000);
  const { traceId } = published[0].row;
  const step = {
    ...spanRow("late", 2 * HOUR),
    traceId: traceId,
    kind: "model",
  };
  sockets.at(-1)!.emit({ type: "span", entry: step, seq: "2" });
  advance(100);
  expect(held.map(({ spanId }) => spanId)).toContain(step.spanId);
});

test("a step from after a chosen range is taken together with its run", () => {
  startStage(0);
  publishRun(2);
  const [{ row: root }, step] = published;
  later(MINUTE);
  const window = { from: NOW - MINUTE, to: Date.now() };
  step.at = window.to + 1;
  step.row.startTimeMs = window.to + 1;
  later(MINUTE);
  openList({ rangeMs: HOUR, window: window });
  advance(1_000);
  expect(held.map(({ spanId }) => spanId)).toContain(root.spanId);
  expect(held.map(({ spanId }) => spanId)).toContain(step.row.spanId);
  unmount();
  openList({ rangeMs: HOUR, window: window });
  advance(1_000);
  expect(subscribes.at(-1)).toHaveProperty("afterSeq", "2");
});

test("a gateway that cannot confirm the retry range leaves no stale Retry", () => {
  startStage(0);
  openList({ rangeMs: HOUR });
  const socket = sockets.at(-1)!;
  socket.isMute = true;
  advance(10);
  const page = { type: "backfill", stream: "traces", entries: [] };
  void act(() => {
    socket.emit({ type: "ready" });
    socket.emit({ ...page, error: "Timeout" });
  });
  expect(hasOlder).toBe(true);
  void act(() => loadOlder());
  void act(() => socket.emit(page));
  expect(shownError).toContain("Update the gateway");
  expect(hasOlder).toBe(false);
  socket.isMute = false;
  void act(() => loadOlder());
  expect(subscribes).toHaveLength(0);
});

test.each([
  ["lost a trace, with older pages", 120, true],
  ["lost a trace and is the only one", 30, true],
  ["failed as a whole", 120, false],
])("Retry asks again for a newest page that %s", (_, rows, isPartial) => {
  startStage(0);
  publishApart(rows);
  later(40 * MINUTE);
  const [lost] = published.splice(-10, 1);
  const view = { rangeMs: HOUR } as const;
  openList(view);
  const socket = sockets.at(-1)!;
  const { onmessage } = socket;
  socket.onmessage = ({ data }): void => {
    const frame = JSON.parse(data) as { type: string; more?: boolean };
    if (frame.type !== "backfill") return onmessage?.({ data: data });
    if (frame.more && !isPartial) return;
    if (!frame.more) socket.onmessage = onmessage;
    const failure = isPartial
      ? { ...frame, error: "1 trace could not be loaded from Tempo" }
      : { type: "backfill", stream: "traces", entries: [], error: "Timeout" };
    onmessage?.({ data: frame.more ? data : JSON.stringify(failure) });
  };
  advance(1_000);
  expect(historyStatus).toBe("failed");
  expect(held).toHaveLength(isPartial ? Math.min(rows - 1, 50) : 0);
  expect(hasOlder).toBe(true);
  published.splice(-9, 0, lost);
  act(() => loadOlder());
  advance(2 * PAGE_MS);
  expect(historyStatus).toBe("loaded");
  expect(held).toContainEqual(lost.row);
  pageBack(view);
  expectEveryRow();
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

test("renewed tickets do not grow a list that never resumes", () => {
  const view = { minLevel: "DEBUG", rangeMs: 24 * HOUR } as const;
  startStage(5_000);
  openList(view);
  advance(7_000);
  for (let ticket = 0; ticket < 12; ticket++) {
    // Too old for the live replay by the time of the new ticket: only history has them.
    publish(50);
    later(31 * MINUTE);
    switchTo({ ...view, apiKey: `ticket-${ticket}` });
    advance(3_000);
  }
  expect(missing(published.slice(-600))).toEqual([]);
  expect(held.length).toBeLessThanOrEqual(5_000 + 50);
});

test("a newest page of long runs stays whole when live runs come", () => {
  // Fifty runs a page, as Tracing asks for: here the page is counted in rows.
  const view = { backfill: 50 * 120, rangeMs: HOUR } as const;
  startStage(0);
  for (let run = 0; run < 60; run++) {
    publishRun(120);
    later(10_000);
  }
  later(35 * MINUTE);
  openList(view);
  advance(3_000);
  unmount();
  later(MINUTE);
  openList(view);
  advance(3_000);
  expect(held).toHaveLength(50 * 120);
  for (let run = 0; run < 5; run++) {
    publishRun(120);
    advance(1_500);
  }
  expect(missing(published.slice(10 * 120))).toEqual([]);
  expect(endNote).toBeUndefined();
  expect(hasOlder).toBe(true);
});

test("a list left at its end lets go of rows that left its range", () => {
  const view = {
    backfill: 200,
    minLevel: "DEBUG",
    rangeMs: 24 * HOUR,
  } as const;
  const halfADay = (): void => {
    for (let row = 0; row < 2_700; row++) {
      publish(1);
      later((12 * HOUR) / 2_700);
    }
  };
  startStage(0);
  halfADay();
  halfADay();
  openList(view);
  for (let ticket = 0; ticket < 3; ticket++) {
    const renewed = { ...view, apiKey: `ticket-${ticket}`, endInView: true };
    halfADay();
    switchTo(renewed);
    advance(500);
    pageBack(renewed);
    advance(1_500);
  }
  const inRange = published.filter(({ at }) => at >= Date.now() - 24 * HOUR);
  expect(missing(inRange)).toEqual([]);
  expect(endNote).toBeUndefined();
  expect(held.length).toBeLessThanOrEqual(5_000 + inRange.length);
});

test("a renewed ticket leaves no gap between a reader far down and the newest rows", () => {
  const view = { backfill: 200, minLevel: "DEBUG", rangeMs: HOUR } as const;
  startStage(0);
  for (let row = 0; row < 5_800; row++) {
    publish(1);
    later(1);
  }
  openList(view);
  advance(7_000);
  pageBack(view);
  expectEveryRow();
  const read = held.slice(5_600, 5_650).map(({ traceId }) => traceId);
  switchTo({ ...view, open: read, apiKey: "renewed-ticket" });
  advance(9_000);
  expect(missing(published.slice(-5_650))).toEqual([]);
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

test("the rows someone scrolled to stay in a full list until the reader leaves them", () => {
  startStage(0);
  publishApart(200);
  openList({ rangeMs: HOUR });
  advance(1_000);
  act(() => loadOlder());
  advance(PAGE_MS);
  const read = held.slice(-50).map(({ traceId }) => traceId);
  const isListed = (traceId: string): boolean =>
    held.some((row) => row.traceId === traceId);
  switchTo({ rangeMs: HOUR, open: read });
  // More rows than a whole list holds: only the ones in between make way.
  publishApart(5_200);
  advance(2_000);
  expect(read.filter(isListed)).toHaveLength(50);
  expect(held.length).toBeLessThanOrEqual(5_000 + 50 + 50);

  switchTo({ rangeMs: HOUR });
  publishApart(50);
  advance(2_000);
  expect(read.filter(isListed)).toHaveLength(0);
});

test("a full list that cut rows says so and asks for no older page", () => {
  startStage(0);
  publishApart(200);
  openList({ rangeMs: HOUR, endInView: true });
  advance(1_000);
  for (let page = 0; hasOlder && page < 10; page++) advance(PAGE_MS);
  expectEveryRow();
  expect(endNote).toBeUndefined();
  const pages = (): number =>
    subscribes.filter((message) => message.historyOnly).length;
  const walked = pages();
  for (let minute = 0; minute < 10; minute++) {
    publishApart(600);
    advance(MINUTE);
  }
  expect(pages()).toBe(walked);
  expect(held.length).toBeLessThanOrEqual(5_200);
  expect(endNote).toBe("Choose a time range to see older rows");

  // It has only a part of these rows, so another range does not start from them.
  const window = { from: NOW, to: published[3_000].at };
  switchTo({ rangeMs: HOUR, window: window });
  expect(held).toHaveLength(0);
  switchTo({ rangeMs: HOUR });
  advance(2_000);
  publishApart(5_200);
  advance(2_000);
  expect(endNote).toBeDefined();
  // Out of the replay, so the history comes at once.
  later(31 * MINUTE);
  act(() => refresh());
  advance(2_000);
  expect(endNote).toBeUndefined();
  expect(hasOlder).toBe(true);
});

test.each([
  { name: "a longer range", isWindow: false },
  { name: "a range that ended on a stage that stays busy", isWindow: true },
])("$name brings back the rows a full list cut", ({ isWindow }) => {
  startStage(0);
  publishApart(200);
  const cutRows = { from: NOW, to: Date.now() };
  openList({ backfill: 2_000, rangeMs: HOUR });
  advance(1_000);
  publishApart(5_600);
  advance(1_000);
  expect(endNote).toBeDefined();
  if (!isWindow) advance(40 * MINUTE);

  switchTo({
    backfill: 2_000,
    rangeMs: 2 * HOUR,
    endInView: true,
    ...(isWindow ? { window: cutRows } : {}),
  });
  expect(endNote).toBeUndefined();
  advance(10_000);
  for (let page = 0; hasOlder && page < 10; page++) {
    publish(1);
    advance(PAGE_MS);
  }
  advance(5_000);
  expect(endNote).toBeUndefined();
  expect(missing(isWindow ? published.slice(0, 200) : published)).toEqual([]);
});

test("the note is there only while a cut row would be in the range", () => {
  startStage(0);
  publishApart(200);
  openList({ rangeMs: HOUR });
  advance(1_000);
  expect(hasOlder).toBe(true);
  publish(5_200);
  advance(6_000);
  expect(endNote).toBeDefined();
  expect(hasOlder).toBe(false);
  later(8 * HOUR);
  publish(5_050);
  advance(6_000);
  expect(held).toHaveLength(5_050);
  expect(endNote).toBeUndefined();
  expect(hasOlder).toBe(false);

  publish(200);
  advance(2_000);
  expect(endNote).toBeDefined();
});

test("a trace lookup that never gets an answer does not let the list grow", () => {
  startStage(0);
  openList({ rangeMs: HOUR });
  advance(1_000);
  sockets.at(-1)!.isMute = true;
  act(() => {
    expect(fetchTrace("trace-gone")).toBe(true);
  });
  sockets.at(-1)!.isMute = false;
  publish(5_300);
  advance(6_000);
  expect(held).toHaveLength(5_000);
});

test("a list whose end is in view loads its whole range, also when it is full and rows keep coming", () => {
  startStage(0);
  publishApart(150);
  advance(40 * MINUTE);
  publishApart(5_400);
  openList({ backfill: 250, rangeMs: HOUR, endInView: true });
  advance(6_000);
  for (let page = 0; hasOlder && page < 30; page++) {
    publish(1);
    advance(PAGE_MS);
  }
  advance(100);
  expect(endNote).toBeUndefined();
  expectEveryRow();

  // Full again, it makes room for the rows that came meanwhile and no more.
  advance(5_000);
  expect(held.length).toBeGreaterThanOrEqual(150 + 5_400);
});

test("dropping looked-up runs from before the range leaves its older pages", () => {
  startStage(0);
  publishApart(100);
  advance(40 * MINUTE);
  openList({ rangeMs: HOUR });
  advance(1_000);
  expect(hasOlder).toBe(true);
  for (const traceId of ["old-1", "old-2"]) {
    act(() => {
      expect(fetchTrace(traceId)).toBe(true);
    });
  }
  expect(held).toHaveLength(52);
  publish(5_001);
  advance(6_000);
  expect(held).toHaveLength(5_052);
  expect(endNote).toBeUndefined();
  expect(hasOlder).toBe(true);

  // Also with the whole range loaded, when a dropped row of the range would never come back.
  pageBack({ rangeMs: HOUR });
  switchTo({ rangeMs: HOUR });
  advance(2_000);
  act(() => {
    expect(fetchTrace("old-3")).toBe(true);
  });
  publish(2);
  advance(2_000);
  expect(held.some(({ traceId }) => traceId === "trace-old-3")).toBe(false);
  expectEveryRow();
  expect(endNote).toBeUndefined();
  publish(1);
  advance(2_000);
  expect(endNote).toBeDefined();
});

test("rows that came while nobody looked are in the older pages of a full list", () => {
  startStage(0);
  publishApart(2_950);
  openList({ rangeMs: HOUR });
  advance(4_000);
  unmount();
  // Out of the replay by the time someone looks.
  later(5 * MINUTE);
  publishApart(100);
  later(35 * MINUTE);
  publishApart(3_000);
  openList({ backfill: 500, rangeMs: HOUR });
  advance(6_000);
  expect(endNote).toBeUndefined();
  pageBack({ backfill: 500, rangeMs: HOUR });
  expectEveryRow();
});

test("a chosen range keeps its own rows, however many the list held before", () => {
  startStage(0);
  publishApart(50);
  const window = { from: NOW, to: Date.now() };
  // A step of the window's last run, from after its end.
  const step = { ...spanRow("step", 0), traceId: "trace-49", kind: "step" };
  published.push({ at: Date.now(), row: step as ObservabilitySpanRow });
  later(40 * MINUTE);
  publishApart(5_200);
  openList({ backfill: 500, rangeMs: HOUR, endInView: true });
  advance(6_000);
  for (let page = 0; hasOlder && page < 20; page++) advance(PAGE_MS);
  expect(held).toHaveLength(5_251);

  // Too many to take along into a range that shows them all: that one loads by itself.
  switchTo({ rangeMs: 2 * HOUR });
  expect(held).toHaveLength(0);
  switchTo({ rangeMs: HOUR });
  switchTo({ rangeMs: HOUR, window: window });
  // On screen at once, without waiting for the gateway.
  expect(held).toHaveLength(51);
  advance(6_000);
  expect(missing(published.slice(0, 51))).toEqual([]);
  expect(endNote).toBeUndefined();
});

test("another range takes along every run of a task it shows a part of", () => {
  startStage(0);
  const run = (id: string, attributes: Record<string, string>): number => {
    const row = { ...spanRow(id, 0), attributes: attributes };
    published.push({ at: Date.now(), row: row });

    return Date.now();
  };
  const askedAt = run("asked", { "task.id": "task-1" });
  later(20 * MINUTE);
  const resumedAt = run("resumed", { "task.root_id": "task-1" });
  later(MINUTE);
  publish(1);
  for (const at of [askedAt, resumedAt]) {
    openList({ rangeMs: HOUR });
    advance(1_000);
    expect(held).toHaveLength(3);
    switchTo({ rangeMs: HOUR, window: { from: at - 1, to: at + MINUTE / 2 } });
    expect(held.map(({ spanId }) => spanId)).toEqual([
      "span-resumed",
      "span-asked",
    ]);
    unmount();
  }
});

test("a longer range has as much room for new rows as the list it came from", () => {
  startStage(0);
  publishApart(200);
  later(80 * MINUTE);
  publishApart(2_000);
  later(35 * MINUTE);
  publishApart(100);
  openList({ backfill: 500, rangeMs: HOUR, endInView: true });
  advance(2_000);
  for (let page = 0; hasOlder && page < 20; page++) advance(PAGE_MS);
  expect(held).toHaveLength(2_100);

  switchTo({ backfill: 50, rangeMs: 3 * HOUR });
  expect(held).toHaveLength(2_100);
  advance(1_000);
  publish(3_500);
  advance(5_000);
  expect(held).toHaveLength(2_100 + 3_500);
  expect(endNote).toBeUndefined();
  expect(hasOlder).toBe(true);
});

test("another list does not take over the room of the one before it", () => {
  const other = { agentId: "other", rangeMs: HOUR } as const;
  startStage(0);
  publishApart(5_200);
  openList(other);
  advance(7_000);
  switchTo({ backfill: 500, rangeMs: HOUR });
  advance(7_000);
  expect(held).toHaveLength(5_200);
  switchTo(other);
  publish(500);
  advance(3_000);
  expect(held).toHaveLength(5_050);
});

test("a reopened long list makes room and still pages back through every row", () => {
  startStage(0);
  for (let row = 0; row < 5_600; row++) {
    publish(1);
    later(1);
  }
  openList({ backfill: 200, rangeMs: HOUR });
  advance(6_500);
  pageBack({ backfill: 200, rangeMs: HOUR });
  expectEveryRow();
  unmount();
  openList({ backfill: 200, rangeMs: HOUR });
  advance(5_000);
  publish(1);
  advance(1_000);
  expect(held.length).toBeLessThan(5_600);
  expect(endNote).toBeUndefined();

  pageBack({ backfill: 200, rangeMs: HOUR });
  expectEveryRow();
  const asked = subscribes.length;
  publishApart(20);
  advance(1_000);
  expect(subscribes).toHaveLength(asked);
});

test("a ticket that renews while an older page comes in asks for that page again", () => {
  startStage(0);
  publishApart(200);
  later(40 * MINUTE);
  openList({ rangeMs: HOUR });
  advance(1_000);
  act(() => loadOlder());
  // Half of the page.
  act(() =>
    sockets.at(-1)!.emit({
      type: "backfill",
      stream: "traces",
      range: subscribes.at(-1)!.range,
      entries: published.slice(125, 150).map(({ row }) => row),
      more: true,
    }),
  );
  expect(historyStatus).toBe("loading");
  expect(held).toHaveLength(75);

  const renewed = { rangeMs: HOUR, apiKey: "renewed-ticket" };
  switchTo(renewed);
  advance(100);
  expect(historyStatus).toBe("loaded");
  pageBack(renewed);
  expectEveryRow();
  expect(held).toHaveLength(200);
  // Four pages of 50, and the lost one a second time.
  expect(subscribes.filter(({ backfill }) => backfill)).toHaveLength(5);
});

test("no older page is asked for between a cut and its render", () => {
  startStage(0);
  publishApart(200);
  openList({ rangeMs: HOUR });
  advance(1_000);
  expect(hasOlder).toBe(true);
  const asked = subscribes.length;
  publish(5_200);
  act(() => {
    jest.advanceTimersByTime(6_000);
    loadOlder();
  });
  expect(endNote).toBeDefined();
  expect(subscribes).toHaveLength(asked);
});

test("a frame that lands before the effects of a commit does not drop the row it opened", () => {
  startStage(0);
  publishApart(5_200);
  openList({ rangeMs: HOUR });
  advance(7_000);
  const [opened, next] = held.toReversed();
  onCommit = (): void => {
    onCommit = (): void => {};
    const socket = sockets.at(-1)!;
    for (const id of ["new", "newer"])
      socket.emit({ type: "span", entry: spanRow(id, 0), seq: "5201" });
    // Any backfill frame lists the live rows that wait.
    socket.emit({
      type: "backfill",
      stream: "traces",
      range: subscribes.at(-1)?.range,
      entries: [],
      more: true,
    });
  };
  switchTo({ rangeMs: HOUR, open: [opened.traceId] });
  expect(held[0]?.traceId).toBe("trace-newer");
  expect(held).toContain(opened);
  expect(held).not.toContain(next);
});

test("a dropped run that began before the loaded page comes back with the next one", () => {
  startStage(0);
  publish(1);
  const [{ row: early }] = published;
  advance(MINUTE);
  publishApart(20);
  // Tempo's pages start a moment before their oldest run: a step of an earlier run fits between.
  const step: ObservabilitySpanRow = {
    ...spanRow("step", -1),
    traceId: early.traceId,
    kind: "model",
    name: "model.step",
  };
  storedSteps = [step];
  publish(1, -2);
  advance(10);
  publishApart(49);
  openList({ rangeMs: HOUR });
  advance(1_000);
  sockets.at(-1)!.emit({ type: "span", entry: step, seq: "71" });
  advance(100);
  expect(held).toHaveLength(72);
  publish(5_000);
  advance(6_000);
  expect(held).toHaveLength(5_050);
  expect(held.some(({ spanId }) => spanId === step.spanId)).toBe(false);
  expect(endNote).toBeUndefined();
  expect(hasOlder).toBe(true);
  act(() => loadOlder());
  advance(2 * PAGE_MS);
  expectEveryRow();
  expect(held.some(({ spanId }) => spanId === step.spanId)).toBe(true);
});

test("a last page that ends in its own message leaves no list over its limit", () => {
  const view = { minLevel: "DEBUG", rangeMs: HOUR } as const;
  startStage(0);
  publishApart(5_200);
  openList(view);
  advance(7_000);
  expect(held).toHaveLength(5_050);
  switchTo({ ...view, apiKey: "renewed" });
  const socket = sockets.at(-1)!;
  // Logs come so: a page and its end in one message, here with rows that never came live.
  socket.send = (raw): void => {
    const { range } = JSON.parse(raw) as ObservabilitySubscribeMessage;
    const entries = Array.from({ length: 50 }, (_, row) =>
      spanRow(`stored-${row}`, 0),
    );
    socket.emit({ type: "ready", seq: "5200" });
    socket.emit({
      type: "backfill",
      stream: "traces",
      range: range,
      entries: entries,
    });
  };
  advance(3_000);
  expect(historyStatus).toBe("loaded");
  expect(held).toHaveLength(5_050);
});

function advance(ms: number): void {
  act(() => {
    jest.advanceTimersByTime(ms);
  });
}

function expectEveryRow(): void {
  expect(missing(published)).toEqual([]);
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
  apiKey = "stage-ticket",
  backfill = 50,
  endInView,
  minLevel,
  open = NOTHING_OPEN,
  rangeMs,
  window: timeWindow,
}: View): null {
  const openRef = useRef<readonly string[]>([]);
  const list = useObservabilityStream({
    stream: "traces",
    projectSlug: "demo",
    stageSlug: "dev",
    apiKey: apiKey,
    backfill: backfill,
    minLevel: minLevel,
    rangeMs: rangeMs,
    window: timeWindow,
    agentId: agentId,
    open: openRef,
    shownFrom: timeWindow?.from ?? (rangeMs && Date.now() - rangeMs),
  });
  const end = historyEnd({ ...list, remaining: 0 });
  useLatestRef(openRef, open);
  useLayoutEffect(() => onCommit());
  useEffect(() => {
    if (endInView && end.canLoad) list.loadOlder();
  });
  held = list.entries;
  endNote = end.note;
  hasOlder = list.hasOlder;
  historyStatus = list.history;
  streamStatus = list.status;
  shownError = list.error;
  fetchTrace = list.fetchTrace;
  loadOlder = list.loadOlder;
  refresh = list.refresh;

  return null;
}

// Time that passes without running the timers in between.
function later(ms: number): void {
  jest.setSystemTime(Date.now() + ms);
}

function missing(rows: Published[]): Published[] {
  const ids = new Set(held.map((row) => row.spanId));

  return rows.filter(({ row }) => !ids.has(row.spanId));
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

// Scrolls to the end of the list until it has no older page.
function pageBack(view: View): void {
  switchTo({ ...view, endInView: true });
  for (let page = 0; hasOlder && page < 30; page++) advance(PAGE_MS);
}

function publish(count: number, startedAgo = 0): void {
  for (let index = 0; index < count; index++) {
    published.push({
      at: Date.now(),
      row: spanRow(String(published.length), startedAgo),
    });
  }
}

function publishRun(rows: number): void {
  const root = spanRow(String(published.length), 0);
  publish(rows);
  for (const { row } of published.slice(-rows + 1))
    Object.assign(row, {
      traceId: root.traceId,
      kind: "model",
      name: "model.step",
    });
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
  storedSteps = [];
  sent = 0;
  sockets = [];
  subscribes = [];
  publish(rows);
}
