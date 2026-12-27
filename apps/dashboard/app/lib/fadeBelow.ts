import { observeResize } from "./observeResize";

const heads = new WeakMap<HTMLElement, Set<HTMLElement>>();

/** Ref callback for a sticky header: its `fade-block` scroller starts the top fade below it. */
export function fadeBelow(head: HTMLElement | null): (() => void) | undefined {
  const scroller = head?.closest<HTMLElement>(".fade-block");
  if (!head || !scroller) return undefined;
  const inside = heads.get(scroller) ?? new Set();
  heads.set(scroller, inside.add(head));
  const stop = observeResize(head, () => sync(scroller, inside));

  return () => {
    stop();
    inside.delete(head);
    sync(scroller, inside);
  };
}

function sync(scroller: HTMLElement, inside: Set<HTMLElement>): void {
  const tallest = Math.max(
    0,
    ...[...inside]
      .filter((head) => getComputedStyle(head).position === "sticky")
      .map((head) => head.getBoundingClientRect().height),
  );
  const offset = `${tallest}px`;
  if (scroller.style.getPropertyValue("--fade-offset") !== offset) {
    scroller.style.setProperty("--fade-offset", offset);
  }
}
