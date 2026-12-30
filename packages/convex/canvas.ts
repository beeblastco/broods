import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { internalMutation, mutation, query } from "./_generated/server";
import { authKit } from "./auth";
import { ClientError } from "./model/clientError";
import {
  accountCipherForWrite,
  hasEncryptionSecret,
} from "./model/accountKeys";
import {
  canvasEdgeValidator,
  canvasNodeValidator,
  type CanvasEdge,
  type CanvasNode,
} from "./model/canvasShapes";
import {
  applyTidyLayout,
  findFreePosition,
  GRID,
  NODE_HEIGHT,
  NODE_WIDTH,
} from "./model/canvasLayout";
import { stableJson } from "./model/objects";
import {
  accountFromSecretHash,
  assertNoAccountScopedResourceConflict,
  authIdForAccount,
  decryptSandboxConfig,
} from "./model/cliSync";
import { assertAgentRuntimeRefs } from "./model/agentRules";
import { toNestedAgentConfig } from "./model/agentConfigCodec";
import {
  ensureAgentsRowForConfig,
  pushEncryptedConfigToAgentRow,
} from "./model/agentSync";
import { appendAuditEvent, auditDetailsJson } from "./model/auditEvents";
import { resolveProjectStage } from "./model/projectScope";
import { hasReservation } from "./model/cliSyncResources";
import { endMachineMounts } from "./sandbox/machineMounts";
import { applyChangedSaves, trashWorkspace } from "./workspace/configs";
import { assertSnapshotInScope } from "./sandbox/snapshots";
import { sandboxScope } from "./model/sandboxRules";
import { assertComputerNameFree } from "./model/registeredComputers";
import {
  mergeCanvasSandboxConfig,
  sandboxDisplayConfig,
} from "./model/sandboxDisplayConfig";
import { loadMcpServersByNode } from "./model/mcp";
import { assertNoRetiredMountOptions } from "./model/sandboxRules";
import { getOwnedStage, getProjectStage } from "./model/ownership/stage";
import {
  getProjectForRole,
  getProjectForWrite,
} from "./model/ownership/project";
import {
  assertWorkspaceStoreUnchanged,
  normalizeWorkspaceConfig,
  workspaceEnvRefFields,
  type WorkspaceConfig,
  isRetiredDisk,
} from "./model/workspaceRules";
import { configObject, parseOr } from "./model/storedJson";

const RETIDY_PAGE_SIZE = 20;

const saveLayoutResult = v.object({
  layoutId: v.id("canvasLayouts"),
  nodes: v.array(canvasNodeValidator),
  edges: v.array(canvasEdgeValidator),
});

type AddedSandbox = { nodeId: string; sandboxId: Id<"sandboxConfigs"> };

type MaterializeNodeOptions = {
  account: Doc<"accounts">;
  projectId: Id<"projects">;
  stageId: Id<"stages">;
  node: CanvasNode;
  data: Record<string, unknown>;
  name: string;
  description: string | undefined;
  resourceId: string;
  changed: boolean;
  now: number;
  previousData: Record<string, unknown>;
};

/** The next `broods deploy` adopts a same-named dashboard resource; the panel warns of it. */
export const cliManagedResourceNames = query({
  args: {
    projectId: v.id("projects"),
    stageId: v.id("stages"),
  },
  returns: v.object({
    agent: v.array(v.string()),
    workspace: v.array(v.string()),
    sandbox: v.array(v.string()),
  }),
  handler: async (
    ctx,
    { projectId, stageId },
  ): Promise<{ agent: string[]; workspace: string[]; sandbox: string[] }> => {
    const empty = { agent: [], workspace: [], sandbox: [] };
    const authUser = await authKit.getAuthUser(ctx);
    if (!authUser) throw new Error("User not found or not authenticated");

    const rows = await accountStageRows(ctx, authUser.id, projectId, stageId);
    if (!rows) return empty;

    const agents = await ctx.db
      .query("agentConfigs")
      .withIndex("by_projectId_and_stageId", (q) =>
        q.eq("projectId", projectId).eq("stageId", stageId),
      )
      .collect();
    const cliNames = (
      list: Array<{ managedBy?: string; name: string }>,
    ): string[] =>
      list.filter((row) => row.managedBy === "cli").map((row) => row.name);

    return {
      agent: cliNames(agents),
      workspace: cliNames(rows.workspaces),
      sandbox: cliNames(rows.sandboxes),
    };
  },
});

