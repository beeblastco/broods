// Every agent turn and config-plane request reads these, and Convex loads a file's whole
// import graph per call: import only the schema here.
import { v, type Infer } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalQuery, type QueryCtx } from "./_generated/server";
import { accountDoc } from "./model/accountDoc";
import { agentDoc } from "./model/agentDoc";
import { rolePrincipalValidator } from "./model/policyDocument";
import { sandboxConfigDoc } from "./model/sandboxConfigDoc";
import {
  accountHooksFields,
  agentPoliciesFields,
  channelRecordsFields,
  mcpFields,
  sandboxInstancesFields,
  workspaceConfigsFields,
} from "./schema";

export const agentDeploymentScopeValidator = v.object({
  accountId: v.id("accounts"),
  projectId: v.id("projects"),
  stageId: v.id("stages"),
  endpointId: v.string(),
  projectSlug: v.string(),
  stageSlug: v.string(),
});

const deploymentPrincipal = v.object({
  ...agentDeploymentScopeValidator.fields,
  account: accountDoc,
  userTokenSecret: v.optional(
    v.object({ ciphertext: v.string(), iv: v.string(), tag: v.string() }),
  ),
});

export const policyDoc = v.object({
  ...agentPoliciesFields,
  _id: v.id("agentPolicies"),
  _creationTime: v.number(),
});

const workspaceConfigDoc = v.object({
  ...workspaceConfigsFields,
  _id: v.id("workspaceConfigs"),
  _creationTime: v.number(),
});

const mcpDoc = v.object({
  ...mcpFields,
  _id: v.id("mcp"),
  _creationTime: v.number(),
});

const accountHookDoc = v.object({
  ...accountHooksFields,
  _id: v.id("accountHooks"),
  _creationTime: v.number(),
});

const channelRecordDoc = v.object({
  ...channelRecordsFields,
  _id: v.id("channelRecords"),
  _creationTime: v.number(),
});

const directAccountAndAgentResult = v.object({
  account: accountDoc,
  agent: v.union(agentDoc, v.null()),
});

const directDeploymentAndAgentResult = v.object({
  deployment: deploymentPrincipal,
  agent: v.union(agentDoc, v.null()),
  agentDeployment: v.union(agentDeploymentScopeValidator, v.null()),
});

export const accountById = internalQuery({
  args: { accountId: v.string() },
  returns: v.union(accountDoc, v.null()),
  handler: async (ctx, args): Promise<Doc<"accounts"> | null> => {
    const normalized = ctx.db.normalizeId("accounts", args.accountId);
    if (!normalized) return null;

    return await ctx.db.get(normalized);
  },
});

export const accountBySecretHash = internalQuery({
  args: { secretHash: v.string() },
  returns: v.union(accountDoc, v.null()),
  handler: async (ctx, args): Promise<Doc<"accounts"> | null> => {
    return await ctx.db
      .query("accounts")
      .withIndex("by_secretHash", (q) => q.eq("secretHash", args.secretHash))
      .unique();
  },
});

// `v.string()`, not `v.id`: an unknown id resolves to null instead of failing validation.
export const agentById = internalQuery({
  args: {
    accountId: v.id("accounts"),
    agentId: v.string(),
  },
  returns: v.union(agentDoc, v.null()),
  handler: async (ctx, args): Promise<Doc<"agents"> | null> => {
    const normalized = ctx.db.normalizeId("agents", args.agentId);
    if (!normalized) return null;
    const agent = await ctx.db.get(normalized);
    if (!agent || agent.accountId !== args.accountId) {
      return null;
    }

    return agent;
  },
});

export async function runtimeCredential(
  ctx: QueryCtx,
  apiKeyHash: string,
): Promise<Doc<"agentDeployments"> | Doc<"runtimeKeys"> | null> {
  const primary = await ctx.db
    .query("agentDeployments")
    .withIndex("by_apiKeyHash", (q) => q.eq("apiKeyHash", apiKeyHash))
    .unique();

  return (
    primary ??
    (await ctx.db
      .query("runtimeKeys")
      .withIndex("by_apiKeyHash", (q) => q.eq("apiKeyHash", apiKeyHash))
      .unique())
  );
}

