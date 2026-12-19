import { v, type Infer } from "convex/values";
import {
  httpAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { authKit } from "../auth";
import { bearerToken } from "../config/routes/shared";
import {
  CLI_TOKEN_PREFIX,
  createAccountSecret,
  randomToken,
  sha256Hex,
} from "../model/accountSecrets";
import {
  getActiveOrgForUser,
  getOrgMembership,
  orgRoleMeets,
  userByAuthId,
  type OrgRole,
} from "../model/ownership/org";
import { accountDoc } from "../model/accountDoc";
import {
  ADMIN_ONLY_REFUSAL,
  memberAccess,
  memberRolePrincipal,
  type ScopedPolicy,
} from "../model/access";
import {
  policyDocumentValidator,
  rolePrincipalValidator,
} from "../model/policyDocument";
import { insertAccount } from "../account/accounts";
import { insertOwnedOrg } from "../org/orgs";
import { ClientError, clientErrorResponse } from "../model/clientError";
import { json, jsonError, methodNotAllowed } from "../model/httpJson";
import { orgMembersFields, planValidator } from "../schema";

const CLI_TOKEN_LAST_USED_WRITE_INTERVAL_MS = 5 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const PRUNE_BATCH_SIZE = 100;

// RFC 7636: 43..128 unreserved characters, base64url without padding.
const PKCE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
const TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const accountLoginValidator = v.object({
  account: accountDoc,
  authId: v.string(),
  lentToAgent: v.boolean(),
  /** Set below admin: the role's live policies judge each request. */
  memberPolicies: v.optional(
    v.array(
      v.object({
        document: policyDocumentValidator,
        projectId: v.optional(v.id("projects")),
        stageId: v.optional(v.id("stages")),
      }),
    ),
  ),
  /** Its conversation has read logs: what it read may try to steer it, so it may only read. */
  observed: v.boolean(),
});

export type AccountLogin = Infer<typeof accountLoginValidator>;

const onboardingAccountValidator = v.object({
  id: v.id("accounts"),
  username: v.string(),
  status: v.union(v.literal("active"), v.literal("disabled")),
});

const onboardingOrgValidator = v.object({
  id: v.id("orgs"),
  name: v.string(),
  slug: v.string(),
  role: v.union(v.literal("owner"), v.literal("admin"), v.literal("member")),
  plan: planValidator,
  accountStatus: v.union(
    v.literal("active"),
    v.literal("missing"),
    v.literal("disabled"),
  ),
});

const onboardingProjectValidator = v.object({
  id: v.id("projects"),
  name: v.string(),
  slug: v.string(),
});

const onboardingUserValidator = v.object({
  authId: v.string(),
  email: v.string(),
  name: v.string(),
});

const onboardingContextValidator = v.object({
  currentOrgId: v.id("orgs"),
  orgs: v.array(onboardingOrgValidator),
  projects: v.array(onboardingProjectValidator),
  account: v.union(v.null(), onboardingAccountValidator),
  user: onboardingUserValidator,
});

type OnboardingOrg = {
  id: Id<"orgs">;
  name: string;
  slug: string;
  role: "owner" | "admin" | "member";
  plan: Doc<"orgs">["plan"];
  accountStatus: "active" | "disabled" | "missing";
};

// The approve page's click. PKCE: only the CLI holding the verifier can collect it.
export const approveLogin = mutation({
  args: { codeChallenge: v.string(), orgId: v.id("orgs") },
  returns: v.null(),
  handler: async (ctx, { codeChallenge, orgId }): Promise<null> => {
    if (!PKCE_CHALLENGE_PATTERN.test(codeChallenge)) {
      throw new ClientError("codeChallenge must be a base64url S256 challenge");
    }
    const authUser = await authKit.getAuthUser(ctx);
    if (!authUser) {
      throw new Error("User not found or not authenticated");
    }
    const target = await cliLoginTarget(ctx, authUser.id, orgId);
    // ClientError: a plain Error reaches a production caller only as "Server Error".
    if (target instanceof ClientError) throw target;

    const now = Date.now();
    await ctx.db.insert("cliAuthCodes", {
      authId: authUser.id,
      orgId: target.orgId,
      accountId: target.accountId,
      codeChallenge: codeChallenge,
      expiresAt: now + CODE_TTL_MS,
      createdAt: now,
    });

    return null;
  },
});

export const createOnboardingOrg = internalMutation({
  args: {
    tokenHash: v.string(),
    name: v.string(),
  },
  returns: v.union(v.null(), onboardingContextValidator),
  handler: async (
    ctx,
    args,
  ): Promise<Infer<typeof onboardingContextValidator> | null> => {
    const resolved = await resolveActiveCliToken(ctx, args.tokenHash, false);
    if (!resolved) return null;
    if (resolved.memberPolicies) {
      throw new ClientError(ADMIN_ONLY_REFUSAL, "forbidden");
    }
    const { token } = resolved;
    const user = await userByAuthId(ctx, token.authId);
    if (!user) throw new Error("CLI token user was not found");
    const name = args.name.trim();
    if (!name) throw new Error("Organization name is required");

    const org = await ctx.db.get(await insertOwnedOrg(ctx, user, name));
    if (!org) throw new Error("Failed to read created org");
    const account = await insertAccount(ctx, {
      orgId: org._id,
      username: org.slug,
      description: `Broods org ${org.name}`,
      secretHash: await sha256Hex(createAccountSecret()),
      secretRotatedBy: user._id,
    });
    await ctx.db.patch(token._id, {
      orgId: org._id,
      accountId: account._id,
      lastUsedAt: Date.now(),
    });

    return await onboardingContext(ctx, token.authId, org._id);
  },
});

export const exchange = httpAction(async (ctx, req): Promise<Response> => {
  if (req.method !== "POST") {
    return methodNotAllowed(["POST"]);
  }

  let body: { code_verifier?: unknown };
  try {
    body = (await req.json()) as { code_verifier?: unknown };
  } catch {
    return jsonError(400, "Request body must be valid JSON");
  }

  if (typeof body.code_verifier !== "string") {
    return jsonError(400, "Request body must include code_verifier");
  }

  try {
    const result: Record<string, unknown> | null = await ctx.runMutation(
      internal.cli.auth.exchangeLoginCode,
      { codeVerifier: body.code_verifier },
    );

    // The CLI polls with its verifier until the login is approved in a browser.
    return result ? json(result) : json({ pending: true }, 202);
  } catch (error) {
    const clientError = clientErrorResponse(error);
    if (clientError) return clientError;
    console.error("CLI login exchange failed", error);

    return jsonError(500, "Login exchange failed");
  }
});

export const exchangeLoginCode = internalMutation({
  args: { codeVerifier: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      token: v.string(),
      expiresAt: v.number(),
      user: v.object({
        authId: v.string(),
        email: v.string(),
        name: v.string(),
      }),
      org: v.object({
        id: v.string(),
        name: v.string(),
        slug: v.string(),
      }),
      account: v.object({
        id: v.string(),
        username: v.string(),
      }),
    }),
  ),
  handler: async (ctx, { codeVerifier }) => {
    const codeChallenge = await pkceChallenge(codeVerifier);
    const row = await ctx.db
      .query("cliAuthCodes")
      .withIndex("by_codeChallenge", (q) =>
        q.eq("codeChallenge", codeChallenge),
      )
      .order("desc")
      .first();
    // A row with a code hash came from a plain page load, not an Approve click.
    if (!row || row.codeHash) return null;
    const now = Date.now();
    if (row.usedAt || row.expiresAt < now) {
      throw new ClientError("Login is expired or already collected");
    }

    const account = await ctx.db.get(row.accountId);
    if (!account || account.status !== "active")
      throw new ClientError("Account is not active", "forbidden");
    const org = await ctx.db.get(row.orgId);
    if (!org) throw new Error("Organization not found");
    const user = await ctx.db
      .query("users")
      .withIndex("by_authId", (q) => q.eq("authId", row.authId))
      .unique();

    const expiresAt = now + TOKEN_TTL_MS;
    const token = await insertCliToken(ctx, row, expiresAt);
    await ctx.db.patch(row._id, { usedAt: now });

    return {
      token: token,
      expiresAt: expiresAt,
      user: {
        authId: row.authId,
        email: user?.email ?? "",
        name: user?.name ?? user?.email ?? row.authId,
      },
      org: {
        id: row.orgId,
        name: org.name,
        slug: org.slug,
      },
      account: {
        id: row.accountId,
        username: account.username,
      },
    };
  },
});