/** No `stageId` reads the default stage, so a cold load can ask before the stage list. */
export const getByProject = query({
  args: {
    projectId: v.id("projects"),
    stageId: v.optional(v.id("stages")),
  },
  returns: v.union(
    v.null(),
    v.object({
      nodes: v.array(canvasNodeValidator),
      edges: v.array(canvasEdgeValidator),
      updatedAt: v.number(),
    }),
  ),
  handler: async (
    ctx,
    { projectId, stageId },
  ): Promise<{
    nodes: CanvasNode[];
    edges: CanvasEdge[];
    updatedAt: number;
  } | null> => {
    const authUser = await authKit.getAuthUser(ctx);
    if (!authUser) throw new Error("User not found or not authenticated");

    // A subscriber may briefly hold a just-deleted stage: null lets the canvas unmount.
    const stage = await getProjectStage(ctx, authUser.id, projectId, stageId);
    if (!stage) return null;

    const layout = await ctx.db
      .query("canvasLayouts")
      .withIndex("by_projectId_and_stageId", (q) =>
        q.eq("projectId", projectId).eq("stageId", stage._id),
      )
      .unique();

    return layout
      ? {
          nodes: layout.nodes,
          edges: layout.edges,
          updatedAt: layout.updatedAt,
        }
      : null;
  },
});

/** Read from the rows, not the node's cached `managedBy`, which can be stale or missing. */
export const resourceOwnership = query({
  args: {
    projectId: v.id("projects"),
    stageId: v.id("stages"),
  },
  returns: v.record(
    v.string(),
    v.union(v.literal("cli"), v.literal("dashboard"), v.literal("api")),
  ),
  handler: async (
    ctx,
    { projectId, stageId },
  ): Promise<Record<string, "cli" | "dashboard" | "api">> => {
    const authUser = await authKit.getAuthUser(ctx);
    if (!authUser) throw new Error("User not found or not authenticated");

    const rows = await accountStageRows(ctx, authUser.id, projectId, stageId);
    if (!rows) return {};

    const ownership: Record<string, "cli" | "dashboard" | "api"> = {};
    for (const row of [...rows.workspaces, ...rows.sandboxes]) {
      ownership[row._id] =
        row.managedBy === "cli" || row.managedBy === "api"
          ? row.managedBy
          : "dashboard";
    }

    return ownership;
  },
});

export const saveLayout = mutation({
  args: {
    projectId: v.id("projects"),
    stageId: v.id("stages"),
    nodes: v.array(canvasNodeValidator),
    edges: v.array(canvasEdgeValidator),
    // `updatedAt` of the layout this canvas last drew: cards added since are kept.
    seen: v.optional(v.number()),
  },
  returns: saveLayoutResult,
  handler: async (
    ctx,
    { projectId, stageId, seen, ...sent },
  ): Promise<{
    layoutId: Id<"canvasLayouts">;
    nodes: CanvasNode[];
    edges: CanvasEdge[];
  }> => {
    const { authId, account, existing } = await canvasWriteScope(
      ctx,
      projectId,
      stageId,
    );
    const { nodes, edges } = withUnseenCards(sent, existing, seen);
    const now = Date.now();
    const persistedNodes = await materializeRuntimeNodes(
      ctx,
      account,
      projectId,
      stageId,
      nodes,
      (existing?.nodes ?? []) as CanvasNode[],
    );
    if (
      resourceReferenceSignature(persistedNodes) !==
      resourceReferenceSignature((existing?.nodes ?? []) as CanvasNode[])
    ) {
      await pruneOrphanedDashboardRows(ctx, account, stageId, persistedNodes);
    }

    const kept = new Set(persistedNodes.map((node): string => node.id));
    const persistedEdges =
      kept.size === nodes.length
        ? edges
        : edges.filter(
            (edge): boolean => kept.has(edge.source) && kept.has(edge.target),
          );
    if (existing) {
      await ctx.db.patch(existing._id, {
        nodes: persistedNodes,
        edges: persistedEdges,
        updatedAt: now,
      });

      return {
        layoutId: existing._id,
        nodes: persistedNodes,
        edges: persistedEdges,
      };
    }

    const layoutId = await ctx.db.insert("canvasLayouts", {
      authId: authId,
      projectId: projectId,
      stageId: stageId,
      nodes: persistedNodes,
      edges: persistedEdges,
      updatedAt: now,
    });

    return { layoutId: layoutId, nodes: persistedNodes, edges: persistedEdges };
  },
});

/** Adds a sandbox from outside the canvas: its card and its record land together, unconnected. */
export const addSandbox = mutation({
  args: {
    projectId: v.id("projects"),
    stageId: v.id("stages"),
    name: v.string(),
    config: v.record(v.string(), v.any()),
  },
  returns: v.object({
    nodeId: v.string(),
    sandboxId: v.id("sandboxConfigs"),
  }),
  handler: async (
    ctx,
    { projectId, stageId, name, config },
  ): Promise<AddedSandbox> => {
    const { authId, account, existing } = await canvasWriteScope(
      ctx,
      projectId,
      stageId,
    );
    if (!account) {
      throw new ClientError(
        "Provision the organization's Broods account before adding a sandbox.",
      );
    }

    return await addSandboxCard(ctx, {
      authId: authId,
      account: account,
      projectId: projectId,
      stageId: stageId,
      layout: existing,
      name: name,
      config: config,
    });
  },
});

