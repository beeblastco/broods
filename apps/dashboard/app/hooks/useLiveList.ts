"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";

// Newer rows are drawn a little before the top of the drawn ones scrolls into view.
const NEAR_TOP_PX = 200;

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
  /** Changes when the filter or range does, in the render that lists the new rows. */
  view: string;
  reading: boolean;
  scroller: RefObject<HTMLDivElement | null>;
}

export interface RowWindow {
  from: number;
  to: number;
}

interface VisibleRows<T> extends RowWindow {
  visible: T[];
  /** Rows listed below the drawn ones. */
  remaining: number;
  show: (index: number) => void;
  showMore: () => void;
}

/** For a live list with its newest row on top: rows landing above never move the row being read,
 * which is the open row, or else the first one in view of a scrolled list. Put `scroller` on an
 * `overflow-anchor: none` box and `data-row-key` on each row. `reading` is true for both cases. */
export function useSteadyScroll(openKey: string | null): {
  scroller: RefObject<HTMLDivElement | null>;
  reading: boolean;
} {
  const scroller = useRef<HTMLDivElement>(null);
  const held = useRef<HeldRow | null>(null);
  const [scrolled, setScrolled] = useState(false);
  const hold = useCallback((): void => {
    const box = scroller.current;
    held.current = box && rowToHold(box, openKey);
    setScrolled(box !== null && box.scrollTop > 0);
  }, [openKey]);

  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- DOM scroll listener
  useEffect(() => {
    const box = scroller.current;
    const onScroll = (): void => {
      // The layout effect's own scroll is noted already, with what is still to be made up.
      if (box?.scrollTop !== held.current?.scrollTop) hold();
    };
    box?.addEventListener("scroll", onScroll, { passive: true });

    return () => box?.removeEventListener("scroll", onScroll);
  }, [hold]);

  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- moves the DOM scroll before paint
  useLayoutEffect(() => {
    const box = scroller.current;
    const before = held.current;
    let short = 0;
    if (box && before?.row.isConnected) {
      const target = box.scrollTop + topIn(box, before.row) - before.top;
      if (target !== box.scrollTop) box.scrollTop = target;
      short = target - box.scrollTop;
    }
    hold();
    // The browser rounds a scroll to whole pixels: carried over, or it adds up with every row.
    const after = held.current;
    if (after && after.row === before?.row && Math.abs(short) < 1)
      after.top -= short;
  });

  return { scroller: scroller, reading: scrolled || openKey !== null };
}

/** The part of a paged live list that is drawn: from the top, or while `reading` around the rows
 * drawn before, so a burst of new rows costs one page. Scrolling up draws the rest. */
export function useVisibleRows<T>({
  rows,
  keyOf,
  pageSize,
  view,
  reading,
  scroller,
}: VisibleRowsOptions<T>): VisibleRows<T> {
  const [drawn, setDrawn] = useState<RowWindow>({ from: 0, to: pageSize });
  const [previous, setPrevious] = useState({ rows: rows, view: view });
  if (view !== previous.view || rows !== previous.rows) {
    setPrevious({ rows: rows, view: view });
    if (view !== previous.view || (!reading && drawn.from > 0)) {
      setDrawn({ from: 0, to: pageSize });
    } else if (reading) {
      setDrawn(windowAfter(drawn, previous.rows, rows, keyOf, pageSize));
    }
  }

  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- DOM scroll listener
  useEffect(() => {
    const box = scroller.current;
    const showNewer = (): void => {
      const top = box?.scrollTop ?? 0;
      if (top < NEAR_TOP_PX) {
        setDrawn((current) => windowNearTop(current, top, pageSize));
      }
    };
    box?.addEventListener("scroll", showNewer, { passive: true });

    return () => box?.removeEventListener("scroll", showNewer);
  }, [scroller, pageSize]);

  const show = useCallback((index: number): void => {
    setDrawn(({ from, to }) => ({
      from: Math.min(from, index),
      to: Math.max(to, index + 1),
    }));
  }, []);
  const showMore = useCallback((): void => {
    setDrawn(({ from, to }) => ({ from: from, to: to + pageSize }));
  }, [pageSize]);
  const visible = useMemo(
    () => rows.slice(drawn.from, drawn.to),
    [rows, drawn],
  );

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
  const lastIndex = Math.min(to, before.length) - 1;
  const last = before[lastIndex];
  if (last === undefined) return { from: from, to: to };
  const key = keyOf(last);
  const at = rows.findIndex((row) => keyOf(row) === key);
  if (at === -1) return { from: from, to: to };
  const landed = at - lastIndex;
  const nextTo = to + landed;

  return {
    from: Math.max(
      0,
      Math.min(from + landed, Math.max(from, nextTo - 2 * pageSize)),
    ),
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
  const isInView = (row: HTMLElement): boolean => {
    const { bottom, top } = row.getBoundingClientRect();

    return bottom > view.top && top < view.bottom;
  };
  const open =
    openKey === null
      ? null
      : box.querySelector<HTMLElement>(
          `[data-row-key="${CSS.escape(openKey)}"]`,
        );
  const row =
    open && isInView(open)
      ? open
      : box.scrollTop > 0
        ? [...box.querySelectorAll<HTMLElement>("[data-row-key]")].find(
            isInView,
          )
        : undefined;

  return row
    ? { row: row, top: topIn(box, row), scrollTop: box.scrollTop }
    : null;
}

function topIn(box: HTMLElement, row: HTMLElement): number {
  return (
    row.getBoundingClientRect().top -
    box.getBoundingClientRect().top +
    box.scrollTop
  );
}
