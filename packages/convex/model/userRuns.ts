import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { monthPace } from "./monthForecast";

/** Counts one run of the user this UTC month; false, and nothing written, at the limit. */
export async function countUserRun(
  ctx: MutationCtx,
  accountId: Id<"accounts">,
  { limit, userId }: { limit: number; userId: string },
  now: number,
): Promise<boolean> {
  const key = userRunsKey(accountId, userId, now);
  const row = await ctx.db
    .query("runtimeClaims")
    .withIndex("by_key", (q) => q.eq("key", key))
    .unique();
  const count = row?.count ?? 0;
  if (count >= limit) return false;
  if (row) {
    await ctx.db.patch(row._id, { count: count + 1 });
  } else {
    await ctx.db.insert("runtimeClaims", {
      accountId: accountId,
      key: key,
      kind: "event",
      count: 1,
      expiresAt: monthPace(now).endMs / 1_000,
    });
  }

  return true;
}

export async function deleteUserRuns(
  ctx: MutationCtx,
  accountId: Id<"accounts">,
  userId: string,
): Promise<void> {
  const row = await ctx.db
    .query("runtimeClaims")
    .withIndex("by_key", (q) =>
      q.eq("key", userRunsKey(accountId, userId, Date.now())),
    )
    .unique();
  if (row) await ctx.db.delete(row._id);
}

function userRunsKey(accountId: string, userId: string, now: number): string {
  return `acct:${accountId}:user-runs:${monthPace(now).month}:${userId}`;
}