export const getOnboardingContext = internalMutation({
  args: { tokenHash: v.string() },
  returns: v.union(v.null(), onboardingContextValidator),
  handler: async (
    ctx,
    args,
  ): Promise<Infer<typeof onboardingContextValidator> | null> => {
    const resolved = await resolveActiveCliToken(ctx, args.tokenHash, false);
    if (!resolved) return null;
    if (resolved.memberPolicies) {
      throw new ClientError(ADMIN_ONLY_REFUSAL, "forbidden");
    }

    return await onboardingContext(
      ctx,
      resolved.token.authId,
      resolved.token.orgId,
    );
  },
});

export async function cliLoginTokenHash(req: Request): Promise<string | null> {
  const token = bearerToken(req);

  return token?.startsWith(CLI_TOKEN_PREFIX) ? await sha256Hex(token) : null;
}

// A `bcli_` login lands on the active org, a `/mcp` sign-in on the org it names.
export async function cliLoginTarget(
  ctx: QueryCtx | MutationCtx,
  authId: string,
  orgId?: Id<"orgs">,
  required: OrgRole = "member",
): Promise<{ orgId: Id<"orgs">; accountId: Id<"accounts"> } | ClientError> {
  const user = await userByAuthId(ctx, authId);
  if (!user) return new ClientError("User not found", "not_found");
  const org = orgId
    ? await ctx.db.get(orgId)
    : await getActiveOrgForUser(ctx, user._id);
  if (!org) return new ClientError("No active organization", "not_found");
  const membership = await getOrgMembership(ctx, org._id, user._id);
  if (!membership || !orgRoleMeets(membership.role, required)) {
    return new ClientError(
      `Signing in to Broods needs ${required === "member" ? "membership" : "the owner or admin role"} in ${org.name}. Switch organizations in the dashboard, then try again.`,
      "unauthorized",
    );
  }
  const account = await ctx.db
    .query("accounts")
    .withIndex("by_orgId", (q) => q.eq("orgId", org._id))
    .unique();
  if (!account || account.status !== "active") {
    return new ClientError(
      `${org.name} has no active API account. Set it up under Organization > API Access in the dashboard.`,
    );
  }

  return { orgId: org._id, accountId: account._id };
}

