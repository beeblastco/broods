// Bills Pro owners for use past the included amounts: one Stripe invoice per charge row, apart
// from the subscription, so seats and the plan's own invoice are never touched.

import { v } from "convex/values";
import type Stripe from "stripe";
import { components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type ActionCtx,
} from "./_generated/server";
import {
  chargesExtraUsage,
  EXTRA_USAGE_CLOSE_DAY,
  EXTRA_USAGE_EARLY_CHARGE_CENTS,
  EXTRA_USAGE_MIN_CHARGE_CENTS,
  sumCents,
} from "./model/extraUsage";
import {
  dueCharge,
  openCharge,
  previousMonth,
} from "./model/extraUsageCharges";
import { EXTRA_USAGE_RATES_EUR } from "./model/extraUsageRates";
import { currentOf } from "./model/orgBilling";
import { userByAuthId } from "./model/ownership/org";
import {
  isManagedService,
  limitsApply,
  type ResourceCaps,
} from "./model/planLimits";
import { meterMonth } from "./model/pricing";
import { stripeApi } from "./stripe";

const POOL_PAGE = 100;

// A charge still pending after this long lost its action: Stripe is asked what it holds.
const STALE_PENDING_MS = 10 * 60 * 1000;

const STALE_PENDING_BATCH = 50;

const INVOICE_OUTCOMES = {
  "invoice.paid": "paid",
  "invoice.payment_failed": "failed",
  "invoice.voided": "void",
} as const;

const LINES: Record<
  keyof ResourceCaps,
  { name: string; amount: string; per: string }
> = {
  sandboxHours: {
    name: "Extra sandbox time",
    amount: "h",
    per: "hour of 1 CPU and 2 GB of memory",
  },
  hostedMcpHours: { name: "Extra hosted MCP time", amount: "h", per: "hour" },
  storageGb: {
    name: "Extra files, the month's average size",
    amount: "GB",
    per: "GB per month",
  },
  egressGb: { name: "Extra file downloads", amount: "GB", per: "GB" },
};

const pendingChargeValidator = v.object({
  month: v.string(),
  cents: v.object({
    sandboxHours: v.number(),
    hostedMcpHours: v.number(),
    storageGb: v.number(),
    egressGb: v.number(),
  }),
  createdAt: v.number(),
  stripeCustomerId: v.union(v.string(), v.null()),
  stripeSubscriptionId: v.union(v.string(), v.null()),
});

type InvoiceOutcome = (typeof INVOICE_OUTCOMES)[keyof typeof INVOICE_OUTCOMES];

interface DuePage {
  owners: string[];
  cursor: string;
  done: boolean;
}

interface PendingCharge {
  month: string;
  cents: ResourceCaps;
  createdAt: number;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
}

export const sweep = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    if (!isManagedService()) return null;
    const now = Date.now();
    const month = meterMonth(now);
    const passes = [
      { month: month, minimumCents: EXTRA_USAGE_EARLY_CHARGE_CENTS },
      ...(new Date(now).getUTCDate() >= EXTRA_USAGE_CLOSE_DAY
        ? [
            {
              month: previousMonth(month),
              minimumCents: EXTRA_USAGE_MIN_CHARGE_CENTS,
            },
          ]
        : []),
    ].filter((pass): boolean => chargesExtraUsage(pass.month));
    for (const pass of passes) {
      let cursor: string | null = null;
      let done = false;
      while (!done) {
        const page: DuePage = await ctx.runQuery(
          internal.extraUsageBilling.dueOwners,
          { ...pass, cursor: cursor },
        );
        for (const ownerAuthId of page.owners) {
          const chargeId: Id<"extraUsageCharges"> | null =
            await ctx.runMutation(internal.extraUsageBilling.open, {
              ...pass,
              ownerAuthId: ownerAuthId,
            });
          if (chargeId) await sendLogged(ctx, chargeId);
        }
        cursor = page.cursor;
        done = page.done;
      }
    }
    const stale: Array<Id<"extraUsageCharges">> = await ctx.runQuery(
      internal.extraUsageBilling.stalePending,
      { before: now - STALE_PENDING_MS },
    );
    for (const chargeId of stale) await sendLogged(ctx, chargeId);

    return null;
  },
});

export const send = internalAction({
  args: { chargeId: v.id("extraUsageCharges") },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    await sendCharge(ctx, args.chargeId);

    return null;
  },
});

