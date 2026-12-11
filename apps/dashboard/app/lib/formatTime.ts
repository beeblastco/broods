const CLOCK: Intl.DateTimeFormatOptions = {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
};

// Built once: a streaming table formats every visible row on each render.
const DATE_TIME = new Intl.DateTimeFormat([], {
  month: "short",
  day: "numeric",
  ...CLOCK,
});

const DATE_TIME_MILLIS = new Intl.DateTimeFormat([], {
  month: "short",
  day: "numeric",
  ...CLOCK,
  fractionalSecondDigits: 3,
});

const TIME = new Intl.DateTimeFormat([], CLOCK);

const DATE = new Intl.DateTimeFormat([], { month: "short", day: "numeric" });

/** Time since `ms` in one short word ("7m", "3h", "2d"), and the date past a week. */
export function formatAge(ms: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - ms) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`;
  if (minutes < 7 * 24 * 60) return `${Math.floor(minutes / (24 * 60))}d`;

  return formatDate(ms);
}

export function formatDate(ms: number): string {
  return DATE.format(ms);
}

export function formatDateTime(ms: number): string {
  return DATE_TIME.format(ms);
}

export function formatDateTimeMillis(ms: number): string {
  return DATE_TIME_MILLIS.format(ms);
}

export function formatTime(ms: number): string {
  return TIME.format(ms);
}

export function formatDuration(ms: number): string {
  if (ms < 999.5) return `${Math.round(ms)}ms`;
  if (ms < 9950) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;

  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}
