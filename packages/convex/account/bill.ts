import { v } from "convex/values";
import { internalQuery } from "../_generated/server";
import { monthCostForEndpoints } from "../logs";
import {
  chargesExtraUsage,
  EXTRA_USAGE_RATES_EUR,
  extraUsageState,
  sumCents,
} from "../model/extraUsage";
import { dueCharge } from "../model/extraUsageCharges";
import { limitForecast, monthPace } from "../model/monthForecast";
import { UNIT_PRICE_EUR } from "../model/orgBilling";
import { accountOrg } from "../model/planLimits";
import { resolveProjectStage } from "../model/projectScope";
import { activeDeployment } from "../model/usageEndpoints";
import { budgetUsage } from "../model/usageMeter";
import { planValidator } from "../schema";

const billValidator = v.object({
  month: v.string(),
  enforced: v.boolean(),
  plan: planValidator,
  planEur: v.number(),
  modelCost: v.object({
    soFarUsd: v.number(),
    forecastUsd: v.number(),
    unpricedModels: v.array(v.string()),
  }),
  extraUsage: v.object({
    state: v.union(v.literal("off"), v.literal("on"), v.literal("paused")),
    soFarEur: v.number(),
    billedEur: v.number(),
  }),
  limits: v.array(
    v.object({
      resource: v.union(
        v.literal("sandboxHours"),
        v.literal("hostedMcpHours"),
        v.literal("storageGb"),
        v.literal("egressGb"),
      ),
      used: v.union(v.number(), v.null()),
      cap: v.union(v.number(), v.null()),
      forecast: v.union(v.number(), v.null()),
      runsOut: v.union(v.string(), v.null()),
      extraEur: v.number(),
      extraRateEur: v.union(v.number(), v.null()),
    }),
  ),
});

// `GET /v1/usage?view=bill`: the route has already checked the caller against this account.
export const forStage = internalQuery({
  args: {
    accountId: v.id("accounts"),
    project: v.string(),
    stage: v.string(),
  },
  returns: v.union(billValidator, v.null()),
  handler: async (ctx, { accountId, project, stage }) => {
    const account = await ctx.db.get(accountId);
    const scope = account
      ? await resolveProjectStage(ctx, account, project, stage)
      : null;
    const deployment = scope
      ? await activeDeployment(ctx, scope.projectDoc._id, scope.stageDoc._id)
      : null;
    if (!deployment) return null;
    const nowMs = Date.now();
    const pace = monthPace(nowMs);
    const [budget, cost] = await Promise.all([
      budgetUsage(ctx, accountId, nowMs),
      monthCostForEndpoints(ctx, [deployment], nowMs),
    ]);
    const used = budget.pool?.totals ?? budget.totals;
    const org = await accountOrg(ctx, accountId);
    const state = budget.enforced ? await extraUsageState(ctx, org) : "off";
    const due = org ? await dueCharge(ctx, org.ownerAuthId, pace.month) : null;
    const charged = state !== "off" && chargesExtraUsage(pace.month);

    return {
      month: pace.month,
      enforced: budget.enforced,
      plan: budget.plan,
      planEur: budget.plan === "pro" ? UNIT_PRICE_EUR : 0,
      modelCost: {
        soFarUsd: cost.soFarUsd,
        forecastUsd: cost.forecastUsd,
        unpricedModels: cost.unpricedModels,
      },
      extraUsage: {
        state: state,
        soFarEur: due ? sumCents(due.total) / 100 : 0,
        billedEur: due ? sumCents(due.billed) / 100 : 0,
      },
      limits: (
        ["sandboxHours", "hostedMcpHours", "storageGb", "egressGb"] as const
      ).map((resource) => {
        const cap = budget.caps?.[resource] ?? null;

        return {
          resource: resource,
          used: used[resource],
          cap: cap,
          ...limitForecast(resource, used[resource], cap, pace),
          extraEur: due ? due.total[resource] / 100 : 0,
          extraRateEur: charged ? EXTRA_USAGE_RATES_EUR[resource] : null,
        };
      }),
    };
  },
});
