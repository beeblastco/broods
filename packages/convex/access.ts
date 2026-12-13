/**
 * Org-owned permissions, policies (rules over permissions, each in one scope) and roles (sets
 * of policies; a member holds one). Owners, admins and `access:write` roles may change them.
 */

import { v, type Infer } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import {
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import {
  activePolicies,
  assertGrantsWithinReach,
  dashboardPermissions,
  memberAccess,
  requireDashboardPermission,
  orgRoles,
  tierPermissions,
  type ScopedPolicy,
} from "./model/access";
import { randomToken } from "./model/accountSecrets";
import { actorsOf, actorValidator, type Actor } from "./model/actor";
import { requireActiveAccount } from "./model/activeAccount";
import {
  appendAuditEvent,
  auditDetailsJson,
  dashboardAuditActor,
  type AuditResource,
} from "./model/auditEvents";
import { ClientError } from "./model/clientError";
import { orgIdOf } from "./model/ownership/org";
import { assertPolicyUnreferenced } from "./model/policyReferences";
import {
  AGENT_POLICY_ACTIONS,
  API_POLICY_ACTIONS,
  DASHBOARD_DESCRIPTIONS,
  DASHBOARD_POLICY_ACTIONS,
  POLICY_CONDITION_OPERATORS,
  type DashboardPolicyAction,
  type PolicyCondition,
  type PolicyDocument,
  type PolicyResourceSelector,
  type PolicyRule,
} from "./model/policyDocument";
import { getActiveCaller, type ActiveAccount } from "./model/activeCaller";
import { orgMembersFields } from "./schema";

const AGENT_DESCRIPTIONS: Record<
  (typeof AGENT_POLICY_ACTIONS)[number],
  string
> = {
  "agent.invoke": "Address the agent at all",
  "tool.call": "Call a tool",
  "workspace.read": "Read workspace files",
  "workspace.write": "Write workspace files",
  "workspace.exec": "Run commands in the workspace",
  "subagent.run": "Run a subagent",
  "skill.load": "Load a skill",
};

const BUILT_IN: Array<{
  kind: "built-in";
  name: string;
  resource: string;
  description: string;
}> = [
  ...AGENT_POLICY_ACTIONS.map((name) => ({
    kind: "built-in" as const,
    name: name,
    resource: "agent",
    description: AGENT_DESCRIPTIONS[name],
  })),
  ...API_POLICY_ACTIONS.map((name) => ({
    kind: "built-in" as const,
    name: name,
    resource: name.split(":")[0] ?? "api",
    description: `${name.endsWith(":read") ? "Read" : "Change"} ${name.split(":")[0]} over the API`,
  })),
  ...DASHBOARD_POLICY_ACTIONS.map((name) => ({
    kind: "built-in" as const,
    name: name,
    resource: "dashboard",
    description: DASHBOARD_DESCRIPTIONS[name],
  })),
];

const BUILT_IN_ROLE_NAMES = new Set(["owner", "admin", "member"]);

const RESOURCE_LABELS: Array<[keyof PolicyResourceSelector, string]> = [
  ["toolNames", "tools"],
  ["mcpIds", "MCP servers"],
  ["workspaceIds", "workspaces"],
  ["workspaceNames", "workspaces"],
  ["filePaths", "files"],
  ["skillPaths", "skills"],
  ["subagentIds", "subagents"],
  ["resourceIds", "resources"],
];

const dashboardActionValidator = v.union(
  ...DASHBOARD_POLICY_ACTIONS.map((action) => v.literal(action)),
);

const conditionValidator = v.object({
  attribute: v.string(),
  operator: v.union(
    ...POLICY_CONDITION_OPERATORS.map((operator) => v.literal(operator.value)),
  ),
  value: v.string(),
});

const scopeValidator = v.object({
  projectId: v.optional(v.id("projects")),
  stageId: v.optional(v.id("stages")),
});

const permissionRowValidator = v.union(
  v.object({
    kind: v.literal("built-in"),
    name: v.string(),
    description: v.string(),
    resource: v.string(),
  }),
  v.object({
    kind: v.literal("custom"),
    _id: v.id("permissions"),
    name: v.string(),
    description: v.string(),
    resource: v.string(),
    createdAt: v.number(),
    createdBy: v.optional(actorValidator),
  }),
);

const ruleRowValidator = v.object({
  id: v.string(),
  effect: v.union(v.literal("allow"), v.literal("deny")),
  permissions: v.array(v.string()),
  scope: v.string(),
  target: v.optional(v.string()),
  condition: v.optional(v.string()),
});

const policyRowValidator = v.object({
  _id: v.id("agentPolicies"),
  name: v.string(),
  description: v.optional(v.string()),
  mode: v.union(v.literal("audit"), v.literal("enforce")),
  scope: v.string(),
  managedBy: v.optional(v.string()),
  rules: v.array(ruleRowValidator),
  permissions: v.array(v.string()),
  createdAt: v.number(),
  createdBy: v.optional(actorValidator),
});

const roleFields = {
  name: v.string(),
  description: v.string(),
  policyIds: v.array(v.id("agentPolicies")),
  members: v.array(actorValidator),
  permissions: v.array(dashboardActionValidator),
};

const roleRowValidator = v.union(
  v.object({
    kind: v.literal("built-in"),
    tier: orgMembersFields.role,
    ...roleFields,
  }),
  v.object({
    kind: v.literal("custom"),
    _id: v.id("orgRoles"),
    createdAt: v.number(),
    createdBy: v.optional(actorValidator),
    ...roleFields,
  }),
);

type PermissionRow = Infer<typeof permissionRowValidator>;
type PolicyRow = Infer<typeof policyRowValidator>;
type RoleRow = Infer<typeof roleRowValidator>;

type Ctx = QueryCtx | MutationCtx;

export const viewerPermissions = query({
  args: {
    projectId: v.optional(v.id("projects")),
    stageId: v.optional(v.id("stages")),
  },
  returns: v.array(dashboardActionValidator),
  handler: async (ctx, args): Promise<DashboardPolicyAction[]> => {
    const caller = await getActiveCaller(ctx);
    if (!caller) return [];
    const orgId = orgIdOf(ctx, caller.account);
    if (!orgId) return [];
    const access = await memberAccess(ctx, orgId, caller.user);
    if (!access) return [];

    return dashboardPermissions(access, {
      projectId: args.projectId,
      stageId: args.stageId,
    });
  },
});

export const listPermissions = query({
  args: {},
  returns: v.array(permissionRowValidator),
  handler: async (ctx): Promise<PermissionRow[]> => {
    const caller = await getActiveCaller(ctx);
    if (!caller) return [];
    const custom = await ctx.db
      .query("permissions")
      .withIndex("by_accountId_and_name", (q) =>
        q.eq("accountId", caller.account._id),
      )
      .collect();
    const creators = await actorsOf(
      ctx,
      custom.map((row) => row.createdBy),
    );

    return [
      ...BUILT_IN,
      ...custom.map((row): PermissionRow => ({
        kind: "custom",
        _id: row._id,
        name: row.name,
        description: row.description ?? "",
        resource: row.resource,
        createdAt: row.createdAt,
        createdBy: row.createdBy ? creators.get(row.createdBy) : undefined,
      })),
    ];
  },
});

export const createPermission = mutation({
  args: {
    name: v.string(),
    resource: v.string(),
    description: v.optional(v.string()),
  },
  returns: v.id("permissions"),
  handler: async (ctx, args): Promise<Id<"permissions">> => {
    const caller = await requireAccessWriter(ctx);
    const name = args.name.trim();
    if (!/^[a-z][a-z0-9_.:-]{2,80}$/.test(name)) {
      throw new ClientError(
        "A permission name is lowercase letters, digits, dots, dashes or colons",
      );
    }
    if (BUILT_IN.some((entry) => entry.name === name)) {
      throw new ClientError(`${name} is a built-in permission`);
    }
    const existing = await ctx.db
      .query("permissions")
      .withIndex("by_accountId_and_name", (q) =>
        q.eq("accountId", caller.account._id).eq("name", name),
      )
      .unique();
    if (existing) throw new ClientError(`${name} already exists`);
    const now = Date.now();

    return await ctx.db.insert("permissions", {
      accountId: caller.account._id,
      name: name,
      description: args.description?.trim() || undefined,
      resource: args.resource.trim() || "custom",
      createdBy: caller.user._id,
      createdAt: now,
      updatedAt: now,
    });
  },
});

export const removePermission = mutation({
  args: { permissionId: v.id("permissions") },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const caller = await requireAccessWriter(ctx);
    const row = await ctx.db.get(args.permissionId);
    if (!row || row.accountId !== caller.account._id) {
      throw new ClientError("Permission not found");
    }
    const policies = await accountPolicies(ctx, caller.account._id);
    const used = policies.find((policy) =>
      policy.document.rules.some((rule) => rule.actions.includes(row.name)),
    );
    if (used) {
      throw new ClientError(
        `${row.name} is used by the policy "${used.name}"; remove that rule first`,
      );
    }
    await ctx.db.delete(args.permissionId);

    return null;
  },
});

