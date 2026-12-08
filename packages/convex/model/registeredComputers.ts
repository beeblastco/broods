import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { ClientError } from "./clientError";

/** What a canvas card shows for a registered computer: a machine always has its own network. */
export const REGISTERED_COMPUTER_CARD = {
  provider: "machine",
  network: { mode: "allow-all" },
};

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

/**
 * Refuses a name a registered computer would share with another sandbox of the account.
 * A canvas shows a computer by name. `selfId` is the sandbox taking the name, when it exists.
 */
export async function assertComputerNameFree(
  ctx: QueryCtx,
  accountId: Id<"accounts">,
  name: string,
  selfId?: Id<"sandboxConfigs">,
): Promise<void> {
  const rows = await ctx.db
    .query("sandboxConfigs")
    .withIndex("by_accountId_and_name", (q) =>
      q.eq("accountId", accountId).eq("name", name),
    )
    .take(10);
  const others = rows.filter((row): boolean => row._id !== selfId);
  if (others.length === 0) return;
  for (const id of [selfId, ...others.map((row) => row._id)]) {
    if (id && (await registeredComputer(ctx, accountId, id))) {
      throw new ClientError(
        `Another sandbox of this account is named "${name}". A registered computer needs a name of its own.`,
        "conflict",
      );
    }
  }
}
