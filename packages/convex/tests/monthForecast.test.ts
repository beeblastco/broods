import { expect, test } from "vitest";
import { forecastAmount, monthPace, runsOutDay } from "../model/monthForecast";

test("a month-to-date amount carries to the month's end at its daily pace", () => {
  const pace = monthPace(Date.UTC(2026, 11, 13));

  expect(pace).toMatchObject({ month: "2026-12", days: 31, elapsedDays: 12 });
  expect(forecastAmount(6, pace)).toBe(15.5);
});

test("a cap runs out on the day the pace reaches it, and not past the month", () => {
  const pace = monthPace(Date.UTC(2026, 11, 13));

  expect(runsOutDay(6, 9, pace)).toBe("2026-12-19");
  expect(runsOutDay(6, 100, pace)).toBeNull();
  expect(runsOutDay(9, 9, pace)).toBeNull();
  expect(runsOutDay(0, 9, pace)).toBeNull();
});

test("the first hours of a month count as one day", () => {
  expect(monthPace(Date.UTC(2026, 11, 1, 2)).elapsedDays).toBe(1);
});