export const listPolicies = query({
  args: {},
  returns: v.array(policyRowValidator),
  handler: async (ctx): Promise<PolicyRow[]> => {
    const caller = await getActiveCaller(ctx);
    if (!caller) return [];
    const policies = await accountPolicies(ctx, caller.account._id);
    const names = await scopeNames(ctx, orgIdOf(ctx, caller.account), policies);
    const creators = await actorsOf(
      ctx,
      policies.map((policy) => policy.createdBy),
    );

    return policies.map((policy) => policyRow(policy, names, creators));
  },
});

export const createPolicy = mutation({
  args: {
    name: v.string(),
    description: v.optional(v.string()),
    mode: v.union(v.literal("audit"), v.literal("enforce")),
  },
  returns: v.id("agentPolicies"),
  handler: async (ctx, args): Promise<Id<"agentPolicies">> => {
    const caller = await requireAccessWriter(ctx);
    const name = policyName(args.name);
    const document: PolicyDocument = { version: 1, mode: args.mode, rules: [] };
    const now = Date.now();
    const policyId = await ctx.db.insert("agentPolicies", {
      accountId: caller.account._id,
      name: name,
      description: args.description?.trim() || undefined,
      document: document,
      status: "active",
      managedBy: "dashboard",
      createdBy: caller.user._id,
      createdAt: now,
      updatedAt: now,
    });
    await recordAccessAudit(
      ctx,
      caller,
      "created",
      { kind: "policy", id: policyId, name: name },
      "Policy created",
    );

    return policyId;
  },
});

