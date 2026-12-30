import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { afterLoad } from "../app/lib/prefetch";

const GLOBALS = [
  "MutationObserver",
  "cancelAnimationFrame",
  "clearTimeout",
  "document",
  "requestAnimationFrame",
  "requestIdleCallback",
  "scheduler",
  "setTimeout",
  "window",
];

interface PendingTimer {
  id: number;
  fn: () => void;
  delay: number;
  cleared: boolean;
}

class FakeMutationObserver {
  static instances: FakeMutationObserver[] = [];
  readonly callback: () => void;
  disconnected = false;
  observed = false;

  constructor(callback: () => void) {
    this.callback = callback;
    FakeMutationObserver.instances.push(this);
  }

  observe(): void {
    this.observed = true;
  }

  disconnect(): void {
    this.disconnected = true;
  }

  trigger(): void {
    if (!this.disconnected) this.callback();
  }
}

let saved: Array<PropertyDescriptor | undefined> = [];
let loading = false;
let frames: Map<number, () => void> = new Map();
let nextFrameId = 1;
let timers: Map<number, PendingTimer> = new Map();
let nextTimerId = 1;
let bgTasks: Array<{ fn: () => void; cancelled: boolean }> = [];
let loadListeners: Set<() => void> = new Set();
let readyState: DocumentReadyState = "complete";

beforeEach(() => {
  loading = false;
  frames = new Map();
  nextFrameId = 1;
  timers = new Map();
  nextTimerId = 1;
  bgTasks = [];
  loadListeners = new Set();
  readyState = "complete";
  FakeMutationObserver.instances = [];

  saved = GLOBALS.map((name) =>
    Object.getOwnPropertyDescriptor(globalThis, name),
  );
  const fakeDocument = {
    body: {},
    get readyState(): DocumentReadyState {
      return readyState;
    },
    querySelector: (): object | null => (loading ? {} : null),
  };
  const fakeWindow = {
    addEventListener: (event: string, fn: () => void): void => {
      if (event === "load") loadListeners.add(fn);
    },
    removeEventListener: (event: string, fn: () => void): void => {
      if (event === "load") loadListeners.delete(fn);
    },
  };
  const values: Record<string, unknown> = {
    MutationObserver: FakeMutationObserver,
    cancelAnimationFrame: (id: number): void => {
      frames.delete(id);
    },
    clearTimeout: (id: number): void => {
      const timer = timers.get(id);
      if (timer) timer.cleared = true;
      timers.delete(id);
    },
    document: fakeDocument,
    requestAnimationFrame: (fn: () => void): number => {
      const id = nextFrameId++;
      frames.set(id, fn);

      return id;
    },
    requestIdleCallback: undefined,
    scheduler: {
      postTask: (
        fn: () => void,
        options?: { signal?: AbortSignal },
      ): Promise<void> => {
        const entry = { fn: fn, cancelled: false };
        options?.signal?.addEventListener("abort", () => {
          entry.cancelled = true;
        });
        bgTasks.push(entry);

        return Promise.resolve();
      },
    },
    setTimeout: (fn: () => void, delay = 0): number => {
      const id = nextTimerId++;
      timers.set(id, { id: id, fn: fn, delay: delay, cleared: false });

      return id;
    },
    window: fakeWindow,
  };
  for (const name of GLOBALS) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value: values[name],
      writable: true,
    });
  }
});

afterEach(() => {
  GLOBALS.forEach((name, index) => {
    const descriptor = saved[index];
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  });
});

describe("afterLoad", () => {
  test("schedules immediately when no loading marker is present", () => {
    let ran = 0;
    const cancel = afterLoad(() => {
      ran += 1;
    });

    expect(FakeMutationObserver.instances).toHaveLength(0);
    expect(bgTasks).toHaveLength(1);
    flushBackground();
    expect(ran).toBe(1);
    cancel();
  });

  test("waits until loading markers clear and coalesces checks on rAF", () => {
    loading = true;
    let ran = 0;
    const cancel = afterLoad(() => {
      ran += 1;
    });

    expect(FakeMutationObserver.instances).toHaveLength(1);
    expect(bgTasks).toHaveLength(0);
    const observer = FakeMutationObserver.instances[0]!;
    observer.trigger();
    observer.trigger();
    expect(frames.size).toBe(1);

    flushFrames();
    expect(bgTasks).toHaveLength(0);
    expect(observer.disconnected).toBe(false);

    loading = false;
    observer.trigger();
    flushFrames();
    expect(observer.disconnected).toBe(true);
    expect(timers.size).toBe(0);
    expect(bgTasks).toHaveLength(1);
    flushBackground();
    expect(ran).toBe(1);
    cancel();
  });

  test("fires after the fallback timeout if loading never clears", () => {
    loading = true;
    let ran = 0;
    afterLoad(() => {
      ran += 1;
    });

    const observer = FakeMutationObserver.instances[0]!;
    const fallback = [...timers.values()].find((timer) => timer.delay === 2000);
    expect(fallback).toBeDefined();
    fallback!.fn();

    expect(observer.disconnected).toBe(true);
    flushBackground();
    expect(ran).toBe(1);
  });

  test("cancelling before settle disconnects the observer and skips the callback", () => {
    loading = true;
    let ran = 0;
    const cancel = afterLoad(() => {
      ran += 1;
    });

    const observer = FakeMutationObserver.instances[0]!;
    observer.trigger();
    expect(frames.size).toBe(1);
    expect(timers.size).toBe(1);

    cancel();
    expect(observer.disconnected).toBe(true);
    expect(frames.size).toBe(0);
    expect(timers.size).toBe(0);

    loading = false;
    flushFrames();
    flushBackground();
    expect(ran).toBe(0);
  });

  test("shares one observer across multiple callers", () => {
    loading = true;
    const called: string[] = [];
    const cancelFirst = afterLoad(() => called.push("first"));
    const cancelSecond = afterLoad(() => called.push("second"));

    expect(FakeMutationObserver.instances).toHaveLength(1);
    const observer = FakeMutationObserver.instances[0]!;

    cancelFirst();
    expect(observer.disconnected).toBe(false);

    loading = false;
    observer.trigger();
    flushFrames();
    flushBackground();

    expect(observer.disconnected).toBe(true);
    expect(called).toEqual(["second"]);
    cancelSecond();
  });
});

function flushBackground(): void {
  const pending = bgTasks.splice(0);
  for (const task of pending) {
    if (!task.cancelled) task.fn();
  }
}

function flushFrames(): void {
  const pending = [...frames.values()];
  frames.clear();
  for (const frame of pending) frame();
}
