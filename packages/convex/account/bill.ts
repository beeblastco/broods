import { v } from "convex/values";
import { internalQuery } from "../_generated/server";
import { activeDeployment } from "../agent/deployments";
import { monthCostForEndpoints } from "../logs";
import { limitForecast, monthPace } from "../model/monthForecast";
import { UNIT_PRICE_EUR } from "../model/orgBilling";
import { resolveProjectStage } from "../model/projectScope";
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
    const used = budget.pool?.shared ? budget.pool.totals : budget.totals;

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
      limits: (
        ["sandboxHours", "hostedMcpHours", "storageGb", "egressGb"] as const
      ).map((resource) => {
        const cap = budget.caps?.[resource] ?? null;

        return {
          resource: resource,
          used: used[resource],
          cap: cap,
          ...limitForecast(resource, used[resource], cap, pace),
        };
      }),
    };
  },
});
