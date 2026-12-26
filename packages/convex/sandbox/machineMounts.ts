// The workspaces a computer mounted and the one `sub` its tokens name. Kept past the socket and
// core's own restarts: the mounts stay on the computer, so a revoke must still find them.

import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  internalAction,
  internalMutation,
  type MutationCtx,
} from "../_generated/server";
import { ClientError } from "../model/clientError";
import { fileSystemDisk } from "../model/file-system";

const REVOKE_ATTEMPTS = 8;
const REVOKE_FIRST_RETRY_MS = 5_000;

const daemon = {
  accountId: v.id("accounts"),
  sandboxConfigId: v.id("sandboxConfigs"),
  connectionId: v.string(),
  instance: v.optional(v.string()),
};

/** Ends the session of a daemon that was refused, unless another daemon has the computer now. */
export const end = internalMutation({
  args: daemon,
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const session = await sessionOf(ctx, args.sandboxConfigId);
    if (session?.accountId === args.accountId && holds(session, args))
      await endMachineMounts(ctx, args.sandboxConfigId);

    return null;
  },
});

/** Records a mount before its token exists. Answers the `sub` that token must name. */
export const open = internalMutation({
  args: { ...daemon, namespace: v.string() },
  returns: v.string(),
  handler: async (ctx, { namespace, ...args }): Promise<string> => {
    const config = await ctx.db.get(args.sandboxConfigId);
    if (config?.accountId !== args.accountId)
      throw new ClientError("Sandbox not found", "not_found");
    await endOtherMachineMounts(ctx, args);
    const session = await sessionOf(ctx, args.sandboxConfigId);
    if (session) {
      if (!session.namespaces.includes(namespace))
        await ctx.db.patch(session._id, {
          namespaces: [...session.namespaces, namespace],
        });

      return session.sub;
    }
    const sub = crypto.randomUUID();
    await ctx.db.insert("machineMounts", {
      ...args,
      sub: sub,
      namespaces: [namespace],
    });

    return sub;
  },
});

/**
 * Has the file server refuse the session on each disk, again later on those it did not answer for.
 */
export const revoke = internalAction({
  args: {
    sub: v.string(),
    namespaces: v.array(v.string()),
    attempt: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const attempt = args.attempt ?? 1;
    const left: string[] = [];
    for (const namespace of args.namespaces) {
      try {
        await (await fileSystemDisk(namespace)).revokeSub(args.sub);
      } catch (error) {
        console.warn(`mount token on ${namespace} not revoked`, error);
        left.push(namespace);
      }
    }
    if (left.length > 0 && attempt < REVOKE_ATTEMPTS)
      await ctx.scheduler.runAfter(
        REVOKE_FIRST_RETRY_MS * 4 ** (attempt - 1),
        internal.sandbox.machineMounts.revoke,
        { sub: args.sub, namespaces: left, attempt: attempt + 1 },
      );

    return null;
  },
});

/**
 * For a sandbox core released while the file server did not answer: the same revoke, tried again
 * later.
 */
export const revokeLater = internalMutation({
  args: { sub: v.string(), namespace: v.string() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    await ctx.scheduler.runAfter(
      REVOKE_FIRST_RETRY_MS,
      internal.sandbox.machineMounts.revoke,
      { sub: args.sub, namespaces: [args.namespace] },
    );

    return null;
  },
});

/** Ends the computer's session, if any, and revokes its tokens: its key or record is gone. */
export async function endMachineMounts(
  ctx: MutationCtx,
  sandboxConfigId: Id<"sandboxConfigs">,
): Promise<void> {
  const session = await sessionOf(ctx, sandboxConfigId);
  if (!session) return;
  await ctx.db.delete(session._id);
  await ctx.scheduler.runAfter(0, internal.sandbox.machineMounts.revoke, {
    sub: session.sub,
    namespaces: session.namespaces,
  });
}

/** Ends the session when a daemon other than its own has the computer. */
export async function endOtherMachineMounts(
  ctx: MutationCtx,
  current: {
    sandboxConfigId: Id<"sandboxConfigs">;
    connectionId: string;
    instance?: string;
  },
): Promise<void> {
  const session = await sessionOf(ctx, current.sandboxConfigId);
  if (session && !holds(session, current))
    await endMachineMounts(ctx, current.sandboxConfigId);
}

// A daemon keeps its instance over reconnects; an old one sends none and is one connection.
function holds(
  session: Doc<"machineMounts">,
  current: { connectionId: string; instance?: string },
): boolean {
  return (
    session.connectionId === current.connectionId ||
    (current.instance !== undefined && session.instance === current.instance)
  );
}

async function sessionOf(
  ctx: MutationCtx,
  sandboxConfigId: Id<"sandboxConfigs">,
): Promise<Doc<"machineMounts"> | null> {
  return await ctx.db
    .query("machineMounts")
    .withIndex("by_sandboxConfigId", (q) =>
      q.eq("sandboxConfigId", sandboxConfigId),
    )
    .unique();
}
