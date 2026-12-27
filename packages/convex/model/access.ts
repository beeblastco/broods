// A member's role policies are the documents core's OPA evaluates for agents, read in the
// same order: a deny wins, then an allow, then nothing. Only enforce-mode policies count.

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import type { Infer } from "convex/values";
import { apiActionForRequest, type ApiResourceType } from "./apiAuthorization";
import { ClientError } from "./clientError";
import { getOrgMembership, orgIdOf, type OrgRole } from "./ownership/org";
import {
  API_POLICY_ACTIONS,
  DASHBOARD_POLICY_ACTIONS,
  type rolePrincipalValidator,
  type DashboardPolicyAction,
  type PolicyCondition,
  type PolicyDocument,
  type PolicyEffect,
  type PolicyRule,
} from "./policyDocument";

// What has no policy action (deploys, keys, roles, projects) stays with owners and admins.
export const ADMIN_ONLY_REFUSAL =
  "Only an org owner or admin can do this from the CLI or MCP. Ask one, or use the dashboard.";

type Ctx = QueryCtx | MutationCtx;

export interface DashboardScope {
  projectId?: Id<"projects">;
  stageId?: Id<"stages">;
}

export interface ScopedPolicy extends DashboardScope {
  document: PolicyDocument;
}

export interface MemberAccess {
  tier: OrgRole;
  policies: readonly ScopedPolicy[];
}

export function tierPermissions(tier: OrgRole): DashboardPolicyAction[] {
  return tier === "member" ? [] : [...DASHBOARD_POLICY_ACTIONS];
}

export function policiesAllow(
  policies: readonly ScopedPolicy[],
  action: string,
  scope: DashboardScope = {},
): boolean {
  return ruleVerdict(policies, action, scope) === "allow";
}

// A member passes only where the role allows all it can reach. Without a resolved `scope`,
// only org-wide, unconditional allows count; a deny that may touch the request refuses.
export function memberGrants(
  policies: readonly ScopedPolicy[],
  action: string,
  scope: DashboardScope | null,
  resource: { id?: string },
): boolean {
  let allowed = false;
  for (const policy of policies) {
    if (policy.document.mode !== "enforce") continue;
    for (const rule of policy.document.rules) {
      if (!rule.actions.includes(action)) continue;
      if (rule.effect === "deny") {
        if (denyReaches(policy, rule, scope, resource)) return false;
      } else if (allowCovers(policy, rule, scope, resource)) {
        allowed = true;
      }
    }
  }

  return allowed;
}

// A below-admin `bcli_` login's config-plane request, judged by its role's live policies.
export function memberDenial(
  policies: readonly ScopedPolicy[],
  method: string,
  resource: { type: ApiResourceType; id?: string },
  scope: DashboardScope | null = null,
): string | null {
  const action = apiActionForRequest(method, resource.type);

  return memberGrants(policies, action, scope, resource)
    ? null
    : `Your role does not allow ${action}`;
}

// One document `authorize` can judge, pinned to `scope`: every deny holds everywhere, and an
// allow counts when org-wide and unconditional, or when it holds in `scope`.
export function memberRolePrincipal(
  accountId: Id<"accounts">,
  roleId: string,
  policies: readonly ScopedPolicy[],
  scope: DashboardScope | null,
): Infer<typeof rolePrincipalValidator> {
  const rules = policies
    .filter((policy) => policy.document.mode === "enforce")
    .flatMap((policy) =>
      policy.document.rules.filter(
        (rule) =>
          rule.effect === "deny" ||
          orgWideUnconditional(policy, rule) ||
          (scope !== null &&
            scopeHolds(policy, scope) &&
            ruleApplies(rule, scope)),
      ),
    );

  return {
    accountId: accountId,
    roleId: roleId,
    policy: { version: 1, mode: "enforce", rules: rules },
    ...(scope?.projectId ? { projectId: scope.projectId } : {}),
    ...(scope?.stageId ? { stageId: scope.stageId } : {}),
  };
}

export function dashboardPermissions(
  access: MemberAccess,
  scope: DashboardScope = {},
): DashboardPolicyAction[] {
  return DASHBOARD_POLICY_ACTIONS.filter((action) =>
    policiesAllowOrTier(access, action, scope),
  );
}

