import { v, type Infer } from "convex/values";
import { paginationOptsValidator, type PaginationResult } from "convex/server";
import { api } from "../_generated/api";
import { internalMutation, internalQuery } from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { accountCipher, accountCipherForWrite } from "../model/accountKeys";
import {
  assertMcpRow,
  MCP_CLEARABLE_FIELDS,
  type McpOauth,
  type McpRuntime,
  type McpTransport,
} from "../model/mcp";
import { resolveProjectStage } from "../model/projectScope";
import { mcpFields, paginationCursorFields } from "../schema";
import { enabledMcpEntry, tokenEnvName } from "../model/envRefs";
import { ClientError } from "../model/clientError";

const CONNECTION_SCOPE = "mcp:connection";

export const NO_MCP_CONNECTION = {
  connection: undefined,
  connectionCiphertext: undefined,
  connectionIv: undefined,
  connectionTag: undefined,
};

const connectionRef = { accountId: v.id("accounts"), serverId: v.id("mcp") };
const connectionSecrets = {
  accessToken: v.string(),
  refreshToken: v.string(),
  clientSecret: v.optional(v.string()),
};
const storedConnection = v.object({
  clientId: v.string(),
  tokenUrl: v.string(),
  resource: v.string(),
  expiresAt: v.number(),
  updatedAt: v.number(),
  ...connectionSecrets,
});
const connectionSecretsValidator = v.object(connectionSecrets);

type ConnectionSecrets = Infer<typeof connectionSecretsValidator>;
export type StoredMcpConnection = Infer<typeof storedConnection>;

export const mcpDoc = v.object({
  ...mcpFields,
  _id: v.id("mcp"),
  _creationTime: v.number(),
});

