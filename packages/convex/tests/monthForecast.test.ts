import { expect, test } from "vitest";
import {
  forecastAmount,
  limitForecast,
  monthPace,
} from "../model/monthForecast";

test("a month-to-date amount carries to the month's end at its daily pace", () => {
  const pace = monthPace(Date.UTC(2026, 11, 13));

  expect(pace).toMatchObject({ month: "2026-12", days: 31, elapsedDays: 12 });
  expect(forecastAmount(6, pace)).toBe(15.5);
});

test("a cap runs out on the day the pace reaches it, or reached it, and not past the month", () => {
  const pace = monthPace(Date.UTC(2026, 11, 13));

  const runsOut = (used: number, cap: number | null): string | null =>
    limitForecast("sandboxHours", used, cap, pace).runsOut;

  expect(runsOut(6, 9)).toBe("2026-12-19");
  expect(runsOut(6, 100)).toBeNull();
  expect(runsOut(9, 9)).toBe("2026-12-13");
  expect(runsOut(12, 9)).toBe("2026-12-10");
  expect(runsOut(0, 9)).toBeNull();
  expect(runsOut(6, null)).toBeNull();
  expect(limitForecast("storageGb", 6, 9, pace)).toEqual({
    forecast: null,
    runsOut: null,
  });
});

test("the first hours of a month count as one day", () => {
  const pace = monthPace(Date.UTC(2026, 11, 1, 2));

  expect(pace.elapsedDays).toBe(1);
  expect(limitForecast("sandboxHours", 9, 9, pace).runsOut).toBe("2026-12-01");
});
