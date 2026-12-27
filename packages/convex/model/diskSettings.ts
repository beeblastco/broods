import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import type { FileSystemDiskSettings } from "./fileSystem";
import { workspaceDiskCaps } from "./planLimits";
import type { WorkspaceStorageConfig } from "./workspaceRules";

/** What a managed disk made for this workspace gets; its plan is read only when one is made. */
export function diskSettings(
  ctx: Pick<ActionCtx, "runQuery" | "scheduler">,
  ref: { accountId: string; workspaceId: string },
  storage: Pick<WorkspaceStorageConfig, "saves"> | undefined,
): FileSystemDiskSettings {
  return {
    limits: async () =>
      workspaceDiskCaps(
        await ctx.runQuery(internal.account.budget.get, {
          accountId: ref.accountId,
        }),
      ),
    ...(storage?.saves === "fast"
      ? {
          lower: (disk) =>
            ctx.scheduler.runAfter(0, internal.aws.workspaceFiles.applySaves, {
              accountId: ref.accountId as Id<"accounts">,
              workspaceId: ref.workspaceId as Id<"workspaceConfigs">,
              disk: disk,
            }),
        }
      : {}),
  };
}