export const updatePolicy = mutation({
  args: {
    policyId: v.id("agentPolicies"),
    name: v.optional(v.string()),
    description: v.optional(v.union(v.string(), v.null())),
    mode: v.optional(v.union(v.literal("audit"), v.literal("enforce"))),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const caller = await requireAccessWriter(ctx);
    const policy = await editablePolicy(ctx, caller.account._id, args.policyId);
    const document =
      args.mode !== undefined ? { ...policy.document, mode: args.mode } : null;
    // Audit grants and denies nothing, so either mode switch can widen what the policy grants.
    if (document && document.mode !== policy.document.mode) {
      await assertPolicyWithinReach(ctx, caller, policy, document);
    }
    await ctx.db.patch(policy._id, {
      ...(args.name !== undefined ? { name: policyName(args.name) } : {}),
      ...(args.description !== undefined
        ? { description: args.description?.trim() || undefined }
        : {}),
      ...(document ? { document: document } : {}),
      updatedAt: Date.now(),
    });
    await recordAccessAudit(
      ctx,
      caller,
      "updated",
      {
        kind: "policy",
        id: policy._id,
        name: args.name === undefined ? policy.name : policyName(args.name),
      },
      "Policy updated",
      { mode: args.mode },
    );

    return null;
  },
});

export const addRule = mutation({
  args: {
    policyId: v.id("agentPolicies"),
    permission: v.string(),
    effect: v.optional(v.union(v.literal("allow"), v.literal("deny"))),
    scope: scopeValidator,
    condition: v.optional(conditionValidator),
  },
  returns: v.string(),
  handler: async (ctx, args): Promise<string> => {
    const caller = await requireAccessWriter(ctx);
    const policy = await editablePolicy(ctx, caller.account._id, args.policyId);
    await assertOwnedScope(ctx, caller.account, args.scope);
    const known = await permissionNames(ctx, caller.account._id);
    if (!known.has(args.permission)) {
      throw new ClientError(`${args.permission} is not a permission`);
    }
    const dashboardAction = DASHBOARD_POLICY_ACTIONS.find(
      (action) => action === args.permission,
    );
    // The dashboard evaluator reads only the scope; any other condition would be inert.
    if (dashboardAction && args.condition) {
      throw new ClientError(
        "A dashboard permission takes only a project or stage scope",
      );
    }
    const conditions: PolicyCondition[] = [];
    if (args.scope.projectId) {
      conditions.push({
        attribute: "project.id",
        operator: "equals",
        value: args.scope.projectId,
      });
    }
    if (args.scope.stageId) {
      conditions.push({
        attribute: "stage.id",
        operator: "equals",
        value: args.scope.stageId,
      });
    }
    if (args.condition) {
      const { operator } = args.condition;
      conditions.push({
        attribute: args.condition.attribute.trim(),
        operator: operator,
        value:
          operator === "in" || operator === "notIn"
            ? args.condition.value.split(",").map((entry) => entry.trim())
            : args.condition.value.trim(),
      });
    }
    const rule: PolicyRule = {
      id: randomToken("rule_", 6),
      effect: args.effect ?? "allow",
      actions: [args.permission],
      ...(conditions.length > 0 ? { conditions: conditions } : {}),
    };
    const document = {
      ...policy.document,
      rules: [...policy.document.rules, rule],
    };
    if (dashboardAction && rule.effect === "allow") {
      await assertPolicyWithinReach(ctx, caller, policy, document);
    }
    await ctx.db.patch(policy._id, {
      document: document,
      updatedAt: Date.now(),
    });
    await recordAccessAudit(
      ctx,
      caller,
      "updated",
      { kind: "policy", id: policy._id, name: policy.name },
      "Policy rule added",
      { rule: rule },
    );

    return rule.id;
  },
});