// Only the hash is stored: the plaintext returned here is the one copy.
export async function insertCliToken(
  ctx: MutationCtx,
  owner: {
    authId: string;
    orgId: Id<"orgs">;
    accountId: Id<"accounts">;
    lentToAgent?: true;
    lentConversation?: string;
  },
  expiresAt: number,
): Promise<string> {
  const now = Date.now();
  const token = randomToken(CLI_TOKEN_PREFIX);
  await ctx.db.insert("cliTokens", {
    tokenHash: await sha256Hex(token),
    authId: owner.authId,
    orgId: owner.orgId,
    accountId: owner.accountId,
    status: "active",
    expiresAt: expiresAt,
    createdAt: now,
    lastUsedAt: now,
    ...(owner.lentToAgent ? { lentToAgent: true as const } : {}),
    ...(owner.lentConversation
      ? { lentConversation: owner.lentConversation }
      : {}),
  });

  return token;
}

// Expiry is checked inline on every resolve; this only bounds growth.
export const pruneExpiredTokens = internalMutation({
  args: { now: v.optional(v.number()) },
  returns: v.object({ tokensDeleted: v.number() }),
  handler: async (ctx, args): Promise<{ tokensDeleted: number }> => {
    const now = args.now ?? Date.now();
    // A token minted with no expiresAt never expires, so the range starts above zero.
    const expired = await ctx.db
      .query("cliTokens")
      .withIndex("by_expiresAt", (q) =>
        q.gt("expiresAt", 0).lt("expiresAt", now),
      )
      .take(PRUNE_BATCH_SIZE);
    for (const token of expired) {
      await ctx.db.delete(token._id);
    }
    if (expired.length === PRUNE_BATCH_SIZE) {
      await ctx.scheduler.runAfter(0, internal.cli.auth.pruneExpiredTokens, {
        now: now,
      });
    }

    return { tokensDeleted: expired.length };
  },
});