export const create = internalMutation({
  args: {
    accountId: v.id("accounts"),
    projectId: v.id("projects"),
    stageId: v.id("stages"),
    name: v.string(),
    description: v.optional(v.string()),
    transport: v.optional(mcpFields.transport),
    workersCompatible: mcpFields.workersCompatible,
    runtime: mcpFields.runtime,
    url: v.optional(v.string()),
    sandbox: v.optional(v.string()),
    command: mcpFields.command,
    bundleStorageKey: v.optional(v.string()),
    sha256: v.optional(v.string()),
    headers: v.optional(v.record(v.string(), v.string())),
    oauth: mcpFields.oauth,
    allowedTools: v.optional(v.array(v.string())),
    sensitive: mcpFields.sensitive,
    disabled: v.optional(v.boolean()),
    enableOnAgent: v.optional(v.id("agentConfigs")),
    token: v.optional(v.string()),
    nodeId: v.optional(v.string()),
    sourceCode: v.optional(v.string()),
  },
  returns: v.id("mcp"),
  handler: async (ctx, args): Promise<Id<"mcp">> => {
    const account = await ctx.db.get(args.accountId);
    if (!account) {
      throw new Error(`Account not found: ${args.accountId}`);
    }
    // The project's org, not the caller's scope, is what ties a server to this account.
    const project = await ctx.db.get(args.projectId);
    if (
      !project ||
      project.orgId !== ctx.db.normalizeId("orgs", account.orgId)
    ) {
      throw new Error(`Project not found: ${args.projectId}`);
    }
    const stage = await ctx.db.get(args.stageId);
    if (!stage || stage.projectId !== args.projectId) {
      throw new Error(`Stage not found: ${args.stageId}`);
    }
    await requireNameFree(ctx, args.stageId, args.name);
    const transport = args.transport ?? "http";
    if (transport === "http" && !args.url) {
      throw new ClientError("url must be provided for an http MCP server");
    }
    if (transport === "hosted" && (!args.bundleStorageKey || !args.sha256)) {
      throw new ClientError(
        "hosted MCP servers need bundleStorageKey and sha256",
      );
    }
    assertMcpRow({
      transport: transport,
      url: args.url,
      sandbox: args.sandbox,
      command: args.command,
      runtime: args.runtime,
      headers: args.headers,
      oauth: args.oauth,
    });

    let explorerTokenId: Id<"environmentVariables"> | undefined;
    if (args.token !== undefined) {
      const name = tokenEnvName(args.name);
      const existing = await ctx.db
        .query("environmentVariables")
        .withIndex("by_stageId_and_name", (q) =>
          q.eq("stageId", args.stageId).eq("name", name),
        )
        .unique();
      if (existing)
        throw new ClientError(
          `${name} already exists. Choose a different server name.`,
        );
      explorerTokenId = await ctx.runMutation(api.environmentVariables.set, {
        projectId: args.projectId,
        stageId: args.stageId,
        name: name,
        value: args.token,
      });
    }
    const now = Date.now();

    const serverId = await ctx.db.insert("mcp", {
      accountId: args.accountId,
      projectId: args.projectId,
      stageId: args.stageId,
      name: args.name,
      description: args.description,
      transport: transport,
      workersCompatible: args.workersCompatible,
      runtime: args.runtime,
      url: args.url,
      sandbox: args.sandbox,
      command: args.command,
      bundleStorageKey: args.bundleStorageKey,
      sha256: args.sha256,
      headers: args.headers,
      oauth: args.oauth,
      allowedTools: args.allowedTools,
      sensitive: args.sensitive,
      disabled: args.disabled,
      nodeId: args.nodeId,
      sourceCode: args.sourceCode,
      explorerTokenId: explorerTokenId,
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    if (args.enableOnAgent) {
      const agent = await ctx.db.get(args.enableOnAgent);
      if (
        !agent ||
        agent.projectId !== args.projectId ||
        agent.stageId !== args.stageId
      ) {
        throw new ClientError("Select an agent from this stage.");
      }
      if (agent.managedBy === "cli" || agent.managedBy === "api") {
        throw new ClientError("This agent is managed outside the dashboard.");
      }
      // A nested mutation rolls the server back if the runtime configuration cannot be saved.
      await ctx.runMutation(api.agent.config.update, {
        configId: agent._id,
        extraConfig: {
          ...agent.extraConfig,
          mcp: {
            ...agent.extraConfig?.mcp,
            [serverId]: enabledMcpEntry(args.headers),
          },
        },
      });
    }

    return serverId;
  },
});

export const disconnect = internalMutation({
  args: connectionRef,
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    const server = await ctx.db.get(args.serverId);
    if (server?.accountId !== args.accountId || !server.connection) {
      return false;
    }
    await ctx.db.patch(server._id, NO_MCP_CONNECTION);

    return true;
  },
});

export const getById = internalQuery({
  args: {
    accountId: v.id("accounts"),
    serverId: v.string(),
  },
  returns: v.union(mcpDoc, v.null()),
  handler: async (ctx, args): Promise<Doc<"mcp"> | null> => {
    const normalized = ctx.db.normalizeId("mcp", args.serverId);
    if (!normalized) return null;
    const doc = await ctx.db.get(normalized);
    if (!doc || doc.accountId !== args.accountId || doc.status !== "active")
      return null;

    return doc;
  },
});

// Read from the `agentConfigs` mirror, which keeps `${NAME}` refs unresolved.
export const agentEntries = internalQuery({
  args: { accountId: v.id("accounts"), serverId: v.id("mcp") },
  returns: v.array(v.any()),
  handler: async (ctx, args): Promise<unknown[]> => {
    const server = await ctx.db.get(args.serverId);
    if (!server || server.accountId !== args.accountId) return [];
    const agents = await ctx.db
      .query("agentConfigs")
      .withIndex("by_projectId_and_stageId", (q) =>
        q.eq("projectId", server.projectId).eq("stageId", server.stageId),
      )
      .collect();

    return agents
      .map((agent) => agent.extraConfig?.mcp?.[server._id])
      .filter((entry) => entry !== undefined);
  },
});

export const list = internalQuery({
  args: { accountId: v.id("accounts") },
  returns: v.array(mcpDoc),
  handler: async (ctx, args): Promise<Doc<"mcp">[]> => {
    return await ctx.db
      .query("mcp")
      .withIndex("by_accountId_and_status", (q) =>
        q.eq("accountId", args.accountId).eq("status", "active"),
      )
      .collect();
  },
});

export const listForStage = internalQuery({
  args: { stageId: v.id("stages") },
  returns: v.array(mcpDoc),
  handler: async (ctx, args): Promise<Doc<"mcp">[]> => {
    return await ctx.db
      .query("mcp")
      .withIndex("by_stageId_and_status_and_name", (q) =>
        q.eq("stageId", args.stageId).eq("status", "active"),
      )
      .collect();
  },
});

export const listForStagePage = internalQuery({
  args: {
    stageId: v.id("stages"),
    paginationOpts: paginationOptsValidator,
  },
  returns: v.object({ page: v.array(mcpDoc), ...paginationCursorFields }),
  handler: async (ctx, args): Promise<PaginationResult<Doc<"mcp">>> => {
    return await ctx.db
      .query("mcp")
      .withIndex("by_stageId_and_status_and_name", (q) =>
        q.eq("stageId", args.stageId).eq("status", "active"),
      )
      .paginate(args.paginationOpts);
  },
});

// Bind the lookup to the same destination core is about to contact.
export const loadExplorerToken = internalQuery({
  args: { ...connectionRef, url: v.string(), authorization: v.string() },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, args): Promise<string | null> => {
    const server = await ctx.db.get(args.serverId);
    if (
      server?.accountId !== args.accountId ||
      server.status !== "active" ||
      server.disabled ||
      server.transport !== "http" ||
      server.url !== args.url ||
      new URL(server.url).protocol !== "https:" ||
      server.headers?.Authorization !== args.authorization
    )
      return null;
    if (!server.explorerTokenId) return null;
    const variable = await ctx.db.get(server.explorerTokenId);
    if (
      !variable ||
      variable.projectId !== server.projectId ||
      variable.stageId !== server.stageId ||
      args.authorization !== `Bearer \${${variable.name}}`
    )
      return null;
    const cipher = await accountCipher(ctx, server.accountId);
    const secret = await cipher.decrypt(
      "environmentVariables:ciphertext",
      variable,
    );

    return typeof secret?.value === "string" ? secret.value : null;
  },
});

