import { observeResize } from "./observeResize";

const heads = new WeakMap<HTMLElement, Set<HTMLElement>>();

/** Ref callback for a sticky header: its `fade-block` scroller starts the top fade below it. */
export function fadeBelow(head: HTMLElement | null): (() => void) | undefined {
  const scroller = head?.closest<HTMLElement>(".fade-block");
  if (!head || !scroller || getComputedStyle(head).position !== "sticky") {
    return undefined;
  }
  const stuck = heads.get(scroller) ?? new Set();
  heads.set(scroller, stuck.add(head));
  const stop = observeResize(head, () => sync(scroller, stuck));

  return () => {
    stop();
    stuck.delete(head);
    sync(scroller, stuck);
  };
}

function sync(scroller: HTMLElement, stuck: Set<HTMLElement>): void {
  const tallest = Math.max(
    0,
    ...[...stuck].map((head) => head.getBoundingClientRect().height),
  );
  scroller.style.setProperty("--fade-offset", `${tallest}px`);
}
