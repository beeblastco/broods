import { afterEach, expect, test, vi } from "vitest";
import {
  chargesExtraUsage,
  EXTRA_USAGE_EARLY_CHARGE_CENTS,
  extraCents,
  extraQuantities,
  sumCents,
  unbilledCents,
} from "../model/extraUsage";
import { PLAN_LIMITS } from "../model/planLimits";
import { DAYS_PER_MONTH } from "../model/pricing";

// Test prices, so a price change edits one table and the one test that pins it.
vi.mock("../model/extraUsageRates", () => ({
  EXTRA_USAGE_RATES_EUR: {
    sandboxHours: 0.2,
    hostedMcpHours: 0.1,
    storageGb: 0.05,
    egressGb: 0.1,
  },
}));

const PRO = PLAN_LIMITS.pro.caps;
const NOTHING = {
  sandboxHours: 0,
  hostedMcpHours: 0,
  storageGb: 0,
  egressGb: 0,
};
// One day's snapshot of a constant size, as the storage meter writes it.
const dailyGbMonths = (gb: number, days: number): number =>
  (gb / DAYS_PER_MONTH) * days;

afterEach(() => {
  vi.unstubAllEnvs();
});

test("the included amounts and the prices past them are the ones the owner set", async () => {
  const { EXTRA_USAGE_RATES_EUR } = await vi.importActual<
    typeof import("../model/extraUsageRates")
  >("../model/extraUsageRates");

  expect(PLAN_LIMITS.free.caps).toEqual({
    sandboxHours: 9,
    hostedMcpHours: 16,
    storageGb: 10,
    egressGb: 15,
  });
  expect(PRO).toEqual({
    sandboxHours: 50,
    hostedMcpHours: 40,
    storageGb: 250,
    egressGb: 40,
  });
  expect(EXTRA_USAGE_RATES_EUR).toEqual({
    sandboxHours: 0.1,
    hostedMcpHours: 0.05,
    storageGb: 0.05,
    egressGb: 0.06,
  });
  expect(EXTRA_USAGE_EARLY_CHARGE_CENTS).toBe(2_500);
});

test("usage inside the included amounts is never extra", () => {
  const extra = extraQuantities(
    {
      sandboxHours: PRO.sandboxHours,
      hostedMcpHours: PRO.hostedMcpHours,
      egressGb: PRO.egressGb,
      storageGbMonths: dailyGbMonths(PRO.storageGb, 28),
    },
    PRO,
    "2027-02",
  );

  for (const amount of Object.values(extra)) expect(amount).toBeCloseTo(0);
  expect(extraCents(extra)).toEqual(NOTHING);
  expect(sumCents(extraCents(extra))).toBe(0);
});

test("only the part above each included amount is charged, at its own price", () => {
  const extra = extraQuantities(
    {
      sandboxHours: PRO.sandboxHours + 3.2,
      hostedMcpHours: PRO.hostedMcpHours + 10,
      egressGb: PRO.egressGb + 4.5,
      storageGbMonths: dailyGbMonths(PRO.storageGb + 20, 28),
    },
    PRO,
    "2027-02",
  );

  expect(extra.sandboxHours).toBeCloseTo(3.2);
  expect(extra.hostedMcpHours).toBeCloseTo(10);
  expect(extra.egressGb).toBeCloseTo(4.5);
  expect(extra.storageGb).toBeCloseTo(20);
  expect(extraCents(extra)).toEqual({
    sandboxHours: 64,
    hostedMcpHours: 100,
    storageGb: 100,
    egressGb: 45,
  });
});

test("a full month at exactly the included storage is free in a 31-day month too", () => {
  const extra = extraQuantities(
    {
      sandboxHours: 0,
      hostedMcpHours: 0,
      egressGb: 0,
      storageGbMonths: dailyGbMonths(PRO.storageGb, 31),
    },
    PRO,
    "2027-03",
  );

  expect(extra.storageGb).toBeCloseTo(0);
});

test("storage is the month's average size: half a month at double the size is not extra", () => {
  const extra = extraQuantities(
    {
      sandboxHours: 0,
      hostedMcpHours: 0,
      egressGb: 0,
      storageGbMonths: dailyGbMonths(PRO.storageGb * 2, 14),
    },
    PRO,
    "2027-02",
  );

  expect(extra.storageGb).toBeCloseTo(0);
});

test("a later charge bills the running total less what was billed, never less than nothing", () => {
  const first = extraCents({ ...NOTHING, sandboxHours: 250.03 });
  const later = extraCents({ ...NOTHING, sandboxHours: 300.06, egressGb: 1 });

  expect(first.sandboxHours).toBe(5001);
  expect(unbilledCents(later, first)).toEqual({
    ...NOTHING,
    sandboxHours: 1000,
    egressGb: 10,
  });
  expect(unbilledCents(first, later)).toEqual(NOTHING);
});

test("no month before the first charged month is ever charged", () => {
  vi.stubEnv("BROODS_EXTRA_USAGE_FIRST_MONTH", "2027-02");

  expect(chargesExtraUsage("2027-02")).toBe(true);
  expect(chargesExtraUsage("2027-01")).toBe(false);
  expect(chargesExtraUsage("2026-12")).toBe(false);
  expect(chargesExtraUsage("2028-01")).toBe(true);
});

test("no month is charged until the first charged month is set, and set as a month", () => {
  expect(chargesExtraUsage("2027-02")).toBe(false);

  for (const unset of ["", "true", "2027", "2027-2", "02-2027"]) {
    vi.stubEnv("BROODS_EXTRA_USAGE_FIRST_MONTH", unset);
    expect(chargesExtraUsage("2099-12")).toBe(false);
  }
});