export const removeRule = mutation({
  args: { policyId: v.id("agentPolicies"), ruleId: v.string() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const caller = await requireAccessWriter(ctx);
    const policy = await editablePolicy(ctx, caller.account._id, args.policyId);
    const document = {
      ...policy.document,
      rules: policy.document.rules.filter((rule) => rule.id !== args.ruleId),
    };
    // Dropping a deny can let an allow the deny was masking through.
    const dropped = policy.document.rules.find(
      (rule) => rule.id === args.ruleId,
    );
    if (dropped?.effect === "deny") {
      await assertPolicyWithinReach(ctx, caller, policy, document);
    }
    await ctx.db.patch(policy._id, {
      document: document,
      updatedAt: Date.now(),
    });
    if (dropped) {
      await recordAccessAudit(
        ctx,
        caller,
        "updated",
        { kind: "policy", id: policy._id, name: policy.name },
        "Policy rule removed",
        { rule: dropped },
      );
    }

    return null;
  },
});

export const removePolicy = mutation({
  args: { policyId: v.id("agentPolicies") },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const caller = await requireAccessWriter(ctx);
    const policy = await editablePolicy(ctx, caller.account._id, args.policyId);
    await assertPolicyUnreferenced(ctx, policy);
    const now = Date.now();
    await ctx.db.patch(policy._id, {
      status: "deleted",
      deletedAt: now,
      updatedAt: now,
    });
    await recordAccessAudit(
      ctx,
      caller,
      "deleted",
      { kind: "policy", id: policy._id, name: policy.name },
      "Policy deleted",
    );

    return null;
  },
});