// The account API's view of a login, lent ones included: one round trip, account and all.
export const resolveAccountLogin = internalMutation({
  args: { tokenHash: v.string() },
  returns: v.union(v.null(), accountLoginValidator),
  handler: async (ctx, args): Promise<AccountLogin | null> => {
    const resolved = await resolveActiveCliToken(ctx, args.tokenHash, true);
    if (!resolved) return null;

    return {
      account: resolved.account,
      authId: resolved.token.authId,
      lentToAgent: resolved.token.lentToAgent === true,
      ...(resolved.memberPolicies
        ? { memberPolicies: resolved.memberPolicies }
        : {}),
      observed: await conversationObserved(ctx, resolved.token),
    };
  },
});

// An AuthKit-signed-in user at core's `/mcp`: the account `broods login` would give them, and
// below admin the role that narrows it. Unnamed, the org is the one they administer.
export const resolveUserLogin = internalQuery({
  args: { authId: v.string(), org: v.optional(v.string()) },
  returns: v.union(
    v.object({
      account: accountDoc,
      role: v.optional(rolePrincipalValidator),
    }),
    v.object({ refused: v.string() }),
  ),
  handler: async (
    ctx,
    { authId, org },
  ): Promise<
    | { account: Doc<"accounts">; role?: Infer<typeof rolePrincipalValidator> }
    | { refused: string }
  > => {
    // Never the dashboard's active org: switching it there must not repoint a connected client.
    const user = await userByAuthId(ctx, authId);
    const orgs = user ? await memberOrgs(ctx, user) : [];
    const picked = org
      ? orgs.filter(({ slug }) => slug === org)
      : orgs.filter(({ role }) => orgRoleMeets(role, "admin"));
    if (org && picked.length === 0) {
      return {
        refused: `You are not a member of an organization with the slug ${org}.`,
      };
    }
    if (picked.length > 1) {
      return {
        refused: `You administer several organizations. Add ?org=<slug> to the MCP URL to pick one: ${picked.map(({ slug }) => slug).join(", ")}.`,
      };
    }
    if (picked.length === 0 || !user) {
      return {
        refused:
          "You administer no organization. Sign in again and pick one, or add ?org=<slug> to the MCP URL.",
      };
    }
    const target = await cliLoginTarget(ctx, authId, picked[0]!._id);
    if (target instanceof ClientError) return { refused: target.message };
    const account = await ctx.db.get(target.accountId);
    if (!account) return { refused: "The organization has no API account" };
    if (orgRoleMeets(picked[0]!.role, "admin")) return { account: account };
    const access = await memberAccess(ctx, target.orgId, user);

    return {
      account: account,
      role: memberRolePrincipal(
        account._id,
        authId,
        access?.policies ?? [],
        null,
      ),
    };
  },
});

export const resolveCliToken = internalMutation({
  args: {
    tokenHash: v.string(),
  },
  returns: v.union(
    v.null(),
    v.object({
      accountId: v.id("accounts"),
      secretHash: v.string(),
      cliTokenId: v.id("cliTokens"),
      authId: v.string(),
      orgId: v.id("orgs"),
    }),
  ),
  handler: async (ctx, args) => {
    const resolved = await resolveActiveCliToken(ctx, args.tokenHash, false);
    if (!resolved) return null;
    if (resolved.memberPolicies) {
      throw new ClientError(ADMIN_ONLY_REFUSAL, "forbidden");
    }
    const { token, account } = resolved;

    return {
      accountId: token.accountId,
      secretHash: account.secretHash,
      cliTokenId: token._id,
      authId: token.authId,
      orgId: token.orgId,
    };
  },
});

// `broods logout`: a login revokes itself, so a leaked one stops before its 90 days run out.
export const revoke = httpAction(async (ctx, req): Promise<Response> => {
  const tokenHash = await cliLoginTokenHash(req);
  const revoked =
    tokenHash !== null &&
    (await ctx.runMutation(internal.cli.auth.revokeToken, {
      tokenHash: tokenHash,
    }));

  return revoked
    ? new Response(null, { status: 204 })
    : jsonError(401, "Login is invalid or already revoked");
});

