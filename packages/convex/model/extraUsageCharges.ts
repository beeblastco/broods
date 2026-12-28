import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import {
  chargesExtraUsage,
  closeDay,
  EXTRA_USAGE_EARLY_CHARGE_CENTS,
  EXTRA_USAGE_MIN_CHARGE_CENTS,
  extraCents,
  extraQuantities,
  type MonthUsage,
  type ExtraUsageState,
  extraUsageState,
  firstChargedMonth,
  NO_EXTRA_USAGE,
  sumCents,
  unbilledCents,
} from "./extraUsage";
import { EXTRA_USAGE_RATES_EUR } from "./extraUsageRates";
import { limitsApply, PLAN_LIMITS, type ResourceCaps } from "./planLimits";
import {
  EMPTY_USAGE,
  meterHours,
  meterMonth,
  type UsageQuantities,
} from "./pricing";

export interface DueCharge {
  cents: ResourceCaps;
  sequence: number;
}

/** What the Billing page and the bill show of an owner's month. Cents are 0 while not charged. */
export interface ExtraUsageView {
  state: ExtraUsageState;
  /** Null while no first charged month is set. */
  firstMonth: string | null;
  charged: boolean;
  /** Hours and GB past the included amounts. */
  quantities: ResourceCaps;
  cents: ResourceCaps;
  ratesEur: ResourceCaps;
  earlyChargeCents: number;
  charges: Array<{
    cents: number;
    day: string;
    status: Doc<"extraUsageCharges">["status"];
  }>;
  closesOn: string;
  /** Months with a failed payment, oldest first. */
  unpaid: Array<{ month: string; cents: number }>;
}

interface MonthExtra {
  billed: ResourceCaps;
  charges: Array<Doc<"extraUsageCharges">>;
  quantities: ResourceCaps;
  total: ResourceCaps;
}

/** What the owner's month owes past its charges so far, whatever their plan is now. */
export async function dueCharge(
  ctx: QueryCtx,
  ownerAuthId: string,
  month: string,
): Promise<DueCharge | null> {
  if (!limitsApply(ownerAuthId) || !chargesExtraUsage(month)) return null;
  const extra = await monthExtra(ctx, ownerAuthId, month);

  return {
    cents: unbilledCents(extra.total, extra.billed),
    sequence: extra.charges.length + 1,
  };
}

export async function extraUsageView(
  ctx: QueryCtx,
  org: Doc<"orgs"> | null,
  month: string,
): Promise<ExtraUsageView> {
  const enforced = limitsApply(org?.ownerAuthId);
  const charged = enforced && chargesExtraUsage(month);
  const extra =
    enforced && org ? await monthExtra(ctx, org.ownerAuthId, month) : null;
  const unpaid =
    enforced && org
      ? await ctx.db
          .query("extraUsageCharges")
          .withIndex("by_ownerAuthId_and_status", (q) =>
            q.eq("ownerAuthId", org.ownerAuthId).eq("status", "failed"),
          )
          .collect()
      : [];

  return {
    state: await extraUsageState(ctx, org),
    firstMonth: firstChargedMonth(),
    charged: charged,
    quantities: extra?.quantities ?? NO_EXTRA_USAGE,
    cents: charged && extra ? extra.total : NO_EXTRA_USAGE,
    ratesEur: EXTRA_USAGE_RATES_EUR,
    earlyChargeCents: EXTRA_USAGE_EARLY_CHARGE_CENTS,
    charges: (extra?.charges ?? []).map((charge) => ({
      cents: sumCents(charge.cents),
      day: new Date(charge.createdAt).toISOString().slice(0, 10),
      status: charge.status,
    })),
    closesOn: closeDay(month),
    unpaid: [...new Set(unpaid.map((charge) => charge.month))]
      .sort()
      .map((unpaidMonth) => ({
        month: unpaidMonth,
        cents: unpaid
          .filter((charge) => charge.month === unpaidMonth)
          .reduce((sum, charge) => sum + sumCents(charge.cents), 0),
      })),
  };
}