// Pro owners only: an owner who left Pro was billed when they left.
export const dueOwners = internalQuery({
  args: {
    month: v.string(),
    minimumCents: v.number(),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.object({
    owners: v.array(v.string()),
    cursor: v.string(),
    done: v.boolean(),
  }),
  handler: async (ctx, args): Promise<DuePage> => {
    const page = await ctx.db
      .query("usagePools")
      .withIndex("by_month", (q) => q.eq("month", args.month))
      .paginate({ cursor: args.cursor, numItems: POOL_PAGE });
    const owners: string[] = [];
    for (const pool of page.page) {
      const owner = await userByAuthId(ctx, pool.ownerAuthId);
      if (owner?.plan !== "pro") continue;
      const due = await dueCharge(ctx, pool.ownerAuthId, args.month);
      if (due && sumCents(due.cents) >= args.minimumCents) {
        owners.push(pool.ownerAuthId);
      }
    }

    return { owners: owners, cursor: page.continueCursor, done: page.isDone };
  },
});

// The invoice the owner must pay first to lift the pause.
export const oldestUnpaid = internalQuery({
  args: { ownerAuthId: v.string() },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, args): Promise<string | null> => {
    const unpaid = await ctx.db
      .query("extraUsageCharges")
      .withIndex("by_ownerAuthId_and_status", (q) =>
        q.eq("ownerAuthId", args.ownerAuthId).eq("status", "failed"),
      )
      .collect();
    const [oldest] = unpaid.sort(
      (a, b) => a.month.localeCompare(b.month) || a.sequence - b.sequence,
    );

    return oldest?.stripeInvoiceId ?? null;
  },
});

export const open = internalMutation({
  args: {
    ownerAuthId: v.string(),
    month: v.string(),
    minimumCents: v.number(),
  },
  returns: v.union(v.null(), v.id("extraUsageCharges")),
  handler: async (ctx, args): Promise<Id<"extraUsageCharges"> | null> =>
    await openCharge(
      ctx,
      args.ownerAuthId,
      args.month,
      Date.now(),
      args.minimumCents,
    ),
});

// Starts a try: fixes the Stripe customer on the row before Stripe is first called.
export const claimCharge = internalMutation({
  args: { chargeId: v.id("extraUsageCharges") },
  returns: v.union(v.null(), pendingChargeValidator),
  handler: async (ctx, args): Promise<PendingCharge | null> => {
    const charge = await ctx.db.get(args.chargeId);
    if (charge?.status !== "pending") return null;
    // An owner made unlimited after the charge was opened is never billed for it.
    if (!limitsApply(charge.ownerAuthId)) {
      await ctx.db.patch(charge._id, { status: "void", updatedAt: Date.now() });

      return null;
    }
    // Taking the first charged month away also stops charges that are not at Stripe yet. The
    // row goes to the back of the retry queue, so it cannot hold up a month that is charged.
    if (!chargesExtraUsage(charge.month)) {
      await ctx.db.patch(charge._id, { updatedAt: Date.now() });

      return null;
    }
    const subs = await ctx.runQuery(
      components.stripe.public.listSubscriptionsByUserId,
      { userId: charge.ownerAuthId },
    );
    const filed = await ctx.runQuery(
      components.stripe.public.getCustomerByUserId,
      { userId: charge.ownerAuthId },
    );
    const customer =
      charge.stripeCustomerId ??
      (currentOf(subs) ?? subs.at(0))?.stripeCustomerId ??
      filed?.stripeCustomerId ??
      null;
    // Each try moves the row back in the retry queue, so one that keeps failing starves none.
    await ctx.db.patch(charge._id, {
      updatedAt: Date.now(),
      ...(customer ? { stripeCustomerId: customer } : {}),
    });
    const plans = subs.filter((sub) => sub.stripeCustomerId === customer);

    return {
      month: charge.month,
      cents: charge.cents,
      createdAt: charge.createdAt,
      stripeCustomerId: customer,
      stripeSubscriptionId:
        (currentOf(plans) ?? plans.at(0))?.stripeSubscriptionId ?? null,
    };
  },
});

export const stalePending = internalQuery({
  args: { before: v.number() },
  returns: v.array(v.id("extraUsageCharges")),
  handler: async (ctx, args): Promise<Array<Id<"extraUsageCharges">>> => {
    const stale = await ctx.db
      .query("extraUsageCharges")
      .withIndex("by_status_and_updatedAt", (q) =>
        q.eq("status", "pending").lt("updatedAt", args.before),
      )
      .take(STALE_PENDING_BATCH);

    return stale.map((charge) => charge._id);
  },
});

export const markInvoiced = internalMutation({
  args: { chargeId: v.id("extraUsageCharges"), stripeInvoiceId: v.string() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const charge = await ctx.db.get(args.chargeId);
    // A webhook that got here first already recorded what became of the invoice.
    if (charge?.status !== "pending") return null;
    await ctx.db.patch(charge._id, {
      status: "invoiced",
      stripeInvoiceId: args.stripeInvoiceId,
      updatedAt: Date.now(),
    });

    return null;
  },
});

export const markVoid = internalMutation({
  args: { chargeId: v.id("extraUsageCharges") },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const charge = await ctx.db.get(args.chargeId);
    if (charge?.status !== "pending") return null;
    await ctx.db.patch(charge._id, { status: "void", updatedAt: Date.now() });

    return null;
  },
});

// Paid and void are final: Stripe can deliver an older failure after the payment went through.
export const applyInvoice = internalMutation({
  args: {
    chargeId: v.string(),
    stripeInvoiceId: v.string(),
    outcome: v.union(v.literal("paid"), v.literal("failed"), v.literal("void")),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const chargeId = ctx.db.normalizeId("extraUsageCharges", args.chargeId);
    const charge = chargeId ? await ctx.db.get(chargeId) : null;
    if (!charge || charge.status === "paid" || charge.status === "void") {
      return null;
    }
    await ctx.db.patch(charge._id, {
      status: args.outcome,
      stripeInvoiceId: args.stripeInvoiceId,
      updatedAt: Date.now(),
    });

    return null;
  },
});