export const listRoles = query({
  args: {},
  returns: v.array(roleRowValidator),
  handler: async (ctx): Promise<RoleRow[]> => {
    const caller = await getActiveCaller(ctx);
    if (!caller) return [];
    const orgId = orgIdOf(ctx, caller.account);
    if (!orgId) return [];
    const [memberships, roles] = await Promise.all([
      ctx.db
        .query("orgMembers")
        .withIndex("by_orgId_and_userId", (q) => q.eq("orgId", orgId))
        .collect(),
      orgRoles(ctx, orgId),
    ]);
    const people = await actorsOf(ctx, [
      ...memberships.map((membership) => membership.userId),
      ...roles.map((role) => role.createdBy),
    ]);
    const membersOf = (
      pick: (membership: Doc<"orgMembers">) => boolean,
    ): Actor[] =>
      memberships
        .filter(pick)
        .map((membership) => people.get(membership.userId))
        .filter((actor): actor is Actor => actor !== undefined);
    const builtIn: RoleRow[] = [
      {
        kind: "built-in",
        tier: "owner",
        name: "Owner",
        description: "Everything, including deleting the organization",
        policyIds: [],
        members: membersOf((m) => m.role === "owner"),
        permissions: tierPermissions("owner"),
      },
      {
        kind: "built-in",
        tier: "admin",
        name: "Admin",
        description: "Everything but deleting the organization",
        policyIds: [],
        members: membersOf((m) => m.role === "admin"),
        permissions: tierPermissions("admin"),
      },
      {
        kind: "built-in",
        tier: "member",
        name: "Member",
        description: "Reads everything, changes nothing",
        policyIds: [],
        members: membersOf((m) => m.role === "member" && !m.roleId),
        permissions: tierPermissions("member"),
      },
    ];
    const custom = await Promise.all(
      roles.map(async (role): Promise<RoleRow> => {
        const policies = await activePolicies(ctx, role.policyIds);

        return {
          kind: "custom",
          _id: role._id,
          name: role.name,
          description: role.description ?? "",
          policyIds: role.policyIds,
          members: membersOf((m) => m.roleId === role._id),
          permissions: dashboardPermissions({
            tier: "member",
            policies: policies,
          }),
          createdAt: role.createdAt,
          createdBy: role.createdBy ? people.get(role.createdBy) : undefined,
        };
      }),
    );

    return [...builtIn, ...custom];
  },
});

export const createRole = mutation({
  args: {
    name: v.string(),
    description: v.optional(v.string()),
    policyIds: v.array(v.id("agentPolicies")),
  },
  returns: v.id("orgRoles"),
  handler: async (ctx, args): Promise<Id<"orgRoles">> => {
    const caller = await requireAccessWriter(ctx);
    const orgId = orgIdOf(ctx, caller.account);
    if (!orgId) throw new ClientError("No organization");
    const name = roleName(args.name);
    await assertOwnedPolicies(ctx, caller.account._id, args.policyIds);
    await assertGrantsWithinReach(
      ctx,
      orgId,
      caller.user,
      await activePolicies(ctx, args.policyIds),
    );
    const now = Date.now();
    const roleId = await ctx.db.insert("orgRoles", {
      orgId: orgId,
      name: name,
      description: args.description?.trim() || undefined,
      policyIds: args.policyIds,
      createdBy: caller.user._id,
      createdAt: now,
      updatedAt: now,
    });
    await recordAccessAudit(
      ctx,
      caller,
      "created",
      { kind: "role", id: roleId, name: name },
      "Role created",
      { policyIds: args.policyIds },
    );

    return roleId;
  },
});

