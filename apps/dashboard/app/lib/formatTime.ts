const CLOCK: Intl.DateTimeFormatOptions = {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
};

// Built once: a streaming table formats every visible row on each render.
const DATE_TIME = datePair(CLOCK);
const DATE_TIME_MILLIS = datePair({ ...CLOCK, fractionalSecondDigits: 3 });
const TIME = new Intl.DateTimeFormat([], CLOCK);
const DATE = datePair({});

interface DatePair {
  otherYear: Intl.DateTimeFormat;
  thisYear: Intl.DateTimeFormat;
}

/**
 * Time since `ms` in one short word ("7m", "3h", "2d"), and the date past a week.
 * `withYear` is for places with room for it: a card or a task row has none.
 */
export function formatAge(ms: number, now: number, withYear = false): string {
  const minutes = Math.floor(Math.max(0, now - ms) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`;
  if (minutes < 7 * 24 * 60) return `${Math.floor(minutes / (24 * 60))}d`;

  return withYear ? formatDate(ms) : DATE.thisYear.format(ms);
}

export function formatDate(ms: number): string {
  return formatDay(DATE, ms);
}

export function formatDateTime(ms: number): string {
  return formatDay(DATE_TIME, ms);
}

/** `withYear` is for places with room for it: a log row's time column has none. */
export function formatDateTimeMillis(ms: number, withYear = false): string {
  return withYear
    ? formatDay(DATE_TIME_MILLIS, ms)
    : DATE_TIME_MILLIS.thisYear.format(ms);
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

function datePair(time: Intl.DateTimeFormatOptions): DatePair {
  const day: Intl.DateTimeFormatOptions = {
    month: "short",
    day: "numeric",
    ...time,
  };

  return {
    otherYear: new Intl.DateTimeFormat([], { year: "numeric", ...day }),
    thisYear: new Intl.DateTimeFormat([], day),
  };
}

function formatDay({ otherYear, thisYear }: DatePair, ms: number): string {
  const sameYear = new Date(ms).getFullYear() === new Date().getFullYear();

  return (sameYear ? thisYear : otherYear).format(ms);
}
