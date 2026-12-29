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

const timezoneFormatters = new Map<string, Intl.DateTimeFormat>();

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

function cronDayName(dayOfWeek: string): string | undefined {
  const key = /^\d+$/.test(dayOfWeek)
    ? String(Number(dayOfWeek))
    : dayOfWeek.toUpperCase();

  return Object.hasOwn(DAY_NAMES, key) ? DAY_NAMES[key] : undefined;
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
  let timestamp = asUtc;
  if (timezone) {
    try {
      // Second pass reads the offset at the target instant, avoiding DST boundary drift.
      const adjusted = asUtc - timezoneOffsetMs(asUtc, timezone);
      timestamp = asUtc - timezoneOffsetMs(adjusted, timezone);
    } catch {
      return expression;
    }
  }
  const zone = timezone ?? "UTC";
  // Date and time are formatted apart: the joined form varies by ICU version.
  const at = new Date(timestamp);
  const datePart = at.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    timeZone: zone,
  });
  const clock = at.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: zone,
  });

  return `Once at ${datePart}, ${clock}`;
}

function describeCron(expression: string, fields: string): string {
  const parts = fields.split(/\s+/);
  if (parts.length !== 6) return expression;
  const [minute, hour, dayOfMonth, month, dayOfWeek, year] = parts;
  if (
    !minute ||
    !hour ||
    !dayOfMonth ||
    !month ||
    !dayOfWeek ||
    year !== "*" ||
    /[LW#]/i.test(fields)
  ) {
    return expression;
  }
  if (!/^\d+$/.test(minute) || !/^\d+$/.test(hour)) return expression;
  if ((dayOfMonth !== "*" && dayOfMonth !== "?") || month !== "*") {
    return expression;
  }
  const clock = `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
  if (dayOfWeek === "*" || dayOfWeek === "?") return `Every day ${clock}`;
  const day = cronDayName(dayOfWeek);

  return day ? `${day} ${clock}` : expression;
}

function describeRate(
  expression: string,
  count: number,
  unitName: string,
): string {
  if (!Object.hasOwn(RATE_MS_PER_UNIT, unitName) || count < 1) {
    return expression;
  }
  const ms = count * RATE_MS_PER_UNIT[unitName];
  const unit = UNIT_WORD.find(([size]) => ms % size === 0);
  if (!unit) return expression;
  const scaled = ms / unit[0];

  return scaled === 1 ? `Every ${unit[1]}` : `Every ${scaled} ${unit[1]}s`;
}

function timezoneFormatter(timezone: string): Intl.DateTimeFormat {
  let formatter = timezoneFormatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    timezoneFormatters.set(timezone, formatter);
  }

  return formatter;
}

function timezoneOffsetMs(timestamp: number, timezone: string): number {
  const formatter = timezoneFormatter(timezone);
  const parts: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
  for (const part of formatter.formatToParts(new Date(timestamp))) {
    parts[part.type] = part.value;
  }
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour === "24" ? "0" : parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );

  return asUtc - timestamp;
}
