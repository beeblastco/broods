// What a Pro owner pays for use past the plan's included amounts. Amounts are whole cents of a
// month's running total, so a later charge bills that total less what was already billed.

import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { limitsApply, PLAN_LIMITS, type ResourceCaps } from "./planLimits";
import { EXTRA_USAGE_RATES_EUR } from "./extraUsageRates";
import { DAYS_PER_MONTH, meterHours, type UsageQuantities } from "./pricing";

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

export const EXTRA_USAGE_EARLY_CHARGE_CENTS = 5_000;

// A month closes on the second day of the next, so usage core flushes around midnight is in it.
export const EXTRA_USAGE_CLOSE_DAY = 2;

// Stripe cannot charge a card less than this.
export const EXTRA_USAGE_MIN_CHARGE_CENTS = 50;

export const NO_EXTRA_USAGE: ResourceCaps = {
  sandboxHours: 0,
  hostedMcpHours: 0,
  storageGb: 0,
  egressGb: 0,
};

/** On lets core run a Pro account past its included amounts; paused is a declined charge. */
export type ExtraUsageState = "off" | "on" | "paused";

/** One owner's month: hours and traffic as the dashboard shows them, storage as metered. */
export interface MonthUsage {
  sandboxHours: number;
  hostedMcpHours: number;
  egressGb: number;
  storageGbMonths: number;
}

export function chargesExtraUsage(month: string): boolean {
  const first = firstChargedMonth();

  return first !== null && month >= first;
}

/** Hours and GB of usage past what Pro includes in that month. */
export function overIncluded(
  usage: UsageQuantities,
  month: string,
): ResourceCaps {
  return extraQuantities(
    {
      ...meterHours(usage),
      egressGb: usage.egressGb,
      storageGbMonths: usage.storageGbMonths,
    },
    PLAN_LIMITS.pro.caps,
    month,
  );
}

/** The UTC day the month's unbilled extra is charged. */
export function closeDay(month: string): string {
  const next = new Date(
    Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1),
  );

  return `${next.toISOString().slice(0, 8)}${String(EXTRA_USAGE_CLOSE_DAY).padStart(2, "0")}`;
}

export function extraCents(extra: ResourceCaps): ResourceCaps {
  return mapResources((key): number =>
    Math.round(extra[key] * EXTRA_USAGE_RATES_EUR[key] * 100),
  );
}

// Storage is a size, so its extra is the month's average size above the included one.
export function extraQuantities(
  used: MonthUsage,
  included: ResourceCaps,
  month: string,
): ResourceCaps {
  const averageStorageGb =
    (used.storageGbMonths * DAYS_PER_MONTH) / daysInMonth(month);
  const usedByResource: ResourceCaps = {
    sandboxHours: used.sandboxHours,
    hostedMcpHours: used.hostedMcpHours,
    storageGb: averageStorageGb,
    egressGb: used.egressGb,
  };

  return mapResources((key): number =>
    Math.max(0, usedByResource[key] - included[key]),
  );
}

// A declined charge stops use past the included amounts until its invoice is paid or voided.
export async function extraUsagePaused(
  ctx: QueryCtx,
  ownerAuthId: string,
): Promise<boolean> {
  const declined = await ctx.db
    .query("extraUsageCharges")
    .withIndex("by_ownerAuthId_and_status", (q) =>
      q.eq("ownerAuthId", ownerAuthId).eq("status", "failed"),
    )
    .first();

  return declined !== null;
}

/** What core and the bill are told about the owner of `org`. Off until a first month is set. */
export async function extraUsageState(
  ctx: QueryCtx,
  org: Doc<"orgs"> | null,
): Promise<ExtraUsageState> {
  if (
    org?.plan !== "pro" ||
    firstChargedMonth() === null ||
    !limitsApply(org.ownerAuthId)
  ) {
    return "off";
  }

  return (await extraUsagePaused(ctx, org.ownerAuthId)) ? "paused" : "on";
}

// Unset until the owner names the first charged month, so a deploy alone changes nothing.
export function firstChargedMonth(): string | null {
  const first = process.env.BROODS_EXTRA_USAGE_FIRST_MONTH ?? "";

  return MONTH.test(first) ? first : null;
}

export function sumCents(cents: ResourceCaps): number {
  return (
    cents.sandboxHours + cents.hostedMcpHours + cents.storageGb + cents.egressGb
  );
}

export function unbilledCents(
  total: ResourceCaps,
  billed: ResourceCaps,
): ResourceCaps {
  return mapResources((key): number => Math.max(0, total[key] - billed[key]));
}

function daysInMonth(month: string): number {
  return new Date(
    Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0),
  ).getUTCDate();
}

function mapResources(
  value: (key: keyof ResourceCaps) => number,
): ResourceCaps {
  return {
    sandboxHours: value("sandboxHours"),
    hostedMcpHours: value("hostedMcpHours"),
    storageGb: value("storageGb"),
    egressGb: value("egressGb"),
  };
}
