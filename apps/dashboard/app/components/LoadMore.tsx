"use client";

import { useCallback } from "react";
import { Button } from "@/app/components/ui/button";

// Ask for the next page a little before the list end scrolls into view.
const END_MARGIN = "0px 0px 200px 0px";

/** The end of a paged list. While `more` exists it holds one fixed-height line, so a page
 * landing never shifts the scroll, and it calls `onLoad` whenever it is in view and `canLoad`. */
export function LoadMore({
  more,
  canLoad,
  failed = false,
  loading = false,
  label,
  onLoad,
}: {
  more: boolean;
  canLoad: boolean;
  failed?: boolean;
  loading?: boolean;
  label: string;
  onLoad: () => void;
}): React.JSX.Element | null {
  const watchEnd = useCallback(
    (el: HTMLDivElement | null): (() => void) | undefined => {
      if (!el || !canLoad) return undefined;
      // A new observer reports at once, so each finished page re-checks the end is still in view.
      const observer = new IntersectionObserver(
        (entries): void => {
          if (!entries.some((entry) => entry.isIntersecting)) return;
          observer.disconnect();
          onLoad();
        },
        { root: scrollParent(el), rootMargin: END_MARGIN },
      );
      observer.observe(el);

      return () => observer.disconnect();
    },
    [canLoad, onLoad],
  );
  if (!more) return null;

  return (
    <div
      ref={watchEnd}
      className="flex h-8 shrink-0 items-center justify-center px-3 text-xs text-muted-foreground"
    >
      {failed ? (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          tone="muted"
          onClick={onLoad}
          className="cursor-pointer"
        >
          Retry
        </Button>
      ) : (
        <output>{(canLoad || loading) && label}</output>
      )}
    </div>
  );
}

function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let node = el.parentElement; node; node = node.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(node).overflowY)) return node;
  }

  return null;
}