export const updateRole = mutation({
  args: {
    roleId: v.id("orgRoles"),
    name: v.optional(v.string()),
    description: v.optional(v.union(v.string(), v.null())),
    policyIds: v.optional(v.array(v.id("agentPolicies"))),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const caller = await requireAccessWriter(ctx);
    const role = await ownedRole(ctx, caller.account, args.roleId);
    if (args.policyIds) {
      await assertOwnedPolicies(ctx, caller.account._id, args.policyIds);
      await assertGrantsWithinReach(
        ctx,
        role.orgId,
        caller.user,
        await activePolicies(ctx, args.policyIds),
        await activePolicies(ctx, role.policyIds),
      );
    }
    await ctx.db.patch(role._id, {
      ...(args.name !== undefined ? { name: roleName(args.name) } : {}),
      ...(args.description !== undefined
        ? { description: args.description?.trim() || undefined }
        : {}),
      ...(args.policyIds !== undefined ? { policyIds: args.policyIds } : {}),
      updatedAt: Date.now(),
    });
    await recordAccessAudit(
      ctx,
      caller,
      "updated",
      {
        kind: "role",
        id: role._id,
        name: args.name === undefined ? role.name : roleName(args.name),
      },
      "Role updated",
      { policyIds: args.policyIds },
    );

    return null;
  },
});

export const removeRole = mutation({
  args: { roleId: v.id("orgRoles") },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const caller = await requireAccessWriter(ctx);
    const role = await ownedRole(ctx, caller.account, args.roleId);
    const holder = await ctx.db
      .query("orgMembers")
      .withIndex("by_orgId_and_userId", (q) => q.eq("orgId", role.orgId))
      .filter((q) => q.eq(q.field("roleId"), role._id))
      .first();
    const invited = await ctx.db
      .query("orgInvitations")
      .withIndex("by_orgId_and_email", (q) => q.eq("orgId", role.orgId))
      .filter((q) => q.eq(q.field("roleId"), role._id))
      .first();
    if (holder || invited) {
      throw new ClientError(
        holder
          ? "A member holds this role; give them another first"
          : "A pending invitation holds this role; revoke it first",
      );
    }
    await ctx.db.delete(role._id);
    await recordAccessAudit(
      ctx,
      caller,
      "deleted",
      { kind: "role", id: role._id, name: role.name },
      "Role deleted",
    );

    return null;
  },
});

async function requireAccessWriter(ctx: MutationCtx): Promise<ActiveAccount> {
  const caller = await getActiveCaller(ctx);
  const orgId = caller ? orgIdOf(ctx, caller.account) : null;
  if (!caller || !orgId) {
    throw new ClientError("No permission for this", "unauthorized");
  }
  await requireActiveAccount(ctx, caller.account._id);
  await requireDashboardPermission(ctx, orgId, caller.user, "access:write");

  return caller;
}

async function accountPolicies(
  ctx: Ctx,
  accountId: Id<"accounts">,
): Promise<Doc<"agentPolicies">[]> {
  return await ctx.db
    .query("agentPolicies")
    .withIndex("by_accountId_and_status", (q) =>
      q.eq("accountId", accountId).eq("status", "active"),
    )
    .collect();
}

async function ownedPolicy(
  ctx: Ctx,
  accountId: Id<"accounts">,
  policyId: Id<"agentPolicies">,
): Promise<Doc<"agentPolicies">> {
  const policy = await ctx.db.get(policyId);
  if (!policy || policy.accountId !== accountId || policy.status !== "active") {
    throw new ClientError("Policy not found");
  }

  return policy;
}

async function editablePolicy(
  ctx: Ctx,
  accountId: Id<"accounts">,
  policyId: Id<"agentPolicies">,
): Promise<Doc<"agentPolicies">> {
  const policy = await ownedPolicy(ctx, accountId, policyId);
  if (policy.managedBy === "cli") {
    throw new ClientError(
      "This policy is managed by code. Change it in your project and run `broods deploy`.",
    );
  }

  return policy;
}

