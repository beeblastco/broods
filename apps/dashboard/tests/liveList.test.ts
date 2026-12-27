import { expect, test } from "bun:test";
import {
  windowAfter,
  windowNearTop,
  type RowWindow,
} from "../app/hooks/useLiveList";

const PAGE = 100;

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

test("a window follows the rows it still draws, and stays put when none is left", () => {
  const drawn: RowWindow = { from: 20, to: 40 };
  const rows = Array.from({ length: 60 }, (_, index) => index);
  const landed = Array.from({ length: 300 }, (_, index) => index - 300);

  expect(
    windowAfter(drawn, rows, [...landed, ...rows.slice(0, 30)], String, PAGE),
  ).toEqual({ from: 340 - 2 * PAGE, to: 340 });
  expect(windowAfter(drawn, rows, rows.slice(45), String, PAGE)).toEqual(drawn);
  expect(windowAfter({ from: 0, to: PAGE }, [], rows, String, PAGE)).toEqual({
    from: 0,
    to: PAGE,
  });
});