export const deploymentByApiKeyHash = internalQuery({
  args: { apiKeyHash: v.string() },
  // The signing secret stays sealed: core opens it only when a request carries a user token.
  returns: v.union(deploymentPrincipal, v.null()),
  handler: async (
    ctx,
    { apiKeyHash },
  ): Promise<Infer<typeof deploymentPrincipal> | null> => {
    const deployment = await runtimeDeployment(ctx, apiKeyHash);
    if (!deployment || deployment.status !== "active") return null;

    const account = await ctx.db.get(deployment.accountId);
    if (!account || account.status !== "active") return null;

    return {
      accountId: deployment.accountId,
      projectId: deployment.projectId,
      stageId: deployment.stageId,
      endpointId: deployment.endpointId,
      projectSlug: deployment.projectSlug,
      stageSlug: deployment.stageSlug,
      account: account,
      ...(deployment.userTokenSecretCiphertext &&
      deployment.userTokenSecretIv &&
      deployment.userTokenSecretTag
        ? {
            userTokenSecret: {
              ciphertext: deployment.userTokenSecretCiphertext,
              iv: deployment.userTokenSecretIv,
              tag: deployment.userTokenSecretTag,
            },
          }
        : {}),
    };
  },
});

export const policyById = internalQuery({
  args: { accountId: v.id("accounts"), policyId: v.string() },
  returns: v.union(policyDoc, v.null()),
  handler: async (ctx, args): Promise<Doc<"agentPolicies"> | null> => {
    const normalized = ctx.db.normalizeId("agentPolicies", args.policyId);
    if (!normalized) return null;
    const policy = await ctx.db.get(normalized);
    if (
      !policy ||
      policy.accountId !== args.accountId ||
      policy.status !== "active"
    )
      return null;

    return policy;
  },
});

// Core's `/readyz`. A fresh `nonce` per call keeps Convex from answering from its query cache.
export const readinessPing = internalQuery({
  args: { nonce: v.number() },
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    await ctx.db.query("accounts").first();

    return null;
  },
});

// The caller must load the account and check its status.
export const roleSessionByTokenHash = internalQuery({
  args: { tokenHash: v.string() },
  returns: v.union(rolePrincipalValidator, v.null()),
  handler: async (
    ctx,
    args,
  ): Promise<Infer<typeof rolePrincipalValidator> | null> => {
    const session = await ctx.db
      .query("roleSessions")
      .withIndex("by_tokenHash", (q) => q.eq("tokenHash", args.tokenHash))
      .unique();
    if (!session || session.expiresAt <= Date.now()) return null;
    const role = await getOwnedRole(ctx, session.accountId, session.roleId);
    if (!role || role.status !== "active") return null;

    return {
      accountId: role.accountId,
      roleId: role.roleId,
      policy: role.policy,
      ...(role.projectId !== undefined ? { projectId: role.projectId } : {}),
      ...(role.stageId !== undefined ? { stageId: role.stageId } : {}),
    };
  },
});

export const sandboxConfigById = internalQuery({
  args: {
    accountId: v.id("accounts"),
    sandboxId: v.string(),
  },
  returns: v.union(sandboxConfigDoc, v.null()),
  handler: async (ctx, args): Promise<Doc<"sandboxConfigs"> | null> => {
    const normalized = ctx.db.normalizeId("sandboxConfigs", args.sandboxId);
    if (!normalized) return null;
    const doc = await ctx.db.get(normalized);
    if (!doc || doc.accountId !== args.accountId) return null;

    return doc;
  },
});

const sandboxPortRouteView = v.object({
  accountId: v.id("accounts"),
  sandboxConfigId: v.id("sandboxConfigs"),
  reservationKey: v.string(),
  status: sandboxInstancesFields.status,
  allowed: v.boolean(),
});

export type SandboxPortRoute = Infer<typeof sandboxPortRouteView>;

