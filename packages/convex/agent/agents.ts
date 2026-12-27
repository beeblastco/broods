import { v, type Infer } from "convex/values";
import { paginationOptsValidator, type PaginationResult } from "convex/server";
import { internalMutation, internalQuery, query } from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import { authKit } from "../auth";
import { assertSealedUnderCurrentKey } from "../model/accountKeys";
import { deleteAgentConfig } from "../model/agentRuntimeSecrets";
import { accountIdForProject } from "../model/auditEvents";
import {
  backSyncCanvasFromAgentRow,
  deleteAgentRow,
  mirrorAgentRowOntoConfig,
} from "../model/agentSync";
import { syncApiAgentCanvasWiring } from "../model/apiCanvasSync";
import type { CanvasNode } from "../model/canvasShapes";
import {
  refreshAccountChannelEndpoints,
  refreshWrittenAgentChannelEndpoints,
} from "../model/channelEndpoints";
import { getProjectForRole } from "../model/ownership/project";
import {
  agentsInProject,
  agentsInStage,
  resourceStageScope,
} from "../model/projectScope";
import { paginationCursorFields } from "../schema";
import { ClientError } from "../model/clientError";
import { agentDoc } from "../model/agentDoc";

const foreignAgentLink = v.object({
  configId: v.id("agentConfigs"),
  configName: v.string(),
  projectId: v.id("projects"),
  stageId: v.id("stages"),
  projectAccountId: v.union(v.id("accounts"), v.null()),
  agentId: v.id("agents"),
  agentAccountId: v.id("accounts"),
});

export const create = internalMutation({
  args: {
    accountId: v.id("accounts"),
    name: v.string(),
    description: v.optional(v.string()),
    encryptedConfig: v.optional(v.string()),
    encryptionIv: v.optional(v.string()),
    encryptionTag: v.optional(v.string()),
    encryptedSourceConfig: v.optional(v.string()),
    sourceEncryptionIv: v.optional(v.string()),
    sourceEncryptionTag: v.optional(v.string()),
    dreaming: v.optional(v.boolean()),
  },
  returns: v.id("agents"),
  handler: async (ctx, args): Promise<Id<"agents">> => {
    const account = await ctx.db.get(args.accountId);
    if (!account) {
      throw new Error(`Account not found: ${args.accountId}`);
    }
    await assertSealedUnderCurrentKey(ctx, args.accountId, [
      args.encryptedConfig,
      args.encryptedSourceConfig,
    ]);

    // Racing creates conflict on this index read, so the retry sees the winner's row.
    const existing = await ctx.db
      .query("agents")
      .withIndex("by_accountId_and_name", (q) =>
        q.eq("accountId", args.accountId).eq("name", args.name),
      )
      .first();
    if (existing) {
      throw new ClientError(
        `Agent name already exists: ${args.name}`,
        "conflict",
      );
    }

    const now = Date.now();
    const agentRowId = await ctx.db.insert("agents", {
      accountId: args.accountId,
      name: args.name,
      description: args.description,
      encryptedConfig: args.encryptedConfig,
      encryptionIv: args.encryptionIv,
      encryptionTag: args.encryptionTag,
      encryptedSourceConfig: args.encryptedSourceConfig,
      sourceEncryptionIv: args.sourceEncryptionIv,
      sourceEncryptionTag: args.sourceEncryptionTag,
      requireUserToken: true,
      dreaming: args.dreaming,
      createdAt: now,
      updatedAt: now,
    });

    await backSyncCanvasFromAgentRow(ctx, agentRowId);
    await refreshWrittenAgentChannelEndpoints(ctx, null, args);

    return agentRowId;
  },
});

export const getByName = internalQuery({
  args: {
    accountId: v.id("accounts"),
    name: v.string(),
  },
  returns: v.union(agentDoc, v.null()),
  handler: async (ctx, args): Promise<Doc<"agents"> | null> => {
    return await ctx.db
      .query("agents")
      .withIndex("by_accountId_and_name", (q) =>
        q.eq("accountId", args.accountId).eq("name", args.name),
      )
      .first();
  },
});

