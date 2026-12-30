import { expect, spyOn, test } from "bun:test";
import { type BudgetUsage, formatPercent } from "../app/lib/allowance";
import {
  type ExtraUsage,
  extraCost,
  extraPercent,
  extraPrice,
  extraUsageNotice,
  extraUsageRows,
} from "../app/lib/extraUsage";

const NONE = { sandboxHours: 0, hostedMcpHours: 0, storageGb: 0, egressGb: 0 };

const OWNER = { isOwner: true, ownerName: "Ada" };
const MEMBER = { isOwner: false, ownerName: "Ada" };

const ON: ExtraUsage = {
  state: "on",
  firstMonth: "2027-01",
  charged: true,
  quantities: NONE,
  cents: NONE,
  ratesEur: {
    sandboxHours: 0.2,
    hostedMcpHours: 0.1,
    storageGb: 0.05,
    egressGb: 0.1,
  },
  earlyChargeCents: 5_000,
  charges: [],
  closesOn: "2027-02-02",
  unpaid: [],
};

function over(
  shares: Partial<BudgetUsage["shares"]>,
): Pick<BudgetUsage, "level" | "usedPercent" | "shares" | "month"> {
  return {
    level: "exhausted",
    usedPercent: 130,
    shares: { ...NONE, ...shares },
    month: "2027-01",
  };
}

test("extra usage that is off leaves the page as it is today", () => {
  const off: ExtraUsage = { ...ON, state: "off", firstMonth: null };

  expect(extraUsageNotice(off, over({ egressGb: 130 }), OWNER)).toBeNull();
  expect(extraUsageRows(off, "2027-01")).toEqual([]);
});

test("at the warning level the notice says what happens past 100%", () => {
  const warning = { ...over({}), level: "warning" as const, usedPercent: 84 };

  expect(extraUsageNotice(ON, warning, MEMBER)).toEqual({
    tone: "warning",
    text: "84% of included usage used.",
    detail: "Past 100%, extra usage is charged",
  });
  expect(
    extraUsageNotice(
      { ...ON, charged: false, firstMonth: "2027-02" },
      warning,
      OWNER,
    )?.detail,
  ).toBe("Past 100%, extra usage is free until Feb 1");
});

test("past 100% the notice names what is over and the owner sees the amount and its day", () => {
  const extra: ExtraUsage = { ...ON, cents: { ...NONE, sandboxHours: 64 } };

  expect(extraUsageNotice(extra, over({ sandboxHours: 118 }), OWNER)).toEqual({
    tone: "info",
    text: "Over the included sandbox time. Agents keep running.",
    detail: "€0.64 extra · charged Feb 2",
  });
  expect(
    extraUsageNotice(extra, over({ sandboxHours: 118, egressGb: 100 }), MEMBER),
  ).toEqual({
    tone: "info",
    text: "Over the included usage. Agents keep running.",
  });
});

test("an amount at the early charge level is said to be charged within the hour, not at the month's close", () => {
  const extra: ExtraUsage = { ...ON, cents: { ...NONE, egressGb: 6_000 } };

  expect(extraUsageNotice(extra, over({ egressGb: 900 }), OWNER)?.detail).toBe(
    "€60.00 extra · charged within the hour",
  );
  expect(extraUsageRows(extra, "2027-01")).toEqual([
    {
      label: "Extra usage so far in January",
      note: "charged within the hour",
      amount: "€60.00",
    },
  ]);
});

test("a rest under the smallest charge is said to be not charged", () => {
  const extra: ExtraUsage = { ...ON, cents: { ...NONE, storageGb: 30 } };

  expect(extraUsageNotice(extra, over({ storageGb: 112 }), OWNER)).toEqual({
    tone: "info",
    text: "Over the included storage. Agents keep running.",
    detail: "€0.30 extra · under €0.50 is not charged",
  });
  expect(extraUsageRows(extra, "2027-01")).toEqual([
    {
      label: "Extra usage so far in January",
      note: "under €0.50 is not charged",
      amount: "€0.30",
    },
  ]);
});

test("in a free month before the first charged one, the notice and the row say until when", () => {
  const free: ExtraUsage = {
    ...ON,
    charged: false,
    firstMonth: "2027-02",
    quantities: { ...NONE, egressGb: 12 },
  };

  expect(extraUsageNotice(free, over({ egressGb: 140 }), OWNER)?.detail).toBe(
    "Free until Feb 1",
  );
  expect(extraUsageRows(free, "2027-01")).toEqual([
    {
      label: "Extra usage so far in January",
      note: "free until Feb 1",
      amount: "€0.00",
    },
  ]);
});

