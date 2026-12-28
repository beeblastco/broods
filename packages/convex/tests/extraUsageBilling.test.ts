/// <reference types="vite/client" />
import type { FunctionReturnType } from "convex/server";
import { convexTest, type TestConvex } from "convex-test";
import Stripe from "stripe";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, components, internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { purgeUser } from "../model/cascade";
import {
  EXTRA_USAGE_EARLY_CHARGE_CENTS,
  extraUsagePaused,
} from "../model/extraUsage";
import { syncUserPlan } from "../model/orgBilling";
import { PLAN_LIMITS, type Plan } from "../model/planLimits";
import { DAYS_PER_MONTH, type UsageQuantities } from "../model/pricing";
import { addUsage } from "../model/usageMeter";
// The package exports no schema or test helper, so register its built schema from disk.
import stripeSchema from "../node_modules/@convex-dev/stripe/dist/component/schema.js";
import schema from "../schema";
import { stubCoreAccountDelete } from "./coreAccountDelete";

const PAYER = "auth_payer";
const CUSTOMER_ID = "cus_payer";
const WEBHOOK_SECRET = "whsec_extra_usage_test";
const PRO = PLAN_LIMITS.pro.caps;
const INCLUDED_EGRESS = PRO.egressGb;
// 3.2 hours and 20 GB past whatever Pro includes.
const SANDBOX_HOURS = PRO.sandboxHours + 3.2;
const STORED_GB = PRO.storageGb + 20;
const JAN_10 = Date.UTC(2027, 0, 10, 12);
const FEB_2 = Date.UTC(2027, 1, 2, 6);
const FEB_10 = Date.UTC(2027, 1, 10, 12);
const FEB_20 = Date.UTC(2027, 1, 20, 12);
const MAR_2 = Date.UTC(2027, 2, 2, 6);

interface FakeInvoice {
  id: string;
  object: "invoice";
  customer: string;
  status: string;
  created: number;
  metadata: Record<string, string>;
}

interface FakeLine {
  invoice: string;
  amount: number;
  currency: string;
  description: string;
  metadata: Record<string, string>;
}

// What Stripe holds: a call that throws after writing here is a crash on our side.
const stripe = vi.hoisted(() => ({
  invoices: [] as FakeInvoice[],
  lines: [] as FakeLine[],
  created: [] as Array<Record<string, unknown>>,
  finalized: [] as Array<{ id: string; params: unknown }>,
  failNext: null as "line" | "finalize" | null,
  planCards: {} as Record<string, string | null>,
}));

// Test prices, so a price change edits one table and the one test that pins it.
vi.mock("../model/extraUsageRates", () => ({
  EXTRA_USAGE_RATES_EUR: {
    sandboxHours: 0.2,
    hostedMcpHours: 0.1,
    storageGb: 0.05,
    egressGb: 0.1,
  },
}));

const caller = vi.hoisted(() => ({ authId: "auth_payer" }));

vi.mock("../auth", () => ({
  authKit: {
    getAuthUser: async () => ({
      id: caller.authId,
      email: `${caller.authId}@example.com`,
    }),
    registerRoutes: () => undefined,
  },
}));

// Real Stripe signs and verifies webhooks; only the calls this feature makes are stubbed.
vi.mock("stripe", async (importOriginal) => {
  const { default: RealStripe } =
    await importOriginal<typeof import("stripe")>();
  class TestStripe extends RealStripe {
    constructor(key: string) {
      super(key);
      Object.assign(this.invoices, {
        create: async (params: Record<string, unknown>) => {
          stripe.created.push(params);
          const invoice: FakeInvoice = {
            id: `in_${stripe.invoices.length + 1}`,
            object: "invoice",
            customer: String(params.customer),
            status: "draft",
            created: Math.floor(Date.now() / 1000),
            metadata: params.metadata as Record<string, string>,
          };
          stripe.invoices.push(invoice);

          return invoice;
        },
        list: async (params: { customer: string }) => ({
          data: stripe.invoices.filter(
            (invoice) => invoice.customer === params.customer,
          ),
        }),
        retrieve: async (id: string) => ({
          id: id,
          hosted_invoice_url: `https://invoice.test/${id}`,
        }),
        finalizeInvoice: async (id: string, params: unknown) => {
          if (stripe.failNext === "finalize") {
            stripe.failNext = null;
            throw new Error("connection lost");
          }
          const invoice = stripe.invoices.find((row) => row.id === id);
          if (invoice) invoice.status = "open";
          stripe.finalized.push({ id: id, params: params });

          return invoice;
        },
      });
      Object.assign(this.subscriptions, {
        retrieve: async (id: string) => ({
          id: id,
          default_payment_method: stripe.planCards[id] ?? null,
        }),
      });
      Object.assign(this.invoiceItems, {
        create: async (params: FakeLine) => {
          if (stripe.failNext === "line" && stripe.lines.length > 0) {
            stripe.failNext = null;
            throw new Error("connection lost");
          }
          stripe.lines.push(params);

          return params;
        },
        list: async (params: { invoice: string }) => ({
          data: stripe.lines.filter((line) => line.invoice === params.invoice),
        }),
      });
    }
  }

  return { default: TestStripe };
});

const modules = import.meta.glob("../**/*.ts");
const stripeModules = import.meta.glob(
  "../node_modules/@convex-dev/stripe/dist/component/**/*.js",
);

type T = TestConvex<typeof schema>;

type Bill = FunctionReturnType<typeof internal.account.bill.forStage>;

type Page = FunctionReturnType<
  typeof api.account.budget.extraUsageForActiveOrg
>;

