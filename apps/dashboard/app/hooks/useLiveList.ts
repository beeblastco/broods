"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefCallback,
  type RefObject,
} from "react";
import { useLatestRef } from "@/app/hooks/useLatestRef";
import { observeResize } from "@/app/lib/observeResize";
import { SCROLL_NEAREST } from "@/app/lib/scrollNearest";

// Newer rows are drawn this far before the top of the drawn ones scrolls into view: a fast scroll
// that hits the top jumps to the newest row.
const NEAR_TOP_PX = 1_000;
// A rounded scroll leaves less than this of the row above the one being read.
const MIN_IN_VIEW_PX = 1;
// Longer than a browser takes to scroll smoothly to the top after one key.
const TO_TOP_MS = 1_000;

interface HeldRow {
  row: HTMLElement;
  top: number;
  /** Where the box was scrolled to when this was noted. */
  scrollTop: number;
}

interface VisibleRowsOptions<T> {
  rows: readonly T[];
  /** A module constant. */
  keyOf: (row: T) => string;
  pageSize: number;
  /** Changes when the stage, filter or range does, in the render that lists the new rows. */
  view: string;
  steady: SteadyScroll;
}

interface SteadyScroll {
  scroller: RefCallback<HTMLDivElement>;
  /** What `scroller` is on now. */
  boxRef: RefObject<HTMLDivElement | null>;
  /** The list is scrolled, or the open row is in view. */
  reading: boolean;
  /** The list goes to its newest row: from now on, and until that is drawn, no row is held. */
  goToTop: () => void;
  isGoingToTop: () => boolean;
  /** Scrolls to a row in the commit that opens and draws it: later, a landing row or the top of
   * the list could take it away again. */
  jumpTo: (rowKey: string) => void;
  /** Runs after each render, before paint. The held row goes back to its place when the drawn rows
   * or the open one changed, and only then. */
  settle: (rowsChanged: boolean) => void;
}

export interface RowWindow {
  from: number;
  to: number;
}

interface VisibleRows<T> extends RowWindow {
  visible: T[];
  /** Rows listed below the drawn ones. */
  remaining: number;
  /** Opens the list at a row, with a page on either side: at the very top of the drawn rows the
   * list would go on to the newest. `rowKey` is its `data-row-key`, or that of a row inside it. */
  show: (index: number, rowKey: string) => void;
  showMore: () => void;
}

/** For a live list with its newest row on top: rows landing above never move the row being read,
 * which is the open row, or else the first one in view of a scrolled list. Put `scroller` on an
 * `overflow-anchor: none` box and `data-row-key` on each row, and hand it to `useVisibleRows`. */
