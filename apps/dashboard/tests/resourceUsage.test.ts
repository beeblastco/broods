import { describe, expect, test } from "bun:test";
import type { BudgetUsage } from "../app/lib/allowance";
import {
  limitUse,
  monthDays,
  resourceInfo,
  type ResourceUsage,
  sourceRows,
  UNATTRIBUTED,
  usedIn,
} from "../app/lib/resourceUsage";

type Row = ResourceUsage["rows"][number];

const NOTHING = {
  sandboxHours: 0,
  hostedMcpHours: 0,
  hostedMcpRequests: 0,
  storageGb: null,
  egressGb: 0,
  ingressGb: 0,
};

const DAYS = monthDays("2026-12", Date.UTC(2026, 11, 10, 12));

function usage(rows: Row[]): ResourceUsage {
  return {
    project: "demo",
    from: "2026-12-01",
    to: "2026-12-31",
    trackedFrom: "2026-12-01",
    totals: NOTHING,
    rows: rows,
  };
}

function row(
  service: string | null,
  days: Array<Partial<typeof NOTHING> & { day: string }>,
): Row {
  return {
    agent: null,
    shared: false,
    service: service
      ? { kind: "workspace", id: service, name: service, deleted: false }
      : null,
    totals: NOTHING,
    days: days.map((day) => ({ ...NOTHING, ...day })),
  };
}

describe("sourceRows", () => {
  test("storage holds its last snapshot and drops to zero once a snapshot misses it", () => {
    const rows = sourceRows(
      usage([
        row("notes", [{ day: "2026-12-02", storageGb: 4 }]),
        row("mirror", [
          { day: "2026-12-02", storageGb: 1 },
          { day: "2026-12-05", storageGb: 2 },
        ]),
      ]),
      DAYS.dayCount,
    );
    const notes = rows.filter((item) => item.serviceKey === "notes");

    expect(usedIn(notes, "storage", { from: 0, to: 3 })).toBe(4);
    expect(usedIn(notes, "storage", { from: 0, to: 9 })).toBe(0);
    expect(usedIn(rows, "storage", { from: 0, to: 9 })).toBe(2);
  });

  test("a row splits per resource, and calls ride with hosted MCP time", () => {
    const rows = sourceRows(
      usage([
        row(null, [
          {
            day: "2026-12-03",
            hostedMcpHours: 1,
            hostedMcpRequests: 9,
            egressGb: 2,
          },
        ]),
      ]),
      DAYS.dayCount,
    );

    expect(rows.map((item) => [item.resource, item.serviceKey])).toEqual([
      ["mcp", UNATTRIBUTED],
      ["egress", UNATTRIBUTED],
    ]);
    expect(rows[0].calls[2]).toBe(9);
    expect(rows[1].calls).toEqual([]);
  });
});

describe("limitUse", () => {
  const budget = (perDay: number, counted?: number): BudgetUsage => {
    const totals = {
      sandboxHours: 0,
      hostedMcpHours: perDay * 10,
      storageGb: 30,
      egressGb: 0,
      ingressGb: 0,
    };
    const days = Array.from({ length: 10 }, (_, index) => ({
      day: `2026-12-${String(index + 1).padStart(2, "0")}`,
      sandboxHours: 0,
      hostedMcpHours: perDay,
      storageGb: 30,
      egressGb: 0,
      ingressGb: 0,
    }));
    const caps = {
      sandboxHours: 200,
      hostedMcpHours: 20,
      storageGb: 50,
      egressGb: 10,
    };

    return {
      enforced: true,
      plan: "pro",
      month: "2026-12",
      months: ["2026-12"],
      usedPercent: null,
      caps: caps,
      shares: { ...caps, hostedMcpHours: perDay * 50 },
      orgShares: caps,
      level: "ok",
      counted: { ...totals, hostedMcpHours: counted ?? totals.hostedMcpHours },
      totals: totals,
      days: days,
    };
  };

  test("shows what counts against the limit, not the month's whole use", () => {
    const use = limitUse(resourceInfo("mcp"), budget(3, 10), DAYS);

    expect(use).toMatchObject({ limit: 20, used: 10 });
    expect(use?.reachedOn).not.toBeNull();
  });

  test("names the day the limit is reached at the last week's rate", () => {
    const use = limitUse(resourceInfo("mcp"), budget(1), DAYS);

    expect(use?.used).toBe(10);
    expect(use?.reachedOn).toBe(
      new Date(Date.UTC(2026, 11, 20)).toLocaleDateString([], {
        month: "short",
        day: "numeric",
        timeZone: "UTC",
      }),
    );
  });

  test("says nothing when the month ends first, for a size, or for a free resource", () => {
    expect(
      limitUse(resourceInfo("mcp"), budget(0.1), DAYS)?.reachedOn,
    ).toBeNull();
    expect(
      limitUse(resourceInfo("storage"), budget(1), DAYS)?.reachedOn,
    ).toBeNull();
    expect(limitUse(resourceInfo("ingress"), budget(1), DAYS)).toBeNull();
  });
});
