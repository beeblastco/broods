import { internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import { type ActionCtx } from "../../_generated/server";
import { undoDream } from "../../agent/dreams";
import { type AuditActor } from "../../model/auditEvents";
import { json, jsonError, methodNotAllowed, writeAudit } from "./shared";

/** An agent's nights: `GET` lists them, `POST` dreams now, `POST .../undo` takes one back. */
export async function handleAgentDreamsRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  actor: AuditActor,
  agentId: string,
  undoDreamId: string | undefined,
): Promise<Response> {
  const agent = await ctx.runQuery(internal.runtimeLookups.agentById, {
    accountId: accountId,
    agentId: agentId,
  });
  if (!agent) return jsonError(404, "Agent not found");

  if (undoDreamId !== undefined) {
    if (req.method !== "POST") return methodNotAllowed(["POST"]);
    const dreams = await ctx.runQuery(internal.agent.dreams.list, {
      accountId: accountId,
      agentId: agentId,
    });
    if (!dreams.some((dream) => dream.dreamId === undoDreamId))
      return jsonError(404, "Dream not found");
    const refusal = await undoDream(ctx, accountId, undoDreamId, actor);
    if (refusal) return jsonError(refusal.status, refusal.message);

    return json({ undone: true });
  }

  if (req.method === "GET") {
    return json({
      dreams: await ctx.runQuery(internal.agent.dreams.list, {
        accountId: accountId,
        agentId: agentId,
      }),
    });
  }
  if (req.method === "POST") {
    const { started, refusal } = await ctx.runAction(
      internal.agent.dreams.dispatch,
      {
        accountId: accountId,
        agentId: agent._id,
      },
    );
    if (refusal) return jsonError(refusal.status, refusal.message);
    if (started) {
      await writeAudit(ctx, {
        accountId: accountId,
        actor: actor,
        action: "dream",
        resource: { kind: "agent", id: agent._id, name: agent.name },
        summary: "Dream started on demand",
      });
    }

    return json({ started: started });
  }

  return methodNotAllowed(["GET", "POST"]);
}