interface SeededOrg {
  orgId: Id<"orgs">;
  accountId: Id<"accounts">;
}

beforeEach(() => {
  vi.stubEnv("BROODS_MANAGED_SERVICE", "true");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_extra_usage");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", WEBHOOK_SECRET);
  vi.stubEnv("BROODS_EXTRA_USAGE_FIRST_MONTH", "2027-02");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  stripe.invoices.length = 0;
  stripe.lines.length = 0;
  stripe.created.length = 0;
  stripe.finalized.length = 0;
  stripe.failNext = null;
  stripe.planCards = {};
  caller.authId = PAYER;
});

test("an owner with two organizations gets one invoice for the pooled part above the included amount", async () => {
  const t = await billingTest();
  const a = await seedOrg(t, PAYER, "pro", "A");
  const b = await seedOrg(t, PAYER, "pro", "B");
  await recordAt(t, FEB_10, a.accountId, { egressGb: 20 });
  await recordAt(t, FEB_10, b.accountId, { egressGb: INCLUDED_EGRESS - 5 });

  await sweepAt(t, MAR_2);

  const [charge] = await charges(t);
  expect(await charges(t)).toHaveLength(1);
  expect(charge).toMatchObject({
    ownerAuthId: PAYER,
    month: "2027-02",
    sequence: 1,
    status: "invoiced",
    stripeInvoiceId: "in_1",
    cents: { sandboxHours: 0, hostedMcpHours: 0, storageGb: 0, egressGb: 150 },
  });
  // Excluding pending items keeps a seat proration off this invoice, and this off the seat's.
  expect(stripe.created).toEqual([
    expect.objectContaining({
      customer: CUSTOMER_ID,
      currency: "eur",
      auto_advance: false,
      collection_method: "charge_automatically",
      pending_invoice_items_behavior: "exclude",
      discounts: "",
      metadata: { extraUsageCharge: charge._id, month: "2027-02" },
    }),
  ]);
  expect(stripe.created[0]).not.toHaveProperty("subscription");
  expect(stripe.lines).toEqual([
    expect.objectContaining({
      customer: CUSTOMER_ID,
      invoice: "in_1",
      amount: 150,
      currency: "eur",
      metadata: { extraUsageCharge: charge._id, resource: "egressGb" },
    }),
  ]);
  expect(stripe.lines[0].description).toContain("15.00 GB");
  expect(stripe.finalized).toEqual([
    { id: "in_1", params: { auto_advance: true } },
  ]);
});

test("the invoice is collected from the card the plan is paid with", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await t.run(async (ctx) => {
    await ctx.runMutation(components.stripe.private.handleSubscriptionCreated, {
      stripeSubscriptionId: "sub_payer",
      stripeCustomerId: CUSTOMER_ID,
      status: "active",
      currentPeriodEnd: MAR_2,
      cancelAtPeriodEnd: false,
      quantity: 1,
      priceId: "price_pro",
      metadata: { userId: PAYER },
    });
  });
  stripe.planCards.sub_payer = "pm_plan";
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 15 });

  await sweepAt(t, MAR_2);

  expect(stripe.created).toEqual([
    expect.objectContaining({ default_payment_method: "pm_plan" }),
  ]);
});

test("an owner whose plan names no card leaves the choice of card to Stripe", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 15 });

  await sweepAt(t, MAR_2);

  expect(stripe.created).toHaveLength(1);
  expect(stripe.created[0]).not.toHaveProperty("default_payment_method");
});

test("each resource is its own line at its own price", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  const hour = 3600;
  await recordAt(t, FEB_10, accountId, {
    // The default 1 vCPU / 2 GB size.
    sandboxVcpuSeconds: SANDBOX_HOURS * hour,
    sandboxGbSeconds: SANDBOX_HOURS * hour * 2,
    egressGb: INCLUDED_EGRESS + 4.5,
  });
  // 28 daily snapshots of the same size, all month.
  await recordAt(t, FEB_10, accountId, {
    storageGbMonths: (STORED_GB / DAYS_PER_MONTH) * 28,
  });

  await sweepAt(t, MAR_2);

  expect(
    Object.fromEntries(
      stripe.lines.map((line) => [line.metadata.resource, line.amount]),
    ),
  ).toEqual({ sandboxHours: 64, storageGb: 100, egressGb: 45 });
  // The names are the website's: sandbox time, hosted MCP time, file downloads, files.
  expect(
    Object.fromEntries(
      stripe.lines.map((line) => [line.metadata.resource, line.description]),
    ),
  ).toEqual({
    sandboxHours:
      "Extra sandbox time: 3.20 h at €0.20 per hour of 1 CPU and 2 GB of memory",
    storageGb:
      "Extra files, the month's average size: 20.00 GB at €0.05 per GB per month",
    egressGb: "Extra file downloads: 4.50 GB at €0.10 per GB",
  });
});

test("a Hobby owner is never charged, however much the meter holds", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "free", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: 1_000 });

  await sweepAt(t, FEB_20);
  await sweepAt(t, MAR_2);

  expect(await charges(t)).toEqual([]);
  expect(stripe.created).toEqual([]);
});

test("use from before the first charged month is never charged", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, JAN_10, accountId, { egressGb: 1_000 });

  await sweepAt(t, JAN_10);
  await sweepAt(t, FEB_2);

  expect(await charges(t)).toEqual([]);
  expect(stripe.created).toEqual([]);
});

