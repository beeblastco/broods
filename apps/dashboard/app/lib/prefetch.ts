"use client";

import type { useRouter } from "next/navigation";

const LOADING_SELECTOR =
  '[data-slot="skeleton"], [data-loading], [data-history-state="loading"]';
const LOADING_WAIT_FALLBACK_MS = 2_000;

type RouterPrefetchOptions = Parameters<
  ReturnType<typeof useRouter>["prefetch"]
>[1];

// A dynamic route then reuses the whole prefetched tree instead of loading partially.
export const FULL_ROUTE_PREFETCH = { kind: "full" } as RouterPrefetchOptions;

/** Runs `warm` once the load event and the open page's initial loading have passed. */
export function afterLoad(warm: () => void): () => void {
  let cancel = (): void => {};
  let observer: MutationObserver | undefined;
  let fallback: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const stopWaiting = (): void => {
    observer?.disconnect();
    observer = undefined;
    clearTimeout(fallback);
    fallback = undefined;
  };

  const start = (): void => {
    stopWaiting();
    if (disposed) return;
    cancel = inBackground(warm);
  };

  const schedule = (): void => {
    if (disposed) return;
    if (!document.body || document.querySelector(LOADING_SELECTOR) === null) {
      start();
      return;
    }
    observer = new MutationObserver((): void => {
      if (document.querySelector(LOADING_SELECTOR) === null) start();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-slot", "data-loading", "data-history-state"],
    });
    fallback = setTimeout(start, LOADING_WAIT_FALLBACK_MS);
  };

  if (document.readyState === "complete") schedule();
  else window.addEventListener("load", schedule, { once: true });

  return () => {
    disposed = true;
    window.removeEventListener("load", schedule);
    stopWaiting();
    cancel();
  };
}

/** Runs `task` behind every task the user waits on and returns its cancel. */
export function inBackground(task: () => void): () => void {
  // Safari has neither scheduler nor requestIdleCallback.
  if (typeof scheduler !== "undefined") {
    const controller = new AbortController();
    void scheduler
      .postTask(task, { priority: "background", signal: controller.signal })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) throw error;
      });

    return () => controller.abort();
  }
  if (typeof requestIdleCallback !== "undefined") {
    const idleId = requestIdleCallback(task);

    return () => cancelIdleCallback(idleId);
  }
  const timer = setTimeout(task);

  return () => clearTimeout(timer);
}