export const revokeToken = internalMutation({
  args: { tokenHash: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    const token = await ctx.db
      .query("cliTokens")
      .withIndex("by_tokenHash", (q) => q.eq("tokenHash", args.tokenHash))
      .unique();
    // No role or account check: a demoted owner or a disabled account can come back.
    if (!token || token.status !== "active" || token.lentToAgent === true) {
      return false;
    }
    await ctx.db.patch(token._id, { status: "revoked" });

    return true;
  },
});

export const selectOnboardingOrg = internalMutation({
  args: {
    tokenHash: v.string(),
    orgId: v.id("orgs"),
  },
  returns: v.union(v.null(), onboardingContextValidator),
  handler: async (
    ctx,
    args,
  ): Promise<Infer<typeof onboardingContextValidator> | null> => {
    const resolved = await resolveActiveCliToken(ctx, args.tokenHash, false);
    if (!resolved) return null;
    if (resolved.memberPolicies) {
      throw new ClientError(ADMIN_ONLY_REFUSAL, "forbidden");
    }
    const { token } = resolved;
    const user = await userByAuthId(ctx, token.authId);
    if (!user) throw new Error("CLI token user was not found");
    const membership = await ctx.db
      .query("orgMembers")
      .withIndex("by_orgId_and_userId", (q) =>
        q.eq("orgId", args.orgId).eq("userId", user._id),
      )
      .unique();
    if (
      !membership ||
      (membership.role !== "owner" && membership.role !== "admin")
    ) {
      throw new ClientError(
        "CLI org selection requires owner or admin role",
        "forbidden",
      );
    }

    const account = await ctx.db
      .query("accounts")
      .withIndex("by_orgId", (q) => q.eq("orgId", args.orgId))
      .unique();
    if (!account || account.status !== "active") {
      throw new ClientError("Selected org does not have an active API account");
    }

    await ctx.db.patch(token._id, {
      orgId: args.orgId,
      accountId: account._id,
      lastUsedAt: Date.now(),
    });

    return await onboardingContext(ctx, token.authId, args.orgId);
  },
});