test("nobody is charged while the first charged month is not set", async () => {
  vi.stubEnv("BROODS_EXTRA_USAGE_FIRST_MONTH", "");
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: 1_000 });

  await sweepAt(t, FEB_20);
  await sweepAt(t, MAR_2);
  stubCoreAccountDelete(t);
  vi.useFakeTimers({ now: MAR_2 });
  await t.run(async (ctx) => await syncUserPlan(ctx, PAYER));
  await t.run(async (ctx) => await purgeUser(ctx, await ownerRow(ctx)));
  vi.useRealTimers();

  expect(await charges(t)).toEqual([]);
  expect(stripe.created).toEqual([]);
});

test("unbilled extra at the early charge amount is charged early, and the month's close bills only the rest", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  // The test price of egress is 10 cents per GB.
  const earlyGb = EXTRA_USAGE_EARLY_CHARGE_CENTS / 10;
  const early = EXTRA_USAGE_EARLY_CHARGE_CENTS + 1_000;
  await recordAt(t, FEB_10, accountId, {
    egressGb: INCLUDED_EGRESS + earlyGb - 1,
  });
  await sweepAt(t, FEB_10);
  expect(await charges(t)).toEqual([]);

  await recordAt(t, FEB_10, accountId, { egressGb: 101 });
  await sweepAt(t, FEB_10);
  expect((await charges(t)).map(centsOf)).toEqual([early]);

  await recordAt(t, FEB_20, accountId, { egressGb: 100 });
  await sweepAt(t, FEB_20);
  expect((await charges(t)).map(centsOf)).toEqual([early]);

  await sweepAt(t, MAR_2);
  expect(
    (await charges(t)).map((charge) => [charge.sequence, centsOf(charge)]),
  ).toEqual([
    [1, early],
    [2, 1_000],
  ]);
  expect(stripe.lines.map((line) => line.amount)).toEqual([early, 1_000]);
});

test("closing a month twice makes one invoice", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 15 });

  await sweepAt(t, MAR_2);
  await sweepAt(t, MAR_2 + 60 * 60 * 1000);
  await sweepAt(t, MAR_2 + 24 * 60 * 60 * 1000);

  expect(await charges(t)).toHaveLength(1);
  expect(stripe.created).toHaveLength(1);
  expect(stripe.lines).toHaveLength(1);
});

test("an extra under Stripe's smallest charge is left unbilled", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 4.9 });

  await sweepAt(t, MAR_2);

  expect(await charges(t)).toEqual([]);
});

test("a crash after Stripe took the invoice and before our row was written does not charge twice", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 15 });
  stripe.failNext = "finalize";

  await sweepAt(t, MAR_2);
  expect((await charges(t)).map((charge) => charge.status)).toEqual([
    "pending",
  ]);
  expect(stripe.invoices.map((invoice) => invoice.status)).toEqual(["draft"]);

  // Long past Stripe's 24 hour memory of a request key.
  await sweepAt(t, MAR_2 + 3 * 24 * 60 * 60 * 1000);

  expect(await charges(t)).toMatchObject([
    { status: "invoiced", stripeInvoiceId: "in_1" },
  ]);
  expect(stripe.created).toHaveLength(1);
  expect(stripe.lines.map((line) => line.amount)).toEqual([150]);
  expect(stripe.invoices.map((invoice) => invoice.status)).toEqual(["open"]);
});

test("a retry bills the customer of the first try, even when the plan has ended since", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await filePlan(t, "sub_old", "cus_old", "canceled");
  await filePlan(t, "sub_live", "cus_live", "active");
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 15 });
  stripe.failNext = "finalize";
  await sweepAt(t, MAR_2);
  expect(stripe.created.map((invoice) => invoice.customer)).toEqual([
    "cus_live",
  ]);

  await filePlan(t, "sub_live", "cus_live", "canceled");
  await t.run(async (ctx) => await syncUserPlan(ctx, PAYER));
  await sweepAt(t, MAR_2 + 3 * 24 * 60 * 60 * 1000);

  expect(stripe.created).toHaveLength(1);
  expect(await charges(t)).toMatchObject([
    {
      status: "invoiced",
      stripeInvoiceId: "in_1",
      stripeCustomerId: "cus_live",
    },
  ]);
});

test("a self-hosted install charges nobody who leaves Pro, even with a first month set", async () => {
  vi.stubEnv("BROODS_MANAGED_SERVICE", "false");
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 15 });

  vi.useFakeTimers({ now: FEB_20 });
  await t.run(async (ctx) => await syncUserPlan(ctx, PAYER));
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.useRealTimers();

  expect(await charges(t)).toEqual([]);
});

test("a try that fails goes to the back of the retry queue, so it cannot starve later charges", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 15 });
  stripe.failNext = "finalize";
  await sweepAt(t, MAR_2);
  const later = MAR_2 + 60 * 60 * 1000;
  stripe.failNext = "finalize";

  await sweepAt(t, later);

  expect(await charges(t)).toMatchObject([
    { status: "pending", updatedAt: later },
  ]);
});

test("with the first charged month taken away again, a charge not yet at Stripe is not sent", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 15 });
  stripe.failNext = "finalize";
  await sweepAt(t, MAR_2);
  expect(stripe.finalized).toEqual([]);

  vi.stubEnv("BROODS_EXTRA_USAGE_FIRST_MONTH", "");
  await sweepAt(t, MAR_2 + 60 * 60 * 1000);
  expect(stripe.finalized).toEqual([]);
  // It goes to the back of the retry queue, so rows like it cannot hold up charged months.
  expect(await charges(t)).toMatchObject([
    { status: "pending", updatedAt: MAR_2 + 60 * 60 * 1000 },
  ]);

  vi.stubEnv("BROODS_EXTRA_USAGE_FIRST_MONTH", "2027-02");
  await sweepAt(t, MAR_2 + 2 * 60 * 60 * 1000);
  expect(stripe.finalized).toHaveLength(1);
});

