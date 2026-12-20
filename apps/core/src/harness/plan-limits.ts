import type { ByeolDiskLimits } from "@broods/convex/model/byeol";
import { ClientError } from "@broods/convex/model/clientError";
import { rateLimitHeaders } from "@broods/convex/model/httpJson";
import {
  BUDGET_EXHAUSTED,
  BUDGET_WARNING_RATIO,
  capsReached,
  PLAN_LIMIT_EXCEEDED,
  PLAN_LIMITS,
} from "@broods/convex/model/planLimits";
import type { BudgetStatus } from "@broods/convex/model/usageMeter";
import { positiveIntegerEnv } from "../shared/env.ts";
import { errorResponse } from "../shared/http.ts";
import { runtime } from "../shared/convex/runtime.ts";
import { waitUntil } from "../shared/in-flight.ts";
import { getObservabilityContext } from "../shared/otel.ts";
import { logWarn } from "../shared/log.ts";
import {
  getStorage,
  type MeterUsage,
  type SourcedUsage,
  type UsageSource,
  type UsageTrace,
} from "../shared/storage.ts";

const WINDOW_MS = 60_000;
// Usage landing inside this TTL can take an account a little past its budget, never far.
const BUDGET_TTL_MS = 30_000;
// One write per account every few seconds: a Convex write costs the same CPU whatever it
// adds, and parallel writes on one account collide on its usage rows.
const USAGE_FLUSH_MS = 5_000;
const RUNNING_CAP_TTL_MS = 60_000;

export interface PlanRefusal {
  kind: "budget" | "rate";
  message: string;
  limit?: number;
  retryAfterSeconds?: number;
}

export interface Admission {
  refusal: PlanRefusal | null;
  warning: string | null;
  countedIn?: number;
}

export class BudgetExhaustedError extends Error {}

interface AccountWindow {
  startedAt: number;
  runs: number;
}

interface CachedBudget {
  status: BudgetStatus | null;
  expiresAt: number;
}

interface ScheduledFlush {
  timer: ReturnType<typeof setTimeout>;
  settle: (flush: Promise<void>) => void;
}

// Exact only while core is a single replica (apps/core AGENTS.md); two would double the burst.
const windows = new Map<string, AccountWindow>();
const budgets = new Map<string, CachedBudget>();
// Per account, then per source.
const pendingTraceCounts = new Map<string, number>();
const pendingUsage = new Map<string, Map<string, SourcedUsage>>();
let scheduledFlush: ScheduledFlush | null = null;
let runningCap: { cap: number | null; expiresAt: number } | undefined;
// Each account's last queued write: its next one waits for it, other accounts do not.
const accountWrites = new Map<string, Promise<void>>();

export async function admitRun(
  accountId: string,
  options: { claimWarning?: boolean; count?: boolean } = {},
): Promise<Admission> {
  const status = await budgetFor(accountId);
  if (!status?.enforced) return { refusal: null, warning: null };
  if (status.usedPercent >= 100) {
    return { refusal: budgetRefusal(status), warning: null };
  }
  const now = Date.now();
  const window = currentWindow(accountId, now, options.count !== false);
  if (window.runs >= status.runsPerMinute) {
    return {
      refusal: {
        kind: "rate",
        message: `Rate limit reached: the ${status.plan} plan admits ${status.runsPerMinute} runs per minute.`,
        limit: status.runsPerMinute,
        retryAfterSeconds: Math.ceil(
          (window.startedAt + WINDOW_MS - now) / 1000,
        ),
      },
      warning: null,
    };
  }
  if (options.count === false) return { refusal: null, warning: null };
  window.runs += 1;

  return {
    refusal: null,
    countedIn: window.startedAt,
    warning: options.claimWarning
      ? await claimWarning(accountId, status)
      : null,
  };
}

export function refundRun(admission: Admission, accountId: string): void {
  const window = windows.get(accountId);
  if (window && window.startedAt === admission.countedIn && window.runs > 0) {
    window.runs -= 1;
  }
}

export async function assertSandboxBudget(accountId: string): Promise<void> {
  const status = await budgetFor(accountId);
  if (status?.enforced && status.usedPercent >= 100) {
    throw new BudgetExhaustedError(budgetRefusal(status).message);
  }
}

/**
 * Refuses a launch past the operator's BROODS_MAX_RUNNING_SANDBOXES before any provider makes a
 * machine. Uncapped deployments ask Convex for the setting once a minute and nothing more; a
 * failed lookup admits, as the budget's does, and the reservation claim still counts.
 */
