import type { api } from "@broods/convex/_generated/api";
import type { FunctionReturnType } from "convex/server";

const NIGHTS = 14;

export type Dream = FunctionReturnType<typeof api.agent.dreams.recent>[number];

export interface DreamNight {
  /** The start of the day, local time. */
  day: number;
  dream?: Dream;
}

/** The last two weeks, oldest first; a day shows its running dream, else its last with changes. */
export function dreamNights(
  dreams: readonly Dream[],
  now: number,
): DreamNight[] {
  const byDay = Map.groupBy(dreams, ({ startedAt }) =>
    new Date(startedAt).setHours(0, 0, 0, 0),
  );

  return Array.from({ length: NIGHTS }, (_, index): DreamNight => {
    const date = new Date(now);
    const day = new Date(
      date.getFullYear(),
      date.getMonth(),
      date.getDate() - (NIGHTS - 1 - index),
    ).getTime();
    const ofDay = byDay.get(day) ?? [];
    const dream =
      ofDay.find(({ status }) => status === "running") ??
      ofDay.find(({ changes }) => changes.length > 0) ??
      ofDay[0];

    return { day: day, ...(dream ? { dream: dream } : {}) };
  });
}
