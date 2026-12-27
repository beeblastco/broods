"use client";

import { useNow } from "./useNow";

export const RUN_WINDOW_HOURS = 24;

const HOUR_MS = 60 * 60 * 1000;
const WINDOW_TICK_MS = 5 * 60 * 1000;

/** Start of the 24 hour-aligned buckets ending now: a stable query argument within the hour. */
export function useRunWindow(): number {
  const now = useNow(WINDOW_TICK_MS);

  return Math.floor(now / HOUR_MS) * HOUR_MS - (RUN_WINDOW_HOURS - 1) * HOUR_MS;
}
