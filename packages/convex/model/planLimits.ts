import type { Infer } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import type { planValidator } from "../schema";
import { ClientError } from "./clientError";
import { STATELESS_SANDBOX_PROVIDERS } from "./sandboxProviders";

export const BUDGET_EXHAUSTED = "budget_exhausted";

export const PLAN_LIMIT_EXCEEDED = "plan_limit_exceeded";

export const BUDGET_WARNING_RATIO = 0.8;

export type BudgetLevel = "ok" | "warning" | "exhausted";

export function budgetLevel(usedPercent: number): BudgetLevel {
  return usedPercent >= 100
    ? "exhausted"
    : usedPercent >= BUDGET_WARNING_RATIO * 100
      ? "warning"
      : "ok";
}

// EUR budgets stay in the backend; the dashboard gets caps and percentages (account/budget.ts).
export const FREE_MONTHLY_BUDGET_EUR = 5;

// Half of one €20 unit: the rest covers VAT, Stripe's fee, the fixed hosts and margin.
export const PRO_MONTHLY_BUDGET_EUR = 10;

export type Plan = Infer<typeof planValidator>;

// Operator settings on the Convex deployment, unset by default: unset or 0 means uncapped.
type CountCap = "BROODS_MAX_WORKSPACES" | "BROODS_MAX_RUNNING_SANDBOXES";

// Hours are at the default size, so a bigger sandbox uses them faster; free ingress is uncapped.
export interface ResourceCaps {
  sandboxHours: number;
  hostedMcpHours: number;
  storageGb: number;
  egressGb: number;
}

export function capsReached(
  shares: ResourceCaps,
  percent = 100,
): { storage: boolean; monthly: boolean } {
  return {
    storage: shares.storageGb >= percent,
    monthly:
      shares.sandboxHours >= percent ||
      shares.hostedMcpHours >= percent ||
      shares.egressGb >= percent,
  };
}

export interface PlanLimits {
  caps: ResourceCaps;
  maxOwnedOrgs: number;
  runsPerMinute: number;
}

// Maxing every cap must cost at most the plan's budget (`tests/usageMeter.test.ts`).
export const PLAN_LIMITS: Record<Plan, PlanLimits> = {
  free: {
    caps: { sandboxHours: 9, hostedMcpHours: 16, storageGb: 10, egressGb: 15 },
    maxOwnedOrgs: 1,
    runsPerMinute: 600,
  },
  pro: {
    caps: {
      sandboxHours: 18,
      hostedMcpHours: 32,
      storageGb: 50,
      egressGb: 30,
    },
    maxOwnedOrgs: 10,
    runsPerMinute: 5_000,
  },
};

export async function accountOrg(
  ctx: QueryCtx,
  accountId: Id<"accounts">,
): Promise<Doc<"orgs"> | null> {
  const account = await ctx.db.get(accountId);
  const orgId = account ? ctx.db.normalizeId("orgs", account.orgId) : null;

  return orgId ? await ctx.db.get(orgId) : null;
}

export function isManagedService(): boolean {
  return process.env.BROODS_MANAGED_SERVICE === "true";
}

// Every machine counts once: a live reservation whose instance is not stopped, and any running
// instance without one (lambda and e2b launch without claiming). `reservationKey` is the
// machine being launched or reconnected, never counted against itself.
export async function assertRunningSandboxCap(
  ctx: QueryCtx,
  accountId: Id<"accounts">,
  reservationKey: string | undefined,
): Promise<void> {
  const refusal = await runningSandboxCapRefusal(
    ctx,
    accountId,
    reservationKey,
  );
  if (refusal) throw new ClientError(refusal, "plan_limit_exceeded");
}

/** The refusal a new machine would get now, or null when the account is under the cap. */
export async function runningSandboxCapRefusal(
  ctx: QueryCtx,
  accountId: Id<"accounts">,
  reservationKey: string | undefined,
): Promise<string | null> {
  const cap = runningSandboxCap();
  if (cap === undefined) return null;
  const nowSeconds = Date.now() / 1000;
  const counted = new Set<string>();
  const refusal = `This account already runs ${cap} sandboxes, the most this deployment allows; suspend or terminate one first`;
  const reservations = ctx.db
    .query("sandboxReservations")
    .withIndex("by_accountId", (q) => q.eq("accountId", accountId));
  for await (const reservation of reservations) {
    if (
      reservation.reservationKey === reservationKey ||
      reservation.expiresAt <= nowSeconds ||
      STATELESS_SANDBOX_PROVIDERS.has(reservation.provider)
    ) {
      continue;
    }
    const instance = await ctx.db
      .query("sandboxInstances")
      .withIndex("by_reservationKey", (q) =>
        q.eq("reservationKey", reservation.reservationKey),
      )
      .first();
    if (instance && instance.status !== "running") continue;
    counted.add(reservation.reservationKey);
    if (counted.size >= cap) return refusal;
  }
  const instances = ctx.db
    .query("sandboxInstances")
    .withIndex("by_accountId_projectId_and_stageId", (q) =>
      q.eq("accountId", accountId),
    );
  for await (const instance of instances) {
    if (
      instance.status !== "running" ||
      instance.reservationKey === reservationKey ||
      STATELESS_SANDBOX_PROVIDERS.has(instance.provider)
    )
      continue;
    counted.add(instance.reservationKey);
    if (counted.size >= cap) return refusal;
  }

  return null;
}

export function runningSandboxCap(): number | undefined {
  return countCap("BROODS_MAX_RUNNING_SANDBOXES");
}

export async function assertWorkspaceCap(
  ctx: QueryCtx,
  accountId: Id<"accounts">,
): Promise<void> {
  const cap = countCap("BROODS_MAX_WORKSPACES");
  if (cap === undefined) return;
  const existing = await ctx.db
    .query("workspaceConfigs")
    .withIndex("by_accountId_and_name", (q) => q.eq("accountId", accountId))
    .filter((q) => q.eq(q.field("deletedAt"), undefined))
    .take(cap);
  if (existing.length >= cap) {
    throw new ClientError(
      `This account has ${cap} workspaces, the most this deployment allows; delete one first`,
      "plan_limit_exceeded",
    );
  }
}

function countCap(name: CountCap): number | undefined {
  const cap = Number(process.env[name] ?? "");

  return Number.isSafeInteger(cap) && cap > 0 ? cap : undefined;
}
