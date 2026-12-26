import { describe, expect, test } from "bun:test";
import {
  formatAge,
  formatDate,
  formatDateTime,
  formatDateTimeMillis,
  formatDuration,
} from "../app/lib/formatTime";

const THIS_YEAR = new Date().getFullYear();

describe("dates", () => {
  test("show the year only when it is not this one", () => {
    for (const format of [formatDate, formatDateTime, millisWithYear]) {
      expect(format(new Date(THIS_YEAR, 5, 15).getTime())).not.toContain(
        String(THIS_YEAR),
      );
      expect(format(new Date(THIS_YEAR - 1, 5, 15).getTime())).toContain(
        String(THIS_YEAR - 1),
      );
    }
  });

  test("a log row, a card and a task row leave the year out", () => {
    const lastYear = new Date(THIS_YEAR - 1, 0, 2).getTime();
    const year = String(THIS_YEAR - 1);
    expect(formatDateTimeMillis(lastYear)).not.toContain(year);
    expect(formatAge(lastYear, Date.now())).not.toContain(year);
    expect(formatAge(lastYear, Date.now(), true)).toContain(year);
  });
});

describe("formatDuration", () => {
  test("picks the unit a span or run row reads best in", () => {
    expect(formatDuration(812)).toBe("812ms");
    expect(formatDuration(999.6)).toBe("1.0s");
    expect(formatDuration(4_100)).toBe("4.1s");
    expect(formatDuration(9_960)).toBe("10s");
    expect(formatDuration(27_150)).toBe("27s");
    expect(formatDuration(59_600)).toBe("1m 0s");
    expect(formatDuration(93_000)).toBe("1m 33s");
    expect(formatDuration(7_500_000)).toBe("2h 5m");
  });
});

function millisWithYear(ms: number): string {
  return formatDateTimeMillis(ms, true);
}