test("a charge still waiting when its owner is listed as unlimited is dropped, not sent", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 15 });
  stripe.failNext = "finalize";
  await sweepAt(t, MAR_2);

  vi.stubEnv("BROODS_UNLIMITED_OWNERS", PAYER);
  await sweepAt(t, MAR_2 + 60 * 60 * 1000);

  expect(stripe.finalized).toEqual([]);
  expect((await charges(t)).map((charge) => charge.status)).toEqual(["void"]);
});

test("use made while listed as unlimited is not billed after the owner is taken off the list", async () => {
  vi.stubEnv("BROODS_UNLIMITED_OWNERS", PAYER);
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 600 });

  vi.stubEnv("BROODS_UNLIMITED_OWNERS", "");
  await recordAt(t, FEB_20, accountId, { egressGb: INCLUDED_EGRESS + 15 });
  await sweepAt(t, MAR_2);

  expect((await charges(t)).map(centsOf)).toEqual([150]);
});

test("a crash between two lines adds only the missing line on the retry", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_10, accountId, {
    egressGb: INCLUDED_EGRESS + 15,
    storageGbMonths: (STORED_GB / DAYS_PER_MONTH) * 28,
  });
  stripe.failNext = "line";

  await sweepAt(t, MAR_2);
  expect(stripe.lines).toHaveLength(1);

  await sweepAt(t, MAR_2 + 3 * 24 * 60 * 60 * 1000);

  expect(stripe.created).toHaveLength(1);
  expect(
    Object.fromEntries(
      stripe.lines.map((line) => [line.metadata.resource, line.amount]),
    ),
  ).toEqual({ egressGb: 150, storageGb: 100 });
  expect(stripe.lines).toHaveLength(2);
  expect(await charges(t)).toMatchObject([{ status: "invoiced" }]);
});

test("an owner who leaves Pro mid-month is charged for the extra so far, and not again at the close", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 15 });

  vi.useFakeTimers({ now: FEB_20 });
  // No paid subscription is on file, which is what a cancellation leaves.
  await t.run(async (ctx) => await syncUserPlan(ctx, PAYER));
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.useRealTimers();

  expect(await charges(t)).toMatchObject([
    { month: "2027-02", status: "invoiced", cents: { egressGb: 150 } },
  ]);

  // Use metered after the downgrade, such as a sandbox that was still running.
  await recordAt(t, FEB_20, accountId, { egressGb: 200 });
  await sweepAt(t, MAR_2);

  expect(await charges(t)).toHaveLength(1);
  expect(stripe.created).toHaveLength(1);
});

test("use made on Hobby does not count against what Pro includes after an upgrade", async () => {
  const t = await billingTest();
  const { accountId, orgId } = await seedOrg(t, PAYER, "free", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: 10 });
  await upgrade(t, orgId);
  await recordAt(t, FEB_20, accountId, { egressGb: INCLUDED_EGRESS });
  await sweepAt(t, FEB_20);
  await sweepAt(t, MAR_2);
  expect(await charges(t)).toEqual([]);

  await recordAt(t, MAR_2, accountId, { egressGb: INCLUDED_EGRESS + 10 });
  await sweepAt(t, MAR_2 + 31 * 24 * 60 * 60 * 1000);

  expect((await charges(t)).map(centsOf)).toEqual([100]);
});

test("use made on Hobby in an earlier month is never billed after an upgrade", async () => {
  const t = await billingTest();
  const { accountId, orgId } = await seedOrg(t, PAYER, "free", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 15 });
  await upgrade(t, orgId);

  await sweepAt(t, MAR_2);

  expect(await charges(t)).toEqual([]);
  expect(stripe.created).toEqual([]);
});

test("after an upgrade only use made on Pro is billed, however far over the Hobby use was", async () => {
  const t = await billingTest();
  const { accountId, orgId } = await seedOrg(t, PAYER, "free", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 600 });
  await upgrade(t, orgId);
  await sweepAt(t, FEB_10);
  expect(await charges(t)).toEqual([]);

  await recordAt(t, FEB_20, accountId, { egressGb: INCLUDED_EGRESS + 15 });
  await sweepAt(t, MAR_2);

  expect((await charges(t)).map(centsOf)).toEqual([150]);
});

test("Pro, then Hobby, then Pro again in one month bills each Pro stretch and nothing of the Hobby one", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_2, accountId, { egressGb: INCLUDED_EGRESS + 15 });

  vi.useFakeTimers({ now: FEB_10 });
  await t.run(async (ctx) => await syncUserPlan(ctx, PAYER));
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.useRealTimers();
  expect((await charges(t)).map(centsOf)).toEqual([150]);

  await recordAt(t, FEB_10, accountId, { egressGb: 100 });
  await filePlan(t, "sub_again", "cus_again", "active");
  await t.run(async (ctx) => await syncUserPlan(ctx, PAYER));
  await t.run(async (ctx) => await syncUserPlan(ctx, PAYER));
  await recordAt(t, FEB_20, accountId, { egressGb: 20 });
  await sweepAt(t, MAR_2);

  expect((await charges(t)).map(centsOf)).toEqual([150, 200]);
});

test("use on Pro inside the included amount stays free when Hobby use follows and the owner comes back", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_2, accountId, { egressGb: INCLUDED_EGRESS - 5 });
  await leavePro(t, FEB_10);
  await recordAt(t, FEB_10, accountId, { egressGb: 50 });
  await filePlan(t, "sub_again", "cus_again", "active");
  await t.run(async (ctx) => await syncUserPlan(ctx, PAYER));

  await sweepAt(t, FEB_20);
  await sweepAt(t, MAR_2);

  expect(await charges(t)).toEqual([]);
});

