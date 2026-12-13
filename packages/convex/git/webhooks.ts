import { v, type Infer } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  type QueryCtx,
} from "../_generated/server";
import { appendAuditEvent, auditDetailsJson } from "../model/auditEvents";
import { ClientError } from "../model/clientError";
import { gitRefUpdateValidator } from "../schema";
import { gitActor } from "./repos";

const MAX_WEBHOOKS = 20;
const LIST_LIMIT = 100;
const DUE_PAGE_SIZE = 100;
const ERROR_MAX_LENGTH = 500;
// A receiver has this long to take a push before its event is dropped.
const MAX_EVENT_AGE_MS = 24 * 60 * 60 * 1000;
const LEASE_MS = 60_000;
const BACKOFF_BASE_MS = 5_000;
const BACKOFF_MAX_MS = 60 * 60 * 1000;

const webhookView = v.object({
  webhookId: v.id("gitWebhooks"),
  url: v.string(),
  repoIds: v.optional(v.array(v.id("gitRepos"))),
  createdAt: v.number(),
  lastError: v.optional(v.string()),
  lastDeliveredAt: v.optional(v.number()),
});

const claimed = v.object({
  eventId: v.id("gitPushEvents"),
  accountId: v.id("accounts"),
  repoId: v.id("gitRepos"),
  repoName: v.string(),
  updates: v.array(gitRefUpdateValidator),
  pushedAt: v.number(),
  hooks: v.array(
    v.object({
      webhookId: v.id("gitWebhooks"),
      url: v.string(),
      encryptedSecret: v.string(),
      secretIv: v.string(),
      secretTag: v.string(),
    }),
  ),
});

export type GitWebhookView = Infer<typeof webhookView>;
type Claimed = Infer<typeof claimed>;

export const createWebhook = internalMutation({
  args: {
    accountId: v.id("accounts"),
    url: v.string(),
    repoIds: v.optional(v.array(v.id("gitRepos"))),
    encryptedSecret: v.string(),
    secretIv: v.string(),
    secretTag: v.string(),
    now: v.number(),
    actor: gitActor,
  },
  returns: webhookView,
  handler: async (ctx, args): Promise<GitWebhookView> => {
    const { actor, now, ...fields } = args;
    const existing = await webhookRows(ctx.db, args.accountId);
    if (existing.length >= MAX_WEBHOOKS)
      throw new ClientError(
        `At most ${MAX_WEBHOOKS} git webhooks per account; delete one first`,
        "conflict",
      );
    for (const repoId of args.repoIds ?? []) {
      const repo = await ctx.db.get(repoId);
      if (!repo || repo.accountId !== args.accountId)
        throw new ClientError(`Repo ${repoId} not found`, "not_found");
    }
    const webhookId = await ctx.db.insert("gitWebhooks", {
      ...fields,
      createdAt: now,
    });
    await appendAuditEvent(ctx.db, {
      accountId: args.accountId,
      actor: actor,
      action: "git-webhook-created",
      resource: { kind: "webhook", id: webhookId, name: args.url },
      summary: "Git webhook created",
      detailsJson: auditDetailsJson({ repoIds: args.repoIds }),
    });
    const row = await ctx.db.get(webhookId);
    if (!row) throw new Error("git webhook row was not written");

    return view(row);
  },
});

export const listWebhooks = internalQuery({
  args: { accountId: v.id("accounts") },
  returns: v.array(webhookView),
  handler: async (ctx, args): Promise<GitWebhookView[]> => {
    return (await webhookRows(ctx.db, args.accountId)).map(view);
  },
});

export const removeWebhook = internalMutation({
  args: {
    accountId: v.id("accounts"),
    webhookId: v.string(),
    actor: gitActor,
  },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    const webhookId = ctx.db.normalizeId("gitWebhooks", args.webhookId);
    const row = webhookId ? await ctx.db.get(webhookId) : null;
    if (!row || row.accountId !== args.accountId) return false;
    await ctx.db.delete(row._id);
    await appendAuditEvent(ctx.db, {
      accountId: args.accountId,
      actor: args.actor,
      action: "git-webhook-deleted",
      resource: { kind: "webhook", id: row._id, name: row.url },
      summary: "Git webhook deleted",
    });

    return true;
  },
});

/** Queues one push for every webhook that watches the repo, before the pusher hears back. */
export const recordPush = internalMutation({
  args: {
    accountId: v.id("accounts"),
    repoId: v.id("gitRepos"),
    repoName: v.string(),
    updates: v.array(gitRefUpdateValidator),
    pushedAt: v.number(),
  },
  returns: v.union(v.id("gitPushEvents"), v.null()),
  handler: async (ctx, args): Promise<Id<"gitPushEvents"> | null> => {
    const pending = (await webhookRows(ctx.db, args.accountId))
      .filter((hook) => !hook.repoIds || hook.repoIds.includes(args.repoId))
      .map((hook) => hook._id);
    if (pending.length === 0 || args.updates.length === 0) return null;
    const eventId = await ctx.db.insert("gitPushEvents", {
      ...args,
      pending: pending,
      attempts: 0,
      nextAttemptAt: args.pushedAt,
      leaseUntil: 0,
    });

    return eventId;
  },
});