export const loadConnection = internalQuery({
  args: connectionRef,
  returns: v.union(v.null(), storedConnection),
  handler: async (ctx, args): Promise<StoredMcpConnection | null> => {
    const server = await ctx.db.get(args.serverId);
    if (
      server?.accountId !== args.accountId ||
      !server.connection ||
      !server.connectionCiphertext ||
      !server.connectionIv ||
      !server.connectionTag
    ) {
      return null;
    }
    const cipher = await accountCipher(ctx, server.accountId);

    return {
      ...server.connection,
      ...((await cipher.decrypt(CONNECTION_SCOPE, {
        ciphertext: server.connectionCiphertext,
        iv: server.connectionIv,
        tag: server.connectionTag,
      })) as ConnectionSecrets),
    };
  },
});

export const remove = internalMutation({
  args: {
    accountId: v.id("accounts"),
    serverId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const normalized = ctx.db.normalizeId("mcp", args.serverId);
    if (!normalized) {
      throw new ClientError(
        "MCP server does not belong to the supplied accountId",
      );
    }
    const doc = await ctx.db.get(normalized);
    if (!doc || doc.accountId !== args.accountId) {
      throw new ClientError(
        "MCP server does not belong to the supplied accountId",
      );
    }

    // A tombstone keeping `nodeId` would shadow the row a later deploy makes on that node.
    await ctx.db.patch(normalized, {
      status: "deleted",
      deletedAt: Date.now(),
      nodeId: undefined,
      updatedAt: Date.now(),
      ...NO_MCP_CONNECTION,
    });

    return null;
  },
});

export const resolveScope = internalQuery({
  args: {
    accountId: v.id("accounts"),
    project: v.string(),
    stage: v.string(),
  },
  returns: v.union(
    v.object({
      projectId: v.id("projects"),
      stageId: v.id("stages"),
    }),
    v.null(),
  ),
  handler: async (
    ctx,
    args,
  ): Promise<{ projectId: Id<"projects">; stageId: Id<"stages"> } | null> => {
    const account = await ctx.db.get(args.accountId);
    if (!account) return null;
    const resolved = await resolveProjectStage(
      ctx,
      account,
      args.project,
      args.stage,
    );
    if (!resolved) return null;

    return {
      projectId: resolved.projectDoc._id,
      stageId: resolved.stageDoc._id,
    };
  },
});

