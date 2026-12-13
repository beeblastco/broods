import { internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import type { ActionCtx } from "../../_generated/server";
import { json, jsonError, methodNotAllowed } from "../../model/httpJson";
import { RESOURCES } from "../../model/resourceUsage";

const RANGES = ["1h", "3h", "1d", "7d", "30d", "1y"] as const;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RESOURCE_DAYS = 30;
const MAX_RESOURCE_DAYS = 366;

// The dashboard's usage numbers, for one stage of this account.
export async function handleUsageRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
): Promise<Response> {
  if (req.method !== "GET") return methodNotAllowed(["GET"]);
  const url = new URL(req.url);
  if (url.searchParams.get("view") === "resources") {
    return await resourceUsageResponse(ctx, url.searchParams, accountId);
  }
  const project = url.searchParams.get("project");
  const stage = url.searchParams.get("stage");
  if (!project || !stage)
    return jsonError(400, "usage needs ?project= and &stage=");
  if (url.searchParams.get("view") === "bill") {
    const bill = await ctx.runQuery(internal.account.budget.billForStage, {
      accountId: accountId,
      project: project,
      stage: stage,
    });

    return bill
      ? json(bill)
      : jsonError(404, `No deployed stage ${project}/${stage}`);
  }
  const asked = url.searchParams.get("range") ?? "7d";
  const range = RANGES.find((entry) => entry === asked);
  if (!range)
    return jsonError(400, `range must be one of ${RANGES.join(", ")}`);
  const usage = await ctx.runQuery(internal.logs.usageForAccountStage, {
    accountId: accountId,
    project: project,
    stage: stage,
    range: range,
  });

  return usage
    ? json(usage)
    : jsonError(404, `No deployed stage ${project}/${stage}`);
}

// A project's sandbox, hosted MCP, storage and transfer usage by agent and service, per UTC day.
async function resourceUsageResponse(
  ctx: ActionCtx,
  params: URLSearchParams,
  accountId: Id<"accounts">,
): Promise<Response> {
  const project = params.get("project");
  if (!project) return jsonError(400, "resource usage needs ?project=");
  const to = params.get("to") ?? dayOf(Date.now());
  const toMs = dayMs(to);
  if (toMs === null) return jsonError(400, "to must be a day like 2026-01-31");
  const from =
    params.get("from") ?? dayOf(toMs - (DEFAULT_RESOURCE_DAYS - 1) * DAY_MS);
  const fromMs = dayMs(from);
  if (fromMs === null)
    return jsonError(400, "from must be a day like 2026-01-31");
  if (fromMs > toMs) return jsonError(400, "from must not be after to");
  if ((toMs - fromMs) / DAY_MS >= MAX_RESOURCE_DAYS)
    return jsonError(400, `a range holds at most ${MAX_RESOURCE_DAYS} days`);
  const asked = params.get("resource");
  const resource = RESOURCES.find((entry) => entry === asked);
  if (asked !== null && !resource)
    return jsonError(400, `resource must be one of ${RESOURCES.join(", ")}`);
  const agent = params.get("agent");
  const service = params.get("service");
  const usage = await ctx.runQuery(internal.account.resourceUsage.forProject, {
    accountId: accountId,
    project: project,
    from: from,
    to: to,
    ...(resource ? { resource: resource } : {}),
    ...(agent ? { agent: agent } : {}),
    ...(service ? { service: service } : {}),
  });

  return usage ? json(usage) : jsonError(404, `No project ${project}`);
}

function dayMs(day: string): number | null {
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(day) : NaN;

  return Number.isNaN(ms) || dayOf(ms) !== day ? null : ms;
}

function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
