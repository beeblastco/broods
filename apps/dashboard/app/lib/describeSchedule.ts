const RATE_MS_PER_UNIT: Record<string, number> = {
  minute: 60_000,
  minutes: 60_000,
  hour: 3_600_000,
  hours: 3_600_000,
  day: 86_400_000,
  days: 86_400_000,
};

const UNIT_WORD: ReadonlyArray<readonly [number, string]> = [
  [86_400_000, "day"],
  [3_600_000, "hour"],
  [60_000, "minute"],
];

// AWS EventBridge cron day-of-week is 1-7 (1 = Sunday) or SUN-SAT.
const DAY_NAMES: Record<string, string> = {
  SUN: "Sundays",
  MON: "Mondays",
  TUE: "Tuesdays",
  WED: "Wednesdays",
  THU: "Thursdays",
  FRI: "Fridays",
  SAT: "Saturdays",
  "1": "Sundays",
  "2": "Mondays",
  "3": "Tuesdays",
  "4": "Wednesdays",
  "5": "Thursdays",
  "6": "Fridays",
  "7": "Saturdays",
};

export function describeSchedule(
  expression: string,
  timezone: string | undefined,
): string {
  const rate = /^rate\((\d+)\s+([a-z]+)\)$/.exec(expression);
  if (rate) return describeRate(expression, Number(rate[1]), rate[2] ?? "");
  if (expression.startsWith("at(")) return describeAt(expression, timezone);
  const cron = /^cron\((.+)\)$/.exec(expression);
  if (cron) return describeCron(expression, (cron[1] ?? "").trim());

  return expression;
}

function describeAt(expression: string, timezone: string | undefined): string {
  const match = /^at\((\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\)$/.exec(
    expression,
  );
  if (!match) return expression;
  const [
    ,
    year = "",
    month = "",
    day = "",
    hour = "",
    minute = "",
    second = "",
  ] = match;
  const asUtc = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  );
  if (Number.isNaN(asUtc)) return expression;
  if (timezone !== undefined) {
    try {
      Intl.DateTimeFormat("en-US", { timeZone: timezone }).resolvedOptions();
    } catch {
      return expression;
    }
  }
  // Date and time are formatted apart: the joined form varies by ICU version.
  const at = new Date(asUtc);
  const datePart = at.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
  const clock = at.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "UTC",
  });

  return `Once at ${datePart}, ${clock}`;
}

function describeCron(expression: string, fields: string): string {
  const parts = fields.split(/\s+/);
  if (parts.length !== 6) return expression;
  const [
    minute = "",
    hour = "",
    dayOfMonth = "",
    month = "",
    dayOfWeek = "",
    year = "",
  ] = parts;
  if (year !== "*") return expression;
  for (const field of [minute, hour, dayOfMonth, month, dayOfWeek]) {
    if (/[LW#]/i.test(field)) return expression;
  }
  if (!/^\d+$/.test(minute) || !/^\d+$/.test(hour)) return expression;
  if ((dayOfMonth !== "*" && dayOfMonth !== "?") || month !== "*") {
    return expression;
  }
  const clock = `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
  if (dayOfWeek === "*" || dayOfWeek === "?") return `Every day ${clock}`;
  const day = DAY_NAMES[dayOfWeek.toUpperCase()];

  return day ? `${day} ${clock}` : expression;
}

function describeRate(
  expression: string,
  count: number,
  unitName: string,
): string {
  const unitMs = RATE_MS_PER_UNIT[unitName];
  if (!unitMs || count < 1) return expression;
  const ms = count * unitMs;
  const unit = UNIT_WORD.find(([size]) => ms % size === 0);
  if (!unit) return expression;
  const scaled = ms / unit[0];

  return scaled === 1 ? `Every ${unit[1]}` : `Every ${scaled} ${unit[1]}s`;
}