// A sign-in or disconnect since core loaded the tokens wins over this refresh.
export const saveRefreshedConnection = internalMutation({
  args: {
    ...connectionRef,
    loadedUpdatedAt: v.number(),
    expiresAt: v.number(),
    ...connectionSecrets,
  },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    const server = await ctx.db.get(args.serverId);
    if (
      server?.accountId !== args.accountId ||
      server.connection?.updatedAt !== args.loadedUpdatedAt
    ) {
      return false;
    }
    await ctx.db.patch(server._id, {
      connection: {
        ...server.connection,
        expiresAt: args.expiresAt,
        updatedAt: Date.now(),
      },
      ...(await sealConnection(ctx, args.accountId, args)),
    });

    return true;
  },
});

export const setConnection = internalMutation({
  args: {
    ...connectionRef,
    url: v.string(),
    clientId: v.string(),
    tokenUrl: v.string(),
    resource: v.string(),
    expiresAt: v.number(),
    ...connectionSecrets,
  },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    const server = await ctx.db.get(args.serverId);
    // Checked with the write: tokens for one URL must never land on a row repointed since.
    if (
      server?.accountId !== args.accountId ||
      server.status !== "active" ||
      server.url !== args.url
    ) {
      return false;
    }
    await ctx.db.patch(server._id, {
      connection: {
        clientId: args.clientId,
        tokenUrl: args.tokenUrl,
        resource: args.resource,
        expiresAt: args.expiresAt,
        updatedAt: Date.now(),
      },
      ...(await sealConnection(ctx, args.accountId, args)),
    });

    return true;
  },
});

export const update = internalMutation({
  args: {
    accountId: v.id("accounts"),
    serverId: v.string(),
    name: v.optional(v.string()),
    description: v.optional(v.string()),
    transport: v.optional(mcpFields.transport),
    workersCompatible: mcpFields.workersCompatible,
    runtime: mcpFields.runtime,
    url: v.optional(v.string()),
    sandbox: v.optional(v.string()),
    command: mcpFields.command,
    bundleStorageKey: v.optional(v.string()),
    sha256: v.optional(v.string()),
    headers: v.optional(v.record(v.string(), v.string())),
    oauth: mcpFields.oauth,
    allowedTools: v.optional(v.array(v.string())),
    sensitive: mcpFields.sensitive,
    disabled: v.optional(v.boolean()),
    sourceCode: v.optional(v.string()),
    clear: v.optional(
      v.array(
        v.union(...MCP_CLEARABLE_FIELDS.map((field) => v.literal(field))),
      ),
    ),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const normalized = ctx.db.normalizeId("mcp", args.serverId);
    if (!normalized) {
      throw new ClientError(
        "MCP server does not belong to the supplied accountId",
      );
    }
    const doc = await ctx.db.get(normalized);
    if (!doc || doc.accountId !== args.accountId || doc.status !== "active") {
      throw new ClientError(
        "MCP server does not belong to the supplied accountId",
      );
    }
    if (args.name !== undefined && args.name !== doc.name) {
      await requireNameFree(ctx, doc.stageId, args.name);
    }
    const patch = {
      ...Object.fromEntries(
        (args.clear ?? []).map((field) => [field, undefined]),
      ),
      ...updatePatch(args, doc),
    };
    const updated = { ...doc, ...patch };
    assertMcpRow(updated);

    // Tokens are bound to one URL: repointing the server signs it out.
    await ctx.db.patch(normalized, {
      ...patch,
      ...(updated.url !== doc.url ? NO_MCP_CONNECTION : {}),
      ...(updated.url !== doc.url ||
      updated.headers?.Authorization !== doc.headers?.Authorization
        ? { explorerTokenId: undefined }
        : {}),
    });

    return null;
  },
});