test("an owner who comes back to Pro pays only for the Pro use past the included amount", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_2, accountId, { egressGb: INCLUDED_EGRESS + 10 });
  await leavePro(t, FEB_10);
  expect((await charges(t)).map(centsOf)).toEqual([100]);

  await recordAt(t, FEB_10, accountId, { egressGb: 50 });
  await filePlan(t, "sub_again", "cus_again", "active");
  await t.run(async (ctx) => await syncUserPlan(ctx, PAYER));
  await recordAt(t, FEB_20, accountId, { egressGb: 5 });
  await sweepAt(t, MAR_2);

  expect((await charges(t)).map(centsOf)).toEqual([100, 50]);
});

test("deleting the owner opens the charge for unbilled extra before the totals are deleted", async () => {
  const t = await billingTest();
  stubCoreAccountDelete(t);
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 15 });

  vi.useFakeTimers({ now: FEB_20 });
  await t.run(async (ctx) => await purgeUser(ctx, await ownerRow(ctx)));
  vi.useRealTimers();

  expect(
    await t.run(async (ctx) => await ctx.db.query("usagePools").collect()),
  ).toEqual([]);
  expect(await charges(t)).toMatchObject([
    { ownerAuthId: PAYER, month: "2027-02", cents: { egressGb: 150 } },
  ]);
});

test("deleting a Hobby owner charges nothing, even with downloads past what Pro includes", async () => {
  const t = await billingTest();
  stubCoreAccountDelete(t);
  const { accountId } = await seedOrg(t, PAYER, "free", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 15 });

  vi.useFakeTimers({ now: FEB_20 });
  await t.run(async (ctx) => await purgeUser(ctx, await ownerRow(ctx)));
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.useRealTimers();

  expect(await charges(t)).toEqual([]);
  expect(stripe.created).toEqual([]);
});

test("the bill counts as invoiced only what Stripe has an invoice for", async () => {
  const t = await billingTest();
  const org = await seedOrg(t, PAYER, "pro", "A");
  await seedStage(t, org);
  await recordAt(t, FEB_10, org.accountId, { egressGb: INCLUDED_EGRESS + 600 });
  stripe.failNext = "finalize";
  await sweepAt(t, FEB_10);
  expect((await charges(t)).map((charge) => charge.status)).toEqual([
    "pending",
  ]);

  const pending = await billAt(t, org.accountId, FEB_20);
  await sweepAt(t, FEB_20);
  const invoiced = await billAt(t, org.accountId, FEB_20);

  expect(pending?.extraUsage).toMatchObject({ soFarEur: 60, billedEur: 0 });
  expect(invoiced?.extraUsage).toMatchObject({ soFarEur: 60, billedEur: 60 });
});

test("a declined card pauses extra usage until the invoice is paid, and a late failure does not pause it again", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 15 });
  await sweepAt(t, MAR_2);
  const [charge] = await charges(t);
  expect(await paused(t)).toBe(false);

  await deliver(t, "invoice.payment_failed", charge._id);
  expect(await paused(t)).toBe(true);
  expect((await charges(t))[0].status).toBe("failed");

  await deliver(t, "invoice.paid", charge._id);
  expect(await paused(t)).toBe(false);
  expect((await charges(t))[0].status).toBe("paid");

  await deliver(t, "invoice.payment_failed", charge._id);
  expect(await paused(t)).toBe(false);
});

test("core is told extra usage is on for Pro, paused after a declined charge and off for Hobby", async () => {
  const t = await billingTest();
  const pro = await seedOrg(t, PAYER, "pro", "A");
  const hobby = await seedOrg(t, "auth_hobby", "free", "H");
  await recordAt(t, FEB_10, pro.accountId, { egressGb: INCLUDED_EGRESS + 15 });
  await sweepAt(t, MAR_2);
  const [charge] = await charges(t);

  expect(await extraUsageOf(t, pro.accountId)).toBe("on");
  expect(await extraUsageOf(t, hobby.accountId)).toBe("off");

  await deliver(t, "invoice.payment_failed", charge._id);
  expect(await extraUsageOf(t, pro.accountId)).toBe("paused");

  await deliver(t, "invoice.paid", charge._id);
  expect(await extraUsageOf(t, pro.accountId)).toBe("on");
});

test("core is told extra usage is off for Pro until a first charged month is set", async () => {
  const t = await billingTest();
  const pro = await seedOrg(t, PAYER, "pro", "A");

  vi.stubEnv("BROODS_EXTRA_USAGE_FIRST_MONTH", "");
  const unset = await extraUsageOf(t, pro.accountId);
  vi.stubEnv("BROODS_EXTRA_USAGE_FIRST_MONTH", "next month");
  const malformed = await extraUsageOf(t, pro.accountId);
  vi.stubEnv("BROODS_EXTRA_USAGE_FIRST_MONTH", "2027-13");
  const noSuchMonth = await extraUsageOf(t, pro.accountId);
  vi.stubEnv("BROODS_EXTRA_USAGE_FIRST_MONTH", "2031-01");
  const farAhead = await extraUsageOf(t, pro.accountId);

  expect([unset, malformed, noSuchMonth, farAhead]).toEqual([
    "off",
    "off",
    "off",
    "on",
  ]);
});