export async function memberAccess(
  ctx: Ctx,
  orgId: Id<"orgs">,
  user: Doc<"users">,
): Promise<MemberAccess | null> {
  const org = await ctx.db.get(orgId);
  if (!org) return null;
  if (org.ownerAuthId === user.authId) return { tier: "owner", policies: [] };
  const membership = await getOrgMembership(ctx, orgId, user._id);
  if (!membership) return null;
  const role = membership.roleId ? await ctx.db.get(membership.roleId) : null;

  return {
    tier: membership.role,
    policies: role ? await activePolicies(ctx, role.policyIds) : [],
  };
}

export async function hasDashboardPermission(
  ctx: Ctx,
  orgId: Id<"orgs">,
  user: Doc<"users">,
  action: DashboardPolicyAction,
  scope: DashboardScope = {},
): Promise<boolean> {
  const access = await memberAccess(ctx, orgId, user);

  return access !== null && policiesAllowOrTier(access, action, scope);
}

export async function requireDashboardPermission(
  ctx: Ctx,
  orgId: Id<"orgs">,
  user: Doc<"users">,
  action: DashboardPolicyAction,
  scope: DashboardScope = {},
): Promise<void> {
  if (!(await hasDashboardPermission(ctx, orgId, user, action, scope))) {
    throw new ClientError("No permission for this", "unauthorized");
  }
}

// No grant beyond the caller's reach, or `access:write` / `members:write` is a way up.
// `before` is what the policies granted until now: an edit answers only for what it adds.
export async function assertGrantsWithinReach(
  ctx: Ctx,
  orgId: Id<"orgs">,
  caller: Doc<"users">,
  policies: readonly ScopedPolicy[],
  before: readonly ScopedPolicy[] = [],
): Promise<void> {
  const access = await memberAccess(ctx, orgId, caller);
  if (!access) throw new ClientError("No permission for this", "unauthorized");
  // The caller's own scoped denies mark where an org-wide grant would hand over what they lack.
  for (const scope of await scopesNamed(ctx, [
    ...policies,
    ...before,
    ...access.policies,
  ])) {
    const held = new Set([
      ...grantableHeld(access, scope),
      ...grantableHeld({ tier: "member", policies: before }, scope),
    ]);
    const beyond = grantableHeld(
      { tier: "member", policies: policies },
      scope,
    ).filter((permission) => !held.has(permission));
    if (beyond.length > 0) {
      throw new ClientError(
        `That grants ${beyond.join(", ")}, which you do not hold`,
      );
    }
  }
}

export async function roleHoldingPolicy(
  ctx: Ctx,
  policy: Doc<"agentPolicies">,
): Promise<Doc<"orgRoles"> | null> {
  const account = await ctx.db.get(policy.accountId);
  const orgId = account ? orgIdOf(ctx, account) : null;
  if (!orgId) return null;
  const roles = await orgRoles(ctx, orgId);

  return roles.find((role) => role.policyIds.includes(policy._id)) ?? null;
}

export async function orgRoles(
  ctx: Ctx,
  orgId: Id<"orgs">,
): Promise<Doc<"orgRoles">[]> {
  return await ctx.db
    .query("orgRoles")
    .withIndex("by_orgId", (q) => q.eq("orgId", orgId))
    .collect();
}

export async function activePolicies(
  ctx: Ctx,
  policyIds: readonly Id<"agentPolicies">[],
): Promise<ScopedPolicy[]> {
  const policies = await Promise.all(policyIds.map((id) => ctx.db.get(id)));

  return policies
    .filter((policy) => policy !== null)
    .filter((policy) => policy.status === "active")
    .map((policy) => ({
      document: policy.document,
      projectId: policy.projectId,
      stageId: policy.stageId,
    }));
}

export function policiesAllowOrTier(
  access: MemberAccess,
  action: DashboardPolicyAction,
  scope: DashboardScope,
): boolean {
  if (tierPermissions(access.tier).includes(action)) return true;
  const verdict = ruleVerdict(access.policies, action, scope);
  if (verdict) return verdict === "allow";

  // With no rule on `keys:read`, a granted `keys:write` reads too: a writer sees the list.
  return (
    action === "keys:read" &&
    policiesAllow(access.policies, "keys:write", scope)
  );
}

