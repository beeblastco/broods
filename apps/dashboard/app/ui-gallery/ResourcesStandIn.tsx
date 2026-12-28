"use client";

import { ResourceLedgerView } from "@/app/(main)/[projectId]/dashboard/components/ResourceLedger";
import { ResourcesView } from "@/app/(main)/[projectId]/dashboard/components/ResourcesPanel";
import type { BudgetUsage, UsageAmounts } from "@/app/lib/allowance";
import {
  monthDays,
  RESOURCE_VIEW,
  type ResourceUsage,
} from "@/app/lib/resourceUsage";
import { useQueryStates } from "nuqs";

const MONTH = "2026-12";
const DAYS_SO_FAR = 13;
const DAYS = monthDays(MONTH, Date.UTC(2026, 11, DAYS_SO_FAR, 12));
// The research agent starts a crawl on Dec 8: the browser server is the drain to find.
const SURGE_FROM = 7;
const CAPS = {
  sandboxHours: 200,
  hostedMcpHours: 20,
  storageGb: 50,
  egressGb: 10,
};
// What the organization's other projects use per day.
const ELSEWHERE: UsageAmounts = {
  sandboxHours: 0.8,
  hostedMcpHours: 0.21,
  storageGb: 1.6,
  egressGb: 0.05,
  ingressGb: 0,
};

type Row = ResourceUsage["rows"][number];
type Amount = Exclude<keyof Row["totals"], "hostedMcpRequests">;

interface Stream {
  agent: string | null;
  service: [NonNullable<Row["service"]>["kind"], string] | null;
  amount: Amount;
  base: number;
  shape: "steady" | "weekday" | "surge";
  /** Seconds per hosted MCP call, before and from the surge. */
  secondsPerCall?: [number, number];
}

const STREAMS: Stream[] = [
  stream("research", ["sandbox", "research-box"], "sandboxHours", 2.1, "surge"),
  stream("support-bot", ["sandbox", "support-box"], "sandboxHours", 0.9),
  stream("coder", ["sandbox", "coder-box"], "sandboxHours", 1.2, "weekday"),
  stream("coder", ["sandbox", "build-box"], "sandboxHours", 0.5, "weekday"),
  stream("triage", ["sandbox", "build-box"], "sandboxHours", 0.18),
  stream(null, null, "sandboxHours", 0.06),
  stream(
    "research",
    ["mcp", "browser"],
    "hostedMcpHours",
    0.26,
    "surge",
    [6, 14],
  ),
  stream(
    "support-bot",
    ["mcp", "postgres-query"],
    "hostedMcpHours",
    0.12,
    "steady",
    [1.1, 1.1],
  ),
  stream(
    "support-bot",
    ["mcp", "pdf-render"],
    "hostedMcpHours",
    0.06,
    "weekday",
    [7, 7],
  ),
  stream(
    "coder",
    ["mcp", "github-tools"],
    "hostedMcpHours",
    0.07,
    "weekday",
    [3.2, 3.2],
  ),
  stream(
    "triage",
    ["mcp", "github-tools"],
    "hostedMcpHours",
    0.05,
    "steady",
    [1.4, 1.4],
  ),
  stream(null, ["workspace", "research-notes"], "storageGb", 6.5),
  stream(null, ["workspace", "repo-mirror"], "storageGb", 2.4),
  stream(null, ["workspace", "kb-files"], "storageGb", 1.8),
  stream(null, ["workspace", "kb-files"], "egressGb", 0.07),
  stream("support-bot", null, "egressGb", 0.02),
  stream(null, null, "egressGb", 0.02),
  stream("support-bot", ["workspace", "kb-files"], "ingressGb", 0.12),
  stream("research", ["workspace", "research-notes"], "ingressGb", 0.03),
];

const USAGE = fixtureUsage();
const BUDGET = fixtureBudget(USAGE);

/** `/ui-gallery?tab=resources`: the Resources tab on a fixed month, pinned by its link. */
export function ResourcesStandIn(): React.JSX.Element {
  const [pins, setPins] = useQueryStates(RESOURCE_VIEW);

  return (
    <div className="h-screen">
      <ResourcesView
        usage={USAGE}
        budget={BUDGET}
        days={DAYS}
        pins={pins}
        onPins={(next) => void setPins(next)}
      />
    </div>
  );
}

/** `/ui-gallery?tab=resource-ledger`: the breakdown under the Usage tab's Limits table. */
export function ResourceLedgerStandIn(): React.JSX.Element {
  return (
    <div className="mx-auto w-full max-w-6xl px-6 pt-6 pb-12">
      <ResourceLedgerView
        usage={USAGE}
        days={DAYS}
        hrefFor={(resource) =>
          `/ui-gallery?tab=resources${resource ? `&resource=${resource}` : ""}`
        }
      />
    </div>
  );
}

