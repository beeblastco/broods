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

const settledListeners = new Set<() => void>();
let loadingObserver: MutationObserver | undefined;
let loadingFallback: ReturnType<typeof setTimeout> | undefined;
let loadingFrame: number | undefined;

/** Runs `warm` once the load event and the open page's initial loading have passed. */
export function afterLoad(warm: () => void): () => void {
  let cancel = (): void => {};
  let cancelSettled = (): void => {};
  let disposed = false;

  const schedule = (): void => {
    if (disposed) return;
    cancelSettled = onSettled((): void => {
      if (disposed) return;
      cancel = inBackground(warm);
    });
  };

  if (document.readyState === "complete") schedule();
  else window.addEventListener("load", schedule, { once: true });

  return () => {
    disposed = true;
    window.removeEventListener("load", schedule);
    cancelSettled();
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

function checkSettled(): void {
  loadingFrame = undefined;
  if (!isPageLoading()) flushSettled();
}

function flushSettled(): void {
  stopLoadingWait();
  const pending = [...settledListeners];
  settledListeners.clear();
  for (const listener of pending) listener();
}

function isPageLoading(): boolean {
  return (
    Boolean(document.body) && document.querySelector(LOADING_SELECTOR) !== null
  );
}

function onSettled(listener: () => void): () => void {
  if (!isPageLoading()) {
    listener();
    return (): void => {};
  }
  settledListeners.add(listener);
  if (!loadingObserver && document.body) {
    loadingObserver = new MutationObserver(scheduleCheck);
    loadingObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-slot", "data-loading", "data-history-state"],
    });
    loadingFallback = setTimeout(flushSettled, LOADING_WAIT_FALLBACK_MS);
  }

  return (): void => {
    settledListeners.delete(listener);
    if (settledListeners.size === 0) stopLoadingWait();
  };
}

function scheduleCheck(): void {
  if (typeof requestAnimationFrame === "undefined") {
    checkSettled();
    return;
  }
  if (loadingFrame === undefined) {
    loadingFrame = requestAnimationFrame(checkSettled);
  }
}

function stopLoadingWait(): void {
  loadingObserver?.disconnect();
  loadingObserver = undefined;
  clearTimeout(loadingFallback);
  loadingFallback = undefined;
  if (
    loadingFrame !== undefined &&
    typeof cancelAnimationFrame !== "undefined"
  ) {
    cancelAnimationFrame(loadingFrame);
  }
  loadingFrame = undefined;
}
