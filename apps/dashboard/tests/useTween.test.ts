import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useTween } from "../app/hooks/useTween";

const GLOBALS = [
  "IS_REACT_ACT_ENVIRONMENT",
  "cancelAnimationFrame",
  "document",
  "requestAnimationFrame",
  "window",
];

let saved: Array<PropertyDescriptor | undefined> = [];
let frames: Array<(now: number) => void> = [];
let shown: number[][] = [];
let root: Root;

beforeEach(() => {
  frames = [];
  saved = GLOBALS.map((name) =>
    Object.getOwnPropertyDescriptor(globalThis, name),
  );
  const document = {
    nodeType: 9,
    activeElement: null,
    addEventListener: (): void => {},
    removeEventListener: (): void => {},
  };
  const values: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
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

  for (const grown of [[[0.9, 5, 0]], [[0.9, 5, 0], [0]]]) {
    await tween(grown);
    await frame(0);
    await frame(600);
    expect(shown).toEqual(grown);
  }
});

async function frame(now: number): Promise<void> {
  const [step] = frames.splice(0, 1);
  await act(() => step(now));
}

async function tween(target: number[][]): Promise<void> {
  await act(() => root.render(createElement(TweenProbe, { target: target })));
}

function TweenProbe({ target }: { target: number[][] }): null {
  shown = useTween(target);

  return null;
}