/** Repos with an event due and not held, for core's sweep after a delivery chain was lost. */
export const dueRepos = internalQuery({
  args: { now: v.number() },
  returns: v.array(v.id("gitRepos")),
  handler: async (ctx, args): Promise<Id<"gitRepos">[]> => {
    const due = await ctx.db
      .query("gitPushEvents")
      .withIndex("by_nextAttemptAt", (q) => q.lte("nextAttemptAt", args.now))
      .take(DUE_PAGE_SIZE);

    return [
      ...new Set(
        due
          .filter((event) => event.leaseUntil < args.now)
          .map((event) => event.repoId),
      ),
    ];
  },
});

// One repo's events go out oldest first: the next waits until this one is taken or dropped.
export const claimNext = internalMutation({
  args: { repoId: v.id("gitRepos"), now: v.number() },
  returns: v.union(claimed, v.null()),
  handler: async (ctx, args): Promise<Claimed | null> => {
    const event = await ctx.db
      .query("gitPushEvents")
      .withIndex("by_repoId", (q) => q.eq("repoId", args.repoId))
      .first();
    if (!event || event.nextAttemptAt > args.now || event.leaseUntil > args.now)
      return null;
    const hooks = (
      await Promise.all(event.pending.map((id) => ctx.db.get(id)))
    ).filter((hook): hook is Doc<"gitWebhooks"> => hook !== null);
    await ctx.db.patch(event._id, {
      pending: hooks.map((hook) => hook._id),
      leaseUntil: args.now + LEASE_MS,
    });

    return {
      eventId: event._id,
      accountId: event.accountId,
      repoId: event.repoId,
      repoName: event.repoName,
      updates: event.updates,
      pushedAt: event.pushedAt,
      hooks: hooks.map((hook) => ({
        webhookId: hook._id,
        url: hook.url,
        encryptedSecret: hook.encryptedSecret,
        secretIv: hook.secretIv,
        secretTag: hook.secretTag,
      })),
    };
  },
});

/** Answers how long until the event's next try, or null when it is done with. */
export const settle = internalMutation({
  args: {
    eventId: v.id("gitPushEvents"),
    outcomes: v.array(
      v.object({
        webhookId: v.id("gitWebhooks"),
        error: v.union(v.string(), v.null()),
      }),
    ),
    now: v.number(),
  },
  returns: v.union(v.number(), v.null()),
  handler: async (ctx, args): Promise<number | null> => {
    const event = await ctx.db.get(args.eventId);
    if (!event) return null;
    for (const outcome of args.outcomes) {
      const hook = await ctx.db.get(outcome.webhookId);
      if (!hook) continue;
      await ctx.db.patch(
        hook._id,
        outcome.error === null
          ? { lastDeliveredAt: args.now, lastError: undefined }
          : { lastError: outcome.error.slice(0, ERROR_MAX_LENGTH) },
      );
    }
    const failed = new Set(
      args.outcomes
        .filter((outcome) => outcome.error !== null)
        .map((outcome) => outcome.webhookId),
    );
    const pending = event.pending.filter((id) => failed.has(id));
    if (pending.length === 0 || args.now - event.pushedAt > MAX_EVENT_AGE_MS) {
      await ctx.db.delete(event._id);

      return null;
    }
    const wait = Math.min(
      BACKOFF_BASE_MS * 2 ** event.attempts,
      BACKOFF_MAX_MS,
    );
    await ctx.db.patch(event._id, {
      pending: pending,
      attempts: event.attempts + 1,
      nextAttemptAt: args.now + wait,
      leaseUntil: 0,
    });

    return wait;
  },
});

async function webhookRows(
  db: QueryCtx["db"],
  accountId: Id<"accounts">,
): Promise<Doc<"gitWebhooks">[]> {
  return await db
    .query("gitWebhooks")
    .withIndex("by_accountId", (q) => q.eq("accountId", accountId))
    .take(LIST_LIMIT);
}

function view(row: Doc<"gitWebhooks">): GitWebhookView {
  return {
    webhookId: row._id,
    url: row.url,
    ...(row.repoIds ? { repoIds: row.repoIds } : {}),
    createdAt: row.createdAt,
    ...(row.lastError !== undefined ? { lastError: row.lastError } : {}),
    ...(row.lastDeliveredAt !== undefined
      ? { lastDeliveredAt: row.lastDeliveredAt }
      : {}),
  };
}