async function sealConnection(
  ctx: MutationCtx,
  accountId: Id<"accounts">,
  secrets: ConnectionSecrets,
): Promise<{
  connectionCiphertext: string;
  connectionIv: string;
  connectionTag: string;
}> {
  const cipher = await accountCipherForWrite(ctx, accountId);
  const sealed = await cipher.encrypt(CONNECTION_SCOPE, {
    accessToken: secrets.accessToken,
    refreshToken: secrets.refreshToken,
    ...(secrets.clientSecret !== undefined
      ? { clientSecret: secrets.clientSecret }
      : {}),
  });

  return {
    connectionCiphertext: sealed.ciphertext,
    connectionIv: sealed.iv,
    connectionTag: sealed.tag,
  };
}

// Names namespace the server's tools (`name__tool`), so they are unique per stage.
async function requireNameFree(
  ctx: MutationCtx,
  stageId: Id<"stages">,
  name: string,
): Promise<void> {
  const existing = await ctx.db
    .query("mcp")
    .withIndex("by_stageId_and_status_and_name", (q) =>
      q.eq("stageId", stageId).eq("status", "active").eq("name", name),
    )
    .first();
  if (existing) {
    throw new ClientError(`name must be unique per stage: ${name}`, "conflict");
  }
}

function transportClears(
  transport: McpTransport | undefined,
): Partial<Doc<"mcp">> {
  if (transport === "hosted") {
    return {
      url: undefined,
      oauth: undefined,
      sandbox: undefined,
      command: undefined,
    };
  }
  const hosted = {
    workersCompatible: undefined,
    runtime: undefined,
    bundleStorageKey: undefined,
    sha256: undefined,
    sourceCode: undefined,
  };
  if (transport === "http") {
    return { ...hosted, sandbox: undefined, command: undefined };
  }
  if (transport === "machine") {
    return { ...hosted, url: undefined, oauth: undefined, headers: undefined };
  }

  return {};
}

function updatePatch(
  args: {
    name?: string;
    description?: string;
    transport?: McpTransport;
    workersCompatible?: boolean;
    runtime?: McpRuntime;
    url?: string;
    sandbox?: string;
    command?: string[];
    bundleStorageKey?: string;
    sha256?: string;
    headers?: Record<string, string>;
    oauth?: McpOauth;
    allowedTools?: string[];
    sensitive?: boolean | string[] | "hash-only";
    disabled?: boolean;
    sourceCode?: string;
  },
  doc: Doc<"mcp">,
): Partial<Doc<"mcp">> {
  return {
    ...(args.name !== undefined ? { name: args.name } : {}),
    ...(args.description !== undefined
      ? { description: args.description }
      : {}),
    ...(args.transport !== undefined ? { transport: args.transport } : {}),
    ...(args.workersCompatible !== undefined
      ? { workersCompatible: args.workersCompatible }
      : {}),
    ...(args.runtime !== undefined ? { runtime: args.runtime } : {}),
    ...(args.url !== undefined ? { url: args.url } : {}),
    ...(args.sandbox !== undefined ? { sandbox: args.sandbox } : {}),
    ...(args.command !== undefined ? { command: args.command } : {}),
    ...(args.bundleStorageKey !== undefined
      ? { bundleStorageKey: args.bundleStorageKey }
      : {}),
    ...(args.sha256 !== undefined ? { sha256: args.sha256 } : {}),
    ...(args.headers !== undefined ? { headers: args.headers } : {}),
    ...(args.oauth !== undefined ? { oauth: args.oauth } : {}),
    ...(args.allowedTools !== undefined
      ? { allowedTools: args.allowedTools }
      : {}),
    ...(args.sensitive !== undefined ? { sensitive: args.sensitive } : {}),
    ...(args.disabled !== undefined ? { disabled: args.disabled } : {}),
    ...(args.sourceCode !== undefined ? { sourceCode: args.sourceCode } : {}),
    ...transportClears(args.transport),
    // A new bundle with no source (a CLI sync over a dashboard row) drops the stale source.
    ...(args.sha256 !== undefined &&
    args.sha256 !== doc.sha256 &&
    args.sourceCode === undefined
      ? { sourceCode: undefined }
      : {}),
    updatedAt: Date.now(),
  };
}