export function useSteadyScroll(openKey: string | null): SteadyScroll {
  const boxRef = useRef<HTMLDivElement>(null);
  const held = useRef<HeldRow | null>(null);
  const [reading, setReading] = useState(false);
  const [jump, setJump] = useState<{ rowKey: string } | null>(null);
  const toTopUntil = useRef(0);
  const isPressedInside = useRef(false);
  const goToTop = useCallback((): void => {
    toTopUntil.current = performance.now() + TO_TOP_MS;
  }, []);
  const isGoingToTop = useCallback(
    (): boolean => performance.now() < toTopUntil.current,
    [],
  );
  const jumpTo = useCallback((rowKey: string): void => {
    setJump({ rowKey: rowKey });
    setReading(true);
  }, []);
  const hold = useCallback((): void => {
    const box = boxRef.current;
    held.current = box && rowToHold(box, openKey);
    const next = held.current !== null || (box?.scrollTop ?? 0) > 0;
    if (next !== reading) setReading(next);
  }, [openKey, reading]);
  const holdRef = useRef(hold);
  useLatestRef(holdRef, hold);
  // Another height can bring the open row into view, or take the held one out of it.
  const scroller = useCallback((box: HTMLDivElement): (() => void) => {
    boxRef.current = box;
    const stop = observeResize(box, () => holdRef.current());

    return () => {
      boxRef.current = null;
      stop();
    };
  }, []);

  // After every render: a list that could not open at first gets its box later.
  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- DOM scroll and key listeners
  useEffect(() => {
    const box = boxRef.current;
    const isInside = (target: EventTarget | null): boolean =>
      target instanceof Node && box !== null && box.contains(target);
    const onScroll = (): void => {
      // The layout effect's own scroll is noted already, with what is still to be made up.
      if (box?.scrollTop !== held.current?.scrollTop) hold();
    };
    // Not at the top itself: `settle` ends it there, once the newest rows are drawn.
    const leaveTop = (): void => {
      if (box?.scrollTop) toTopUntil.current = 0;
    };
    const onPress = ({ target }: PointerEvent): void => {
      isPressedInside.current = isInside(target);
      leaveTop();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      const { defaultPrevented, key, metaKey, target } = event;
      const isToTop = key === "Home" || (metaKey && key === "ArrowUp");
      // Without a focus, keys scroll the box that was pressed last.
      const isForList =
        target === document.body ? isPressedInside.current : isInside(target);
      leaveTop();
      // Moving the list would stop the browser on its way there.
      if (isToTop && isForList && !defaultPrevented && box?.scrollTop)
        goToTop();
    };
    box?.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPress);
    window.addEventListener("wheel", leaveTop, { passive: true });

    return () => {
      box?.removeEventListener("scroll", onScroll);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPress);
      window.removeEventListener("wheel", leaveTop);
    };
  });

  const settledKeyRef = useRef(openKey);
  const settledJumpRef = useRef(jump);
  const settle = useCallback(
    (rowsChanged: boolean): void => {
      const box = boxRef.current;
      const before = held.current;
      let short = 0;
      if (box && jump && settledJumpRef.current !== jump) {
        toTopUntil.current = 0;
        rowIn(box, jump.rowKey)?.scrollIntoView(SCROLL_NEAREST);
      } else if (box && before?.row.isConnected) {
        short = topIn(box, before.row) - before.top;
        if (
          (rowsChanged || settledKeyRef.current !== openKey) &&
          short !== 0 &&
          !isGoingToTop()
        ) {
          const target = box.scrollTop + short;
          box.scrollTop = target;
          short = target - box.scrollTop;
        }
      }
      settledKeyRef.current = openKey;
      settledJumpRef.current = jump;
      hold();
      // The browser rounds a scroll to whole pixels: carried over, or it adds up with every row.
      const after = held.current;
      if (after && after.row === before?.row && Math.abs(short) < 1)
        after.top -= short;
      // Not when the scroll gets there: only this commit draws the rows hidden above.
      if (box?.scrollTop === 0) toTopUntil.current = 0;
    },
    [hold, isGoingToTop, jump, openKey],
  );

  return {
    scroller: scroller,
    boxRef: boxRef,
    reading: reading,
    goToTop: goToTop,
    isGoingToTop: isGoingToTop,
    jumpTo: jumpTo,
    settle: settle,
  };
}

/** The part of a paged live list that is drawn: from the top, or while `reading` around the rows
 * drawn before, so a burst of new rows costs one page. Scrolling up draws the rest. */
export function useVisibleRows<T>({
  rows,
  keyOf,
  pageSize,
  view,
  steady: { boxRef, goToTop, isGoingToTop, jumpTo, reading, settle },
}: VisibleRowsOptions<T>): VisibleRows<T> {
  const [drawn, setDrawn] = useState<RowWindow>({ from: 0, to: pageSize });
  const [previous, setPrevious] = useState({
    reading: reading,
    rows: rows,
    view: view,
  });
  if (
    view !== previous.view ||
    rows !== previous.rows ||
    reading !== previous.reading
  ) {
    setPrevious({ reading: reading, rows: rows, view: view });
    // Back at the top, the pages drawn on the way go too.
    const isBack = !reading && (previous.reading || drawn.from > 0);
    if (view !== previous.view || isBack) {
      setDrawn({ from: 0, to: pageSize });
    } else if (reading) {
      setDrawn(windowAfter(drawn, previous.rows, rows, keyOf, pageSize));
    }
  } else if (!reading && drawn.from > 0) {
    setDrawn({ from: 0, to: pageSize });
  }

  const show = useCallback(
    (index: number, rowKey: string): void => {
      jumpTo(rowKey);
      setDrawn(({ from, to }) => ({
        from: Math.min(from, Math.max(0, index - pageSize)),
        to: Math.max(to, index + 1 + pageSize),
      }));
    },
    [jumpTo, pageSize],
  );
  const showMore = useCallback((): void => {
    setDrawn(({ from, to }) => ({ from: from, to: to + pageSize }));
  }, [pageSize]);
  const visible = useMemo(
    () => rows.slice(drawn.from, drawn.to),
    [rows, drawn],
  );
  const settledRef = useRef(visible);
  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- moves the DOM scroll before paint
  useLayoutEffect(() => {
    settle(settledRef.current !== visible);
    settledRef.current = visible;
  });

  // After the scroll is settled, which decides how near the top it is.
  // Listens only while it has rows to add: React keeps an update that changes nothing queued, and
  // then drops what a later render adds to `drawn`.
  const newerHidden = drawn.from > 0;
  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- DOM scroll listener
  useLayoutEffect(() => {
    if (!newerHidden) return;
    const box = boxRef.current;
    const showNewer = (): void => {
      const top = box?.scrollTop ?? 0;
      if (top <= 0) goToTop();
      if (top <= 0 || (top < NEAR_TOP_PX && !isGoingToTop())) {
        setDrawn((current) => windowNearTop(current, top, pageSize));
      }
    };
    // Too little to scroll to yet, as with an open row near the very top: a page above it is.
    if (box && box.scrollTop < NEAR_TOP_PX && !isGoingToTop()) {
      setDrawn(({ from, to }) => ({
        from: Math.max(0, from - pageSize),
        to: to,
      }));
    }
    box?.addEventListener("scroll", showNewer, { passive: true });

    return () => box?.removeEventListener("scroll", showNewer);
  }, [newerHidden, boxRef, pageSize, goToTop, isGoingToTop]);

  return {
    ...drawn,
    visible: visible,
    remaining: Math.max(0, rows.length - drawn.to),
    show: show,
    showMore: showMore,
  };
}