test("the bill shows what this month's extra usage costs so far and what is already invoiced", async () => {
  const t = await billingTest();
  const org = await seedOrg(t, PAYER, "pro", "A");
  await seedStage(t, org);
  await recordAt(t, FEB_10, org.accountId, { egressGb: INCLUDED_EGRESS + 600 });
  await sweepAt(t, FEB_10);
  await recordAt(t, FEB_20, org.accountId, { egressGb: 100 });

  const bill = await billAt(t, org.accountId, FEB_20);

  expect(bill?.extraUsage).toEqual({
    state: "on",
    soFarEur: 70,
    billedEur: 60,
  });
  expect(extraOf(bill)).toEqual({
    sandboxHours: [0, 0.2],
    hostedMcpHours: [0, 0.1],
    storageGb: [0, 0.05],
    egressGb: [70, 0.1],
  });
});

test("the bill names no price for extra usage on Hobby or before the first charged month", async () => {
  const t = await billingTest();
  const hobby = await seedOrg(t, "auth_hobby", "free", "H");
  const pro = await seedOrg(t, PAYER, "pro", "A");
  await seedStage(t, hobby);
  await seedStage(t, pro);
  await recordAt(t, JAN_10, pro.accountId, { egressGb: INCLUDED_EGRESS + 600 });
  const free = { state: "on", soFarEur: 0, billedEur: 0 };
  const noPrice = {
    sandboxHours: [0, null],
    hostedMcpHours: [0, null],
    storageGb: [0, null],
    egressGb: [0, null],
  };

  const beforeStart = await billAt(t, pro.accountId, JAN_10);
  const onHobby = await billAt(t, hobby.accountId, FEB_10);

  expect(beforeStart?.extraUsage).toEqual(free);
  expect(extraOf(beforeStart)).toEqual(noPrice);
  expect(onHobby?.extraUsage).toEqual({ ...free, state: "off" });
  expect(extraOf(onHobby)).toEqual(noPrice);
});

test("the bill counts only use made on Pro against Pro's included amounts", async () => {
  const t = await billingTest();
  const org = await seedOrg(t, PAYER, "free", "A");
  await seedStage(t, org);
  await recordAt(t, FEB_10, org.accountId, { egressGb: 12 });
  await upgrade(t, org.orgId);
  await recordAt(t, FEB_10, org.accountId, { egressGb: 6 });

  const bill = await billAt(t, org.accountId, FEB_20);

  expect(
    bill?.limits.find((limit) => limit.resource === "egressGb"),
  ).toMatchObject({ used: 6, cap: INCLUDED_EGRESS });
});

test("the Billing page is told the extra per resource, the early charge and its day, and when the rest is charged", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 600 });
  await sweepAt(t, FEB_10);
  await recordAt(t, FEB_20, accountId, {
    egressGb: 100,
    sandboxVcpuSeconds: SANDBOX_HOURS * 3600,
    sandboxGbSeconds: SANDBOX_HOURS * 3600 * 2,
  });

  const extra = await pageAt(t, FEB_20);

  expect(extra).toMatchObject({
    state: "on",
    charged: true,
    firstMonth: "2027-02",
    cents: {
      sandboxHours: 64,
      hostedMcpHours: 0,
      storageGb: 0,
      egressGb: 7_000,
    },
    ratesEur: {
      sandboxHours: 0.2,
      hostedMcpHours: 0.1,
      storageGb: 0.05,
      egressGb: 0.1,
    },
    earlyChargeCents: EXTRA_USAGE_EARLY_CHARGE_CENTS,
    charges: [{ cents: 6_000, day: "2027-02-10", status: "invoiced" }],
    closesOn: "2027-03-02",
    unpaid: [],
  });
  expect(extra?.quantities.egressGb).toBe(700);
  expect(extra?.quantities.sandboxHours).toBeCloseTo(3.2);
});

test("before the first charged month the Billing page is told the start, the extra use and no amount", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, JAN_10, accountId, { egressGb: INCLUDED_EGRESS + 600 });

  const january = await pageAt(t, JAN_10);
  vi.stubEnv("BROODS_EXTRA_USAGE_FIRST_MONTH", "");
  const unset = await pageAt(t, JAN_10);

  expect(january).toMatchObject({
    state: "on",
    charged: false,
    firstMonth: "2027-02",
    quantities: { egressGb: 600 },
    cents: { sandboxHours: 0, hostedMcpHours: 0, storageGb: 0, egressGb: 0 },
    charges: [],
    closesOn: "2027-02-02",
  });
  expect(unset).toMatchObject({
    state: "off",
    charged: false,
    firstMonth: null,
  });
});

test("an unpaid charge and the charges' days are shown to the owner, not to a member", async () => {
  const t = await billingTest();
  const { accountId, orgId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 15 });
  await sweepAt(t, MAR_2);
  await deliver(t, "invoice.payment_failed", (await charges(t))[0]?._id);
  await t.run(async (ctx) => {
    const memberId = await ctx.db.insert("users", {
      authId: "auth_member",
      email: "member@example.com",
      name: "member",
      plan: "free",
      activeOrgId: orgId,
    });
    await ctx.db.insert("orgMembers", {
      orgId: orgId,
      userId: memberId,
      role: "admin",
      createdAt: JAN_10,
    });
  });

  const owner = await pageAt(t, FEB_20, "2027-02");
  caller.authId = "auth_member";
  const member = await pageAt(t, FEB_20, "2027-02");

  expect(owner).toMatchObject({
    state: "paused",
    charges: [{ cents: 150, day: "2027-03-02", status: "failed" }],
    unpaid: [{ month: "2027-02", cents: 150 }],
  });
  expect(owner?.cents.egressGb).toBe(150);
  expect(member).toMatchObject({
    state: "paused",
    cents: { sandboxHours: 0, hostedMcpHours: 0, storageGb: 0, egressGb: 0 },
    charges: [],
    unpaid: [],
  });
});

