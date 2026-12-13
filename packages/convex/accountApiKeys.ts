/**
 * Scoped `bask_` keys: an allow list over API actions, optionally pinned to a project and
 * stage. The org's own account key lives in `accounts.secretHash`, rotated in `org/lifecycle`.
 */

import { v, type Infer } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  mutation,
  type MutationCtx,
} from "./_generated/server";
import { resolveRoleScope } from "./account/roles";
import { authKit } from "./auth";
import { requireDashboardPermission } from "./model/access";
import {
  ACCOUNT_KEY_PREFIX,
  keyHint,
  randomToken,
  sha256Hex,
} from "./model/accountSecrets";
import {
  appendAuditEvent,
  auditDetailsJson,
  dashboardAuditActor,
} from "./model/auditEvents";
import { ClientError } from "./model/clientError";
import {
  API_POLICY_ACTIONS,
  type ApiPolicyAction,
  type PolicyDocument,
} from "./model/policyDocument";
import { userByAuthId } from "./model/ownership/org";
import { resolveProjectStage } from "./model/projectScope";
import { auditEventsFields } from "./schema";

const RUN_ACTIONS: ApiPolicyAction[] = ["runs:read", "runs:write"];

export const keyActionsValidator = v.array(
  v.union(...API_POLICY_ACTIONS.map((action) => v.literal(action))),
);

const apiKeyValidator = v.object({
  keyId: v.id("accountApiKeys"),
  name: v.string(),
  description: v.optional(v.string()),
  keyHint: v.string(),
  actions: keyActionsValidator,
  project: v.optional(v.string()),
  stage: v.optional(v.string()),
  expiresAt: v.optional(v.number()),
  lastUsedAt: v.optional(v.number()),
  createdAt: v.number(),
});

const mintedKeyValidator = v.object({
  ...apiKeyValidator.fields,
  token: v.string(),
});

export type ApiKey = Infer<typeof apiKeyValidator>;
type MintedKey = Infer<typeof mintedKeyValidator>;

type KeyWriter = {
  account: Doc<"accounts">;
  member: Doc<"users">;
  user: { id: string; email?: string | null; name?: string | null };
};

