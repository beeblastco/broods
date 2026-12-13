import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import { uniqueOrgSlug } from "../lib/slug";
import { appendAuditEvent } from "../model/auditEvents";
import { ClientError } from "../model/clientError";
import { assertCanCreateOrg } from "../model/orgBilling";
import { userByAuthId } from "../model/ownership/org";
import { agentSignupEnabled } from "../model/planLimits";
import { insertAccount } from "./accounts";

const DAY_MS = 24 * 60 * 60 * 1000;
// An unclaimed account is disabled after this, so a forgotten signup holds nothing for long.
const UNCLAIMED_DAYS = 7;
const PER_SOURCE_PER_DAY = 3;
const DEFAULT_PER_DAY = 100;
const ORPHAN_OWNER_PREFIX = "agent-signup:";

// The agent's own org and account, capped until a person claims it. Off unless the operator
// sets BROODS_AGENT_SIGNUP; a source and the whole deployment each get a daily allowance.
export const create = internalMutation({
  args: {
    name: v.optional(v.string()),
    sourceKey: v.string(),
    secretHash: v.string(),
    secretHint: v.string(),
    claimHash: v.string(),
  },
  returns: v.object({
    accountId: v.id("accounts"),
    orgId: v.id("orgs"),
    expiresAt: v.number(),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{
    accountId: Id<"accounts">;
    orgId: Id<"orgs">;
    expiresAt: number;
  }> => {
    if (!agentSignupEnabled())
      throw new ClientError(
        "This deployment does not take agent signups; ask a person to sign up and run `broods login`",
        "forbidden",
      );
    const now = Date.now();
    const fromSource = await ctx.db
      .query("agentSignups")
      .withIndex("by_sourceKey_and_createdAt", (q) =>
        q.eq("sourceKey", args.sourceKey).gt("createdAt", now - DAY_MS),
      )
      .take(PER_SOURCE_PER_DAY);
    const perDay = Number(process.env.BROODS_AGENT_SIGNUPS_PER_DAY ?? "");
    const allowance =
      Number.isSafeInteger(perDay) && perDay > 0 ? perDay : DEFAULT_PER_DAY;
    const today = await ctx.db
      .query("agentSignups")
      .withIndex("by_createdAt", (q) => q.gt("createdAt", now - DAY_MS))
      .take(allowance);
    if (fromSource.length >= PER_SOURCE_PER_DAY || today.length >= allowance)
      throw new ClientError(
        "Too many agent signups today; try again tomorrow or ask a person to sign up",
        "plan_limit_exceeded",
      );

    const name = args.name?.trim().slice(0, 64) || "agent";
    const orgId = await ctx.db.insert("orgs", {
      name: name,
      slug: await uniqueOrgSlug(ctx, name),
      ownerAuthId: `${ORPHAN_OWNER_PREFIX}${args.claimHash.slice(0, 16)}`,
      plan: "free",
      createdAt: now,
    });
    const account = await insertAccount(ctx, {
      orgId: orgId,
      username: name,
      description: "Signed up by an agent, unclaimed",
      secretHash: args.secretHash,
      secretHint: args.secretHint,
    });
    const expiresAt = now + UNCLAIMED_DAYS * DAY_MS;
    await ctx.db.insert("agentSignups", {
      accountId: account._id,
      orgId: orgId,
      claimHash: args.claimHash,
      sourceKey: args.sourceKey,
      createdAt: now,
      expiresAt: expiresAt,
    });
    await appendAuditEvent(ctx.db, {
      accountId: account._id,
      actor: { kind: "apiAccountSecret" },
      action: "agent-signup",
      resource: { kind: "account", id: account._id, name: name },
      summary: "An agent signed up for this account",
    });
    await ctx.scheduler.runAt(expiresAt, internal.account.signup.expire, {
      accountId: account._id,
    });

    return { accountId: account._id, orgId: orgId, expiresAt: expiresAt };
  },
});

// A person's own login takes the agent's org: they become its owner and its caps lift.
export const claim = internalMutation({
  args: { authId: v.string(), claimHash: v.string() },
  returns: v.object({ orgId: v.id("orgs"), name: v.string() }),
  handler: async (ctx, args): Promise<{ orgId: Id<"orgs">; name: string }> => {
    const signup = await ctx.db
      .query("agentSignups")
      .withIndex("by_claimHash", (q) => q.eq("claimHash", args.claimHash))
      .unique();
    const now = Date.now();
    if (!signup || signup.claimedAt !== undefined || signup.expiresAt <= now)
      throw new ClientError(
        "This claim code is unknown, used or expired",
        "not_found",
      );
    const user = await userByAuthId(ctx, args.authId);
    const org = await ctx.db.get(signup.orgId);
    if (!user || !org) throw new ClientError("Nothing to claim", "not_found");
    const plan = await assertCanCreateOrg(ctx, user.authId);
    const membershipId = await ctx.db.insert("orgMembers", {
      orgId: org._id,
      userId: user._id,
      role: "owner",
      createdAt: now,
    });
    await ctx.db.patch(org._id, { ownerAuthId: user.authId, plan: plan });
    await ctx.db.patch(signup._id, { claimedAt: now });
    await ctx.db.patch(signup.accountId, {
      description: `Broods org ${org.name}`,
      updatedAt: now,
    });
    await appendAuditEvent(ctx.db, {
      accountId: signup.accountId,
      actor: { kind: "cli", id: user.authId, email: user.email },
      action: "claimed",
      resource: { kind: "member", id: membershipId, name: user.email },
      summary: "A person claimed the agent's account",
    });

    return { orgId: org._id, name: org.name };
  },
});

export const expire = internalMutation({
  args: { accountId: v.id("accounts") },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const signup = await ctx.db
      .query("agentSignups")
      .withIndex("by_accountId", (q) => q.eq("accountId", args.accountId))
      .unique();
    if (!signup || signup.claimedAt !== undefined) return null;
    await ctx.db.patch(args.accountId, {
      status: "disabled",
      updatedAt: Date.now(),
    });

    return null;
  },
});