function dayOf(index: number): string {
  return `${MONTH}-${String(index + 1).padStart(2, "0")}`;
}

function factor(shape: Stream["shape"], day: number, seed: number): number {
  const noise = 1 + 0.16 * Math.sin(day * 1.7 + seed * 2.3);
  // Dec 1, 2026 is a Tuesday.
  const weekday = (day + 2) % 7;
  if (shape === "weekday") {
    return weekday === 0 || weekday === 6 ? 0.1 * noise : 1.3 * noise;
  }

  return shape === "surge" && day >= SURGE_FROM ? 2.6 * noise : noise;
}

function fixtureBudget(usage: ResourceUsage): BudgetUsage {
  const days = Array.from({ length: DAYS_SO_FAR }, (_, index) => {
    const own = usage.rows.flatMap((row) =>
      row.days.filter((day) => day.day === dayOf(index)),
    );
    const sum = (key: keyof UsageAmounts): number =>
      own.reduce((total, day) => total + (day[key] ?? 0), ELSEWHERE[key] ?? 0);

    return {
      day: dayOf(index),
      sandboxHours: sum("sandboxHours"),
      hostedMcpHours: sum("hostedMcpHours"),
      storageGb: sum("storageGb"),
      egressGb: sum("egressGb"),
      ingressGb: sum("ingressGb"),
    };
  });
  const total = (key: Exclude<keyof UsageAmounts, "storageGb">): number =>
    days.reduce((sum, day) => sum + day[key], 0);
  const totals: UsageAmounts = {
    sandboxHours: total("sandboxHours"),
    hostedMcpHours: total("hostedMcpHours"),
    storageGb: days.at(-1)?.storageGb ?? null,
    egressGb: total("egressGb"),
    ingressGb: total("ingressGb"),
  };
  const shares = {
    sandboxHours: (totals.sandboxHours / CAPS.sandboxHours) * 100,
    hostedMcpHours: (totals.hostedMcpHours / CAPS.hostedMcpHours) * 100,
    storageGb: ((totals.storageGb ?? 0) / CAPS.storageGb) * 100,
    egressGb: (totals.egressGb / CAPS.egressGb) * 100,
  };

  return {
    enforced: true,
    plan: "pro",
    month: MONTH,
    months: [MONTH],
    usedPercent: Math.max(...Object.values(shares)),
    caps: CAPS,
    shares: shares,
    orgShares: shares,
    level: "ok",
    counted: totals,
    totals: totals,
    days: days,
  };
}

function fixtureUsage(): ResourceUsage {
  const empty: Row["totals"] = {
    sandboxHours: 0,
    hostedMcpHours: 0,
    hostedMcpRequests: 0,
    storageGb: 0,
    egressGb: 0,
    ingressGb: 0,
  };
  const rows = new Map<string, Row>();
  STREAMS.forEach((item, seed) => {
    const key = `${item.agent}\n${item.service?.[1]}`;
    const row = rows.get(key) ?? {
      agent: item.agent
        ? { id: item.agent, name: item.agent, deleted: false }
        : null,
      shared: false,
      service: item.service
        ? {
            kind: item.service[0],
            id: item.service[1],
            name: item.service[1],
            deleted: false,
          }
        : null,
      totals: { ...empty },
      days: Array.from({ length: DAYS_SO_FAR }, (_, index) => ({
        ...empty,
        day: dayOf(index),
      })),
    };
    rows.set(key, row);
    row.days.forEach((day, index) => {
      const amount = item.base * factor(item.shape, index, seed);
      day[item.amount] = amount;
      if (item.amount === "storageGb") row.totals.storageGb = amount;
      else row.totals[item.amount] += amount;
      if (item.secondsPerCall) {
        const calls = Math.round(
          (amount * 3600) / item.secondsPerCall[index >= SURGE_FROM ? 1 : 0],
        );
        day.hostedMcpRequests = calls;
        row.totals.hostedMcpRequests += calls;
      }
    });
  });

  return {
    project: "support-platform",
    from: dayOf(0),
    to: dayOf(30),
    trackedFrom: dayOf(0),
    totals: empty,
    rows: [...rows.values()],
  };
}

function stream(
  agent: Stream["agent"],
  service: Stream["service"],
  amount: Amount,
  base: number,
  shape: Stream["shape"] = "steady",
  secondsPerCall?: [number, number],
): Stream {
  return {
    agent: agent,
    service: service,
    amount: amount,
    base: base,
    shape: shape,
    ...(secondsPerCall ? { secondsPerCall: secondsPerCall } : {}),
  };
}
