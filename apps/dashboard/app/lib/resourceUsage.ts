// The Resources tab's numbers: a project's month by agent and service, laid out per resource.
import type { api } from "@broods/convex/_generated/api";
import type { Resource } from "@broods/convex/model/resourceUsage";
import type { FunctionReturnType } from "convex/server";
import { createParser, parseAsStringLiteral } from "nuqs";
import {
  ALLOWANCE_ROWS,
  type AllowanceRow,
  type BudgetUsage,
  formatDay,
} from "./allowance";
import { parseAsName } from "./urlState";

const RESOURCE_IDS: readonly Resource[] = [
  "sandbox",
  "mcp",
  "storage",
  "egress",
  "ingress",
];
const DAY_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
const RATE_DAYS = 7;

const AGENT_TONES: AgentTone[] = [
  {
    tone: "bg-usage-model-1",
    fill: "bg-usage-model-1/25",
    fillLit: "bg-usage-model-1/50",
  },
  {
    tone: "bg-usage-model-2",
    fill: "bg-usage-model-2/25",
    fillLit: "bg-usage-model-2/50",
  },
  {
    tone: "bg-usage-model-3",
    fill: "bg-usage-model-3/25",
    fillLit: "bg-usage-model-3/50",
  },
  {
    tone: "bg-usage-model-4",
    fill: "bg-usage-model-4/25",
    fillLit: "bg-usage-model-4/50",
  },
  {
    tone: "bg-usage-model-5",
    fill: "bg-usage-model-5/25",
    fillLit: "bg-usage-model-5/50",
  },
  {
    tone: "bg-usage-model-6",
    fill: "bg-usage-model-6/25",
    fillLit: "bg-usage-model-6/50",
  },
];

const NO_AGENT_TONE: AgentTone = {
  tone: "bg-muted-foreground",
  fill: "bg-muted-foreground/20",
  fillLit: "bg-muted-foreground/40",
};

const NOT_METERED =
  "Sandbox network traffic and workspace transfers are not metered.";

const RESOURCE_DETAILS: Record<
  Resource,
  Pick<ResourceInfo, "key" | "tone" | "scope"> & { note: string }
> = {
  sandbox: {
    key: "sandboxHours",
    tone: "bg-usage-agent-sandbox",
    scope: null,
    note: "A sandbox's time goes to the agent that last used it.",
  },
  mcp: {
    key: "hostedMcpHours",
    tone: "bg-usage-mcp-sandbox",
    scope: null,
    note: "Remote MCP servers are not metered.",
  },
  storage: {
    key: "storageGb",
    tone: "bg-usage-storage",
    scope: null,
    note: "Measured per workspace, once a day.",
  },
  egress: {
    key: "egressGb",
    tone: "bg-usage-egress",
    scope: "channel media and files",
    note: NOT_METERED,
  },
  ingress: {
    key: "ingressGb",
    tone: "bg-usage-ingress",
    scope: "channel media and files",
    note: `Attachments your channels received. Free. ${NOT_METERED}`,
  },
};

export const UNATTRIBUTED = "unattributed";
/** An agent used it with no sandbox, server or workspace named. */
export const NO_SERVICE = "no-service";

export type ResourceUsage = NonNullable<
  FunctionReturnType<typeof api.account.resourceUsage.forMonth>
>;

type ApiRow = ResourceUsage["rows"][number];