export const list = internalQuery({
  args: { accountId: v.id("accounts") },
  returns: v.array(agentDoc),
  handler: async (ctx, args): Promise<Doc<"agents">[]> => {
    return await ctx.db
      .query("agents")
      .withIndex("by_accountId_and_name", (q) =>
        q.eq("accountId", args.accountId),
      )
      .collect();
  },
});

export const listPage = internalQuery({
  args: {
    accountId: v.id("accounts"),
    paginationOpts: paginationOptsValidator,
  },
  returns: v.object({ page: v.array(agentDoc), ...paginationCursorFields }),
  handler: async (ctx, args): Promise<PaginationResult<Doc<"agents">>> => {
    return await ctx.db
      .query("agents")
      .withIndex("by_accountId_and_name", (q) =>
        q.eq("accountId", args.accountId),
      )
      .paginate(args.paginationOpts);
  },
});

export const listForeignAgentLinks = internalQuery({
  args: { paginationOpts: paginationOptsValidator },
  returns: v.object({
    page: v.array(foreignAgentLink),
    ...paginationCursorFields,
  }),
  handler: async (
    ctx,
    args,
  ): Promise<PaginationResult<Infer<typeof foreignAgentLink>>> => {
    const configs = await ctx.db
      .query("agentConfigs")
      .paginate(args.paginationOpts);
    const page: Infer<typeof foreignAgentLink>[] = [];
    for (const config of configs.page) {
      const normalized = config.agentId
        ? ctx.db.normalizeId("agents", config.agentId)
        : null;
      const agent = normalized ? await ctx.db.get(normalized) : null;
      if (!agent) continue;
      const projectAccountId = await accountIdForProject(ctx, config.projectId);
      if (agent.accountId === projectAccountId) continue;
      page.push({
        configId: config._id,
        configName: config.name,
        projectId: config.projectId,
        stageId: config.stageId,
        projectAccountId: projectAccountId,
        agentId: agent._id,
        agentAccountId: agent.accountId,
      });
    }

    return { ...configs, page: page };
  },
});

// Who the bare webhook URL routes to, by the same rule `webhookPath` issues it.
export const listForProduction = internalQuery({
  args: { accountId: v.id("accounts") },
  returns: v.array(agentDoc),
  handler: async (ctx, args): Promise<Doc<"agents">[]> => {
    const deployments = await ctx.db
      .query("agentDeployments")
      .withIndex("by_accountId_and_status", (q) =>
        q.eq("accountId", args.accountId).eq("status", "active"),
      )
      .collect();
    const stages = await Promise.all(
      deployments.map((deployment): Promise<Doc<"stages"> | null> =>
        ctx.db.get(deployment.stageId),
      ),
    );
    const stageAgents = await Promise.all(
      deployments
        .filter(
          (_deployment, index): boolean => stages[index]?.kind === "production",
        )
        .map((deployment): Promise<Doc<"agents">[]> =>
          agentsInStage(
            ctx,
            { projectId: deployment.projectId, stageId: deployment.stageId },
            args.accountId,
          ),
        ),
    );
    const agents = new Map<Id<"agents">, Doc<"agents">>();
    for (const agent of stageAgents.flat()) agents.set(agent._id, agent);

    return [...agents.values()];
  },
});

export const listForEndpoint = internalQuery({
  args: {
    accountId: v.id("accounts"),
    endpointId: v.string(),
  },
  returns: v.array(agentDoc),
  handler: async (ctx, args): Promise<Doc<"agents">[]> => {
    const deployment = await ctx.db
      .query("agentDeployments")
      .withIndex("by_accountId_and_endpointId", (q) =>
        q.eq("accountId", args.accountId).eq("endpointId", args.endpointId),
      )
      .first();
    if (!deployment) return [];
    if (deployment.status !== "active") return [];

    return await agentsInStage(
      ctx,
      {
        projectId: deployment.projectId,
        stageId: deployment.stageId,
      },
      args.accountId,
    );
  },
});

