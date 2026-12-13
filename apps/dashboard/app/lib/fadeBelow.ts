import { observeResize } from "./observeResize";

/** Ref callback for a sticky header: its `fade-block` scroller starts the top fade below it. */
export function fadeBelow(head: HTMLElement | null): (() => void) | undefined {
  const scroller = head?.closest<HTMLElement>(".fade-block");
  if (!head || !scroller) return undefined;
  const stop = observeResize(head, () =>
    scroller.style.setProperty("--fade-offset", `${head.offsetHeight}px`),
  );

  return () => {
    stop();
    scroller.style.removeProperty("--fade-offset");
  };
}
