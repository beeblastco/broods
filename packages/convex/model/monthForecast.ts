// No imports: the dashboard bundles this file.
const DAY_MS = 24 * 60 * 60 * 1000;

/** How far the current UTC month has run, for carrying a month-to-date amount to its end. */
export interface MonthPace {
  month: string;
  nowMs: number;
  startMs: number;
  endMs: number;
  days: number;
  /** At least one day, so a month's first hours do not multiply a few minutes by a month. */
  elapsedDays: number;
}

export function monthPace(nowMs: number): MonthPace {
  const now = new Date(nowMs);
  const startMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const days = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0),
  ).getUTCDate();

  return {
    month: now.toISOString().slice(0, 7),
    nowMs: nowMs,
    startMs: startMs,
    endMs: startMs + days * DAY_MS,
    days: days,
    elapsedDays: Math.max(1, (nowMs - startMs) / DAY_MS),
  };
}

export function forecastAmount(amount: number, pace: MonthPace): number {
  return (amount / pace.elapsedDays) * pace.days;
}

export interface LimitForecast {
  forecast: number | null;
  /** The UTC day the cap is reached at this pace, past when used up; null when it holds. */
  runsOut: string | null;
}

// Storage is a size, not a sum over the month: it has no pace to carry forward.
export function limitForecast(
  resource: string,
  used: number | null,
  cap: number | null,
  pace: MonthPace,
): LimitForecast {
  if (used === null || resource === "storageGb") {
    return { forecast: null, runsOut: null };
  }

  return {
    forecast: forecastAmount(used, pace),
    runsOut: cap === null ? null : runsOutDay(used, cap, pace),
  };
}

function runsOutDay(
  amount: number,
  cap: number,
  pace: MonthPace,
): string | null {
  if (amount <= 0) return null;
  const projected = pace.startMs + (cap / amount) * pace.elapsedDays * DAY_MS;
  const atMs = amount >= cap ? Math.min(projected, pace.nowMs) : projected;

  return atMs < pace.endMs ? new Date(atMs).toISOString().slice(0, 10) : null;
}