/** Records the charge before Stripe hears of it; null when less than `minimumCents` is due. */
export async function openCharge(
  ctx: MutationCtx,
  ownerAuthId: string,
  month: string,
  now: number,
  minimumCents: number,
): Promise<Id<"extraUsageCharges"> | null> {
  const due = await dueCharge(ctx, ownerAuthId, month);
  if (!due || sumCents(due.cents) < minimumCents) return null;

  return await ctx.db.insert("extraUsageCharges", {
    ownerAuthId: ownerAuthId,
    month: month,
    sequence: due.sequence,
    cents: due.cents,
    status: "pending",
    createdAt: now,
    updatedAt: now,
  });
}

/** For an owner leaving Pro or being deleted: the sweep bills only owners who are on Pro. */
export async function openLastCharges(
  ctx: MutationCtx,
  ownerAuthId: string,
  now: number,
): Promise<void> {
  const month = meterMonth(now);
  for (const open of [previousMonth(month), month]) {
    const chargeId = await openCharge(
      ctx,
      ownerAuthId,
      open,
      now,
      EXTRA_USAGE_MIN_CHARGE_CENTS,
    );
    if (!chargeId) continue;
    await ctx.scheduler.runAfter(0, internal.extraUsageBilling.send, {
      chargeId: chargeId,
    });
  }
}

export function previousMonth(month: string): string {
  return new Date(
    Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 2, 1),
  )
    .toISOString()
    .slice(0, 7);
}

// Against Pro's included amounts, whether or not the month is charged.
async function monthExtra(
  ctx: QueryCtx,
  ownerAuthId: string,
  month: string,
): Promise<MonthExtra> {
  const pool = await ctx.db
    .query("usagePools")
    .withIndex("by_ownerAuthId_and_month", (q) =>
      q.eq("ownerAuthId", ownerAuthId).eq("month", month),
    )
    .unique();
  const quantities = pool
    ? onlyProUse(
        extraQuantities(monthUsage(pool), PLAN_LIMITS.pro.caps, month),
        extraQuantities(
          monthUsage({ ...EMPTY_USAGE, ...pool.proUsage }),
          NO_EXTRA_USAGE,
          month,
        ),
      )
    : NO_EXTRA_USAGE;
  const charges = await ctx.db
    .query("extraUsageCharges")
    .withIndex("by_ownerAuthId_and_month", (q) =>
      q.eq("ownerAuthId", ownerAuthId).eq("month", month),
    )
    .collect();

  return {
    billed: charges.reduce<ResourceCaps>(
      (sum, charge) => ({
        sandboxHours: sum.sandboxHours + charge.cents.sandboxHours,
        hostedMcpHours: sum.hostedMcpHours + charge.cents.hostedMcpHours,
        storageGb: sum.storageGb + charge.cents.storageGb,
        egressGb: sum.egressGb + charge.cents.egressGb,
      }),
      NO_EXTRA_USAGE,
    ),
    charges: charges,
    quantities: quantities,
    total: extraCents(quantities),
  };
}

function monthUsage(usage: UsageQuantities): MonthUsage {
  return {
    ...meterHours(usage),
    egressGb: usage.egressGb,
    storageGbMonths: usage.storageGbMonths,
  };
}

// Use made on Hobby is never billed: the extra is capped at what was used while on Pro.
function onlyProUse(over: ResourceCaps, onPro: ResourceCaps): ResourceCaps {
  return {
    sandboxHours: Math.min(over.sandboxHours, onPro.sandboxHours),
    hostedMcpHours: Math.min(over.hostedMcpHours, onPro.hostedMcpHours),
    storageGb: Math.min(over.storageGb, onPro.storageGb),
    egressGb: Math.min(over.egressGb, onPro.egressGb),
  };
}