export async function assertRunningSandboxCap(
  accountId: string,
  reservationKey: string | undefined,
): Promise<void> {
  let refusal: string | null;
  try {
    const now = Date.now();
    if (!runningCap || runningCap.expiresAt <= now)
      runningCap = {
        cap: await runtime.query("runningSandboxCapSetting", {}),
        expiresAt: now + RUNNING_CAP_TTL_MS,
      };
    if (runningCap.cap === null) return;
    refusal = await runtime.query("runningSandboxCapCheck", {
      accountId: accountId,
      ...(reservationKey ? { reservationKey: reservationKey } : {}),
    });
  } catch (err) {
    logWarn("Running sandbox cap lookup failed; admitting", {
      accountId: accountId,
      error: err instanceof Error ? err.message : String(err),
    });

    return;
  }
  // A 403 plan_limit_exceeded on the sandbox API; a tool error with the reason in a run.
  if (refusal) throw new ClientError(refusal, "plan_limit_exceeded");
}

// 402, not 429 or 403, for a budget: waiting a minute will not help and the key is fine.
/**
 * What one managed workspace disk may hold: the plan's storage cap, else the operator's
 * `WORKSPACE_MAX_BYTES`, and `WORKSPACE_MAX_INODES`. Undefined when nothing caps it.
 */
export async function workspaceDiskLimits(
  accountId: string | undefined,
): Promise<ByeolDiskLimits | undefined> {
  const status = accountId ? await budgetFor(accountId) : null;
  const bytes = status
    ? PLAN_LIMITS[status.plan].caps.storageGb * 1_000_000_000
    : positiveIntegerEnv("WORKSPACE_MAX_BYTES", 0);
  const inodes = positiveIntegerEnv("WORKSPACE_MAX_INODES", 0);
  if (!bytes && !inodes) return undefined;

  return {
    ...(bytes ? { bytes: bytes } : {}),
    ...(inodes ? { inodes: inodes } : {}),
  };
}

export function planRefusalResponse(refusal: PlanRefusal): Response {
  if (refusal.kind === "budget") {
    return errorResponse(402, refusal.message, { code: BUDGET_EXHAUSTED });
  }

  return errorResponse(
    429,
    refusal.message,
    { code: PLAN_LIMIT_EXCEEDED },
    rateLimitHeaders(refusal.limit ?? 0, refusal.retryAfterSeconds ?? 1),
  );
}

export function planRefusalText(refusal: PlanRefusal): string {
  return refusal.retryAfterSeconds === undefined
    ? refusal.message
    : `${refusal.message} Try again in ${refusal.retryAfterSeconds} seconds.`;
}

export async function flushUsage(): Promise<void> {
  const due = scheduledFlush;
  scheduledFlush = null;
  if (due) clearTimeout(due.timer);
  const written = Promise.all(
    [...pendingUsage.keys()].map((id) => queueAccountWrite(id)),
  ).then((): void => {});
  due?.settle(written);
  await written;
}

export function usageTrace(accountId: string): UsageTrace | undefined {
  const context = getObservabilityContext();
  if (
    context?.accountId !== accountId ||
    !context.endpointId ||
    !context.traceId
  )
    return undefined;

  return { traceId: context.traceId, endpointId: context.endpointId };
}

export function recordUsage(
  accountId: string,
  usage: MeterUsage,
  source?: UsageSource,
  contributors?: UsageTrace[],
): void {
  const current =
    contributors === undefined ? usageTrace(accountId) : undefined;
  const traces = contributors ?? (current ? [current] : []);
  const contribution =
    source && traces.length ? { traces: traces, usage: usage } : undefined;
  const sources =
    pendingUsage.get(accountId) ?? new Map<string, SourcedUsage>();
  pendingUsage.set(accountId, sources);
  const key = JSON.stringify([
    source?.projectId,
    source?.agentId,
    source?.workspaceId,
    source?.mcpServerId,
    source?.sandboxConfigId,
  ]);
  const pending = sources.get(key);
  if (pending) {
    if (pending.source && contribution)
      (pending.source.contributions ??= []).push(contribution);
    for (const field of Object.keys(usage) as (keyof MeterUsage)[]) {
      pending.usage[field] = (pending.usage[field] ?? 0) + (usage[field] ?? 0);
    }
  } else {
    sources.set(key, {
      usage: { ...usage },
      ...(source
        ? {
            source: contribution
              ? { ...source, contributions: [contribution] }
              : source,
          }
        : {}),
    });
  }
  if (contribution) {
    const count = (pendingTraceCounts.get(accountId) ?? 0) + traces.length;
    pendingTraceCounts.set(accountId, count);
    if (count >= 200) {
      waitUntil(queueAccountWrite(accountId, true));
      pendingUsage.set(accountId, new Map());
    }
  }
  if (scheduledFlush) return;
  const flushed = Promise.withResolvers<void>();
  scheduledFlush = {
    timer: setTimeout((): void => void flushUsage(), USAGE_FLUSH_MS),
    settle: flushed.resolve,
  };
  waitUntil(flushed.promise);
}

