import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

/**
 * The account-level machine sandbox behind `ref`, when a computer registered its key on it.
 * Such a record serves agents in any stage, so a canvas shows it and never moves it.
 */
export async function registeredComputer(
  ctx: QueryCtx,
  accountId: Id<"accounts">,
  ref: unknown,
): Promise<Doc<"sandboxConfigs"> | null> {
  const id =
    typeof ref === "string" ? ctx.db.normalizeId("sandboxConfigs", ref) : null;
  const row = id ? await ctx.db.get(id) : null;
  if (!row || row.accountId !== accountId || row.stageId !== undefined) {
    return null;
  }
  const key = await ctx.db
    .query("machineKeys")
    .withIndex("by_sandboxConfigId", (q) => q.eq("sandboxConfigId", row._id))
    .unique();

  return key ? row : null;
}