test("a self-hosted install is told extra usage is off", async () => {
  vi.stubEnv("BROODS_MANAGED_SERVICE", "false");
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 600 });

  expect(await pageAt(t, FEB_20)).toMatchObject({
    state: "off",
    charged: false,
    quantities: { egressGb: 0 },
    cents: { egressGb: 0 },
    charges: [],
  });
});

test("an owner listed as unlimited is never charged, and their page shows extra usage off", async () => {
  vi.stubEnv("BROODS_UNLIMITED_OWNERS", `auth_other, ${PAYER}`);
  const t = await billingTest();
  stubCoreAccountDelete(t);
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 600 });

  await sweepAt(t, FEB_10);
  await sweepAt(t, MAR_2);
  vi.useFakeTimers({ now: MAR_2 });
  await t.run(async (ctx) => await syncUserPlan(ctx, PAYER));
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.useRealTimers();

  expect(await charges(t)).toEqual([]);
  expect(stripe.created).toEqual([]);
  expect(await pageAt(t, FEB_20)).toMatchObject({
    state: "off",
    charged: false,
    cents: { egressGb: 0 },
  });

  vi.useFakeTimers({ now: MAR_2 });
  await t.run(async (ctx) => await purgeUser(ctx, await ownerRow(ctx)));
  vi.useRealTimers();

  expect(await charges(t)).toEqual([]);
});

test("the owner gets the page of the oldest unpaid invoice, and nobody else gets one", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 15 });
  await sweepAt(t, MAR_2);
  await recordAt(t, MAR_2, accountId, { egressGb: INCLUDED_EGRESS + 600 });
  await sweepAt(t, MAR_2);
  const [february, march] = await charges(t);
  await deliver(
    t,
    "invoice.payment_failed",
    march?._id,
    march?.stripeInvoiceId,
  );

  const onlyMarch = await t.action(api.stripe.extraUsageInvoiceUrl, {});
  await deliver(
    t,
    "invoice.payment_failed",
    february?._id,
    february?.stripeInvoiceId,
  );
  const oldestFirst = await t.action(api.stripe.extraUsageInvoiceUrl, {});
  caller.authId = "auth_other";

  expect(onlyMarch.url).toBe(`https://invoice.test/${march?.stripeInvoiceId}`);
  expect(oldestFirst.url).toBe(
    `https://invoice.test/${february?.stripeInvoiceId}`,
  );
  await expect(t.action(api.stripe.extraUsageInvoiceUrl, {})).rejects.toThrow(
    "No extra usage invoice is unpaid",
  );
});

test("an owner listed as unlimited after a failed payment is not paused, and their bill shows no extra", async () => {
  const t = await billingTest();
  const org = await seedOrg(t, PAYER, "pro", "A");
  await seedStage(t, org);
  await recordAt(t, FEB_10, org.accountId, { egressGb: INCLUDED_EGRESS + 600 });
  await sweepAt(t, FEB_10);
  await deliver(t, "invoice.payment_failed", (await charges(t))[0]?._id);
  expect(await extraUsageOf(t, org.accountId)).toBe("paused");

  vi.stubEnv("BROODS_UNLIMITED_OWNERS", PAYER);
  const budget = await t.query(internal.account.budget.get, {
    accountId: org.accountId,
  });
  const bill = await billAt(t, org.accountId, FEB_20);

  expect(budget).toMatchObject({ enforced: false, extraUsage: "off" });
  expect(bill?.extraUsage).toEqual({ state: "off", soFarEur: 0, billedEur: 0 });
  expect(extraOf(bill).egressGb).toEqual([0, null]);
});

test("an invoice of another kind changes no charge", async () => {
  const t = await billingTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await recordAt(t, FEB_10, accountId, { egressGb: INCLUDED_EGRESS + 15 });
  await sweepAt(t, MAR_2);

  await deliver(t, "invoice.payment_failed", undefined);

  expect((await charges(t))[0].status).toBe("invoiced");
  expect(await paused(t)).toBe(false);
});

async function billingTest(): Promise<T> {
  const t = convexTest(schema, modules);
  t.registerComponent("stripe", stripeSchema, stripeModules);
  await t.run(async (ctx) => {
    await ctx.runMutation(components.stripe.public.createOrUpdateCustomer, {
      stripeCustomerId: CUSTOMER_ID,
      metadata: { userId: PAYER },
    });
  });

  return t;
}

function centsOf(charge: Doc<"extraUsageCharges">): number {
  return Object.values(charge.cents).reduce((sum, cents) => sum + cents, 0);
}

async function charges(t: T): Promise<Array<Doc<"extraUsageCharges">>> {
  return await t.run(
    async (ctx) => await ctx.db.query("extraUsageCharges").collect(),
  );
}

async function deliver(
  t: T,
  type: string,
  chargeId: string | undefined,
  invoiceId = "in_1",
): Promise<void> {
  const payload = JSON.stringify({
    id: `evt_${type}_${Math.random()}`,
    object: "event",
    type: type,
    data: {
      object: {
        id: invoiceId,
        object: "invoice",
        customer: CUSTOMER_ID,
        status: type === "invoice.paid" ? "paid" : "open",
        amount_due: 150,
        amount_paid: type === "invoice.paid" ? 150 : 0,
        created: Math.floor(MAR_2 / 1000),
        metadata: chargeId ? { extraUsageCharge: chargeId } : {},
      },
    },
  });
  const signature = await new Stripe(
    "sk_test_extra_usage",
  ).webhooks.generateTestHeaderStringAsync({
    payload: payload,
    secret: WEBHOOK_SECRET,
  });
  const response = await t.fetch("/stripe/webhook", {
    method: "POST",
    headers: { "stripe-signature": signature },
    body: payload,
  });

  expect(response.status).toBe(200);
}