/** `broods sandbox add`: the same card and record as the dashboard's, never code-managed. */
export const addSandboxBySecretHash = internalMutation({
  args: {
    secretHash: v.string(),
    project: v.string(),
    stage: v.string(),
    name: v.string(),
    config: v.record(v.string(), v.any()),
    agent: v.optional(v.string()),
    actorKind: v.union(v.literal("cli"), v.literal("deployKey")),
    actorId: v.string(),
  },
  returns: v.object({
    nodeId: v.string(),
    sandboxId: v.id("sandboxConfigs"),
  }),
  handler: async (ctx, args): Promise<AddedSandbox> => {
    const account = await accountFromSecretHash(ctx, args.secretHash);
    if (!account) throw new ClientError("Invalid Broods token", "unauthorized");
    const resolved = await resolveProjectStage(
      ctx,
      account,
      args.project,
      args.stage,
    );
    if (!resolved) {
      throw new ClientError("Project/stage not found", "not_found");
    }
    const authId = await authIdForAccount(ctx, account);
    if (!authId) throw new Error("Account org owner not found");
    const projectId = resolved.projectDoc._id;
    const stageId = resolved.stageDoc._id;
    const added = await addSandboxCard(ctx, {
      authId: authId,
      account: account,
      projectId: projectId,
      stageId: stageId,
      layout: await ctx.db
        .query("canvasLayouts")
        .withIndex("by_projectId_and_stageId", (q) =>
          q.eq("projectId", projectId).eq("stageId", stageId),
        )
        .unique(),
      name: args.name,
      config: args.config,
      agent: args.agent,
    });
    await appendAuditEvent(ctx.db, {
      accountId: account._id,
      projectId: projectId,
      stageId: stageId,
      actor: { kind: args.actorKind, id: args.actorId },
      action: "created",
      resource: {
        kind: "sandbox",
        id: added.sandboxId,
        name: args.name.trim(),
      },
      summary: "Sandbox config created",
      detailsJson: auditDetailsJson({ sandboxId: added.sandboxId }),
    });

    return added;
  },
});

/**
 * One-time move for the 224x120 card: lays a page of saved canvases out again. Call it with the
 * returned cursor until that is null; `dryRun` counts the canvases that would move and writes none.
 */
export const retidyLayouts = internalMutation({
  args: { cursor: v.optional(v.string()), dryRun: v.optional(v.boolean()) },
  returns: v.object({
    cursor: v.union(v.string(), v.null()),
    moved: v.number(),
  }),
  handler: async (
    ctx,
    { cursor, dryRun },
  ): Promise<{ cursor: string | null; moved: number }> => {
    const page = await ctx.db
      .query("canvasLayouts")
      .paginate({ cursor: cursor ?? null, numItems: RETIDY_PAGE_SIZE });
    let moved = 0;
    for (const layout of page.page) {
      const nodes = applyTidyLayout(
        layout.nodes,
        layout.edges,
        await loadMcpServersByNode(ctx, layout.stageId),
      );
      if (stableJson(layout.nodes) === stableJson(nodes)) continue;
      moved += 1;
      if (dryRun === true) continue;
      await ctx.db.patch(layout._id, { nodes: nodes, updatedAt: Date.now() });
    }

    return { cursor: page.isDone ? null : page.continueCursor, moved: moved };
  },
});