export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  let binary = "";
  for (const byte of new Uint8Array(digest))
    binary += String.fromCharCode(byte);

  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function onboardingContext(
  ctx: MutationCtx,
  authId: string,
  currentOrgId: Id<"orgs">,
): Promise<Infer<typeof onboardingContextValidator>> {
  const user = await userByAuthId(ctx, authId);
  if (!user) throw new Error("CLI token user was not found");
  const memberships = await ctx.db
    .query("orgMembers")
    .withIndex("by_userId", (q) => q.eq("userId", user._id))
    .collect();
  const orgs: OnboardingOrg[] = [];
  for (const membership of memberships) {
    if (membership.role !== "owner" && membership.role !== "admin") continue;
    const org = await ctx.db.get(membership.orgId);
    if (!org) continue;
    const account = await ctx.db
      .query("accounts")
      .withIndex("by_orgId", (q) => q.eq("orgId", org._id))
      .unique();
    const accountStatus: OnboardingOrg["accountStatus"] =
      account?.status ?? "missing";
    orgs.push({
      id: org._id,
      name: org.name,
      slug: org.slug,
      role: membership.role,
      plan: org.plan,
      accountStatus: accountStatus,
    });
  }

  const projects = await ctx.db
    .query("projects")
    .withIndex("by_orgId_and_slug", (q) => q.eq("orgId", currentOrgId))
    .collect();
  const currentAccount = await ctx.db
    .query("accounts")
    .withIndex("by_orgId", (q) => q.eq("orgId", currentOrgId))
    .unique();

  return {
    currentOrgId: currentOrgId,
    orgs: orgs.sort((a, b) => a.name.localeCompare(b.name)),
    projects: projects
      .map((project) => ({
        id: project._id,
        name: project.name,
        slug: project.slug,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    account: currentAccount
      ? {
          id: currentAccount._id,
          username: currentAccount.username,
          status: currentAccount.status,
        }
      : null,
    user: {
      authId: user.authId,
      email: user.email,
      name: user.name,
    },
  };
}

async function memberOrgs(
  ctx: QueryCtx,
  user: Doc<"users">,
): Promise<(Doc<"orgs"> & { role: OrgRole })[]> {
  const memberships = await ctx.db
    .query("orgMembers")
    .withIndex("by_userId", (q) => q.eq("userId", user._id))
    .collect();
  const orgs = await Promise.all(
    memberships.map(async ({ orgId, role }) => {
      const org = await ctx.db.get(orgId);

      return org ? { ...org, role: role } : null;
    }),
  );

  return orgs.filter((org) => org !== null);
}

// What the dashboard's `/mcp-auth/start` page offers to sign an MCP client in to.
export const mcpSignInOrgs = query({
  args: {},
  returns: v.array(
    v.object({
      orgId: v.id("orgs"),
      slug: v.string(),
      name: v.string(),
      role: orgMembersFields.role,
      selected: v.boolean(),
      provisioned: v.boolean(),
    }),
  ),
  handler: async (
    ctx,
  ): Promise<
    {
      orgId: Id<"orgs">;
      slug: string;
      name: string;
      role: OrgRole;
      selected: boolean;
      provisioned: boolean;
    }[]
  > => {
    const authUser = await authKit.getAuthUser(ctx);
    if (!authUser) {
      throw new Error("User not found or not authenticated");
    }
    const user = await userByAuthId(ctx, authUser.id);
    if (!user) return [];
    const selected = (await getActiveOrgForUser(ctx, user._id))?._id;
    const orgs = await memberOrgs(ctx, user);

    const listed = await Promise.all(
      orgs.map(async ({ _id, name, role, slug }) => ({
        orgId: _id,
        slug: slug,
        name: name,
        role: role,
        selected: _id === selected,
        provisioned:
          (await ctx.db
            .query("accounts")
            .withIndex("by_orgId", (q) => q.eq("orgId", _id))
            .first()) !== null,
      })),
    );

    return listed.sort(
      (a, b) =>
        Number(b.selected) - Number(a.selected) || a.name.localeCompare(b.name),
    );
  },
});

// A login lent to the agent is unknown to the CLI plane: it cannot mint keys or sessions there.
// `memberPolicies` is set below admin, read live so a role change applies on the next request.
export async function resolveActiveCliToken(
  ctx: MutationCtx,
  tokenHash: string,
  acceptsLent: boolean,
): Promise<{
  token: Doc<"cliTokens">;
  account: Doc<"accounts">;
  memberPolicies?: ScopedPolicy[];
} | null> {
  const token = await ctx.db
    .query("cliTokens")
    .withIndex("by_tokenHash", (q) => q.eq("tokenHash", tokenHash))
    .unique();
  const now = Date.now();
  if (
    !token ||
    token.status !== "active" ||
    (token.expiresAt !== undefined && token.expiresAt < now) ||
    (token.lentToAgent === true && !acceptsLent)
  ) {
    return null;
  }

  const account = await ctx.db.get(token.accountId);
  if (!account || account.status !== "active") return null;

  // Stops working the moment the membership is removed, a lent one once it drops below admin.
  const user = await userByAuthId(ctx, token.authId);
  const membership = user
    ? await getOrgMembership(ctx, token.orgId, user._id)
    : null;
  if (!user || !membership) return null;
  const admin = orgRoleMeets(membership.role, "admin");
  if (token.lentToAgent === true && !admin) return null;

  if (
    token.lastUsedAt === undefined ||
    now - token.lastUsedAt >= CLI_TOKEN_LAST_USED_WRITE_INTERVAL_MS
  ) {
    await ctx.db.patch(token._id, { lastUsedAt: now });
  }
  if (admin) return { token: token, account: account };
  const access = await memberAccess(ctx, token.orgId, user);

  return {
    token: token,
    account: account,
    memberPolicies: [...(access?.policies ?? [])],
  };
}

// By conversation, not token: a login re-minted mid-conversation inherits what the last one read.
async function conversationObserved(
  ctx: MutationCtx,
  token: Doc<"cliTokens">,
): Promise<boolean> {
  const conversation = token.lentConversation;
  if (token.lentToAgent !== true || conversation === undefined) return false;
  const mark = await ctx.db
    .query("observedConversations")
    .withIndex("by_authId_and_conversationKey", (q) =>
      q.eq("authId", token.authId).eq("conversationKey", conversation),
    )
    .first();

  return mark !== null;
}
