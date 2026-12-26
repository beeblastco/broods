import { internal } from "../_generated/api";
import type { ActionCtx } from "../_generated/server";
import type { FileSystemLimits } from "./file-system";
import { workspaceDiskCaps } from "./planLimits";

/** What a managed disk made for this account may hold; its plan is read only when one is made. */
export function diskLimits(
  ctx: Pick<ActionCtx, "runQuery">,
  accountId: string,
): FileSystemLimits {
  return async () =>
    workspaceDiskCaps(
      await ctx.runQuery(internal.account.budget.get, {
        accountId: accountId,
      }),
    );
}
