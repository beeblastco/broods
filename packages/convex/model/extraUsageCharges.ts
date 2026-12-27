import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import {
  chargesExtraUsage,
  EXTRA_USAGE_MIN_CHARGE_CENTS,
  extraCents,
  extraQuantities,
  NO_EXTRA_USAGE,
  sumCents,
  unbilledCents,
} from "./extraUsage";
import { PLAN_LIMITS, type ResourceCaps } from "./planLimits";
import { meterHours, meterMonth } from "./pricing";

/** Cents per resource: the month's extra, what charges hold of it, and the rest in `cents`. */
export interface DueCharge {
  billed: ResourceCaps;
  cents: ResourceCaps;
  sequence: number;
  total: ResourceCaps;
}

/** What the owner's month owes past its charges so far, whatever their plan is now. */
export async function dueCharge(
  ctx: QueryCtx,
  ownerAuthId: string,
  month: string,
): Promise<DueCharge | null> {
  if (!chargesExtraUsage(month)) return null;
  const pool = await ctx.db
    .query("usagePools")
    .withIndex("by_ownerAuthId_and_month", (q) =>
      q.eq("ownerAuthId", ownerAuthId).eq("month", month),
    )
    .unique();
  if (!pool) return null;
  const total = extraCents(
    extraQuantities(
      {
        ...meterHours(pool),
        egressGb: pool.egressGb,
        storageGbMonths: pool.storageGbMonths,
      },
      PLAN_LIMITS.pro.caps,
      month,
    ),
  );
  const charges = await ctx.db
    .query("extraUsageCharges")
    .withIndex("by_ownerAuthId_and_month", (q) =>
      q.eq("ownerAuthId", ownerAuthId).eq("month", month),
    )
    .collect();
  const billed = charges.reduce<ResourceCaps>(
    (sum, charge) => ({
      sandboxHours: sum.sandboxHours + charge.cents.sandboxHours,
      hostedMcpHours: sum.hostedMcpHours + charge.cents.hostedMcpHours,
      storageGb: sum.storageGb + charge.cents.storageGb,
      egressGb: sum.egressGb + charge.cents.egressGb,
    }),
    NO_EXTRA_USAGE,
  );

  return {
    billed: billed,
    cents: unbilledCents(total, billed),
    sequence: charges.length + 1,
    total: total,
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