export interface AgentTone {
  tone: string;
  fill: string;
  fillLit: string;
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LimitUse {
  limit: number;
  /** Everything counted against the limit, this project included. */
  used: number;
  percent: number;
  /** The day the limit is reached at the last week's rate, when that is this month. */
  reachedOn: string | null;
}

export interface MonthDays {
  month: string;
  dayCount: number;
  /** Index of the last day that can hold usage. */
  today: number;
}

export interface ResourceInfo extends AllowanceRow {
  id: Resource;
  /** What the meter covers, where it is narrower than the name. */
  scope: string | null;
  tone: string;
  help: string;
}

/** One agent's use of one service for one resource, a number per day of the month. */
export interface SourceRow {
  agent: ApiRow["agent"];
  service: ApiRow["service"];
  serviceKey: string;
  resource: Resource;
  days: number[];
  /** Hosted MCP calls per day; empty for every other resource. */
  calls: number[];
}

export interface Span {
  from: number;
  to: number;
}

export const RESOURCES: ResourceInfo[] = RESOURCE_IDS.flatMap((id) => {
  const { note, ...detail } = RESOURCE_DETAILS[id];
  const row = ALLOWANCE_ROWS.find((item) => item.key === detail.key);

  return row
    ? [
        {
          ...row,
          ...detail,
          id: id,
          help: row.help ? `${row.help} ${note}` : note,
        },
      ]
    : [];
});

/** What a link to the tab may pin. An unknown value reads as absent. */
export const RESOURCE_VIEW = {
  resource: parseAsStringLiteral(RESOURCE_IDS).withDefault("sandbox"),
  service: parseAsName,
  agent: parseAsName,
  day: createParser({
    parse: (value: string): string | null =>
      DAY_SHAPE.test(value) ? value : null,
    serialize: (value: string): string => value,
  }),
};

/** A colour per agent, stable while the same agents have usage. */
export function agentTones(
  rows: SourceRow[],
): (id: string | null) => AgentTone {
  const ids = [
    ...new Map(
      rows.flatMap((row) =>
        row.agent ? [[row.agent.id, row.agent.name]] : [],
      ),
    ),
  ]
    .sort(([, a], [, b]) => a.localeCompare(b))
    .map(([id]) => id);

  return (id): AgentTone => {
    const index = id === null ? -1 : ids.indexOf(id);

    return index < 0 ? NO_AGENT_TONE : AGENT_TONES[index % AGENT_TONES.length];
  };
}

export function callsIn(rows: SourceRow[], span: Span): number {
  return rows.reduce(
    (total, row) =>
      total + row.calls.slice(span.from, span.to + 1).reduce(add, 0),
    0,
  );
}

export function dayLabel(month: string, index: number): string {
  const [year, monthNumber] = month.split("-").map(Number);

  return formatDay(Date.UTC(year, monthNumber - 1, index + 1));
}

export function limitUse(
  info: ResourceInfo,
  budget: BudgetUsage,
  days: MonthDays,
): LimitUse | null {
  if (budget.caps === null || info.share === null) return null;
  const limit = budget.caps[info.share];
  const counted = budget.pool?.shared ? budget.pool.totals : budget.totals;
  const used = counted[info.key] ?? 0;
  const from = Math.max(0, days.today - RATE_DAYS + 1);
  const recent = budget.days.filter((day) => {
    const index = Number(day.day.slice(8)) - 1;

    return index >= from && index <= days.today;
  });
  const perDay =
    recent.reduce((sum, day) => sum + (day[info.key] ?? 0), 0) /
    (days.today - from + 1);
  // Storage is a size: it has no rate to run out at.
  const reaches =
    info.id !== "storage" && perDay > 0 && used < limit
      ? days.today + Math.ceil((limit - used) / perDay)
      : null;

  return {
    limit: limit,
    used: used,
    percent: budget.shares[info.share],
    reachedOn:
      reaches !== null && reaches < days.dayCount
        ? dayLabel(days.month, reaches)
        : null,
  };
}

export function monthDays(month: string, now: number = Date.now()): MonthDays {
  const [year, monthNumber] = month.split("-").map(Number);
  const dayCount = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const today = new Date(now);
  const current =
    today.getUTCFullYear() === year && today.getUTCMonth() === monthNumber - 1;

  return {
    month: month,
    dayCount: dayCount,
    today: current ? today.getUTCDate() - 1 : dayCount - 1,
  };
}

/** A box as percentages of its parent, for the `--box-*` variables a tile reads. */
export function percentBox(
  box: Box,
  parent: Box,
): { x: string; y: string; w: string; h: string } {
  return {
    x: `${((box.x - parent.x) / parent.w) * 100}%`,
    y: `${((box.y - parent.y) / parent.h) * 100}%`,
    w: `${(box.w / parent.w) * 100}%`,
    h: `${(box.h / parent.h) * 100}%`,
  };
}

/** Groups by `key`, largest first, dropping what used nothing in the span. */
export function ranked<K>(
  rows: SourceRow[],
  resource: Resource,
  span: Span,
  key: (row: SourceRow) => K,
): Array<{ key: K; amount: number; rows: SourceRow[] }> {
  return [...Map.groupBy(rows, key)]
    .map(([group, own]) => ({
      key: group,
      amount: usedIn(own, resource, span),
      rows: own,
    }))
    .filter((row) => row.amount > 0)
    .sort((a, b) => b.amount - a.amount);
}

export function resourceInfo(id: Resource): ResourceInfo {
  return RESOURCES.find((info) => info.id === id) ?? RESOURCES[0];
}

export function secondsPerCall(hours: number, calls: number): string {
  return calls > 0 ? `${((hours * 3600) / calls).toFixed(1)} s` : "–";
}

export function serviceLabel(
  row: Pick<SourceRow, "service" | "agent">,
): string {
  return row.service?.name ?? (row.agent ? "No service" : "Unattributed");
}

/** The API's rows, one per resource they used, dense over the month's days. */
export function sourceRows(
  usage: ResourceUsage,
  dayCount: number,
): SourceRow[] {
  const snapshots = new Set(
    usage.rows.flatMap((row) =>
      row.days.flatMap((day) => (day.storageGb === null ? [] : [day.day])),
    ),
  );

  return usage.rows.flatMap((row) => {
    const byDay = new Map(row.days.map((day) => [day.day, day]));
    const dates = Array.from(
      { length: dayCount },
      (_, index) =>
        `${usage.from.slice(0, 8)}${String(index + 1).padStart(2, "0")}`,
    );

    return RESOURCES.flatMap((info): SourceRow[] => {
      let held = 0;
      const days = dates.map((date) => {
        const amount = byDay.get(date)?.[info.key] ?? 0;
        if (info.id !== "storage") return amount;
        // A size reads its last snapshot; a snapshot without this row found nothing.
        if (snapshots.has(date)) held = amount;

        return held;
      });
      if (!days.some((amount) => amount > 0)) return [];

      return [
        {
          agent: row.agent,
          service: row.service,
          serviceKey:
            row.service?.id ?? (row.agent ? NO_SERVICE : UNATTRIBUTED),
          resource: info.id,
          days: days,
          calls:
            info.id === "mcp"
              ? dates.map((date) => byDay.get(date)?.hostedMcpRequests ?? 0)
              : [],
        },
      ];
    });
  });
}

/** Squarified treemap: a row is laid down once adding to it stops improving its worst ratio. */
export function squarify<T extends { value: number }>(
  items: T[],
  bounds: Box,
): Array<{ item: T; box: Box }> {
  const sorted = items
    .filter((item) => item.value > 0)
    .sort((a, b) => b.value - a.value);
  const total = sorted.reduce((sum, item) => sum + item.value, 0);
  const scale = (bounds.w * bounds.h) / (total || 1);
  const out: Array<{ item: T; box: Box }> = [];
  let free = { ...bounds };
  let row: T[] = [];
  let index = 0;
  while (index < sorted.length) {
    const side = Math.min(free.w, free.h);
    const next = sorted[index];
    if (
      row.length === 0 ||
      worst([...row, next], side, scale) <= worst(row, side, scale)
    ) {
      row.push(next);
      index += 1;
    } else {
      free = layRow(row, free, scale, out);
      row = [];
    }
  }
  if (row.length > 0) layRow(row, free, scale, out);

  return out;
}

/** Time and traffic add up over the span; storage reads the span's last day. */
export function usedIn(
  rows: SourceRow[],
  resource: Resource,
  span: Span,
): number {
  return rows
    .filter((row) => row.resource === resource)
    .reduce(
      (total, row) =>
        total +
        (resource === "storage"
          ? (row.days[span.to] ?? 0)
          : row.days.slice(span.from, span.to + 1).reduce(add, 0)),
      0,
    );
}

function add(total: number, value: number): number {
  return total + value;
}

function layRow<T extends { value: number }>(
  row: T[],
  free: Box,
  scale: number,
  out: Array<{ item: T; box: Box }>,
): Box {
  const area = row.reduce((sum, item) => sum + item.value * scale, 0);
  if (free.w >= free.h) {
    const width = area / free.h;
    let y = free.y;
    for (const item of row) {
      const height = (item.value * scale) / width;
      out.push({ item: item, box: { x: free.x, y: y, w: width, h: height } });
      y += height;
    }

    return { x: free.x + width, y: free.y, w: free.w - width, h: free.h };
  }
  const height = area / free.w;
  let x = free.x;
  for (const item of row) {
    const width = (item.value * scale) / height;
    out.push({ item: item, box: { x: x, y: free.y, w: width, h: height } });
    x += width;
  }

  return { x: free.x, y: free.y + height, w: free.w, h: free.h - height };
}

function worst<T extends { value: number }>(
  row: T[],
  side: number,
  scale: number,
): number {
  const areas = row.map((item) => item.value * scale);
  const sum = areas.reduce(add, 0);

  return Math.max(
    (side * side * Math.max(...areas)) / (sum * sum),
    (sum * sum) / (side * side * Math.min(...areas)),
  );
}

export type { Resource };