async function addSandboxCard(
  ctx: MutationCtx,
  options: {
    authId: string;
    account: Doc<"accounts">;
    projectId: Id<"projects">;
    stageId: Id<"stages">;
    layout: Doc<"canvasLayouts"> | null;
    name: string;
    config: Record<string, unknown>;
    agent?: string;
  },
): Promise<AddedSandbox> {
  const { account, projectId, stageId, layout } = options;
  const trimmed = options.name.trim();
  if (!trimmed) throw new ClientError("Name the sandbox.");
  // The canvas save adopts a same-named row: a second card would share the first one's record.
  const taken = await ctx.db
    .query("sandboxConfigs")
    .withIndex("by_stageId_and_name", (q) =>
      q.eq("stageId", stageId).eq("name", trimmed),
    )
    .first();
  if (taken) {
    throw new ClientError(
      `A sandbox named ${trimmed} already exists in this stage.`,
      "conflict",
    );
  }

  const now = Date.now();
  const nodes = (layout?.nodes ?? []) as CanvasNode[];
  const takenIds = new Set(nodes.map((node) => node.id));
  let nodeId = now;
  while (takenIds.has(String(nodeId))) nodeId += 1;
  const data = { label: trimmed, status: "idle", config: options.config };
  const node = await materializeSandboxNode(ctx, {
    account: account,
    projectId: projectId,
    stageId: stageId,
    node: {
      id: String(nodeId),
      type: "sandbox",
      position: freeCardPosition(nodes),
      data: data,
    },
    data: data,
    name: trimmed,
    description: undefined,
    resourceId: "",
    changed: true,
    now: now,
    previousData: {},
  });
  const sandboxId = ctx.db.normalizeId(
    "sandboxConfigs",
    String(node.data.resourceId),
  );
  if (!sandboxId) throw new Error("Sandbox record was not created.");
  const edges = options.agent
    ? [
        await connectSandboxToAgent(ctx, {
          accountId: account._id,
          projectId: projectId,
          stageId: stageId,
          nodes: nodes,
          agent: options.agent,
          sandboxNodeId: node.id,
          sandboxId: sandboxId,
        }),
      ]
    : [];

  const card = { ...node, data: { ...node.data, addedAt: now } };

  if (layout) {
    await ctx.db.patch(layout._id, {
      nodes: [...nodes, card],
      edges: [...layout.edges, ...edges],
      updatedAt: now,
    });
  } else {
    await ctx.db.insert("canvasLayouts", {
      authId: options.authId,
      projectId: projectId,
      stageId: stageId,
      nodes: [card],
      edges: edges,
      updatedAt: now,
    });
  }

  return { nodeId: node.id, sandboxId: sandboxId };
}

// Writes what drawing the edge on the canvas writes: the edge, and the agent's sandbox list.
async function connectSandboxToAgent(
  ctx: MutationCtx,
  options: {
    accountId: Id<"accounts">;
    projectId: Id<"projects">;
    stageId: Id<"stages">;
    nodes: CanvasNode[];
    agent: string;
    sandboxNodeId: string;
    sandboxId: Id<"sandboxConfigs">;
  },
): Promise<CanvasEdge> {
  const configs = await ctx.db
    .query("agentConfigs")
    .withIndex("by_projectId_and_stageId", (q) =>
      q.eq("projectId", options.projectId).eq("stageId", options.stageId),
    )
    .collect();
  const config = configs.find((entry) => entry.name === options.agent);
  if (!config) {
    throw new ClientError(
      `Agent ${options.agent} not found in this stage.`,
      "not_found",
    );
  }
  if (config.managedBy === "cli" || config.managedBy === "api") {
    throw new ClientError(
      `Agent ${options.agent} is defined in code, and its code decides its sandboxes. Declare the sandbox there.`,
      "conflict",
    );
  }
  const card = options.nodes.find(
    (node) => node.type === "agent" && node.data.agentConfigId === config._id,
  );
  if (!card) {
    throw new ClientError(
      `Agent ${options.agent} has no card on Architecture to connect to.`,
      "conflict",
    );
  }
  const extraConfig = {
    ...config.extraConfig,
    sandboxes: [...(config.extraConfig?.sandboxes ?? []), options.sandboxId],
  };
  assertAgentRuntimeRefs(
    toNestedAgentConfig({ ...config, extraConfig: extraConfig }),
  );
  await ctx.db.patch(config._id, {
    extraConfig: extraConfig,
    updatedAt: Date.now(),
  });
  await ensureAgentsRowForConfig(
    ctx,
    config._id,
    config.authId,
    options.accountId,
  );
  await pushEncryptedConfigToAgentRow(ctx, config._id, options.accountId);

  return {
    id: `xy-edge__${card.id}-${options.sandboxNodeId}`,
    source: card.id,
    target: options.sandboxNodeId,
  };
}

// A canvas with unsaved edits never drew a card added elsewhere: its save must not drop it.
function withUnseenCards(
  sent: { nodes: CanvasNode[]; edges: CanvasEdge[] },
  existing: Doc<"canvasLayouts"> | null,
  seen: number | undefined,
): { nodes: CanvasNode[]; edges: CanvasEdge[] } {
  if (!existing || seen === undefined) return sent;
  const sentIds = new Set(sent.nodes.map((node) => node.id));
  const unseen = (existing.nodes as CanvasNode[]).filter(
    (node) =>
      !sentIds.has(node.id) &&
      typeof node.data.addedAt === "number" &&
      node.data.addedAt > seen,
  );
  if (unseen.length === 0) return sent;
  const unseenIds = new Set(unseen.map((node) => node.id));
  const sentEdgeIds = new Set(sent.edges.map((edge) => edge.id));

  return {
    nodes: [...sent.nodes, ...unseen],
    edges: [
      ...sent.edges,
      ...existing.edges.filter(
        (edge) =>
          !sentEdgeIds.has(edge.id) &&
          (unseenIds.has(edge.source) || unseenIds.has(edge.target)),
      ),
    ],
  };
}