/** The window over `rows` that still draws every row drawn before, and new ones above them until
 * two pages are drawn. */
export function windowAfter<T>(
  { from, to }: RowWindow,
  before: readonly T[],
  rows: readonly T[],
  keyOf: (row: T) => string,
  pageSize: number,
): RowWindow {
  const indexes = new Map(
    before
      .slice(from, to)
      .map((row, index): [string, number] => [keyOf(row), from + index]),
  );
  // Not the last drawn row itself: a full list may have dropped it.
  const at = rows.findLastIndex((row) => indexes.has(keyOf(row)));
  const last = rows[at];
  if (last === undefined) return { from: from, to: to };
  const landed = at - indexes.get(keyOf(last))!;
  const nextTo = to + landed;
  // Not `from + landed`: a late row can land between the drawn ones.
  const first = rows.findIndex((row) => indexes.has(keyOf(row)));
  // A full list drops rows at its end, so `to` can lie past it.
  const end = Math.min(nextTo, rows.length);

  return {
    from: Math.min(first, Math.max(from, end - 2 * pageSize)),
    to: nextTo,
  };
}

/** At the very top the list is live again; just below it, one more page of newer rows is drawn. */
export function windowNearTop(
  drawn: RowWindow,
  scrollTop: number,
  pageSize: number,
): RowWindow {
  if (drawn.from === 0) return drawn;

  return scrollTop <= 0
    ? { from: 0, to: pageSize }
    : { from: Math.max(0, drawn.from - pageSize), to: drawn.to };
}

function rowToHold(box: HTMLElement, openKey: string | null): HeldRow | null {
  const view = box.getBoundingClientRect();
  // `fadeBelow` notes the height of the sticky header, which hides the rows behind it.
  const header = parseFloat(box.style.getPropertyValue("--fade-offset")) || 0;
  const viewTop = view.top + header + MIN_IN_VIEW_PX;
  const isInView = (row: HTMLElement): boolean => {
    const { bottom, top } = row.getBoundingClientRect();

    return bottom > viewTop && top < view.bottom;
  };
  const open = openKey === null ? null : rowIn(box, openKey);
  const row =
    open && isInView(open)
      ? open
      : box.scrollTop > 0
        ? firstEndingBelow(box, viewTop)
        : undefined;

  return row && isInView(row)
    ? { row: row, top: topIn(box, row), scrollTop: box.scrollTop }
    : null;
}

// Halves the rows, as this runs on every scroll event and thousands can be drawn.
function firstEndingBelow(
  box: HTMLElement,
  y: number,
): HTMLElement | undefined {
  const rows = box.querySelectorAll<HTMLElement>("[data-row-key]");
  let from = 0;
  let to = rows.length;
  while (from < to) {
    const middle = Math.floor((from + to) / 2);
    if (rows[middle]!.getBoundingClientRect().bottom > y) to = middle;
    else from = middle + 1;
  }

  return rows[from];
}

function rowIn(box: HTMLElement, rowKey: string): HTMLElement | null {
  return box.querySelector(`[data-row-key="${CSS.escape(rowKey)}"]`);
}

function topIn(box: HTMLElement, row: HTMLElement): number {
  return (
    row.getBoundingClientRect().top -
    box.getBoundingClientRect().top +
    box.scrollTop
  );
}