// Every request to a sandbox port reads this: the instance behind the route and whether the
// caller may pass. Private ports need a live token session for this very port.
export const sandboxPortRoute = internalQuery({
  args: {
    routeId: v.string(),
    port: v.number(),
    sub: v.optional(v.string()),
    now: v.number(),
  },
  returns: v.union(v.null(), sandboxPortRouteView),
  handler: async (ctx, args): Promise<SandboxPortRoute | null> => {
    const instanceId = ctx.db.normalizeId("sandboxInstances", args.routeId);
    const instance = instanceId ? await ctx.db.get(instanceId) : null;
    if (!instance?.sandboxConfigId) return null;
    const exposed = await ctx.db
      .query("sandboxPorts")
      .withIndex("by_instanceId_and_port", (q) =>
        q.eq("instanceId", instance._id).eq("port", args.port),
      )
      .unique();
    if (!exposed) return null;
    const sub = args.sub;
    const session =
      !exposed.public && sub
        ? await ctx.db
            .query("sandboxPortTokens")
            .withIndex("by_sub", (q) => q.eq("sub", sub))
            .unique()
        : null;

    return {
      accountId: instance.accountId,
      sandboxConfigId: instance.sandboxConfigId,
      reservationKey: instance.reservationKey,
      status: instance.status,
      allowed:
        exposed.public ||
        (session !== null &&
          session.instanceId === instance._id &&
          session.port === args.port &&
          session.expiresAt > args.now),
    };
  },
});

export const workspaceConfigById = internalQuery({
  args: {
    accountId: v.id("accounts"),
    workspaceId: v.string(),
  },
  returns: v.union(workspaceConfigDoc, v.null()),
  handler: async (ctx, args): Promise<Doc<"workspaceConfigs"> | null> => {
    const normalized = ctx.db.normalizeId("workspaceConfigs", args.workspaceId);
    if (!normalized) return null;
    const doc = await ctx.db.get(normalized);
    if (!doc || doc.accountId !== args.accountId) return null;

    return doc;
  },
});

export const mcpById = internalQuery({
  args: {
    accountId: v.id("accounts"),
    serverId: v.string(),
  },
  returns: v.union(mcpDoc, v.null()),
  handler: async (ctx, args): Promise<Doc<"mcp"> | null> => {
    const normalized = ctx.db.normalizeId("mcp", args.serverId);
    if (!normalized) return null;
    const doc = await ctx.db.get(normalized);
    if (!doc || doc.accountId !== args.accountId || doc.status !== "active") {
      return null;
    }

    return doc;
  },
});

export const accountHookById = internalQuery({
  args: {
    accountId: v.id("accounts"),
    hookId: v.string(),
  },
  returns: v.union(accountHookDoc, v.null()),
  handler: async (ctx, args): Promise<Doc<"accountHooks"> | null> => {
    const normalized = ctx.db.normalizeId("accountHooks", args.hookId);
    if (!normalized) return null;
    const doc = await ctx.db.get(normalized);
    if (!doc || doc.accountId !== args.accountId || doc.status !== "active") {
      return null;
    }

    return doc;
  },
});

export const channelRecordById = internalQuery({
  args: {
    accountId: v.id("accounts"),
    channelRecordId: v.string(),
  },
  returns: v.union(channelRecordDoc, v.null()),
  handler: async (ctx, args): Promise<Doc<"channelRecords"> | null> => {
    const normalized = ctx.db.normalizeId(
      "channelRecords",
      args.channelRecordId,
    );
    if (!normalized) return null;
    const doc = await ctx.db.get(normalized);
    if (!doc || doc.accountId !== args.accountId) return null;

    return doc;
  },
});

export const channelRecordByExternalId = internalQuery({
  args: {
    accountId: v.id("accounts"),
    platform: v.string(),
    externalId: v.string(),
  },
  returns: v.union(channelRecordDoc, v.null()),
  handler: async (ctx, args): Promise<Doc<"channelRecords"> | null> => {
    return await ctx.db
      .query("channelRecords")
      .withIndex("by_accountId_platform_external", (q) =>
        q
          .eq("accountId", args.accountId)
          .eq("platform", args.platform)
          .eq("externalId", args.externalId)
          .eq("status", "active"),
      )
      .first();
  },
});

export const deploymentByAgentId = internalQuery({
  args: {
    accountId: v.id("accounts"),
    agentId: v.string(),
  },
  returns: v.union(agentDeploymentScopeValidator, v.null()),
  handler: async (
    ctx,
    args,
  ): Promise<Infer<typeof agentDeploymentScopeValidator> | null> => {
    const runtimeAgent = await loadOwnedAgent(
      ctx,
      args.accountId,
      args.agentId,
    );
    if (!runtimeAgent) return null;

    return await loadAgentDeploymentScope(ctx, args.accountId, args.agentId);
  },
});