// A stage scope carries its project, as the stage's own checks evaluate it.
async function scopesNamed(
  ctx: Ctx,
  policies: readonly ScopedPolicy[],
): Promise<DashboardScope[]> {
  const scopes = new Map<string, DashboardScope>([["", {}]]);
  for (const policy of policies) {
    for (const rule of policy.document.rules) {
      const stageId =
        policy.stageId ?? idCondition(ctx, rule, "stage.id", "stages");
      const stage = stageId ? await ctx.db.get(stageId) : null;
      const scope: DashboardScope = {
        projectId:
          policy.projectId ??
          idCondition(ctx, rule, "project.id", "projects") ??
          stage?.projectId,
        stageId: stageId,
      };
      scopes.set(`${scope.projectId ?? ""}:${scope.stageId ?? ""}`, scope);
    }
  }

  return [...scopes.values()];
}

function idCondition<T extends "projects" | "stages">(
  ctx: Ctx,
  rule: PolicyRule,
  attribute: string,
  table: T,
): Id<T> | undefined {
  const match = (rule.conditions ?? []).find(
    (condition) =>
      condition.attribute === attribute && condition.operator === "equals",
  );

  return typeof match?.value === "string"
    ? (ctx.db.normalizeId(table, match.value) ?? undefined)
    : undefined;
}

function ruleVerdict(
  policies: readonly ScopedPolicy[],
  action: string,
  scope: DashboardScope,
): PolicyEffect | null {
  let verdict: PolicyEffect | null = null;
  for (const policy of policies) {
    if (policy.document.mode !== "enforce" || !scopeHolds(policy, scope)) {
      continue;
    }
    for (const rule of policy.document.rules) {
      if (!rule.actions.includes(action) || !ruleApplies(rule, scope)) continue;
      if (rule.effect === "deny") return "deny";
      verdict = "allow";
    }
  }

  return verdict;
}

function orgWideUnconditional(policy: ScopedPolicy, rule: PolicyRule): boolean {
  return (
    !policy.projectId && !policy.stageId && (rule.conditions ?? []).length === 0
  );
}

function allowCovers(
  policy: ScopedPolicy,
  rule: PolicyRule,
  scope: DashboardScope | null,
  resource: { id?: string },
): boolean {
  const ids = rule.resources?.resourceIds;
  const coversResource =
    ids === undefined ||
    ids.includes("*") ||
    (resource.id !== undefined && ids.includes(resource.id));
  if (!coversResource) return false;
  if (scope === null) return orgWideUnconditional(policy, rule);

  return scopeHolds(policy, scope) && ruleApplies(rule, scope);
}

function denyReaches(
  policy: ScopedPolicy,
  rule: PolicyRule,
  scope: DashboardScope | null,
  resource: { id?: string },
): boolean {
  if (scope === null) return true;
  if (!scopeHolds(policy, scope)) return false;
  // A condition on anything but the project or stage has no value here, so it reaches.
  const conditions = rule.conditions ?? [];
  if (conditions.length > 0) {
    return !conditions.every(isScopeCondition) || ruleApplies(rule, scope);
  }
  const ids = rule.resources?.resourceIds;

  return (
    ids === undefined ||
    ids.includes("*") ||
    resource.id === undefined ||
    ids.includes(resource.id)
  );
}

// The CLI and /mcp honor a member's API actions: granting one needs it held, as a dashboard one.
function grantableHeld(access: MemberAccess, scope: DashboardScope): string[] {
  return [
    ...dashboardPermissions(access, scope),
    ...API_POLICY_ACTIONS.filter(
      (action) =>
        access.tier !== "member" ||
        policiesAllow(access.policies, action, scope),
    ),
  ];
}

function isScopeCondition(condition: PolicyCondition): boolean {
  return (
    condition.operator === "equals" &&
    (condition.attribute === "project.id" || condition.attribute === "stage.id")
  );
}

function scopeHolds(policy: DashboardScope, scope: DashboardScope): boolean {
  return (
    (!policy.projectId || policy.projectId === scope.projectId) &&
    (!policy.stageId || policy.stageId === scope.stageId)
  );
}

// Any other condition names an attribute the dashboard has no value for: the rule never applies.
function ruleApplies(rule: PolicyRule, scope: DashboardScope): boolean {
  return (rule.conditions ?? []).every((condition) => {
    if (condition.operator !== "equals") return false;
    if (condition.attribute === "project.id") {
      return condition.value === scope.projectId;
    }
    if (condition.attribute === "stage.id") {
      return condition.value === scope.stageId;
    }

    return false;
  });
}