/** Checked alone and beside each role's other policies: a deny can mask another's allow. */
async function assertPolicyWithinReach(
  ctx: MutationCtx,
  caller: ActiveAccount,
  policy: Doc<"agentPolicies">,
  document: PolicyDocument,
): Promise<void> {
  const orgId = orgIdOf(ctx, caller.account);
  if (!orgId) return;
  const edited: ScopedPolicy = {
    document: document,
    projectId: policy.projectId,
    stageId: policy.stageId,
  };
  const holders = (await orgRoles(ctx, orgId)).filter((role) =>
    role.policyIds.includes(policy._id),
  );
  const alongside = [
    [],
    ...(await Promise.all(
      holders.map((role) =>
        activePolicies(
          ctx,
          role.policyIds.filter((id) => id !== policy._id),
        ),
      ),
    )),
  ];
  for (const others of alongside) {
    await assertGrantsWithinReach(
      ctx,
      orgId,
      caller.user,
      [...others, edited],
      [...others, policy],
    );
  }
}

async function assertOwnedPolicies(
  ctx: Ctx,
  accountId: Id<"accounts">,
  policyIds: readonly Id<"agentPolicies">[],
): Promise<void> {
  await Promise.all(
    policyIds.map((policyId) => ownedPolicy(ctx, accountId, policyId)),
  );
}

// Else a rule could name another org's project or stage, and the policy list would show it.
async function assertOwnedScope(
  ctx: Ctx,
  account: Doc<"accounts">,
  scope: Infer<typeof scopeValidator>,
): Promise<void> {
  const stage = scope.stageId ? await ctx.db.get(scope.stageId) : null;
  const projectId = scope.projectId ?? stage?.projectId;
  const project = projectId ? await ctx.db.get(projectId) : null;
  const owned = !projectId || project?.orgId === orgIdOf(ctx, account);
  const stageFits =
    !scope.stageId || (stage !== null && stage.projectId === projectId);
  if (!owned || !stageFits) {
    throw new ClientError("Project or stage not found", "not_found");
  }
}

async function ownedRole(
  ctx: Ctx,
  account: Doc<"accounts">,
  roleId: Id<"orgRoles">,
): Promise<Doc<"orgRoles">> {
  const role = await ctx.db.get(roleId);
  if (!role || role.orgId !== orgIdOf(ctx, account)) {
    throw new ClientError("Role not found");
  }

  return role;
}

async function permissionNames(
  ctx: Ctx,
  accountId: Id<"accounts">,
): Promise<Set<string>> {
  const custom = await ctx.db
    .query("permissions")
    .withIndex("by_accountId_and_name", (q) => q.eq("accountId", accountId))
    .collect();

  return new Set([
    ...BUILT_IN.map((entry) => entry.name),
    ...custom.map((row) => row.name),
  ]);
}

async function recordAccessAudit(
  ctx: MutationCtx,
  caller: ActiveAccount,
  action: string,
  resource: AuditResource,
  summary: string,
  details?: Record<string, unknown>,
): Promise<void> {
  await appendAuditEvent(ctx.db, {
    accountId: caller.account._id,
    actor: dashboardAuditActor({
      id: caller.user.authId,
      email: caller.user.email,
      name: caller.user.name,
    }),
    action: action,
    resource: resource,
    summary: summary,
    ...(details ? { detailsJson: auditDetailsJson(details) } : {}),
  });
}

