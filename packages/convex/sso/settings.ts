import { createFunctionHandle } from "convex/server";
import { v } from "convex/values";
import { components, internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { wrappedKeyValidator } from "../account/keys";
import { authKit } from "../auth";
import { requireDashboardPermission } from "../model/access";
import { accountCipherForWrite, listWrappedKeys } from "../model/accountKeys";
import {
  appendAuditEvent,
  auditDetailsJson,
  dashboardAuditActor,
} from "../model/auditEvents";
import { ClientError } from "../model/clientError";
import type { EncryptedBlob, WrappedAccountKey } from "../model/envelope";
import {
  getOrgMembership,
  orgRoleMeets,
  requireOrgMember,
  userByAuthId,
} from "../model/ownership/org";
import { authProvider } from "../model/selfHostAuth";
import {
  connectionView,
  domainServes,
  normalizeConnectionInput,
  normalizeGroupRules,
  providerRow,
  ssoConnectionInput,
  ssoConnectionView,
  ssoGroupRuleInput,
  ssoSettingsView,
  type SsoConnectionInput,
  type SsoConnectionView,
  type SsoGroupRuleInput,
  type SsoProviderRow,
  type SsoRole,
  type SsoSettingsView,
} from "../model/ssoRules";
import { assertWithinReach, recordMemberAudit } from "../org/members";
import { ssoRoleValidator } from "../schema";
import { selfHostUser } from "../user";

const MAX_CONNECTIONS = 100;
const MAX_LANDING_ATTEMPTS = 5;
const LANDING_RETRY_MS = 5_000;

const sealedSecret = v.object({
  providerId: v.string(),
  accountId: v.id("accounts"),
  keys: v.array(wrappedKeyValidator),
  blob: v.object({ ciphertext: v.string(), iv: v.string(), tag: v.string() }),
});

const settingsPatch = {
  defaultRole: v.optional(ssoRoleValidator),
  groupRules: v.optional(v.array(ssoGroupRuleInput)),
};

// The dashboard's SSO tab; the `...For` twins below answer the API for a CLI login's `authId`.
export const get = query({
  args: { orgId: v.id("orgs") },
  returns: ssoSettingsView,
  handler: async (ctx, args): Promise<SsoSettingsView> => {
    await editor(ctx, args.orgId, await signedInAuthId(ctx));

    return await readSettings(ctx, args.orgId);
  },
});

export const update = mutation({
  args: { orgId: v.id("orgs"), ...settingsPatch },
  returns: ssoSettingsView,
  handler: async (ctx, args): Promise<SsoSettingsView> => {
    const { orgId, ...patch } = args;
    const caller = await editor(ctx, orgId, await signedInAuthId(ctx));

    return await applyUpdate(ctx, caller, orgId, patch);
  },
});

export const addConnection = mutation({
  args: { orgId: v.id("orgs"), connection: ssoConnectionInput },
  returns: ssoConnectionView,
  handler: async (ctx, args): Promise<SsoConnectionView> => {
    const caller = await editor(ctx, args.orgId, await signedInAuthId(ctx));

    return await insertConnection(ctx, caller, args.orgId, args.connection);
  },
});

export const removeConnection = mutation({
  args: { orgId: v.id("orgs"), connectionId: v.string() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const caller = await editor(ctx, args.orgId, await signedInAuthId(ctx));
    await deleteConnection(ctx, caller, args.orgId, args.connectionId);

    return null;
  },
});

export const getFor = internalQuery({
  args: { authId: v.string(), orgId: v.string() },
  returns: ssoSettingsView,
  handler: async (ctx, args): Promise<SsoSettingsView> => {
    const orgId = accountOrg(ctx, args.orgId);
    await editor(ctx, orgId, args.authId);

    return await readSettings(ctx, orgId);
  },
});

export const updateFor = internalMutation({
  args: { authId: v.string(), orgId: v.string(), ...settingsPatch },
  returns: ssoSettingsView,
  handler: async (ctx, args): Promise<SsoSettingsView> => {
    const { authId, orgId: rawOrgId, ...patch } = args;
    const orgId = accountOrg(ctx, rawOrgId);
    const caller = await editor(ctx, orgId, authId);

    return await applyUpdate(ctx, caller, orgId, patch);
  },
});

export const addConnectionFor = internalMutation({
  args: {
    authId: v.string(),
    orgId: v.string(),
    connection: ssoConnectionInput,
  },
  returns: ssoConnectionView,
  handler: async (ctx, args): Promise<SsoConnectionView> => {
    const orgId = accountOrg(ctx, args.orgId);
    const caller = await editor(ctx, orgId, args.authId);

    return await insertConnection(ctx, caller, orgId, args.connection);
  },
});

export const removeConnectionFor = internalMutation({
  args: { authId: v.string(), orgId: v.string(), connectionId: v.string() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const orgId = accountOrg(ctx, args.orgId);
    const caller = await editor(ctx, orgId, args.authId);
    await deleteConnection(ctx, caller, orgId, args.connectionId);

    return null;
  },
});

// Sealed, with the account's wrapped keys: the SSO action opens them, so no query returns a secret.
export const sealedSecrets = internalQuery({
  args: { providerIds: v.array(v.string()) },
  returns: v.array(sealedSecret),
  handler: async (
    ctx,
    args,
  ): Promise<
    Array<{
      providerId: string;
      accountId: Id<"accounts">;
      keys: WrappedAccountKey[];
      blob: EncryptedBlob;
    }>
  > => {
    const sealed = [];
    for (const providerId of args.providerIds) {
      const row = await secretRow(ctx, providerId);
      if (!row) continue;
      sealed.push({
        providerId: providerId,
        accountId: row.accountId,
        keys: await listWrappedKeys(ctx, row.accountId),
        blob: {
          ciphertext: row.encryptedSecret,
          iv: row.secretIv,
          tag: row.secretTag,
        },
      });
    }

    return sealed;
  },
});

// The managed portal link checks the caller here before it calls WorkOS.
export const workosTarget = internalQuery({
  args: { authId: v.string(), orgId: v.string() },
  returns: v.object({
    orgId: v.id("orgs"),
    name: v.string(),
    workosOrganizationId: v.union(v.null(), v.string()),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{
    orgId: Id<"orgs">;
    name: string;
    workosOrganizationId: string | null;
  }> => {
    const orgId = accountOrg(ctx, args.orgId);
    await editor(ctx, orgId, args.authId);
    const org = await ctx.db.get(orgId);
    if (!org) throw new ClientError("Organization not found", "not_found");
    const settings = await settingsRow(ctx, orgId);

    return {
      orgId: orgId,
      name: org.name,
      workosOrganizationId: settings?.workosOrganizationId ?? null,
    };
  },
});

export const linkWorkos = internalMutation({
  args: { orgId: v.id("orgs"), workosOrganizationId: v.string() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const settings = await settingsRow(ctx, args.orgId);
    if (settings) {
      await ctx.db.patch(settings._id, {
        workosOrganizationId: args.workosOrganizationId,
        updatedAt: Date.now(),
      });
    } else {
      await ctx.db.insert("orgSso", {
        orgId: args.orgId,
        defaultRole: "member",
        groupRules: [],
        workosOrganizationId: args.workosOrganizationId,
        updatedAt: Date.now(),
      });
    }

    return null;
  },
});

// A person's first SSO sign-in: their row, then the org their domain's connection belongs to
// with its default role, and every org a group rule names. Later sign-ins change nothing.
export const land = internalMutation({
  args: {
    authId: v.string(),
    email: v.string(),
    name: v.string(),
    providerId: v.string(),
    groups: v.array(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const provider = await findProvider(ctx, args.providerId);
    const orgId =
      provider?.organizationId &&
      ctx.db.normalizeId("orgs", provider.organizationId);
    if (!provider || !orgId) {
      throw new ClientError("This SSO connection is gone", "not_found");
    }
    if (!domainServes(provider.domain, args.email)) {
      throw new ClientError(
        `${provider.domain} cannot sign in ${args.email}`,
        "forbidden",
      );
    }

    await ctx.runMutation(components.workOSAuthKit.lib.onWebhookEvent, {
      event: {
        id: `sync:${args.authId}`,
        createdAt: new Date().toISOString(),
        event: "user.created",
        data: selfHostUser({
          id: args.authId,
          email: args.email.toLowerCase(),
          firstName: args.name || args.email,
        }),
      },
      onEventHandle: await createFunctionHandle(internal.auth.authKitEvent),
    });
    const user = await userByAuthId(ctx, args.authId);
    if (!user) throw new Error("SSO user row was not created");

    for (const [target, role] of await landingRoles(ctx, orgId, args.groups)) {
      if (!(await ctx.db.get(target))) continue;
      if (await getOrgMembership(ctx, target, user._id)) continue;
      const membershipId = await ctx.db.insert("orgMembers", {
        orgId: target,
        userId: user._id,
        role: role,
        createdAt: Date.now(),
      });
      await recordMemberAudit(ctx, user, user.email, "joined", {
        orgId: target,
        id: membershipId,
        role: role,
      });
    }
    await ctx.db.patch(user._id, { activeOrgId: orgId });

    return null;
  },
});

// WorkOS signed someone in through an org's SSO connection: they land with its default role.
// The membership event can beat the user's own, so a missing row waits a little.
export const workosMemberAdded = internalMutation({
  args: {
    workosOrganizationId: v.string(),
    authId: v.string(),
    attempt: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const settings = await linkedSettings(ctx, args.workosOrganizationId);
    if (!settings) return null;
    const user = await userByAuthId(ctx, args.authId);
    if (!user) {
      if (args.attempt < MAX_LANDING_ATTEMPTS) {
        await ctx.scheduler.runAfter(
          LANDING_RETRY_MS,
          internal.sso.settings.workosMemberAdded,
          { ...args, attempt: args.attempt + 1 },
        );
      }

      return null;
    }
    if (await getOrgMembership(ctx, settings.orgId, user._id)) return null;
    const membershipId = await ctx.db.insert("orgMembers", {
      orgId: settings.orgId,
      userId: user._id,
      role: settings.defaultRole,
      createdAt: Date.now(),
    });
    await recordMemberAudit(ctx, user, user.email, "joined", {
      orgId: settings.orgId,
      id: membershipId,
      role: settings.defaultRole,
    });

    return null;
  },
});

// WorkOS dropped someone from a linked org, or its directory deleted them: they leave the org.
export const workosMemberRemoved = internalMutation({
  args: {
    workosOrganizationId: v.string(),
    authId: v.optional(v.string()),
    email: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const settings = await linkedSettings(ctx, args.workosOrganizationId);
    if (!settings) return null;
    const email = args.email?.toLowerCase();
    const user = args.authId
      ? await userByAuthId(ctx, args.authId)
      : email
        ? await ctx.db
            .query("users")
            .withIndex("by_email", (q) => q.eq("email", email))
            .first()
        : null;
    if (user) await dropMember(ctx, settings.orgId, user);

    return null;
  },
});

// Removes a person the identity provider dropped; the org owner stays.
async function dropMember(
  ctx: MutationCtx,
  orgId: Id<"orgs">,
  user: Doc<"users">,
): Promise<void> {
  const membership = await getOrgMembership(ctx, orgId, user._id);
  const org = await ctx.db.get(orgId);
  if (!membership || !org || org.ownerAuthId === user.authId) return;
  await ctx.db.delete(membership._id);
  await recordMemberAudit(ctx, user, user.email, "removed", {
    orgId: orgId,
    id: membership._id,
    role: membership.role,
    roleId: membership.roleId,
  });
}

async function settingsRow(
  ctx: QueryCtx | MutationCtx,
  orgId: Id<"orgs">,
): Promise<Doc<"orgSso"> | null> {
  return await ctx.db
    .query("orgSso")
    .withIndex("by_orgId", (q) => q.eq("orgId", orgId))
    .unique();
}

function accountOrg(ctx: QueryCtx | MutationCtx, orgId: string): Id<"orgs"> {
  const id = ctx.db.normalizeId("orgs", orgId);
  if (!id)
    throw new ClientError("This account has no organization", "not_found");

  return id;
}

async function applyUpdate(
  ctx: MutationCtx,
  caller: Doc<"users">,
  orgId: Id<"orgs">,
  patch: { defaultRole?: SsoRole; groupRules?: SsoGroupRuleInput[] },
): Promise<SsoSettingsView> {
  if (patch.defaultRole) {
    await assertWithinReach(ctx, orgId, caller, patch.defaultRole);
  }
  const groupRules = patch.groupRules
    ? await checkedRules(ctx, caller, normalizeGroupRules(patch.groupRules))
    : undefined;
  const settings = await settingsRow(ctx, orgId);
  if (settings) {
    await ctx.db.patch(settings._id, {
      ...(patch.defaultRole ? { defaultRole: patch.defaultRole } : {}),
      ...(groupRules ? { groupRules: groupRules } : {}),
      updatedAt: Date.now(),
    });
  } else {
    await ctx.db.insert("orgSso", {
      orgId: orgId,
      defaultRole: patch.defaultRole ?? "member",
      groupRules: groupRules ?? [],
      updatedAt: Date.now(),
    });
  }
  await recordSsoAudit(
    ctx,
    caller,
    orgId,
    "updated",
    { kind: "sso", id: orgId },
    "SSO settings updated",
    { defaultRole: patch.defaultRole, groupRules: groupRules },
  );

  return await readSettings(ctx, orgId);
}

// A rule may land people only in orgs whose members the caller manages, at a tier they reach.
async function checkedRules(
  ctx: MutationCtx,
  caller: Doc<"users">,
  rules: SsoGroupRuleInput[],
): Promise<Doc<"orgSso">["groupRules"]> {
  const checked: Doc<"orgSso">["groupRules"] = [];
  for (const rule of rules) {
    const target = ctx.db.normalizeId("orgs", rule.orgId);
    if (!target || !(await ctx.db.get(target))) {
      throw new ClientError(
        `Organization ${rule.orgId} not found`,
        "not_found",
      );
    }
    await requireOrgMember(ctx, target, caller._id);
    await requireDashboardPermission(ctx, target, caller, "members:write");
    await assertWithinReach(ctx, target, caller, rule.role);
    checked.push({ group: rule.group, orgId: target, role: rule.role });
  }

  return checked;
}

async function deleteConnection(
  ctx: MutationCtx,
  caller: Doc<"users">,
  orgId: Id<"orgs">,
  connectionId: string,
): Promise<void> {
  const provider = await findProvider(ctx, connectionId);
  if (!provider || provider.organizationId !== orgId) {
    throw new ClientError("SSO connection not found", "not_found");
  }
  await ctx.runMutation(components.betterAuth.adapter.deleteOne, {
    input: {
      model: "ssoProvider",
      where: [{ field: "providerId", value: connectionId }],
    },
  });
  const secret = await secretRow(ctx, connectionId);
  if (secret) await ctx.db.delete(secret._id);
  await recordSsoAudit(
    ctx,
    caller,
    orgId,
    "connection-removed",
    { kind: "sso", id: connectionId, name: provider.domain },
    "SSO connection removed",
  );
}

async function editor(
  ctx: QueryCtx | MutationCtx,
  orgId: Id<"orgs">,
  authId: string,
): Promise<Doc<"users">> {
  const caller = await userByAuthId(ctx, authId);
  if (!caller) throw new ClientError("User not found", "unauthorized");
  await requireOrgMember(ctx, orgId, caller._id);
  await requireDashboardPermission(ctx, orgId, caller, "members:write");

  return caller;
}

async function findProvider(
  ctx: QueryCtx | MutationCtx,
  providerId: string,
): Promise<SsoProviderRow | null> {
  return await ctx.runQuery(components.betterAuth.adapter.findOne, {
    model: "ssoProvider",
    where: [{ field: "providerId", value: providerId }],
  });
}

async function insertConnection(
  ctx: MutationCtx,
  caller: Doc<"users">,
  orgId: Id<"orgs">,
  input: SsoConnectionInput,
): Promise<SsoConnectionView> {
  if (authProvider() !== "self-host") {
    throw new ClientError(
      "On the managed service SSO is set up in the WorkOS portal: ask for its link",
    );
  }
  const connection = normalizeConnectionInput(input);
  const existing = await listProviders(ctx);
  if (existing.length >= MAX_CONNECTIONS) {
    throw new ClientError(`At most ${MAX_CONNECTIONS} SSO connections`);
  }
  // Overlapping domains would let one connection sign in the other's people.
  const clash = existing.find(
    (provider) =>
      domainServes(provider.domain, `@${connection.domain}`) ||
      domainServes(connection.domain, `@${provider.domain}`),
  );
  if (clash) {
    throw new ClientError(
      `${clash.domain} already has an SSO connection`,
      "conflict",
    );
  }
  const row = providerRow(connection, orgId);
  if (!(await settingsRow(ctx, orgId))) {
    await ctx.db.insert("orgSso", {
      orgId: orgId,
      defaultRole: "member",
      groupRules: [],
      updatedAt: Date.now(),
    });
  }
  if (connection.type === "oidc") {
    await sealSecret(ctx, orgId, row.providerId, connection.clientSecret);
  }
  await ctx.runMutation(components.betterAuth.adapter.create, {
    input: { model: "ssoProvider", data: row },
  });
  await recordSsoAudit(
    ctx,
    caller,
    orgId,
    "connection-added",
    { kind: "sso", id: row.providerId, name: row.domain },
    "SSO connection added",
    { type: connection.type, domain: row.domain, issuer: row.issuer },
  );

  return connectionView(row);
}

async function landingRoles(
  ctx: MutationCtx,
  orgId: Id<"orgs">,
  groups: string[],
): Promise<Map<Id<"orgs">, SsoRole>> {
  const settings = await settingsRow(ctx, orgId);
  const roles = new Map<Id<"orgs">, SsoRole>();
  for (const rule of settings?.groupRules ?? []) {
    if (!groups.includes(rule.group)) continue;
    const held = roles.get(rule.orgId);
    roles.set(
      rule.orgId,
      held && orgRoleMeets(held, rule.role) ? held : rule.role,
    );
  }
  // A rule for the connection's own org overrides its default role.
  if (!roles.has(orgId)) roles.set(orgId, settings?.defaultRole ?? "member");

  return roles;
}

async function linkedSettings(
  ctx: QueryCtx | MutationCtx,
  workosOrganizationId: string,
): Promise<Doc<"orgSso"> | null> {
  return await ctx.db
    .query("orgSso")
    .withIndex("by_workosOrganizationId", (q) =>
      q.eq("workosOrganizationId", workosOrganizationId),
    )
    .unique();
}

async function listProviders(
  ctx: QueryCtx | MutationCtx,
  orgId?: Id<"orgs">,
): Promise<SsoProviderRow[]> {
  const result = await ctx.runQuery(components.betterAuth.adapter.findMany, {
    model: "ssoProvider",
    where: orgId ? [{ field: "organizationId", value: orgId }] : undefined,
    paginationOpts: { numItems: MAX_CONNECTIONS, cursor: null },
  });

  return result.page;
}

async function orgAccountId(
  ctx: QueryCtx | MutationCtx,
  orgId: Id<"orgs">,
): Promise<Id<"accounts"> | null> {
  const account = await ctx.db
    .query("accounts")
    .withIndex("by_orgId", (q) => q.eq("orgId", orgId))
    .unique();

  return account?._id ?? null;
}

async function readSettings(
  ctx: QueryCtx | MutationCtx,
  orgId: Id<"orgs">,
): Promise<SsoSettingsView> {
  const settings = await settingsRow(ctx, orgId);
  const selfHosted = authProvider() === "self-host";
  const groupRules: SsoSettingsView["groupRules"] = [];
  for (const rule of settings?.groupRules ?? []) {
    const org = await ctx.db.get(rule.orgId);
    if (org) groupRules.push({ ...rule, orgName: org.name });
  }

  return {
    provider: selfHosted ? "self-host" : "workos",
    defaultRole: settings?.defaultRole ?? "member",
    groupRules: groupRules,
    connections: selfHosted
      ? (await listProviders(ctx, orgId)).map(connectionView)
      : [],
    workosOrganizationId: settings?.workosOrganizationId ?? null,
  };
}

async function recordSsoAudit(
  ctx: MutationCtx,
  caller: Doc<"users">,
  orgId: Id<"orgs">,
  action: string,
  resource: { kind: "sso"; id: string; name?: string },
  summary: string,
  details?: Record<string, unknown>,
): Promise<void> {
  const accountId = await orgAccountId(ctx, orgId);
  if (!accountId) return;
  await appendAuditEvent(ctx.db, {
    accountId: accountId,
    actor: dashboardAuditActor({
      id: caller.authId,
      email: caller.email,
      name: caller.name,
    }),
    action: action,
    resource: resource,
    summary: summary,
    ...(details ? { detailsJson: auditDetailsJson(details) } : {}),
  });
}

async function sealSecret(
  ctx: MutationCtx,
  orgId: Id<"orgs">,
  providerId: string,
  clientSecret: string,
): Promise<void> {
  const accountId = await orgAccountId(ctx, orgId);
  if (!accountId) {
    throw new ClientError(
      "Account is still being provisioned; retry in a moment",
      "conflict",
    );
  }
  const cipher = await accountCipherForWrite(ctx, accountId);
  const blob = await cipher.encrypt("ssoSecrets:encryptedSecret", {
    clientSecret: clientSecret,
  });
  const fields = {
    accountId: accountId,
    providerId: providerId,
    encryptedSecret: blob.ciphertext,
    secretIv: blob.iv,
    secretTag: blob.tag,
    updatedAt: Date.now(),
  };
  const existing = await secretRow(ctx, providerId);
  if (existing) await ctx.db.replace(existing._id, fields);
  else await ctx.db.insert("ssoSecrets", fields);
}

async function secretRow(
  ctx: QueryCtx | MutationCtx,
  providerId: string,
): Promise<Doc<"ssoSecrets"> | null> {
  return await ctx.db
    .query("ssoSecrets")
    .withIndex("by_providerId", (q) => q.eq("providerId", providerId))
    .unique();
}

async function signedInAuthId(ctx: QueryCtx | MutationCtx): Promise<string> {
  const user = await authKit.getAuthUser(ctx);
  if (!user) throw new Error("User not found or not authenticated");

  return user.id;
}