async function canvasWriteScope(
  ctx: MutationCtx,
  projectId: Id<"projects">,
  stageId: Id<"stages">,
): Promise<{
  authId: string;
  account: Doc<"accounts"> | null;
  existing: Doc<"canvasLayouts"> | null;
}> {
  const authUser = await authKit.getAuthUser(ctx);
  if (!authUser) throw new Error("User not found or not authenticated");

  const project = await getProjectForWrite(
    ctx,
    authUser.id,
    projectId,
    "admin",
  );
  if (!project) {
    throw new ClientError(
      "The canvas can only be changed by an org admin.",
      "forbidden",
    );
  }

  const stage = await getOwnedStage(ctx, authUser.id, stageId, "admin");
  if (!stage || stage.projectId !== projectId) {
    throw new Error("Stage not found.");
  }

  return {
    authId: authUser.id,
    account: await accountForProject(ctx, project),
    existing: await ctx.db
      .query("canvasLayouts")
      .withIndex("by_projectId_and_stageId", (q) =>
        q.eq("projectId", projectId).eq("stageId", stageId),
      )
      .unique(),
  };
}

async function accountForProject(
  ctx: MutationCtx,
  project: Doc<"projects">,
): Promise<Doc<"accounts"> | null> {
  return await ctx.db
    .query("accounts")
    .withIndex("by_orgId", (q) => q.eq("orgId", project.orgId))
    .unique();
}

/** Right of the rightmost card: the server has no viewport to centre in. */
function freeCardPosition(nodes: CanvasNode[]): CanvasNode["position"] {
  const occupied = nodes.map((node) => ({
    ...node.position,
    width: NODE_WIDTH,
    height: NODE_HEIGHT,
  }));
  if (nodes.length === 0) return findFreePosition({ x: 0, y: 0 }, occupied);

  return findFreePosition(
    {
      x: Math.max(...nodes.map((node) => node.position.x)) + NODE_WIDTH + GRID,
      y: Math.min(...nodes.map((node) => node.position.y)),
    },
    occupied,
  );
}

/** The config the row has after its card is saved, unset when it has none that can be read. */
async function editedSandboxConfig(
  ctx: MutationCtx,
  row: Doc<"sandboxConfigs">,
  previous: Record<string, unknown> | undefined,
  sent: Record<string, unknown>,
): Promise<Record<string, unknown> | undefined> {
  if (!hasEncryptionSecret()) return undefined;
  // A card that never drew this row replaces its settings, or takes them when it has none.
  if (!previous && Object.keys(sent).length > 0) {
    await assertSnapshotInScope(
      ctx,
      row.accountId,
      sandboxScope(row),
      sent.snapshot,
    );

    return sent;
  }
  const stored = await decryptSandboxConfig(
    row,
    await accountCipherForWrite(ctx, row.accountId),
  );
  const readable = Object.keys(stored).length > 0;
  if (!previous || stableJson(previous) === stableJson(sent)) {
    return readable ? stored : undefined;
  }
  if (row.encryptedConfig && !readable) {
    throw new ClientError(
      `The stored settings of sandbox ${row.name} cannot be read, so its card cannot change them.`,
    );
  }
  const next = mergeCanvasSandboxConfig(stored, previous, sent);
  if (next.snapshot !== stored.snapshot) {
    await assertSnapshotInScope(
      ctx,
      row.accountId,
      sandboxScope(row),
      next.snapshot,
    );
  }

  return next;
}

/** Null without a config or the encryption secret: the save goes on without one. */
async function encryptSandboxConfigFields(
  ctx: MutationCtx,
  accountId: Id<"accounts">,
  config: Record<string, unknown>,
): Promise<{
  encryptedConfig: string;
  encryptionIv: string;
  encryptionTag: string;
} | null> {
  if (Object.keys(config).length === 0 || !hasEncryptionSecret()) return null;
  const cipher = await accountCipherForWrite(ctx, accountId);
  const encrypted = await cipher.encrypt(
    "sandboxConfigs:encryptedConfig",
    config,
  );

  return {
    encryptedConfig: encrypted.ciphertext,
    encryptionIv: encrypted.iv,
    encryptionTag: encrypted.tag,
  };
}

