import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { internalAction, internalMutation } from "../_generated/server";
import { purgeProject } from "../model/cascade";
import { deleteAccountInCore } from "../model/serviceBridge";

const MINUTE_MS = 60 * 1000;

// The slow half of `purgeOrg`. Core goes first: the projects' configs name the buckets and
// hold the provider keys it needs to clear files and stop sandboxes.
export const run = internalAction({
  args: {
    orgId: v.id("orgs"),
    accountIds: v.array(v.id("accounts")),
    failures: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const failures = args.failures ?? 0;
    // Booked before the work and cancelled after it, so a crash is retried like a refusal.
    // 15 minutes outlasts an action's 10, so two runs never overlap.
    const retryId: Id<"_scheduled_functions"> = await ctx.scheduler.runAfter(
      Math.min(60, 15 * 2 ** failures) * MINUTE_MS,
      internal.org.orgCleanup.run,
      { ...args, failures: failures + 1 },
    );
    let allDeleted = true;
    for (const accountId of args.accountIds) {
      if (!(await deleteAccountInCore(accountId))) allDeleted = false;
    }
    if (!allDeleted) return null;
    let more = true;
    while (more) {
      more = await ctx.runMutation(internal.org.orgCleanup.purgeNextProject, {
        orgId: args.orgId,
      });
    }
    await ctx.scheduler.cancel(retryId);

    return null;
  },
});

// One project per transaction, so an org with many still fits. False when none is left.
export const purgeNextProject = internalMutation({
  args: { orgId: v.id("orgs") },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    const project = await ctx.db
      .query("projects")
      .withIndex("by_orgId_and_slug", (q) => q.eq("orgId", args.orgId))
      .first();
    if (!project) return false;
    await purgeProject(ctx, project._id);

    return true;
  },
});
