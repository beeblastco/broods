import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

export async function deleteDream(
  ctx: MutationCtx,
  dreamId: Id<"dreams">,
): Promise<void> {
  await deleteDreamFiles(ctx, dreamId);
  await ctx.db.delete(dreamId);
}

/** Drops a night's undo copies: from then on it cannot be undone. */
export async function deleteDreamFiles(
  ctx: MutationCtx,
  dreamId: Id<"dreams">,
): Promise<void> {
  const files = await ctx.db
    .query("dreamFiles")
    .withIndex("by_dreamId", (q) => q.eq("dreamId", dreamId))
    .collect();
  for (const file of files) await ctx.db.delete(file._id);
}

export async function dreamsOfAgent(
  ctx: MutationCtx,
  agent: Pick<Doc<"agents">, "_id" | "accountId">,
): Promise<Doc<"dreams">[]> {
  return await ctx.db
    .query("dreams")
    .withIndex("by_accountId_and_agentId_and_startedAt", (q) =>
      q.eq("accountId", agent.accountId).eq("agentId", agent._id),
    )
    .collect();
}
