import { afterEach, expect, test } from "bun:test";
import { act, createElement, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import {
  useSteadyScroll,
  windowAfter,
  windowNearTop,
  type RowWindow,
} from "../app/hooks/useLiveList";

const PAGE = 100;
const STUBBED = [
  "CSS",
  "IS_REACT_ACT_ENVIRONMENT",
  "ResizeObserver",
  "document",
  "window",
] as const;

const originals = STUBBED.map(
  (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
);
let resized = (): void => {};
let watched: FakeBox[] = [];
let renders: boolean[] = [];

/** A list 100 pixels high with its open row at 150, and what react-dom reads of a node. */
class FakeBox {
  readonly nodeType = 1;
  readonly tagName = "DIV";
  readonly namespaceURI = "http://www.w3.org/1999/xhtml";
  readonly style = { getPropertyValue: (): string => "" };
  readonly scrollTop = 0;
  height = 100;

  constructor(readonly ownerDocument: object) {}

  addEventListener(): void {}
  removeEventListener(): void {}
  appendChild(): void {}
  removeChild(): void {}

  getBoundingClientRect(): { top: number; bottom: number } {
    return { top: 0, bottom: this.height };
  }

  querySelector(): object {
    return { getBoundingClientRect: () => ({ top: 150, bottom: 170 }) };
  }
}

class FakeResizeObserver {
  constructor(deliver: (entries: object[]) => void) {
    resized = (): void =>
      deliver(
        watched.map((box) => ({
          target: box,
          contentRect: { width: 100, height: box.height },
        })),
      );
  }

  observe(box: FakeBox): void {
    watched.push(box);
  }

  unobserve(box: FakeBox): void {
    watched = watched.filter((other) => other !== box);
  }

  disconnect(): void {
    watched = [];
  }
}

afterEach(() => {
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

test("rows landing above a list being read push out no drawn row, and draw one page more", () => {
  let rows = Array.from({ length: 300 }, (_, index) => 300 - index);
  let drawn: RowWindow = { from: 0, to: PAGE };
  const read = rows.slice(drawn.from, drawn.to);
  for (const landed of [1, 40, 80, 2_000, 5]) {
    const newest = rows[0]!;
    const next = [
      ...Array.from({ length: landed }, (_, index) => newest + landed - index),
      ...rows,
    ];
    drawn = windowAfter(drawn, rows, next, String, PAGE);
    rows = next;
    const visible = rows.slice(drawn.from, drawn.to);

    expect(visible).toEqual(expect.arrayContaining(read));
    expect(visible.length).toBeLessThanOrEqual(PAGE * 2);
  }

  // Scrolling up draws a page at a time, and the very top is the live list again.
  const { from, to } = drawn;
  expect(from).toBeGreaterThan(2_000);
  expect(windowNearTop(drawn, 150, PAGE)).toEqual({
    from: from - PAGE,
    to: to,
  });
  expect(windowNearTop(drawn, 0, PAGE)).toEqual({ from: 0, to: PAGE });
});

test("a late row landing between the drawn ones pushes none of them out", () => {
  const drawn: RowWindow = { from: 0, to: 2 * PAGE };
  const rows = Array.from({ length: 300 }, (_, index) => 300 - index);
  const read = rows.slice(drawn.from, drawn.to);
  for (const late of [1, 20]) {
    const next = [
      ...rows.slice(0, 5),
      ...Array.from({ length: late }, (_, index) => 1_000 + index),
      ...rows.slice(5),
    ];
    const { from, to } = windowAfter(drawn, rows, next, String, PAGE);

    expect(next.slice(from, to)).toEqual(expect.arrayContaining(read));
  }
});

test("a window at the end of a full list keeps its rows while each new one drops an old one", () => {
  let drawn: RowWindow = { from: 100, to: 300 };
  let rows = Array.from({ length: 300 }, (_, index) => 300 - index);
  const read = rows[150];
  for (let landed = 1; landed <= 140; landed++) {
    const next = [300 + landed, ...rows.slice(0, -1)];
    drawn = windowAfter(drawn, rows, next, String, PAGE);
    rows = next;
  }

  const visible = rows.slice(drawn.from, drawn.to);
  expect(visible).toContain(read);
  expect(visible).toHaveLength(2 * PAGE);
});

test("a window follows the rows it still draws, and stays put when none is left", () => {
  const drawn: RowWindow = { from: 20, to: 40 };
  const rows = Array.from({ length: 60 }, (_, index) => index);
  const landed = Array.from({ length: 300 }, (_, index) => index - 300);

  expect(
    windowAfter(drawn, rows, [...landed, ...rows.slice(0, 30)], String, PAGE),
  ).toEqual({ from: 330 - 2 * PAGE, to: 340 });
  expect(windowAfter(drawn, rows, rows.slice(45), String, PAGE)).toEqual(drawn);
  expect(windowAfter({ from: 0, to: PAGE }, [], rows, String, PAGE)).toEqual({
    from: 0,
    to: PAGE,
  });
});

test("a list that appears after the first render is watched for a resize, and let go with it", async () => {
  const fakeDocument = {
    nodeType: 9,
    activeElement: null,
    addEventListener: (): void => {},
    removeEventListener: (): void => {},
    createElement: (): FakeBox => new FakeBox(fakeDocument),
  };
  const values = {
    CSS: { escape: String },
    IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: FakeResizeObserver,
    document: fakeDocument,
    window: {
      HTMLIFrameElement: class {},
      addEventListener: (): void => {},
      removeEventListener: (): void => {},
      document: fakeDocument,
    },
  };
  for (const name of STUBBED)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value: values[name],
      writable: true,
    });
  const container = new FakeBox(fakeDocument) as unknown as HTMLElement;
  const root = createRoot(container);
  const show = (isShown: boolean): Promise<void> =>
    act(async () => root.render(createElement(LateList, { isShown: isShown })));

  await show(false);
  for (const _ of ["appears", "comes back"]) {
    renders = [];
    await show(true);
    expect(renders).toEqual([false]);
    expect(watched).toHaveLength(1);

    // Tall enough for the open row, without a scroll.
    watched[0]!.height = 200;
    await act(async () => resized());
    expect(renders.at(-1)).toBe(true);

    await show(false);
    expect(watched).toHaveLength(0);
    expect(renders.at(-1)).toBe(false);
  }
  await act(async () => root.unmount());
});

function LateList({ isShown }: { isShown: boolean }): React.JSX.Element | null {
  const { reading, scroller, settle } = useSteadyScroll("open");
  renders.push(reading);
  useLayoutEffect(() => settle(false));

  return isShown ? createElement("div", { ref: scroller }) : null;
}