async function materializeRuntimeNodes(
  ctx: MutationCtx,
  account: Doc<"accounts"> | null,
  projectId: Id<"projects">,
  stageId: Id<"stages">,
  nodes: CanvasNode[],
  previousNodes: CanvasNode[],
): Promise<CanvasNode[]> {
  if (!account) return nodes;

  const previousById = new Map(previousNodes.map((node) => [node.id, node]));
  const result: CanvasNode[] = [];
  for (const node of nodes) {
    if (node.type !== "workspace" && node.type !== "sandbox") {
      result.push(node);
      continue;
    }

    const data = parseOr(configObject, node.data, {});
    const name = nodeName(data) || node.type;
    const description =
      typeof data.description === "string" ? data.description : undefined;
    const resourceId =
      typeof data.resourceId === "string" ? data.resourceId.trim() : "";
    // Only a sync draws an account-level sandbox. One the layout lost came from a stale tab.
    const sandboxId =
      node.type === "sandbox" && !previousById.has(node.id)
        ? ctx.db.normalizeId("sandboxConfigs", resourceId)
        : null;
    const sandbox = sandboxId ? await ctx.db.get(sandboxId) : null;
    if (sandbox?.accountId === account._id && sandbox.stageId === undefined) {
      continue;
    }
    const now = Date.now();
    const previousData = parseOr(
      configObject,
      previousById.get(node.id)?.data,
      {},
    );
    const changed = resourceFieldsChanged(data, previousData);

    const materialize =
      node.type === "workspace"
        ? materializeWorkspaceNode
        : materializeSandboxNode;
    result.push(
      await materialize(ctx, {
        account: account,
        projectId: projectId,
        stageId: stageId,
        node: node,
        data: data,
        name: name,
        description: description,
        resourceId: resourceId,
        changed: changed,
        now: now,
        previousData: previousData,
      }),
    );
  }

  return result;
}

async function materializeSandboxNode(
  ctx: MutationCtx,
  options: MaterializeNodeOptions,
): Promise<CanvasNode> {
  const { account, projectId, stageId, node, data, name, description } =
    options;
  const { resourceId, changed, now, previousData } = options;
  const sandboxConfig = parseOr(configObject, data.config, {});
  const providerOptions = parseOr(configObject, sandboxConfig.options, {});
  const normalized = resourceId
    ? ctx.db.normalizeId("sandboxConfigs", resourceId)
    : null;
  const byId = normalized ? await ctx.db.get(normalized) : null;
  // An account-level record serves other stages too: its card is shown, never adopted.
  if (byId && byId.accountId === account._id && byId.stageId === undefined) {
    return sandboxLayoutNode(node, data, byId._id, previousData.config);
  }
  if (
    byId &&
    byId.accountId === account._id &&
    !rowBelongsToStage(byId, projectId, stageId)
  ) {
    throw new Error(
      "Sandbox resource belongs to a different project or stage.",
    );
  }
  const existing =
    byId && byId.accountId === account._id
      ? byId
      : await ctx.db
          .query("sandboxConfigs")
          .withIndex("by_stageId_and_name", (q) =>
            q.eq("stageId", stageId).eq("name", name),
          )
          .first();
  if (existing && existing.accountId === account._id) {
    const codeManaged =
      existing.managedBy === "cli" || existing.managedBy === "api";
    const drawnConfig = codeManaged ? previousData.config : data.config;

    return sandboxLayoutNode(
      node,
      data,
      existing._id,
      !codeManaged && changed
        ? await saveSandboxCard(ctx, options, existing)
        : drawnConfig,
    );
  }

  await assertNoAccountScopedResourceConflict(ctx, {
    table: "sandboxConfigs",
    accountId: account._id,
    name: name,
  });
  await assertSnapshotInScope(
    ctx,
    account._id,
    { projectId: projectId, stageId: stageId },
    sandboxConfig.snapshot,
  );
  assertNoRetiredMountOptions(providerOptions);
  const createdId = await ctx.db.insert("sandboxConfigs", {
    accountId: account._id,
    projectId: projectId,
    stageId: stageId,
    name: name,
    description: description,
    managedBy: "dashboard",
    createdAt: now,
    updatedAt: now,
    ...(changed
      ? await encryptSandboxConfigFields(ctx, account._id, sandboxConfig)
      : null),
  });

  return sandboxLayoutNode(node, data, createdId, data.config);
}

/**
 * Writes only what the card changed, as the API can have changed the rest of the row since, and
 * returns the config the row then has, for the card to show.
 */