/** The project and stage names of each agent that runs in exactly one stage of this account. */
export const scopes = internalQuery({
  args: { accountId: v.id("accounts"), agentIds: v.array(v.string()) },
  returns: v.array(
    v.object({ agentId: v.string(), project: v.string(), stage: v.string() }),
  ),
  handler: async (
    ctx,
    args,
  ): Promise<{ agentId: string; project: string; stage: string }[]> => {
    const scopes = await Promise.all(
      args.agentIds.map((agentId) =>
        resourceStageScope(ctx, args.accountId, "agents", agentId),
      ),
    );
    // Many agents share a few stages, so each project and stage is read once.
    const names = new Map<string, string | undefined>();
    for (const scope of scopes) {
      for (const id of scope ? [scope.projectId, scope.stageId] : []) {
        if (!names.has(id)) names.set(id, (await ctx.db.get(id))?.name);
      }
    }

    return args.agentIds.flatMap((agentId, index) => {
      const scope = scopes[index];
      const project = scope && names.get(scope.projectId);
      const stage = scope && names.get(scope.stageId);

      return project && stage
        ? [{ agentId: agentId, project: project, stage: stage }]
        : [];
    });
  },
});

export const listForStage = internalQuery({
  args: {
    accountId: v.id("accounts"),
    projectId: v.id("projects"),
    stageId: v.id("stages"),
  },
  returns: v.array(agentDoc),
  handler: async (ctx, args): Promise<Doc<"agents">[]> => {
    return await agentsInStage(
      ctx,
      { projectId: args.projectId, stageId: args.stageId },
      args.accountId,
    );
  },
});

export const listForProject = query({
  args: { projectId: v.id("projects"), stageId: v.optional(v.id("stages")) },
  // Names only: the full row carries the encrypted config blobs.
  returns: v.array(v.object({ _id: v.id("agents"), name: v.string() })),
  handler: async (
    ctx,
    args,
  ): Promise<Pick<Doc<"agents">, "_id" | "name">[]> => {
    const user = await authKit.getAuthUser(ctx);
    if (!user) {
      throw new Error("User not found or not authenticated");
    }

    const project = await getProjectForRole(ctx, user.id, args.projectId);
    if (!project) return [];

    const accountId = await accountIdForProject(ctx, args.projectId);
    if (!accountId) return [];

    const agents = args.stageId
      ? await agentsInStage(
          ctx,
          { projectId: args.projectId, stageId: args.stageId },
          accountId,
        )
      : await agentsInProject(ctx, args.projectId, accountId);

    return agents.map((agent) => ({ _id: agent._id, name: agent.name }));
  },
});

export const remove = internalMutation({
  args: {
    accountId: v.id("accounts"),
    agentId: v.string(),
  },
  // The stage the agent sat in, for the audit record: its config is gone after this.
  returns: v.union(
    v.null(),
    v.object({
      projectId: v.id("projects"),
      stageId: v.id("stages"),
      managedBy: v.optional(v.string()),
    }),
  ),
  handler: async (
    ctx,
    args,
  ): Promise<{
    projectId: Id<"projects">;
    stageId: Id<"stages">;
    managedBy?: string;
  } | null> => {
    const normalized = ctx.db.normalizeId("agents", args.agentId);
    if (!normalized) {
      throw new ClientError("Agent does not belong to the supplied accountId");
    }
    const agent = await ctx.db.get(normalized);
    if (!agent || agent.accountId !== args.accountId) {
      throw new ClientError("Agent does not belong to the supplied accountId");
    }

    const linkedConfig = await ctx.db
      .query("agentConfigs")
      .withIndex("by_agentId", (q) =>
        q.eq("agentId", normalized as unknown as string),
      )
      .first();
    if (linkedConfig) {
      const layout = await ctx.db
        .query("canvasLayouts")
        .withIndex("by_projectId_and_stageId", (q) =>
          q
            .eq("projectId", linkedConfig.projectId)
            .eq("stageId", linkedConfig.stageId),
        )
        .unique();
      if (layout) {
        const nodes: CanvasNode[] = layout.nodes;
        const removedIds = new Set(
          nodes
            .filter((n) => n.data?.agentConfigId === linkedConfig._id)
            .map((n) => n.id),
        );
        if (removedIds.size > 0) {
          // A dangling edge would survive every later reconciliation pass.
          await ctx.db.patch(layout._id, {
            nodes: nodes.filter((n) => !removedIds.has(n.id)),
            edges: layout.edges.filter(
              (e) => !removedIds.has(e.source) && !removedIds.has(e.target),
            ),
            updatedAt: Date.now(),
          });
        }
      }
      await deleteAgentConfig(ctx, linkedConfig._id);

      if (linkedConfig.projectId && linkedConfig.stageId) {
        await syncApiAgentCanvasWiring(ctx, {
          projectId: linkedConfig.projectId,
          stageId: linkedConfig.stageId,
        });
      }
    }

    await deleteAgentRow(ctx, agent);
    await refreshAccountChannelEndpoints(ctx, args.accountId);

    return linkedConfig?.projectId && linkedConfig.stageId
      ? {
          projectId: linkedConfig.projectId,
          stageId: linkedConfig.stageId,
          managedBy: linkedConfig.managedBy,
        }
      : null;
  },
});

