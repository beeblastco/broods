import { createFunctionHandle } from "convex/server";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { components, internal } from "./_generated/api";
import { action, internalMutation, mutation, query } from "./_generated/server";
import { authKit } from "./auth";
import { hexFromBytes } from "./model/accountSecrets";
import { ClientError } from "./model/clientError";
import { sharedOwnedOrgs } from "./model/ownership/org";
import { SELF_HOST_ADMIN, SELF_HOST_ISSUER } from "./model/selfHostAuth";
import { ticketKey } from "./model/stageSessionTicket";
import { usersFields } from "./schema";

// Keeps the user id key apart from the session ids core tags with the same secret.
const ANALYTICS_ID_KEY_CONTEXT = "broods-analytics-user:";
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

const userDoc = v.object({
  ...usersFields,
  _id: v.id("users"),
  _creationTime: v.number(),
});

// Replays a late WorkOS `user.created` webhook so a fresh signup's reads stop returning null.
// Idempotent: the component dedups the `sync:` id and skips users it already has.
export const ensureSynced = action({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error("User not found or not authenticated");
    }
    if (await authKit.getAuthUser(ctx)) {
      return null;
    }
    // An SSO sign-in makes its person's row when it lands them; only the admin is seeded here.
    const selfHosted = identity.issuer === SELF_HOST_ISSUER;
    if (selfHosted && identity.subject !== SELF_HOST_ADMIN.subject) {
      return null;
    }

    const workosUser = selfHosted
      ? selfHostUser({
          id: SELF_HOST_ADMIN.subject,
          email: SELF_HOST_ADMIN.email,
          firstName: SELF_HOST_ADMIN.firstName,
        })
      : await authKit.workos.userManagement.getUser(identity.subject);
    await ctx.runMutation(components.workOSAuthKit.lib.onWebhookEvent, {
      event: {
        id: `sync:${workosUser.id}`,
        createdAt: new Date().toISOString(),
        event: "user.created",
        data: workosUser,
      },
      onEventHandle: await createFunctionHandle(internal.auth.authKitEvent),
    });

    return null;
  },
});

// An HMAC, so PostHog counts one person once across devices but never learns who.
export const analyticsId = query({
  args: {},
  returns: v.union(v.null(), v.string()),
  handler: async (ctx): Promise<string | null> => {
    const user = await authKit.getAuthUser(ctx);
    const secret = process.env.ANALYTICS_ID_SECRET;
    if (!user || !secret) return null;
    const mac = await crypto.subtle.sign(
      "HMAC",
      await ticketKey(ANALYTICS_ID_KEY_CONTEXT, secret),
      new TextEncoder().encode(user.id),
    );

    return hexFromBytes(new Uint8Array(mac));
  },
});

export const getCurrent = query({
  args: {},
  returns: v.union(v.null(), userDoc),
  handler: async (ctx): Promise<Doc<"users"> | null> => {
    const user = await authKit.getAuthUser(ctx);
    if (!user) return null;

    return await ctx.db
      .query("users")
      .withIndex("by_authId", (q) => q.eq("authId", user.id))
      .first();
  },
});

export const updateProfile = mutation({
  args: {
    name: v.string(),
    accountHandle: v.optional(v.string()),
  },
  returns: v.id("users"),
  handler: async (ctx, args): Promise<Id<"users">> => {
    const authUser = await authKit.getAuthUser(ctx);
    if (!authUser) {
      throw new Error("User not found or not authenticated");
    }

    const user = await ctx.db
      .query("users")
      .withIndex("by_authId", (q) => q.eq("authId", authUser.id))
      .first();

    if (!user) {
      throw new Error("User record not found. Please sign in again.");
    }

    const accountHandle = args.accountHandle?.trim().toLowerCase() || undefined;
    if (accountHandle) {
      const existingHandle = await ctx.db
        .query("users")
        .withIndex("by_accountHandle", (q) =>
          q.eq("accountHandle", accountHandle),
        )
        .first();

      if (existingHandle && existingHandle._id !== user._id) {
        throw new Error("Account handle is already taken.");
      }
    }

    await ctx.db.patch(user._id, {
      name: args.name,
      nameEdited: user.nameEdited || args.name !== user.name,
      accountHandle: accountHandle,
    });

    return user._id;
  },
});

export const syncProfile = mutation({
  args: {
    avatarUrl: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const authUser = await authKit.getAuthUser(ctx);
    if (!authUser) {
      return null;
    }

    const user = await ctx.db
      .query("users")
      .withIndex("by_authId", (q) => q.eq("authId", authUser.id))
      .first();
    if (user && args.avatarUrl !== user.avatarUrl) {
      await ctx.db.patch(user._id, { avatarUrl: args.avatarUrl });
    }

    return null;
  },
});

export const requestAccountDeletion = mutation({
  args: {},
  returns: v.object({ scheduledFor: v.number() }),
  handler: async (ctx): Promise<{ scheduledFor: number }> => {
    const authUser = await authKit.getAuthUser(ctx);
    if (!authUser) {
      throw new Error("User not found or not authenticated");
    }

    const user = await ctx.db
      .query("users")
      .withIndex("by_authId", (q) => q.eq("authId", authUser.id))
      .first();

    if (!user) {
      throw new Error("User record not found. Please sign in again.");
    }

    const shared = await sharedOwnedOrgs(ctx, user);
    if (shared.length > 0) {
      throw new ClientError(
        `These organizations you own have other members: ${shared.map((org) => org.name).join(", ")}. Remove the other members or delete the organization first.`,
        "conflict",
      );
    }

    const scheduledFor = Date.now() + SEVEN_DAYS_MS;
    await ctx.db.patch(user._id, { deletionScheduledFor: scheduledFor });

    return { scheduledFor: scheduledFor };
  },
});

// Support's restore path, open until the hourly sweep claims the request.
export const cancelAccountDeletion = internalMutation({
  args: { authId: v.string() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const user = await ctx.db
      .query("users")
      .withIndex("by_authId", (q) => q.eq("authId", args.authId))
      .first();
    if (!user) {
      throw new Error(`No user with authId ${args.authId}`);
    }
    if (user.workosDeletionRequestedAt) {
      throw new Error(
        "Deletion already started; the account cannot be restored",
      );
    }

    await ctx.db.patch(user._id, { deletionScheduledFor: undefined });

    return null;
  },
});

// A self-hosted person in the AuthKit user shape, so `authKit.getAuthUser` reads them as on WorkOS.
export function selfHostUser(person: {
  id: string;
  email: string;
  firstName: string;
}): Awaited<ReturnType<typeof authKit.workos.userManagement.getUser>> {
  const now = new Date().toISOString();

  return {
    object: "user",
    id: person.id,
    email: person.email,
    emailVerified: true,
    profilePictureUrl: null,
    name: person.firstName,
    firstName: person.firstName,
    lastName: null,
    lastSignInAt: null,
    locale: null,
    createdAt: now,
    updatedAt: now,
    externalId: null,
    metadata: {},
  };
}