async function saveSandboxCard(
  ctx: MutationCtx,
  options: MaterializeNodeOptions,
  row: Doc<"sandboxConfigs">,
): Promise<unknown> {
  const { data, name, description, previousData } = options;
  const drawn = previousData.resourceId === row._id;
  const renamed = !drawn || name !== nodeName(previousData);
  if (renamed && name !== row.name) {
    await assertComputerNameFree(ctx, row.accountId, name, row._id);
  }
  const edited = await editedSandboxConfig(
    ctx,
    row,
    drawn ? parseOr(configObject, previousData.config, {}) : undefined,
    parseOr(configObject, data.config, {}),
  );
  if (edited) {
    assertNoRetiredMountOptions(parseOr(configObject, edited.options, {}));
  }
  await ctx.db.patch(row._id, {
    projectId: options.projectId,
    stageId: options.stageId,
    ...(renamed ? { name: name } : {}),
    ...(description === previousData.description
      ? {}
      : { description: description }),
    managedBy: "dashboard",
    updatedAt: options.now,
    ...(edited
      ? await encryptSandboxConfigFields(ctx, row.accountId, edited)
      : null),
  });

  return edited ?? data.config;
}

async function materializeWorkspaceNode(
  ctx: MutationCtx,
  options: MaterializeNodeOptions,
): Promise<CanvasNode> {
  const { account, projectId, stageId, node, data, name, description } =
    options;
  const { resourceId, changed, now } = options;
  const storage = parseOr(
    configObject,
    parseOr(configObject, data.config, {}).storage,
    {},
  );
  const normalized = resourceId
    ? ctx.db.normalizeId("workspaceConfigs", resourceId)
    : null;
  const found = normalized ? await ctx.db.get(normalized) : null;
  const byId = found?.deletedAt === undefined ? found : null;
  if (
    byId &&
    byId.accountId === account._id &&
    !rowBelongsToStage(byId, projectId, stageId)
  ) {
    throw new Error(
      "Workspace resource belongs to a different project or stage.",
    );
  }
  // Bind by (stage, name) too: a duplicate row breaks the CLI's by-name `.unique()` on deploy.
  const existing =
    byId && byId.accountId === account._id
      ? byId
      : await ctx.db
          .query("workspaceConfigs")
          .withIndex("by_stageId_and_name", (q) =>
            q.eq("stageId", stageId).eq("name", name),
          )
          .filter((q) => q.eq(q.field("deletedAt"), undefined))
          .first();
  // Its config stays as stored: a row from before `disk` was removed must not block other cards.
  const keepsDisk =
    existing?.accountId === account._id && storage.provider === "disk";
  // Same rules as the config API: a canvas save never stores what it refuses.
  const config: WorkspaceConfig = keepsDisk
    ? existing.config
    : normalizeWorkspaceConfig(data.config);
  if (existing && existing.accountId === account._id) {
    if (
      existing.managedBy !== "cli" &&
      existing.managedBy !== "api" &&
      changed
    ) {
      assertWorkspaceStoreUnchanged(existing.config, config);
      await ctx.db.patch(existing._id, {
        projectId: projectId,
        stageId: stageId,
        name: name,
        description: description,
        config: config,
        ...workspaceEnvRefFields(config),
        managedBy: "dashboard",
        updatedAt: now,
      });
      await applyChangedSaves(ctx, existing, config);
    }

    return {
      ...node,
      data: {
        ...data,
        resourceId: existing._id,
        ...(keepsDisk ? { config: config } : {}),
      },
    };
  }

  await assertNoAccountScopedResourceConflict(ctx, {
    table: "workspaceConfigs",
    accountId: account._id,
    name: name,
  });
  const createdId = await ctx.db.insert("workspaceConfigs", {
    accountId: account._id,
    projectId: projectId,
    stageId: stageId,
    name: name,
    description: description,
    config: config,
    ...workspaceEnvRefFields(config),
    managedBy: "dashboard",
    createdAt: now,
    updatedAt: now,
  });

  return { ...node, data: { ...data, resourceId: createdId } };
}

function nodeName(data: Record<string, unknown>): string {
  const name =
    typeof data.mountName === "string"
      ? data.mountName
      : typeof data.label === "string"
        ? data.label
        : "";

  return name.trim();
}

/**
 * A config still holding a reserved instance is kept, as the CLI prune does, so the instance
 * never names a gone config; `pruneReleasedDashboardSandbox` drops it once released.
 */