export const create = mutation({
  args: {
    orgId: v.id("orgs"),
    name: v.string(),
    description: v.optional(v.string()),
    actions: keyActionsValidator,
    projectId: v.optional(v.id("projects")),
    stageId: v.optional(v.id("stages")),
    expiresAt: v.optional(v.number()),
  },
  returns: v.object({
    _id: v.id("accountApiKeys"),
    token: v.string(),
    keyHint: v.string(),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{ _id: Id<"accountApiKeys">; token: string; keyHint: string }> => {
    const writer = await requireKeyWriter(ctx, args.orgId);
    const now = Date.now();
    requireFutureExpiry(args.expiresAt, now);
    const scope = await resolveRoleScope(
      ctx,
      writer.account._id,
      args.projectId,
      args.stageId,
    );
    const token = randomToken(ACCOUNT_KEY_PREFIX);
    const hint = keyHint(ACCOUNT_KEY_PREFIX, token);
    const name = requiredName(args.name);
    const _id = await ctx.db.insert("accountApiKeys", {
      accountId: writer.account._id,
      ...scope,
      name: name,
      description: args.description?.trim() || undefined,
      keyHash: await sha256Hex(token),
      keyHint: hint,
      policy: keyPolicy(args.actions),
      expiresAt: args.expiresAt,
      createdBy: writer.member._id,
      createdAt: now,
      updatedAt: now,
    });
    await recordKeyAudit(ctx, writer, "account-key-created", _id, name, {
      actions: args.actions,
      expiresAt: args.expiresAt,
      ...scope,
    });

    return { _id: _id, token: token, keyHint: hint };
  },
});

export const remove = mutation({
  args: { orgId: v.id("orgs"), keyId: v.id("accountApiKeys") },
  returns: v.id("accountApiKeys"),
  handler: async (ctx, args): Promise<Id<"accountApiKeys">> => {
    const writer = await requireKeyWriter(ctx, args.orgId);
    const key = await ownedKey(ctx, writer, args.keyId);
    await ctx.db.delete(key._id);
    await recordKeyAudit(ctx, writer, "account-key-revoked", key._id, key.name);

    return key._id;
  },
});

/** An omitted field is kept; `scope: {}` unpins the key, `expiresAt: null` clears the expiry. */
export const update = mutation({
  args: {
    orgId: v.id("orgs"),
    keyId: v.id("accountApiKeys"),
    name: v.optional(v.string()),
    description: v.optional(v.string()),
    actions: v.optional(keyActionsValidator),
    scope: v.optional(
      v.object({
        projectId: v.optional(v.id("projects")),
        stageId: v.optional(v.id("stages")),
      }),
    ),
    expiresAt: v.optional(v.union(v.number(), v.null())),
  },
  returns: v.id("accountApiKeys"),
  handler: async (ctx, args): Promise<Id<"accountApiKeys">> => {
    const writer = await requireKeyWriter(ctx, args.orgId);
    const key = await ownedKey(ctx, writer, args.keyId);
    const now = Date.now();
    requireFutureExpiry(args.expiresAt ?? undefined, now);
    const scope = args.scope
      ? await resolveRoleScope(
          ctx,
          writer.account._id,
          args.scope.projectId,
          args.scope.stageId,
        )
      : undefined;
    const name = args.name === undefined ? key.name : requiredName(args.name);
    const patch: Partial<Doc<"accountApiKeys">> = {
      name: name,
      ...(args.description !== undefined
        ? { description: args.description.trim() || undefined }
        : {}),
      ...(args.actions ? { policy: keyPolicy(args.actions) } : {}),
      ...(args.scope
        ? { projectId: scope?.projectId, stageId: scope?.stageId }
        : {}),
      ...(args.expiresAt !== undefined
        ? { expiresAt: args.expiresAt ?? undefined }
        : {}),
      updatedAt: now,
    };
    await ctx.db.patch(key._id, patch);
    await recordKeyAudit(ctx, writer, "account-key-updated", key._id, name, {
      actions: args.actions,
      scope: args.scope,
      expiresAt: args.expiresAt,
    });

    return key._id;
  },
});

/** Keys minted over the API: `actions` defaults to a stage's runs, and every one expires. */
export const createFromApi = internalMutation({
  args: {
    accountId: v.id("accounts"),
    project: v.optional(v.string()),
    stage: v.optional(v.string()),
    actions: v.optional(keyActionsValidator),
    name: v.optional(v.string()),
    description: v.optional(v.string()),
    expiresAt: v.number(),
    createdByAuthId: v.optional(v.string()),
    actor: auditEventsFields.actor,
  },
  returns: v.union(mintedKeyValidator, v.null()),
  handler: async (ctx, args): Promise<MintedKey | null> => {
    const account = await ctx.db.get(args.accountId);
    if (!account) return null;
    // Half a scope would widen the key to the whole account.
    if ((args.project === undefined) !== (args.stage === undefined))
      throw new ClientError("project and stage must be given together");
    const scope =
      args.project !== undefined && args.stage !== undefined
        ? await resolveProjectStage(ctx, account, args.project, args.stage)
        : undefined;
    if (scope === null) return null;
    const actions = args.actions ?? RUN_ACTIONS;
    if (!scope && !args.actions)
      throw new ClientError("A key without actions needs project and stage");
    const name = args.name
      ? requiredName(args.name)
      : scope
        ? `${scope.projectDoc.name}/${scope.stageDoc.name} runs`
        : "API key";
    const creator = args.createdByAuthId
      ? await userByAuthId(ctx, args.createdByAuthId)
      : null;
    const token = randomToken(ACCOUNT_KEY_PREFIX);
    const now = Date.now();
    requireFutureExpiry(args.expiresAt, now);
    const row = {
      accountId: account._id,
      projectId: scope?.projectDoc._id,
      stageId: scope?.stageDoc._id,
      name: name,
      description: args.description?.trim() || undefined,
      keyHash: await sha256Hex(token),
      keyHint: keyHint(ACCOUNT_KEY_PREFIX, token),
      policy: keyPolicy(actions),
      expiresAt: args.expiresAt,
      createdBy: creator?._id,
      createdAt: now,
      updatedAt: now,
    };
    const keyId = await ctx.db.insert("accountApiKeys", row);
    await appendAuditEvent(ctx.db, {
      accountId: account._id,
      projectId: row.projectId,
      stageId: row.stageId,
      actor: args.actor,
      action: "account-key-created",
      resource: { kind: "accountApiKey", id: keyId, name: name },
      summary: `account key created: ${name}`,
      detailsJson: auditDetailsJson({
        actions: actions,
        expiresAt: args.expiresAt,
      }),
    });

    return {
      ...apiKey({ ...row, _id: keyId }, scope),
      token: token,
    };
  },
});

export const listForApi = internalQuery({
  args: { accountId: v.id("accounts") },
  returns: v.array(apiKeyValidator),
  handler: async (ctx, args): Promise<ApiKey[]> => {
    const keys = await ctx.db
      .query("accountApiKeys")
      .withIndex("by_accountId", (q) => q.eq("accountId", args.accountId))
      .take(1000);
    const projects = new Map<Id<"projects">, Doc<"projects"> | null>();
    const stages = new Map<Id<"stages">, Doc<"stages"> | null>();
    for (const key of keys) {
      if (key.projectId && !projects.has(key.projectId))
        projects.set(key.projectId, await ctx.db.get(key.projectId));
      if (key.stageId && !stages.has(key.stageId))
        stages.set(key.stageId, await ctx.db.get(key.stageId));
    }

    return keys.map((key): ApiKey => {
      const projectDoc = key.projectId ? projects.get(key.projectId) : null;
      const stageDoc = key.stageId ? stages.get(key.stageId) : null;

      return apiKey(
        key,
        projectDoc && stageDoc
          ? { projectDoc: projectDoc, stageDoc: stageDoc }
          : undefined,
      );
    });
  },
});

export const revokeFromApi = internalMutation({
  args: {
    accountId: v.id("accounts"),
    keyId: v.string(),
    actor: auditEventsFields.actor,
  },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    const keyId = ctx.db.normalizeId("accountApiKeys", args.keyId);
    const key = keyId ? await ctx.db.get(keyId) : null;
    if (!key || key.accountId !== args.accountId) return false;
    await ctx.db.delete(key._id);
    await appendAuditEvent(ctx.db, {
      accountId: key.accountId,
      projectId: key.projectId,
      stageId: key.stageId,
      actor: args.actor,
      action: "account-key-revoked",
      resource: { kind: "accountApiKey", id: key._id, name: key.name },
      summary: `account key revoked: ${key.name}`,
    });

    return true;
  },
});

export function grantedActions(policy: PolicyDocument): ApiPolicyAction[] {
  const granted = new Set(
    policy.rules
      .filter((rule) => rule.effect === "allow")
      .flatMap((rule) => rule.actions),
  );

  return API_POLICY_ACTIONS.filter((action) => granted.has(action));
}

function apiKey(
  key: Omit<Doc<"accountApiKeys">, "_creationTime">,
  scope: { projectDoc: Doc<"projects">; stageDoc: Doc<"stages"> } | undefined,
): ApiKey {
  return {
    keyId: key._id,
    name: key.name,
    ...(key.description ? { description: key.description } : {}),
    keyHint: key.keyHint,
    actions: grantedActions(key.policy),
    ...(scope
      ? { project: scope.projectDoc.name, stage: scope.stageDoc.name }
      : {}),
    ...(key.expiresAt !== undefined ? { expiresAt: key.expiresAt } : {}),
    ...(key.lastUsedAt !== undefined ? { lastUsedAt: key.lastUsedAt } : {}),
    createdAt: key.createdAt,
  };
}

function keyPolicy(actions: ApiPolicyAction[]): PolicyDocument {
  if (actions.length === 0) {
    throw new ClientError("Pick at least one permission");
  }

  return {
    version: 1,
    rules: [
      {
        id: "key",
        effect: "allow",
        actions: [...new Set(actions)].sort(),
      },
    ],
  };
}

async function ownedKey(
  ctx: MutationCtx,
  writer: KeyWriter,
  keyId: Id<"accountApiKeys">,
): Promise<Doc<"accountApiKeys">> {
  const key = await ctx.db.get(keyId);
  if (!key || key.accountId !== writer.account._id) {
    throw new ClientError("Key not found", "not_found");
  }

  return key;
}

async function recordKeyAudit(
  ctx: MutationCtx,
  writer: KeyWriter,
  action: string,
  keyId: Id<"accountApiKeys">,
  name: string,
  details?: Record<string, unknown>,
): Promise<void> {
  await appendAuditEvent(ctx.db, {
    accountId: writer.account._id,
    actor: dashboardAuditActor(writer.user),
    action: action,
    resource: { kind: "accountApiKey", id: keyId, name: name },
    summary: `${action.replace(/-/g, " ")}: ${name}`,
    ...(details ? { detailsJson: auditDetailsJson(details) } : {}),
  });
}

function requiredName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new ClientError("Name the key");

  return trimmed;
}

function requireFutureExpiry(expiresAt: number | undefined, now: number): void {
  if (expiresAt !== undefined && expiresAt <= now) {
    throw new ClientError("Expiry must be in the future");
  }
}

async function requireKeyWriter(
  ctx: MutationCtx,
  orgId: Id<"orgs">,
): Promise<KeyWriter> {
  const user = await authKit.getAuthUser(ctx);
  if (!user) {
    throw new Error("User not found or not authenticated");
  }
  const member = await userByAuthId(ctx, user.id);
  if (!member) throw new Error("User row not found");
  await requireDashboardPermission(ctx, orgId, member, "keys:write");
  const account = await ctx.db
    .query("accounts")
    .withIndex("by_orgId", (q) => q.eq("orgId", orgId))
    .unique();
  if (!account) {
    throw new ClientError("Provision the organization's API account first");
  }

  return { account: account, member: member, user: user };
}
