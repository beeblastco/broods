import { internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import type { ActionCtx } from "../../_generated/server";
import { json, jsonError, methodNotAllowed } from "../../model/httpJson";

const RANGES = ["1h", "3h", "1d", "7d", "30d", "1y"] as const;
const RANGE_MS: Record<(typeof RANGES)[number], number> = {
  "1h": 60 * 60 * 1000,
  "3h": 3 * 60 * 60 * 1000,
  "1d": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
  "1y": 365 * 24 * 60 * 60 * 1000,
};

// The dashboard's usage numbers for one stage, or one workspace's daily storage snapshots.
export async function handleUsageRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
): Promise<Response> {
  if (req.method !== "GET") return methodNotAllowed(["GET"]);
  const url = new URL(req.url);
  const asked = url.searchParams.get("range") ?? "7d";
  const range = RANGES.find((entry) => entry === asked);
  if (!range)
    return jsonError(400, `range must be one of ${RANGES.join(", ")}`);
  const workspaceId = url.searchParams.get("workspaceId");
  if (workspaceId) {
    const snapshots = await ctx.runQuery(
      internal.workspace.usage.forWorkspace,
      {
        accountId: accountId,
        workspaceId: workspaceId,
        since: Date.now() - RANGE_MS[range],
      },
    );

    return snapshots
      ? json({
          workspaceId: workspaceId,
          range: range,
          storage: snapshots.map((row) => ({
            at: new Date(row.at).toISOString(),
            bytes: row.bytes,
          })),
        })
      : jsonError(404, "Workspace not found");
  }
  const project = url.searchParams.get("project");
  const stage = url.searchParams.get("stage");
  if (!project || !stage)
    return jsonError(
      400,
      "usage needs ?project= and &stage=, or ?workspaceId=",
    );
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