export function resetPlanLimitsForTests(): void {
  windows.clear();
  budgets.clear();
  pendingUsage.clear();
  pendingTraceCounts.clear();
  if (scheduledFlush) {
    clearTimeout(scheduledFlush.timer);
    scheduledFlush.settle(Promise.resolve());
    scheduledFlush = null;
  }
  accountWrites.clear();
}

// Fails open: a cost ceiling, not an auth check, and a run stalls without Convex anyway.
async function budgetFor(accountId: string): Promise<BudgetStatus | null> {
  const cached = budgets.get(accountId);
  if (cached && cached.expiresAt > Date.now()) return cached.status;
  try {
    const status = await getStorage().budgets.get(accountId);
    budgets.set(accountId, {
      status: status,
      expiresAt: Date.now() + BUDGET_TTL_MS,
    });

    return status;
  } catch (err) {
    logWarn("Budget lookup failed; admitting", {
      accountId: accountId,
      error: err instanceof Error ? err.message : String(err),
    });

    return null;
  }
}

function budgetRefusal(status: BudgetStatus): PlanRefusal {
  const reached = capsReached(status.shares);
  const storage = `its storage limit of ${storageLimit(status)}`;
  const monthly = `one of its monthly resource caps for ${status.month}`;
  const canUpgrade = status.plan === "free";

  return {
    kind: "budget",
    message: !reached.storage
      ? `This account has reached ${monthly} on the ${status.plan} plan. Upgrade to keep running agents, or wait for next month.`
      : reached.monthly
        ? `This account has reached ${storage} and ${monthly} on the ${status.plan} plan. Delete files, then ${canUpgrade ? "upgrade or " : ""}wait for next month, to keep running agents; storage is measured once a day.`
        : `This account has reached ${storage} on the ${status.plan} plan. Delete files${canUpgrade ? " or upgrade" : ""} to keep running agents; storage is measured once a day.`,
  };
}

function storageLimit(status: BudgetStatus): string {
  return `${PLAN_LIMITS[status.plan].caps.storageGb} GB of workspaces and files`;
}

async function claimWarning(
  accountId: string,
  status: BudgetStatus,
): Promise<string | null> {
  if (status.warned || status.usedPercent < BUDGET_WARNING_RATIO * 100)
    return null;
  status.warned = true;
  const claimed = await getStorage()
    .budgets.claimWarning(accountId)
    .catch((err: unknown): boolean => {
      logWarn("Budget warning claim failed; skipping the notice", {
        accountId: accountId,
        error: err instanceof Error ? err.message : String(err),
      });

      return false;
    });
  if (!claimed) return null;

  const percent = Math.floor(BUDGET_WARNING_RATIO * 100);

  return capsReached(status.shares, percent).storage
    ? `This account has used ${percent}% of its storage limit of ${storageLimit(status)} on the ${status.plan} plan. Runs stop when it is full.`
    : `This account has used ${percent}% of one of its monthly resource caps on the ${status.plan} plan. Runs stop when a cap is reached.`;
}

function currentWindow(
  accountId: string,
  now: number,
  open: boolean,
): AccountWindow {
  const existing = windows.get(accountId);
  if (existing && now - existing.startedAt < WINDOW_MS) return existing;
  const fresh: AccountWindow = { startedAt: now, runs: 0 };
  if (open) windows.set(accountId, fresh);

  return fresh;
}

// One account's sources share its usage rows in Convex, so they go in one write and its writes
// go one after another. A write takes what is waiting when its turn comes, so a slow Convex
// gets bigger writes, not more.
function takeUsage(accountId: string): SourcedUsage[] {
  const entries = Array.from(pendingUsage.get(accountId)?.values() ?? []);
  pendingUsage.delete(accountId);
  pendingTraceCounts.delete(accountId);

  return entries;
}

function queueAccountWrite(accountId: string, snapshot = false): Promise<void> {
  const batch = snapshot ? takeUsage(accountId) : undefined;
  const written = (accountWrites.get(accountId) ?? Promise.resolve())
    .then(async (): Promise<void> => {
      const [first, ...others] = batch ?? takeUsage(accountId);
      if (!first) return;
      await getStorage().budgets.record(
        accountId,
        first.usage,
        first.source,
        others,
      );
    })
    .catch((err: unknown): void => {
      logWarn("Usage flush failed", {
        accountId: accountId,
        error: err instanceof Error ? err.message : String(err),
      });
    })
    .finally((): void => {
      if (accountWrites.get(accountId) === written) {
        accountWrites.delete(accountId);
      }
    });
  accountWrites.set(accountId, written);

  return written;
}