export async function pruneOrphanedDashboardRows(
  ctx: MutationCtx,
  account: Doc<"accounts"> | null,
  stageId: Id<"stages">,
  persistedNodes: CanvasNode[],
): Promise<void> {
  if (!account) return;

  const referenced = new Set(
    persistedNodes
      .map((node) => parseOr(configObject, node.data, {}).resourceId)
      .filter((id): id is string => typeof id === "string" && id.length > 0),
  );

  const workspaces = await ctx.db
    .query("workspaceConfigs")
    .withIndex("by_stageId_and_name", (q) => q.eq("stageId", stageId))
    .filter((q) => q.eq(q.field("deletedAt"), undefined))
    .collect();
  const sandboxes = await ctx.db
    .query("sandboxConfigs")
    .withIndex("by_stageId_and_name", (q) => q.eq("stageId", stageId))
    .collect();

  const orphaned = (
    row: Doc<"workspaceConfigs"> | Doc<"sandboxConfigs">,
  ): boolean =>
    row.accountId === account._id &&
    row.managedBy !== "cli" &&
    row.managedBy !== "api" &&
    !referenced.has(row._id);
  for (const row of workspaces) {
    if (orphaned(row) && !isRetiredDisk(row.config))
      await trashWorkspace(ctx, row, 0);
  }
  for (const row of sandboxes) {
    if (orphaned(row) && !(await hasReservation(ctx, row._id))) {
      await ctx.db.delete(row._id);
    }
  }
}

export async function pruneReleasedDashboardSandbox(
  ctx: MutationCtx,
  sandboxConfigId: Id<"sandboxConfigs">,
): Promise<void> {
  const config = await ctx.db.get(sandboxConfigId);
  if (!config?.projectId || !config.stageId) return;
  if (config.managedBy === "cli" || config.managedBy === "api") return;
  if (await hasReservation(ctx, config._id)) return;
  const { projectId, stageId } = config;
  const layout = await ctx.db
    .query("canvasLayouts")
    .withIndex("by_projectId_and_stageId", (q) =>
      q.eq("projectId", projectId).eq("stageId", stageId),
    )
    .unique();
  if (!layout) return;
  const referenced = layout.nodes.some(
    (node) => parseOr(configObject, node.data, {}).resourceId === config._id,
  );
  if (referenced) return;
  await endMachineMounts(ctx, config._id);
  await ctx.db.delete(config._id);
}

function resourceFieldsChanged(
  next: Record<string, unknown>,
  previous: Record<string, unknown>,
): boolean {
  return (
    nodeName(next) !== nodeName(previous) ||
    stableJson(next.description ?? null) !==
      stableJson(previous.description ?? null) ||
    stableJson(next.config ?? null) !== stableJson(previous.config ?? null)
  );
}

function resourceReferenceSignature(nodes: CanvasNode[]): string {
  return nodes
    .map((node) => parseOr(configObject, node.data, {}).resourceId)
    .filter((id): id is string => typeof id === "string" && id.length > 0)
    .sort()
    .join("\n");
}

function rowBelongsToStage(
  row: Doc<"workspaceConfigs"> | Doc<"sandboxConfigs">,
  projectId: Id<"projects">,
  stageId: Id<"stages">,
): boolean {
  return row.projectId === projectId && row.stageId === stageId;
}

/**
 * Layouts are UI state, not a secret store: only the display fields the node renders persist.
 * A code-managed row re-derives them from what was persisted, as the save never patches it.
 */
function sandboxLayoutNode(
  node: CanvasNode,
  data: Record<string, unknown>,
  resourceId: Id<"sandboxConfigs">,
  displayConfig: unknown,
): CanvasNode {
  const { config: _config, ...safeData } = data;
  const display = sandboxDisplayConfig(displayConfig);

  return {
    ...node,
    data: {
      ...safeData,
      resourceId: resourceId,
      ...(Object.keys(display).length > 0 ? { config: display } : {}),
    },
  };
}

async function accountStageRows(
  ctx: QueryCtx,
  authId: string,
  projectId: Id<"projects">,
  stageId: Id<"stages">,
): Promise<{
  workspaces: Doc<"workspaceConfigs">[];
  sandboxes: Doc<"sandboxConfigs">[];
} | null> {
  const project = await getProjectForRole(ctx, authId, projectId);
  if (!project) return null;
  const stage = await getOwnedStage(ctx, authId, stageId);
  if (!stage || stage.projectId !== projectId) return null;
  const account = await ctx.db
    .query("accounts")
    .withIndex("by_orgId", (q) => q.eq("orgId", project.orgId))
    .unique();
  if (!account) return null;
  const [workspaces, sandboxes] = await Promise.all([
    ctx.db
      .query("workspaceConfigs")
      .withIndex("by_stageId_and_name", (q) => q.eq("stageId", stageId))
      .filter((q) => q.eq(q.field("deletedAt"), undefined))
      .collect(),
    ctx.db
      .query("sandboxConfigs")
      .withIndex("by_stageId_and_name", (q) => q.eq("stageId", stageId))
      .collect(),
  ]);
  const owned = <T extends { accountId: Id<"accounts"> }>(list: T[]): T[] =>
    list.filter((row) => row.accountId === account._id);

  return { workspaces: owned(workspaces), sandboxes: owned(sandboxes) };
}