export const directAccountAndAgent = internalQuery({
  args: {
    secretHash: v.string(),
    agentId: v.string(),
  },
  returns: v.union(directAccountAndAgentResult, v.null()),
  handler: async (
    ctx,
    args,
  ): Promise<Infer<typeof directAccountAndAgentResult> | null> => {
    const account = await ctx.db
      .query("accounts")
      .withIndex("by_secretHash", (q) => q.eq("secretHash", args.secretHash))
      .unique();
    if (!account) return null;
    const agent =
      account.status === "active"
        ? await loadOwnedAgent(ctx, account._id, args.agentId)
        : null;

    return { account: account, agent: agent };
  },
});

export const directDeploymentAndAgent = internalQuery({
  args: {
    apiKeyHash: v.string(),
    agentId: v.string(),
  },
  returns: v.union(directDeploymentAndAgentResult, v.null()),
  handler: async (
    ctx,
    args,
  ): Promise<Infer<typeof directDeploymentAndAgentResult> | null> => {
    const deployment = await runtimeDeployment(ctx, args.apiKeyHash);
    if (!deployment || deployment.status !== "active") return null;

    const [account, agent, agentDeployment] = await Promise.all([
      ctx.db.get(deployment.accountId),
      loadOwnedAgent(ctx, deployment.accountId, args.agentId),
      loadAgentDeploymentScope(ctx, deployment.accountId, args.agentId),
    ]);
    if (!account || account.status !== "active") return null;

    return {
      deployment: {
        accountId: deployment.accountId,
        projectId: deployment.projectId,
        stageId: deployment.stageId,
        endpointId: deployment.endpointId,
        projectSlug: deployment.projectSlug,
        stageSlug: deployment.stageSlug,
        account: account,
        ...(deployment.userTokenSecretCiphertext &&
        deployment.userTokenSecretIv &&
        deployment.userTokenSecretTag
          ? {
              userTokenSecret: {
                ciphertext: deployment.userTokenSecretCiphertext,
                iv: deployment.userTokenSecretIv,
                tag: deployment.userTokenSecretTag,
              },
            }
          : {}),
      },
      agent: agent,
      agentDeployment: agent ? agentDeployment : null,
    };
  },
});

async function runtimeDeployment(
  ctx: QueryCtx,
  apiKeyHash: string,
): Promise<Doc<"agentDeployments"> | null> {
  const key = await runtimeCredential(ctx, apiKeyHash);
  if (!key) return null;

  return "deploymentId" in key ? await ctx.db.get(key.deploymentId) : key;
}

async function loadOwnedAgent(
  ctx: QueryCtx,
  accountId: Id<"accounts">,
  agentId: string,
): Promise<Doc<"agents"> | null> {
  const normalized = ctx.db.normalizeId("agents", agentId);
  if (!normalized) return null;
  const agent = await ctx.db.get(normalized);
  if (!agent || agent.accountId !== accountId) return null;

  return agent;
}

async function loadAgentDeploymentScope(
  ctx: QueryCtx,
  accountId: Id<"accounts">,
  agentId: string,
): Promise<Infer<typeof agentDeploymentScopeValidator> | null> {
  const config = await ctx.db
    .query("agentConfigs")
    .withIndex("by_agentId", (q) => q.eq("agentId", agentId))
    .unique();
  if (!config) return null;

  const deployment = await ctx.db
    .query("agentDeployments")
    .withIndex("by_projectId_and_stageId_and_status", (q) =>
      q
        .eq("projectId", config.projectId)
        .eq("stageId", config.stageId)
        .eq("status", "active"),
    )
    .unique();
  if (!deployment || deployment.accountId !== accountId) return null;

  return {
    accountId: deployment.accountId,
    projectId: deployment.projectId,
    stageId: deployment.stageId,
    endpointId: deployment.endpointId,
    projectSlug: deployment.projectSlug,
    stageSlug: deployment.stageSlug,
  };
}

export async function getOwnedRole(
  ctx: QueryCtx,
  accountId: Id<"accounts">,
  roleId: string,
): Promise<Doc<"accountRoles"> | null> {
  const role = await ctx.db
    .query("accountRoles")
    .withIndex("by_roleId", (q) => q.eq("roleId", roleId))
    .unique();

  return role && role.accountId === accountId ? role : null;
}
