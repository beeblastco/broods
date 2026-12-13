// A project's metered resources over a day range, split by the agent and service that used them.

import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { EMPTY_USAGE, type UsageQuantities } from "./pricing";
import {
  pickUsage,
  serviceNameOf,
  toAmounts,
  type UsageAmounts,
  type UsageServiceKind,
} from "./usageMeter";

export const RESOURCES = [
  "sandbox",
  "mcp",
  "storage",
  "egress",
  "ingress",
] as const;

// Float sums of the same usage differ in their last bits; below this a remainder is none.
const NOTHING = 1e-9;

const RESOURCE_AMOUNT = {
  sandbox: "sandboxHours",
  mcp: "hostedMcpHours",
  storage: "storageGb",
  egress: "egressGb",
  ingress: "ingressGb",
} as const;

export type Resource = (typeof RESOURCES)[number];

export interface ResourceAmounts extends UsageAmounts {
  hostedMcpRequests: number;
}

export interface ResourceUsageRow {
  /** Null: the meter knew no agent. */
  agent: { id: string; name: string; deleted: boolean } | null;
  /** More than one agent used this service in the range; each has its own row. */
  shared: boolean;
  service: {
    kind: UsageServiceKind;
    id: string;
    name: string;
    deleted: boolean;
  } | null;
  totals: ResourceAmounts;
  days: Array<ResourceAmounts & { day: string }>;
}

/** With no filter the rows sum to the project's billed usage: one row holds what none claims. */
export interface ResourceUsage {
  project: string;
  from: string;
  to: string;
  /** The first day in the range with a split; earlier days are all unattributed. */
  trackedFrom: string | null;
  totals: ResourceAmounts;
  rows: ResourceUsageRow[];
}

export interface ResourceUsageFilter {
  resource?: Resource;
  /** An id or a name. */
  agent?: string;
  service?: string;
}

interface DayUsage {
  day: string;
  usage: UsageQuantities;
  storageGb: number | null;
}

export async function resourceUsage(
  ctx: QueryCtx,
  project: Doc<"projects">,
  accountId: Id<"accounts">,
  range: { from: string; to: string },
  filter: ResourceUsageFilter,
): Promise<ResourceUsage> {
  const projectDays = await ctx.db
    .query("usageProjectDays")
    .withIndex("by_projectId_and_day", (q) =>
      q
        .eq("projectId", project._id)
        .gte("day", range.from)
        .lte("day", range.to),
    )
    .collect();
  const sourceDays = await ctx.db
    .query("usageSourceDays")
    .withIndex("by_accountId_projectId_day_and_source", (q) =>
      q
        .eq("accountId", accountId)
        .eq("projectId", project._id)
        .gte("day", range.from)
        .lte("day", range.to),
    )
    .collect();
  const snapshotDays = new Set(
    projectDays
      .filter((row) => row.storageGb !== undefined)
      .map((row) => row.day),
  );
  const lastSnapshot = [...snapshotDays].sort().at(-1) ?? null;
  const sources = new Map<string, Doc<"usageSourceDays">[]>();
  for (const row of sourceDays) {
    const key = JSON.stringify([row.agent, row.serviceKind, row.serviceId]);
    const list = sources.get(key);
    if (list) list.push(row);
    else sources.set(key, [row]);
  }
  const rows: ResourceUsageRow[] = [];
  for (const own of sources.values()) {
    const latest = own.at(-1);
    if (!latest) continue;
    rows.push(
      await sourceRow(
        ctx,
        own.map((row): DayUsage => ({
          day: row.day,
          usage: pickUsage(row),
          storageGb: row.storageGb ?? (snapshotDays.has(row.day) ? 0 : null),
        })),
        own,
        latest,
        lastSnapshot,
      ),
    );
  }
  const users = Map.groupBy(
    rows.filter((row) => row.agent !== null && row.service !== null),
    (row) => `${row.service?.kind}\n${row.service?.id}`,
  );
  for (const sharing of users.values()) {
    for (const row of sharing) row.shared = sharing.length > 1;
  }
  rows.sort((a, b) => rowLabel(a).localeCompare(rowLabel(b)));
  const unclaimed = unclaimedDays(projectDays, sourceDays);
  if (unclaimed.length > 0) {
    rows.push({
      agent: null,
      shared: false,
      service: null,
      ...summed(unclaimed, lastSnapshot),
    });
  }
  const shown = rows.filter((row) => matches(row, filter));

  return {
    project: project.slug,
    from: range.from,
    to: range.to,
    trackedFrom: sourceDays.map((row) => row.day).sort()[0] ?? null,
    totals: shown.reduce(
      (total, row) => addAmounts(total, row.totals),
      amountsOf({ ...EMPTY_USAGE }, null),
    ),
    rows: shown,
  };
}