export const update = internalMutation({
  args: {
    accountId: v.id("accounts"),
    agentId: v.string(),
    name: v.optional(v.string()),
    description: v.optional(v.string()),
    encryptedConfig: v.optional(v.string()),
    encryptionIv: v.optional(v.string()),
    encryptionTag: v.optional(v.string()),
    encryptedSourceConfig: v.optional(v.string()),
    sourceEncryptionIv: v.optional(v.string()),
    sourceEncryptionTag: v.optional(v.string()),
    clearSourceConfig: v.optional(v.boolean()),
    dreaming: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const { accountId, agentId, clearSourceConfig, ...patch } = args;
    const normalized = ctx.db.normalizeId("agents", agentId);
    if (!normalized) {
      throw new ClientError("Agent does not belong to the supplied accountId");
    }
    const agent = await ctx.db.get(normalized);
    if (!agent || agent.accountId !== accountId) {
      throw new ClientError("Agent does not belong to the supplied accountId");
    }
    await assertSealedUnderCurrentKey(ctx, accountId, [
      patch.encryptedConfig,
      patch.encryptedSourceConfig,
    ]);

    if (patch.name !== undefined && patch.name !== agent.name) {
      const existing = await ctx.db
        .query("agents")
        .withIndex("by_accountId_and_name", (q) =>
          q.eq("accountId", accountId).eq("name", patch.name!),
        )
        .first();
      if (existing) {
        throw new ClientError(
          `Agent name already exists: ${patch.name}`,
          "conflict",
        );
      }
    }

    await ctx.db.patch(normalized, {
      ...(patch.name !== undefined && { name: patch.name }),
      // Routes clear with an empty string: an undefined argument never arrives.
      ...(patch.description !== undefined && {
        description: patch.description || undefined,
      }),
      ...(patch.encryptedConfig !== undefined && {
        encryptedConfig: patch.encryptedConfig,
      }),
      ...(patch.encryptionIv !== undefined && {
        encryptionIv: patch.encryptionIv,
      }),
      ...(patch.encryptionTag !== undefined && {
        encryptionTag: patch.encryptionTag,
      }),
      ...(patch.dreaming !== undefined && { dreaming: patch.dreaming }),
      ...(patch.encryptedSourceConfig !== undefined && {
        encryptedSourceConfig: patch.encryptedSourceConfig,
      }),
      ...(patch.sourceEncryptionIv !== undefined && {
        sourceEncryptionIv: patch.sourceEncryptionIv,
      }),
      ...(patch.sourceEncryptionTag !== undefined && {
        sourceEncryptionTag: patch.sourceEncryptionTag,
      }),
      ...(clearSourceConfig === true && {
        encryptedSourceConfig: undefined,
        sourceEncryptionIv: undefined,
        sourceEncryptionTag: undefined,
      }),
      updatedAt: Date.now(),
    });

    await mirrorAgentRowOntoConfig(ctx, normalized);
    await refreshWrittenAgentChannelEndpoints(ctx, agent, {
      ...agent,
      ...patch,
    });

    return null;
  },
});