async function billAt(
  t: T,
  accountId: Id<"accounts">,
  now: number,
): Promise<Bill> {
  vi.useFakeTimers({ now: now });
  const bill = await t.query(internal.account.bill.forStage, {
    accountId: accountId,
    project: "support",
    stage: "development",
  });
  vi.useRealTimers();

  return bill;
}

function extraOf(bill: Bill): Record<string, [number, number | null]> {
  return Object.fromEntries(
    (bill?.limits ?? []).map((limit) => [
      limit.resource,
      [limit.extraEur, limit.extraRateEur],
    ]),
  );
}

async function extraUsageOf(
  t: T,
  accountId: Id<"accounts">,
): Promise<string | undefined> {
  return (await t.query(internal.account.budget.get, { accountId: accountId }))
    ?.extraUsage;
}

async function filePlan(
  t: T,
  subscriptionId: string,
  customerId: string,
  status: "active" | "canceled",
): Promise<void> {
  await t.run(async (ctx) => {
    const plan = {
      stripeSubscriptionId: subscriptionId,
      stripeCustomerId: customerId,
      status: status,
      currentPeriodEnd: MAR_2,
      cancelAtPeriodEnd: false,
      quantity: 1,
      priceId: "price_pro",
      metadata: { userId: PAYER },
    };
    await ctx.runMutation(
      components.stripe.private.handleSubscriptionCreated,
      plan,
    );
    await ctx.runMutation(
      components.stripe.private.handleSubscriptionUpdated,
      plan,
    );
  });
}

// No paid subscription is on file, which is what a cancellation leaves.
async function leavePro(t: T, now: number): Promise<void> {
  vi.useFakeTimers({ now: now });
  await t.run(async (ctx) => await syncUserPlan(ctx, PAYER));
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.useRealTimers();
}

async function ownerRow(
  ctx: Parameters<Parameters<T["run"]>[0]>[0],
): Promise<Doc<"users">> {
  const user = await ctx.db
    .query("users")
    .withIndex("by_authId", (q) => q.eq("authId", PAYER))
    .unique();
  if (!user) throw new Error("the owner is not seeded");

  return user;
}

async function pageAt(t: T, now: number, month?: string): Promise<Page> {
  vi.useFakeTimers({ now: now });
  const page = await t.query(
    api.account.budget.extraUsageForActiveOrg,
    month ? { month: month } : {},
  );
  vi.useRealTimers();

  return page;
}

async function paused(t: T): Promise<boolean> {
  return await t.run(async (ctx) => await extraUsagePaused(ctx, PAYER));
}

async function recordAt(
  t: T,
  at: number,
  accountId: Id<"accounts">,
  usage: Partial<UsageQuantities>,
): Promise<void> {
  await t.run(async (ctx) => await addUsage(ctx, accountId, usage, at));
}

async function seedOrg(
  t: T,
  owner: string,
  plan: Plan,
  name: string,
): Promise<SeededOrg> {
  return await t.run(async (ctx) => {
    const existing = await ctx.db
      .query("users")
      .withIndex("by_authId", (q) => q.eq("authId", owner))
      .unique();
    const ownerId =
      existing?._id ??
      (await ctx.db.insert("users", {
        authId: owner,
        email: `${owner}@example.com`,
        name: owner,
        plan: plan,
      }));
    const orgId = await ctx.db.insert("orgs", {
      name: name,
      slug: name.toLowerCase(),
      ownerAuthId: owner,
      plan: plan,
      createdAt: JAN_10,
    });
    await ctx.db.insert("orgMembers", {
      orgId: orgId,
      userId: ownerId,
      role: "owner",
      createdAt: JAN_10,
    });
    await ctx.db.patch(ownerId, { activeOrgId: orgId });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: name.toLowerCase(),
      secretHash: `hash-${name}`,
      status: "active",
      createdAt: JAN_10,
      updatedAt: JAN_10,
    });

    return { orgId: orgId, accountId: accountId };
  });
}

async function seedStage(t: T, org: SeededOrg): Promise<void> {
  await t.run(async (ctx) => {
    const authId = (await ctx.db.get(org.orgId))?.ownerAuthId ?? PAYER;
    const projectId = await ctx.db.insert("projects", {
      authId: authId,
      orgId: org.orgId,
      name: "support",
      slug: "support",
      updatedAt: JAN_10,
    });
    const stageId = await ctx.db.insert("stages", {
      authId: authId,
      projectId: projectId,
      name: "development",
      kind: "development",
      isDefault: true,
      updatedAt: JAN_10,
    });
    await ctx.db.insert("agentDeployments", {
      authId: authId,
      accountId: org.accountId,
      projectId: projectId,
      stageId: stageId,
      status: "active",
      endpointId: `stage-${org.accountId}`,
      projectSlug: "support",
      stageSlug: "development",
      apiKeyHash: `key-${org.accountId}`,
      keyHint: "bsk_…abcd",
      apiKeyCiphertext: "ct",
      apiKeyIv: "iv",
      apiKeyTag: "tag",
      updatedAt: JAN_10,
    });
  });
}

async function upgrade(t: T, orgId: Id<"orgs">): Promise<void> {
  await t.run(async (ctx) => {
    const user = await ownerRow(ctx);
    await ctx.db.patch(user._id, { plan: "pro" });
    await ctx.db.patch(orgId, { plan: "pro" });
  });
}

async function sweepAt(t: T, now: number): Promise<void> {
  vi.useFakeTimers({ now: now });
  await t.action(internal.extraUsageBilling.sweep, {});
  vi.useRealTimers();
}