// A rule may hold any id, so only the account's own projects and stages are named.
async function scopeNames(
  ctx: Ctx,
  orgId: Id<"orgs"> | null,
  policies: readonly Doc<"agentPolicies">[],
): Promise<Map<string, string>> {
  const stageIds = new Set<Id<"stages">>();
  const projectIds = new Set<Id<"projects">>();
  for (const policy of policies) {
    if (policy.stageId) stageIds.add(policy.stageId);
    for (const rule of policy.document.rules) {
      const stageId = ctx.db.normalizeId(
        "stages",
        conditionValue(rule, "stage.id") ?? "",
      );
      const projectId = ctx.db.normalizeId(
        "projects",
        conditionValue(rule, "project.id") ?? "",
      );
      if (stageId) stageIds.add(stageId);
      if (projectId) projectIds.add(projectId);
    }
  }
  const stages = (
    await Promise.all([...stageIds].map((id) => ctx.db.get(id)))
  ).filter((stage) => stage !== null);
  for (const stage of stages) projectIds.add(stage.projectId);
  const projects = (
    await Promise.all([...projectIds].map((id) => ctx.db.get(id)))
  )
    .filter((project) => project !== null)
    .filter((project) => project.orgId === orgId);
  const names = new Map<string, string>();
  for (const project of projects) {
    names.set(project._id, `project ${project.name}`);
  }
  for (const stage of stages) {
    const project = projects.find((entry) => entry._id === stage.projectId);
    if (project) names.set(stage._id, `stage ${project.name} / ${stage.name}`);
  }

  return names;
}

function policyRow(
  policy: Doc<"agentPolicies">,
  names: Map<string, string>,
  creators: Map<Id<"users">, Actor>,
): PolicyRow {
  const rules = policy.document.rules;

  return {
    _id: policy._id,
    name: policy.name,
    description: policy.description,
    mode: policy.document.mode ?? "audit",
    scope: (policy.stageId && names.get(policy.stageId)) || "organization",
    managedBy: policy.managedBy,
    rules: rules.map((rule) => ({
      id: rule.id,
      effect: rule.effect,
      permissions: rule.actions,
      scope: ruleScope(rule, names),
      target: ruleTarget(rule),
      condition: ruleCondition(rule),
    })),
    permissions: [...new Set(rules.flatMap((rule) => rule.actions))],
    createdAt: policy.createdAt,
    createdBy: policy.createdBy ? creators.get(policy.createdBy) : undefined,
  };
}

function policyName(raw: string): string {
  const name = raw.trim();
  if (!name) throw new ClientError("A policy needs a name");

  return name;
}

function roleName(raw: string): string {
  const name = raw.trim();
  if (!name) throw new ClientError("A role needs a name");
  if (BUILT_IN_ROLE_NAMES.has(name.toLowerCase())) {
    throw new ClientError(`${name} is a built-in role`);
  }

  return name;
}

function ruleScope(rule: PolicyRule, names: Map<string, string>): string {
  const scoped =
    conditionValue(rule, "stage.id") ?? conditionValue(rule, "project.id");

  return (scoped && names.get(scoped)) || "organization";
}

function ruleCondition(rule: PolicyRule): string | undefined {
  const others = (rule.conditions ?? []).filter(
    (condition) =>
      condition.attribute !== "stage.id" &&
      condition.attribute !== "project.id",
  );
  if (others.length === 0) return undefined;

  return others
    .map(
      (condition) =>
        `${condition.attribute} ${POLICY_CONDITION_OPERATORS.find((operator) => operator.value === condition.operator)?.label} ${String(condition.value)}`,
    )
    .join(", ");
}

// "*" matches every resource, so it narrows nothing worth showing.
function ruleTarget(rule: PolicyRule): string | undefined {
  const targets = RESOURCE_LABELS.flatMap(([key, label]) => {
    const values = (rule.resources?.[key] ?? []).filter(
      (value) => value !== "*",
    );

    return values.length > 0 ? [`${label} ${values.join(", ")}`] : [];
  });

  return targets.length > 0 ? targets.join(" · ") : undefined;
}

function conditionValue(rule: PolicyRule, attribute: string): string | null {
  const match = (rule.conditions ?? []).find(
    (condition) =>
      condition.attribute === attribute && condition.operator === "equals",
  );

  return match && typeof match.value === "string" ? match.value : null;
}