function addAmounts(a: ResourceAmounts, b: ResourceAmounts): ResourceAmounts {
  return {
    sandboxHours: a.sandboxHours + b.sandboxHours,
    hostedMcpHours: a.hostedMcpHours + b.hostedMcpHours,
    hostedMcpRequests: a.hostedMcpRequests + b.hostedMcpRequests,
    storageGb:
      a.storageGb === null && b.storageGb === null
        ? null
        : (a.storageGb ?? 0) + (b.storageGb ?? 0),
    egressGb: a.egressGb + b.egressGb,
    ingressGb: a.ingressGb + b.ingressGb,
  };
}

function amountsOf(
  usage: UsageQuantities,
  storageGb: number | null,
): ResourceAmounts {
  return {
    ...toAmounts(usage, storageGb),
    hostedMcpRequests: usage.hostedMcpRequests,
  };
}

function matches(row: ResourceUsageRow, filter: ResourceUsageFilter): boolean {
  if (
    filter.resource !== undefined &&
    !((row.totals[RESOURCE_AMOUNT[filter.resource]] ?? 0) > 0)
  ) {
    return false;
  }
  if (
    filter.agent !== undefined &&
    row.agent?.id !== filter.agent &&
    row.agent?.name !== filter.agent
  ) {
    return false;
  }

  return (
    filter.service === undefined ||
    row.service?.id === filter.service ||
    row.service?.name === filter.service
  );
}

function rowLabel(row: ResourceUsageRow): string {
  return `${row.agent?.name ?? ""}\n${row.service?.name ?? ""}`;
}

// A live name wins; a deleted agent or service keeps the last one its rows recorded.
async function sourceRow(
  ctx: QueryCtx,
  days: DayUsage[],
  rows: Doc<"usageSourceDays">[],
  latest: Doc<"usageSourceDays">,
  lastSnapshot: string | null,
): Promise<ResourceUsageRow> {
  const agentId = latest.agent;
  const named = (name: "agentName" | "serviceName"): string | undefined =>
    rows.findLast((row) => row[name] !== undefined)?.[name];
  const agent = agentId ? await ctx.db.get(agentId) : null;
  const service =
    latest.serviceKind !== undefined && latest.serviceId !== undefined
      ? { kind: latest.serviceKind, id: latest.serviceId }
      : null;
  const serviceName = service ? await serviceNameOf(ctx, service) : null;

  return {
    agent: agentId
      ? {
          id: agentId,
          name: agent?.name ?? named("agentName") ?? agentId,
          deleted: agent === null,
        }
      : null,
    shared: false,
    service: service
      ? {
          ...service,
          name: serviceName ?? named("serviceName") ?? service.id,
          deleted: serviceName === null,
        }
      : null,
    ...summed(days, lastSnapshot),
  };
}

// Time and traffic add up over the range; storage is a size, so it reads its last snapshot.
function summed(
  days: DayUsage[],
  lastSnapshot: string | null,
): Pick<ResourceUsageRow, "totals" | "days"> {
  const total = { ...EMPTY_USAGE };
  for (const { usage } of days) {
    for (const key of Object.keys(total) as (keyof UsageQuantities)[]) {
      total[key] += usage[key];
    }
  }
  const held =
    lastSnapshot === null
      ? null
      : (days.find((entry) => entry.day === lastSnapshot)?.storageGb ?? 0);

  return {
    totals: amountsOf(total, held),
    days: days
      .toSorted((a, b) => a.day.localeCompare(b.day))
      .map((entry) => ({
        day: entry.day,
        ...amountsOf(entry.usage, entry.storageGb),
      })),
  };
}

// What the project was billed on a day, less what its source rows claim of it.
function unclaimedDays(
  projectDays: Doc<"usageProjectDays">[],
  sourceDays: Doc<"usageSourceDays">[],
): DayUsage[] {
  const days: DayUsage[] = [];
  const byDay = Map.groupBy(sourceDays, (source) => source.day);
  for (const projectDay of projectDays) {
    const usage = pickUsage(projectDay);
    let storageGb = projectDay.storageGb ?? null;
    for (const source of byDay.get(projectDay.day) ?? []) {
      const claimed = pickUsage(source);
      for (const key of Object.keys(usage) as (keyof UsageQuantities)[]) {
        usage[key] -= claimed[key];
      }
      if (storageGb !== null) storageGb -= source.storageGb ?? 0;
    }
    for (const key of Object.keys(usage) as (keyof UsageQuantities)[]) {
      if (usage[key] < NOTHING) usage[key] = 0;
    }
    if (storageGb !== null && storageGb < NOTHING) storageGb = 0;
    if (
      (storageGb ?? 0) > 0 ||
      Object.values(usage).some((value) => value > 0)
    ) {
      days.push({ day: projectDay.day, usage: usage, storageGb: storageGb });
    }
  }

  return days;
}
