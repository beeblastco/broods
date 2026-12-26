import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { runtimeHarnessSessionsFields } from "./schema";

// The sealed bytes of one harness-v2 checkpoint, or null once the file is gone.
export const load = internalAction({
  args: { checkpointId: v.id("_storage") },
  returns: v.union(v.bytes(), v.null()),
  handler: async (ctx, args): Promise<ArrayBuffer | null> => {
    const file = await ctx.storage.get(args.checkpointId);

    return file ? await file.arrayBuffer() : null;
  },
});

// Too big for a row, so the bytes go to a file first. A refused save leaves that file unowned,
// and the nightly upload prune deletes it.
export const save = internalAction({
  args: {
    conversationKey: v.string(),
    ownerEventId: v.string(),
    ownerGeneration: v.number(),
    harnessType: runtimeHarnessSessionsFields.harnessType,
    sessionId: v.string(),
    reservationKey: v.optional(v.string()),
    machine: v.optional(v.string()),
    sealed: v.bytes(),
  },
  returns: v.null(),
  handler: async (ctx, { sealed, ...session }): Promise<null> => {
    const checkpointId = await ctx.storage.store(new Blob([sealed]));
    await ctx.runMutation(internal.runtimeIngress.saveHarnessSession, {
      ...session,
      checkpointId: checkpointId,
    });

    return null;
  },
});