test("early charges are named with their own amount and day", () => {
  const one: ExtraUsage = {
    ...ON,
    cents: { ...NONE, egressGb: 5_357 },
    charges: [{ cents: 5_037, day: "2027-01-19", status: "paid" }],
  };
  const two: ExtraUsage = {
    ...one,
    cents: { ...NONE, egressGb: 11_000 },
    charges: [
      { cents: 5_037, day: "2027-01-19", status: "paid" },
      { cents: 5_100, day: "2027-01-25", status: "invoiced" },
    ],
  };

  expect(extraUsageNotice(one, over({ egressGb: 900 }), OWNER)?.detail).toBe(
    "€3.20 extra · €50.37 charged Jan 19",
  );
  expect(extraUsageRows(one, "2027-01")).toEqual([
    {
      label: "Extra usage so far in January",
      note: "€50.37 charged Jan 19, the rest on Feb 2",
      amount: "€53.57",
    },
  ]);
  expect(extraUsageNotice(two, over({ egressGb: 900 }), OWNER)?.detail).toBe(
    "€8.63 extra · €101.37 charged so far",
  );
  expect(extraUsageRows(two, "2027-01")[0]?.note).toBe(
    "€101.37 charged, the rest on Feb 2",
  );
});

test("after an early charge the row promises another charge only when one will come", () => {
  const charged: ExtraUsage = {
    ...ON,
    cents: { ...NONE, egressGb: 5_030 },
    charges: [{ cents: 5_000, day: "2027-01-19", status: "paid" }],
  };

  expect(extraUsageRows(charged, "2027-01")).toEqual([
    {
      label: "Extra usage so far in January",
      note: "€50.00 charged Jan 19, the rest under €0.50 is not charged",
      amount: "€50.30",
    },
  ]);
  expect(
    extraUsageRows(
      { ...charged, cents: { ...NONE, egressGb: 5_000 } },
      "2027-01",
    ),
  ).toEqual([
    {
      label: "Extra usage so far in January",
      note: "€50.00 charged Jan 19",
      amount: "€50.00",
    },
  ]);
});

test("a failed payment names the oldest unpaid month, and only the owner can pay", () => {
  const paused: ExtraUsage = {
    ...ON,
    state: "paused",
    cents: { ...NONE, egressGb: 700 },
    charges: [{ cents: 600, day: "2027-02-10", status: "failed" }],
    closesOn: "2027-03-02",
    unpaid: [
      { month: "2027-01", cents: 6_164 },
      { month: "2027-02", cents: 600 },
    ],
  };
  const inside = { ...over({}), level: "ok" as const, month: "2027-02" };

  expect(extraUsageNotice(paused, inside, OWNER)).toEqual({
    tone: "destructive",
    text: "Extra usage payment for January failed. Runs past the included amounts are stopped until the open invoice is paid.",
    payInvoice: true,
  });
  expect(extraUsageNotice(paused, inside, MEMBER)).toEqual({
    tone: "destructive",
    text: "Extra usage payment failed. Runs past the included amounts are stopped until Ada pays the open invoice.",
  });
  // February's failed charge was 6.00 of the 7.00 so far: the rest is a row of its own.
  expect(extraUsageRows(paused, "2027-02")).toEqual([
    {
      label: "Extra usage in January",
      note: "payment failed",
      amount: "€61.64",
    },
    {
      label: "Extra usage in February",
      note: "payment failed",
      amount: "€6.00",
    },
    {
      label: "Extra usage so far in February",
      note: "charged Mar 2",
      amount: "€1.00",
    },
  ]);
  expect(
    extraUsageRows(
      { ...paused, cents: { ...NONE, egressGb: 600 } },
      "2027-02",
    ).map((row) => row.amount),
  ).toEqual(["€61.64", "€6.00"]);
});

// A Dutch or German browser would print "2.207%", which reads like two percent.
test("a percent far past 100 has a comma as its thousands separator in every browser language", () => {
  const format = spyOn(Number.prototype, "toLocaleString");

  expect(extraPercent(2207)).toBe("2,207%");
  expect(format).toHaveBeenCalledWith("en-US");
  format.mockRestore();
});

test("with extra usage off the percent is written exactly as before", () => {
  expect(formatPercent(2207)).toBe("2207%");
});

test("a resource with no extra cost shows a dash, not zero euros", () => {
  const extra: ExtraUsage = { ...ON, cents: { ...NONE, egressGb: 48 } };

  expect(extraCost("egressGb", extra)).toBe("€0.48");
  expect(extraCost("sandboxHours", extra)).toBe("–");
});

test("the plan table's extra prices are short enough for their column", () => {
  expect(
    (["sandboxHours", "hostedMcpHours", "storageGb", "egressGb"] as const).map(
      (key) => extraPrice(key, ON.ratesEur),
    ),
  ).toEqual(["€0.20/h", "€0.10/h", "€0.05/GB/mo", "€0.10/GB"]);
});
