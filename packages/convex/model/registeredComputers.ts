import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { ClientError } from "./clientError";
import { configObject, parseOr } from "./storedJson";

/** What a canvas card shows for a registered computer: a machine always has its own network. */
export const REGISTERED_COMPUTER_CARD = {
  provider: "machine",
  network: { mode: "allow-all" },
};

/**
 * The account-level machine sandbox `ref` names or identifies, when a computer registered its
 * key on it. Such a record serves agents in any stage, so a canvas shows it and never moves it.
 */
export async function registeredComputer(
  ctx: QueryCtx,
  accountId: Id<"accounts">,
  ref: unknown,
): Promise<Doc<"sandboxConfigs"> | null> {
  if (typeof ref !== "string") return null;
  const id = ctx.db.normalizeId("sandboxConfigs", ref);
  const rows = id
    ? [await ctx.db.get(id)]
    : await ctx.db
        .query("sandboxConfigs")
        .withIndex("by_accountId_and_name", (q) =>
          q.eq("accountId", accountId).eq("name", ref),
        )
        .take(10);
  for (const row of rows) {
    if (!row || row.accountId !== accountId || row.stageId !== undefined) {
      continue;
    }
    const key = await ctx.db
      .query("machineKeys")
      .withIndex("by_sandboxConfigId", (q) => q.eq("sandboxConfigId", row._id))
      .unique();
    if (key) return row;
  }

  return null;
}

/** The ids of the registered computers that agents in `resources` list by name. */
export async function registeredComputerIds(
  ctx: QueryCtx,
  accountId: Id<"accounts">,
  resources: ReadonlyArray<{ kind: string; config?: unknown }>,
): Promise<Record<string, string>> {
  // No prototype, so a computer named `constructor` or `__proto__` is an ordinary key.
  const ids: Record<string, string> = Object.create(null);
  for (const resource of resources) {
    const listed = parseOr(configObject, resource.config)?.sandboxes;
    if (resource.kind !== "agent" || !Array.isArray(listed)) continue;
    for (const ref of listed) {
      if (typeof ref !== "string" || Object.hasOwn(ids, ref)) continue;
      const row = await registeredComputer(ctx, accountId, ref);
      if (row && row.name === ref) ids[ref] = row._id;
    }
  }

  return ids;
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