/** For the Stripe webhook: records what became of an extra usage invoice, ignores any other. */
export async function applyInvoiceEvent(
  ctx: ActionCtx,
  event: Stripe.Event,
): Promise<void> {
  const invoice = event.data.object;
  if (invoice.object !== "invoice" || !invoice.id) return;
  const chargeId = invoice.metadata?.extraUsageCharge;
  const outcome = invoiceOutcome(event.type);
  if (!chargeId || !outcome) return;
  await ctx.runMutation(internal.extraUsageBilling.applyInvoice, {
    chargeId: chargeId,
    stripeInvoiceId: invoice.id,
    outcome: outcome,
  });
}

function invoiceOutcome(type: string): InvoiceOutcome | null {
  return Object.hasOwn(INVOICE_OUTCOMES, type)
    ? INVOICE_OUTCOMES[type as keyof typeof INVOICE_OUTCOMES]
    : null;
}

function lineDescription(key: keyof ResourceCaps, cents: number): string {
  const rate = EXTRA_USAGE_RATES_EUR[key];
  const quantity = (cents / (rate * 100)).toFixed(2);

  return `${LINES[key].name}: ${quantity} ${LINES[key].amount} at €${rate.toFixed(2)} per ${LINES[key].per}`;
}

function monthLabel(month: string): string {
  return new Date(
    Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 1),
  ).toLocaleDateString("en-GB", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

// Checkout saves the card on the subscription only, and a one-off invoice does not look there.
async function planCard(
  stripe: Stripe,
  subscriptionId: string | null,
): Promise<{ default_payment_method?: string }> {
  if (!subscriptionId) return {};
  const { default_payment_method: card } =
    await stripe.subscriptions.retrieve(subscriptionId);
  if (!card) return {};

  return { default_payment_method: typeof card === "string" ? card : card.id };
}

// Stripe is asked for the charge's invoice and lines first, so a retry adds only what is
// missing however long ago the first try was.
async function sendCharge(
  ctx: ActionCtx,
  chargeId: Id<"extraUsageCharges">,
): Promise<void> {
  const charge: PendingCharge | null = await ctx.runMutation(
    internal.extraUsageBilling.claimCharge,
    { chargeId: chargeId },
  );
  if (!charge) return;
  const customer = charge.stripeCustomerId;
  if (!customer) {
    console.error("Extra usage charge has no Stripe customer", chargeId);
    await ctx.runMutation(internal.extraUsageBilling.markVoid, {
      chargeId: chargeId,
    });

    return;
  }
  const stripe = stripeApi();
  const earlier = await stripe.invoices.list({
    customer: customer,
    created: { gte: Math.floor(charge.createdAt / 1000) - 60 },
    limit: 100,
  });
  const invoice =
    earlier.data.find(
      (candidate) => candidate.metadata?.extraUsageCharge === chargeId,
    ) ??
    (await stripe.invoices.create(
      {
        customer: customer,
        currency: "eur",
        description: `Extra usage, ${monthLabel(charge.month)}`,
        auto_advance: false,
        collection_method: "charge_automatically",
        pending_invoice_items_behavior: "exclude",
        // Empty: a customer's discount is for the plan, not for use past it.
        discounts: "",
        metadata: { extraUsageCharge: chargeId, month: charge.month },
        ...(await planCard(stripe, charge.stripeSubscriptionId)),
      },
      { idempotencyKey: `extra-usage-${chargeId}` },
    ));
  if (!invoice.id) throw new Error("Stripe returned an invoice without an id");
  if (invoice.status === "draft") {
    const lines = await stripe.invoiceItems.list({
      invoice: invoice.id,
      limit: 100,
    });
    const billed = new Set(lines.data.map((line) => line.metadata?.resource));
    for (const key of Object.keys(LINES) as Array<keyof ResourceCaps>) {
      if (charge.cents[key] <= 0 || billed.has(key)) continue;
      await stripe.invoiceItems.create(
        {
          customer: customer,
          invoice: invoice.id,
          amount: charge.cents[key],
          currency: "eur",
          description: lineDescription(key, charge.cents[key]),
          metadata: { extraUsageCharge: chargeId, resource: key },
        },
        { idempotencyKey: `extra-usage-${chargeId}-${key}` },
      );
    }
    await stripe.invoices.finalizeInvoice(invoice.id, { auto_advance: true });
  }
  await ctx.runMutation(internal.extraUsageBilling.markInvoiced, {
    chargeId: chargeId,
    stripeInvoiceId: invoice.id,
  });
}

// One owner's Stripe error must not stop the rest; the charge stays pending and is retried.
async function sendLogged(
  ctx: ActionCtx,
  chargeId: Id<"extraUsageCharges">,
): Promise<void> {
  try {
    await sendCharge(ctx, chargeId);
  } catch (error) {
    console.error("Extra usage charge was not sent", chargeId, error);
  }
}
