import type { ModelMessage } from "ai";
import type { AccountHookRecord } from "../domain/account-hooks.ts";
import type {
  McpOauth,
  McpRecord,
  McpRuntime,
  McpTransport,
} from "../domain/mcp.ts";
import {
  createAccountId,
  createAccountSecret,
  hashAccountSecret,
  normalizeCreateAccountInput,
  type AccountRecord,
} from "../domain/accounts.ts";
import type { AgentConfig } from "../domain/agent-config.ts";
import type { PolicyRecord } from "../domain/policy.ts";
import type { AgentRecord } from "../domain/agents.ts";
import type {
  ChannelRecord,
  ChannelRecordConfig,
} from "../domain/channel-record.ts";
import type { CronRecord } from "../domain/cron.ts";
import type {
  SandboxConfig,
  SandboxConfigRecord,
} from "../domain/sandbox-config.ts";
import type {
  WorkspaceConfig,
  WorkspaceConfigRecord,
} from "../domain/workspace-config.ts";
import type { Storage } from "../storage.ts";
import { budgets } from "./budgets.ts";
import { decryptAccountBlob } from "./account-keys.ts";
import { adminMutation, adminQuery, internal } from "./client.ts";
import { auditLedger } from "./audit-ledger.ts";
import { taskUsage } from "./usage.ts";

const ACCOUNT_DELETE_MAX_BATCHES = 100_000;
const DELETE_CONCURRENCY = 20;

interface ConvexAccountDoc {
  _id: string;
  orgId: string;
  username: string;
  description?: string;
  secretHash: string;
  status: "active" | "disabled";
  createdAt: number;
  updatedAt: number;
}

function accountFromConvex(doc: ConvexAccountDoc | null): AccountRecord | null {
  if (!doc) return null;

  return {
    accountId: doc._id,
    username: doc.username,
    ...(doc.description ? { description: doc.description } : {}),
    secretHash: doc.secretHash,
    status: doc.status,
    createdAt: new Date(doc.createdAt).toISOString(),
    updatedAt: new Date(doc.updatedAt).toISOString(),
  };
}

interface ConvexAgentDoc {
  _id: string;
  accountId: string;
  name: string;
  description?: string;
  encryptedConfig?: string;
  encryptionIv?: string;
  encryptionTag?: string;
  requireUserToken?: boolean;
  createdAt: number;
  updatedAt: number;
}

async function agentFromConvex(
  doc: ConvexAgentDoc | null,
): Promise<AgentRecord | null> {
  if (!doc) return null;
  const config =
    doc.encryptedConfig && doc.encryptionIv && doc.encryptionTag
      ? ((await decryptAccountBlob(doc.accountId, "agents:encryptedConfig", {
          ciphertext: doc.encryptedConfig,
          iv: doc.encryptionIv,
          tag: doc.encryptionTag,
        })) as AgentConfig)
      : {};

  return {
    accountId: doc.accountId,
    agentId: doc._id,
    name: doc.name,
    ...(doc.description ? { description: doc.description } : {}),
    config: config,
    ...(doc.requireUserToken === true ? { requireUserToken: true } : {}),
    createdAt: new Date(doc.createdAt).toISOString(),
    updatedAt: new Date(doc.updatedAt).toISOString(),
  };
}

interface ConvexCronDoc {
  managedBy?: "cli";
  _id: string;
  accountId: string;
  name: string;
  description?: string;
  agentId: string;
  events: ModelMessage[];
  conversationKey?: string;
  context?: CronRecord["context"];
  model?: CronRecord["model"];
  tools?: CronRecord["tools"];
  scheduleExpression: string;
  timezone?: string;
  status: "active" | "paused";
  createdAt: number;
  updatedAt: number;
  lastInvokedAt?: number;
  lastStatus?: "started" | "completed" | "failed";
  lastError?: string;
}

function cronFromConvex(doc: ConvexCronDoc | null): CronRecord | null {
  if (!doc) return null;

  return {
    accountId: doc.accountId,
    cronId: doc._id,
    ...(doc.managedBy ? { managedBy: doc.managedBy } : {}),
    name: doc.name,
    ...(doc.description ? { description: doc.description } : {}),
    agentId: doc.agentId,
    events: doc.events,
    ...(doc.conversationKey ? { conversationKey: doc.conversationKey } : {}),
    ...(doc.context ? { context: doc.context } : {}),
    ...(doc.model ? { model: doc.model } : {}),
    ...(doc.tools ? { tools: doc.tools } : {}),
    scheduleExpression: doc.scheduleExpression,
    ...(doc.timezone ? { timezone: doc.timezone } : {}),
    status: doc.status,
    createdAt: new Date(doc.createdAt).toISOString(),
    updatedAt: new Date(doc.updatedAt).toISOString(),
    ...(doc.lastInvokedAt
      ? { lastInvokedAt: new Date(doc.lastInvokedAt).toISOString() }
      : {}),
    ...(doc.lastStatus ? { lastStatus: doc.lastStatus } : {}),
    ...(doc.lastError ? { lastError: doc.lastError } : {}),
  };
}

const accounts: Storage["accounts"] = {
  getById: async function (accountId) {
    const doc = await adminQuery(internal.runtimeLookups.accountById, {
      accountId: accountId,
    });

    return accountFromConvex(doc);
  },
  getBySecretHash: async function (secretHash) {
    const doc = await adminQuery(internal.runtimeLookups.accountBySecretHash, {
      secretHash: secretHash,
    });

    return accountFromConvex(doc);
  },
  getByLogin: async function (tokenHash) {
    const login = await adminMutation(internal.cli.auth.resolveAccountLogin, {
      tokenHash: tokenHash,
    });
    const account = accountFromConvex(login?.account ?? null);

    return login && account
      ? {
          account: account,
          admin: login.memberPolicies === undefined,
          authId: login.authId,
          readOnly: login.observed,
        }
      : null;
  },
  getForUser: async function (authId, org) {
    const login = await adminQuery(internal.cli.auth.resolveUserLogin, {
      authId: authId,
      ...(org ? { org: org } : {}),
    });
    if ("refused" in login) return login;
    const account = accountFromConvex(login.account);
    if (!account) {
      return { refused: "The organization has no active API account" };
    }

    return login.role
      ? { account: account, role: login.role }
      : { account: account };
  },
  create: async function (input) {
    const normalized = normalizeCreateAccountInput(input);
    const secret = createAccountSecret();
    const doc = await adminMutation(internal.account.accounts.create, {
      orgId: `admin:${createAccountId()}`,
      username: normalized.username,
      description: normalized.description,
      secretHash: hashAccountSecret(secret),
      status: "active",
    });
    const account = accountFromConvex(doc);
    if (!account) throw new Error("Failed to fetch created account");

    return { account: account, secret: secret };
  },
  disable: async function (accountId) {
    const doc = await adminMutation(internal.account.accounts.update, {
      accountId: accountId,
      status: "disabled",
    });

    return accountFromConvex(doc);
  },
  remove: async function (accountId) {
    for (let batch = 0; batch < ACCOUNT_DELETE_MAX_BATCHES; batch += 1) {
      const complete = await adminMutation(
        internal.account.accounts.removeBatch,
        {
          accountId: accountId,
        },
      );
      if (complete) return true;
    }
    throw new Error(
      `Account deletion exceeded ${ACCOUNT_DELETE_MAX_BATCHES} Convex batches`,
    );
  },
};

const agents: Storage["agents"] = {
  getById: async function (accountId, agentId) {
    const doc = await adminQuery(internal.runtimeLookups.agentById, {
      accountId: accountId,
      agentId: agentId,
    });

    return await agentFromConvex(doc);
  },
  listForAccount: async function (accountId) {
    const docs = await adminQuery(internal.agent.agents.list, {
      accountId: accountId,
    });

    return (await Promise.all(docs.map((doc) => agentFromConvex(doc)))).filter(
      (record) => record !== null,
    );
  },
  listForEndpoint: async function (accountId, endpointId) {
    const docs = await adminQuery(internal.agent.agents.listForEndpoint, {
      accountId: accountId,
      endpointId: endpointId,
    });

    return (await Promise.all(docs.map((doc) => agentFromConvex(doc)))).filter(
      (record) => record !== null,
    );
  },
  listForProduction: async function (accountId) {
    const docs = await adminQuery(internal.agent.agents.listForProduction, {
      accountId: accountId,
    });

    return (await Promise.all(docs.map((doc) => agentFromConvex(doc)))).filter(
      (record) => record !== null,
    );
  },
  listForStage: async function (accountId, projectId, stageId) {
    const docs: ConvexAgentDoc[] = await adminQuery(
      internal.agent.agents.listForStage,
      { accountId: accountId, projectId: projectId, stageId: stageId },
    );

    return (await Promise.all(docs.map((doc) => agentFromConvex(doc)))).filter(
      (record) => record !== null,
    );
  },
  scopes: async function (agents) {
    const [first] = agents;
    if (!first) return new Map();
    const scopes = await adminQuery(internal.agent.agents.scopes, {
      accountId: first.accountId,
      agentIds: agents.map(({ agentId }) => agentId),
    });

    return new Map(
      scopes.map(({ agentId, project, stage }) => [
        agentId,
        { project: project, stage: stage },
      ]),
    );
  },
  removeAllForAccount: async function (accountId) {
    const docs = await adminQuery(internal.agent.agents.list, {
      accountId: accountId,
    });
    await removeInBatches(docs, (doc) =>
      adminMutation(internal.agent.agents.remove, {
        accountId: accountId,
        agentId: doc._id,
      }),
    );

    return docs.length;
  },
};

const agentDeployments: Storage["agentDeployments"] = {
  getByApiKeyHash: async function (apiKeyHash) {
    const doc = await adminQuery(
      internal.runtimeLookups.deploymentByApiKeyHash,
      {
        apiKeyHash: apiKeyHash,
      },
    );
    const account = accountFromConvex(doc?.account ?? null);

    return doc && account ? { ...doc, account: account } : null;
  },
  touchLastUsed: async function (apiKeyHash, usedAt) {
    await adminMutation(internal.agent.deployments.touchLastUsed, {
      apiKeyHash: apiKeyHash,
      usedAt: usedAt,
    });
  },
  getByAgentId: async function (accountId, agentId) {
    const doc = await adminQuery(internal.runtimeLookups.deploymentByAgentId, {
      accountId: accountId,
      agentId: agentId,
    });

    return doc;
  },
};

const directLookups: NonNullable<Storage["directLookups"]> = {
  accountAndAgent: async function (secretHash, agentId) {
    const result = await adminQuery(
      internal.runtimeLookups.directAccountAndAgent,
      {
        secretHash: secretHash,
        agentId: agentId,
      },
    );
    if (!result) return null;
    const account = accountFromConvex(result.account);
    if (!account) return null;
    const agent = await agentFromConvex(result.agent);

    return {
      account: account,
      agent: agent,
      agentDeployment: result.agentDeployment,
    };
  },
  deploymentAndAgent: async function (apiKeyHash, agentId) {
    const result = await adminQuery(
      internal.runtimeLookups.directDeploymentAndAgent,
      {
        apiKeyHash: apiKeyHash,
        agentId: agentId,
      },
    );
    if (!result) return null;
    const account = accountFromConvex(result.deployment.account);
    if (!account) return null;
    const agent = await agentFromConvex(result.agent);

    return {
      accountId: result.deployment.accountId,
      endpointId: result.deployment.endpointId,
      projectSlug: result.deployment.projectSlug,
      stageSlug: result.deployment.stageSlug,
      ...(result.deployment.userTokenSecret !== undefined
        ? { userTokenSecret: result.deployment.userTokenSecret }
        : {}),
      account: account,
      agent: agent,
      agentDeployment: result.agentDeployment,
    };
  },
};

const dreams: Storage["dreams"] = {
  begin: async function (accountId, agentId) {
    return await adminMutation(internal.agent.dreams.begin, {
      accountId: accountId,
      agentId: agentId,
    });
  },
  finish: async function (outcome) {
    await adminMutation(internal.agent.dreams.finish, outcome);
  },
  saveFiles: async function (dreamId, files) {
    await adminMutation(internal.agent.dreams.saveFiles, {
      dreamId: dreamId,
      files: files,
    });
  },
};

const crons: Storage["crons"] = {
  create: async function (accountId, input) {
    return await adminMutation(internal.agent.crons.create, {
      accountId: accountId,
      input: input,
    });
  },
  getById: async function (accountId, cronId) {
    const doc = await adminQuery(internal.agent.crons.getById, {
      accountId: accountId,
      cronId: cronId,
    });

    return cronFromConvex(doc);
  },
  list: async function (accountId, agentId) {
    const docs = await adminQuery(internal.agent.crons.list, {
      accountId: accountId,
      ...(agentId ? { agentId: agentId } : {}),
    });

    return docs.map((d) => cronFromConvex(d)!).filter(Boolean);
  },
  remove: async function (accountId, cronId) {
    return await adminMutation(internal.agent.crons.remove, {
      accountId: accountId,
      cronId: cronId,
    });
  },
  update: async function (accountId, cronId, patch) {
    return await adminMutation(internal.agent.crons.update, {
      accountId: accountId,
      cronId: cronId,
      patch: patch,
    });
  },
  markFailed: async function (accountId, cronId, error, firedAt) {
    await adminMutation(internal.agent.crons.recordFailedFire, {
      accountId: accountId,
      cronId: cronId,
      error: error,
      firedAt: firedAt.getTime(),
    });
  },
  createRun: async function (input, firedAt) {
    const runId = await adminMutation(internal.agent.crons.createRun, {
      accountId: input.accountId,
      cronId: input.cronId,
      eventId: input.eventId,
      ingressEventId: input.ingressEventId,
      ingressConversationKey: input.ingressConversationKey,
      conversationKey: input.conversationKey,
      firedAt: firedAt.getTime(),
    });

    return {
      ...input,
      runId: runId,
      status: "started",
      startedAt: new Date().toISOString(),
    };
  },
  completeRun: async function (accountId, cronId, runId, result) {
    await adminMutation(internal.agent.crons.completeRun, {
      accountId: accountId,
      cronId: cronId,
      runId: runId,
      result: result,
    });
  },
  failRun: async function (accountId, cronId, runId, error) {
    await adminMutation(internal.agent.crons.failRun, {
      accountId: accountId,
      cronId: cronId,
      runId: runId,
      error: error,
    });
  },
};

interface ConvexSandboxConfigDoc {
  _id: string;
  accountId: string;
  projectId?: string;
  stageId?: string;
  name: string;
  description?: string;
  encryptedConfig?: string;
  encryptionIv?: string;
  encryptionTag?: string;
  createdAt: number;
  updatedAt: number;
}

async function sandboxConfigFromConvex(
  doc: ConvexSandboxConfigDoc | null,
): Promise<SandboxConfigRecord | null> {
  if (!doc) return null;
  const config =
    doc.encryptedConfig && doc.encryptionIv && doc.encryptionTag
      ? ((await decryptAccountBlob(
          doc.accountId,
          "sandboxConfigs:encryptedConfig",
          {
            ciphertext: doc.encryptedConfig,
            iv: doc.encryptionIv,
            tag: doc.encryptionTag,
          },
        )) as unknown as SandboxConfig)
      : ({
          provider: "sandbox",
          permissionMode: "ask",
          network: { mode: "deny-all" },
        } as SandboxConfig);

  return {
    accountId: doc.accountId,
    sandboxId: doc._id,
    ...(doc.projectId ? { projectId: doc.projectId } : {}),
    ...(doc.stageId ? { stageId: doc.stageId } : {}),
    name: doc.name,
    ...(doc.description ? { description: doc.description } : {}),
    config: config,
    createdAt: new Date(doc.createdAt).toISOString(),
    updatedAt: new Date(doc.updatedAt).toISOString(),
  };
}

interface ConvexWorkspaceConfigDoc {
  _id: string;
  accountId: string;
  name: string;
  description?: string;
  config: WorkspaceConfig;
  fence?: number;
  createdAt: number;
  updatedAt: number;
}

function workspaceConfigFromConvex(
  doc: ConvexWorkspaceConfigDoc | null,
): WorkspaceConfigRecord | null {
  if (!doc) return null;
  const stored = doc.config ?? { storage: { provider: "s3" } };
  const config = { ...stored, storage: stored.storage ?? { provider: "s3" } };

  return {
    accountId: doc.accountId,
    workspaceId: doc._id,
    name: doc.name,
    ...(doc.description ? { description: doc.description } : {}),
    // An own bucket's keys are minted per workspace, and a managed disk's limits are its account's.
    config: {
      ...config,
      storage: {
        ...config.storage,
        owner: { accountId: doc.accountId, workspaceId: doc._id },
      },
    },
    fence: doc.fence ?? 0,
    createdAt: new Date(doc.createdAt).toISOString(),
    updatedAt: new Date(doc.updatedAt).toISOString(),
  };
}

interface ConvexChannelRecordDoc {
  _id: string;
  accountId: string;
  platform: string;
  externalId: string;
  workspaceRef?: string;
  name: string;
  description?: string;
  config: ChannelRecordConfig;
  status: "active" | "deleted";
  createdAt: number;
  updatedAt: number;
}

function channelRecordFromConvex(
  doc: ConvexChannelRecordDoc | null,
): ChannelRecord | null {
  if (!doc) return null;

  return {
    accountId: doc.accountId,
    channelRecordId: doc._id,
    platform: doc.platform,
    externalId: doc.externalId,
    ...(doc.workspaceRef ? { workspaceRef: doc.workspaceRef } : {}),
    name: doc.name,
    ...(doc.description ? { description: doc.description } : {}),
    config: doc.config ?? { agentBindings: [] },
    status: doc.status,
    createdAt: new Date(doc.createdAt).toISOString(),
    updatedAt: new Date(doc.updatedAt).toISOString(),
  };
}

const channelRecords: Storage["channelRecords"] = {
  getById: async function (accountId, channelRecordId) {
    const doc = await adminQuery(internal.runtimeLookups.channelRecordById, {
      accountId: accountId,
      channelRecordId: channelRecordId,
    });

    return channelRecordFromConvex(doc);
  },
  getByExternalId: async function (accountId, platform, externalId) {
    const doc = await adminQuery(
      internal.runtimeLookups.channelRecordByExternalId,
      {
        accountId: accountId,
        platform: platform,
        externalId: externalId,
      },
    );

    return channelRecordFromConvex(doc);
  },
  removeAllForAccount: async function (accountId) {
    // Not listActive: soft-deleted tombstones go with the account too.
    const docs = await adminQuery(internal.channel.records.list, {
      accountId: accountId,
    });
    await removeInBatches(docs, (doc) =>
      adminMutation(internal.channel.records.remove, {
        accountId: accountId,
        channelRecordId: doc._id,
      }),
    );

    return docs.length;
  },
};

const sandboxConfigs: Storage["sandboxConfigs"] = {
  getById: async function (accountId, sandboxId) {
    const doc = await adminQuery(internal.runtimeLookups.sandboxConfigById, {
      accountId: accountId,
      sandboxId: sandboxId,
    });

    return await sandboxConfigFromConvex(doc);
  },
  list: async function (accountId) {
    const docs = await adminQuery(internal.sandbox.configs.list, {
      accountId: accountId,
    });

    return (
      await Promise.all(docs.map((doc) => sandboxConfigFromConvex(doc)))
    ).filter((record) => record !== null);
  },
  removeAllForAccount: async function (accountId) {
    const docs = await adminQuery(internal.sandbox.configs.list, {
      accountId: accountId,
    });
    await removeInBatches(docs, (doc) =>
      adminMutation(internal.sandbox.configs.remove, {
        accountId: accountId,
        sandboxId: doc._id,
      }),
    );

    return docs.length;
  },
};

// Never changes once minted, so it is fetched once per process.
const storageExternalIds = new Map<string, string>();

const workspaceConfigs: Storage["workspaceConfigs"] = {
  getById: async function (accountId, workspaceId) {
    const doc = await adminQuery(internal.runtimeLookups.workspaceConfigById, {
      accountId: accountId,
      workspaceId: workspaceId,
    });

    return workspaceConfigFromConvex(doc);
  },
  list: async function (accountId, deleted) {
    const docs = await adminQuery(internal.workspace.configs.list, {
      accountId: accountId,
      deleted: deleted,
    });

    return docs.map((d) => workspaceConfigFromConvex(d)!).filter(Boolean);
  },
  storageExternalId: async function (accountId) {
    const known = storageExternalIds.get(accountId);
    if (known) return known;
    // Off the mutation FIFO so a mount never waits behind other runs' writes.
    const externalId = await adminMutation(
      internal.account.storageTrust.externalId,
      { accountId: accountId },
      { skipQueue: true },
    );
    storageExternalIds.set(accountId, externalId);

    return externalId;
  },
  mintBucketCredentials: async function (accountId, workspaceId, prefix) {
    // Off the FIFO too: a mint writes nothing shared.
    return await adminMutation(
      internal.workspace.configs.bucketCredentials,
      { accountId: accountId, workspaceId: workspaceId, prefix: prefix },
      { skipQueue: true },
    );
  },
  // The trash too: its disks are already in the file server's, which empties itself.
  removeAllForAccount: async function (accountId) {
    const lists = await Promise.all(
      [false, true].map((deleted) =>
        adminQuery(internal.workspace.configs.list, {
          accountId: accountId,
          deleted: deleted,
        }),
      ),
    );
    const docs = lists.flat();
    await removeInBatches(docs, (doc) =>
      adminMutation(internal.workspace.configs.remove, {
        accountId: accountId,
        workspaceId: doc._id,
      }),
    );

    return docs.length;
  },
};

interface ConvexMcpDoc {
  _id: string;
  accountId: string;
  projectId: string;
  stageId: string;
  name: string;
  description?: string;
  transport: McpTransport;
  workersCompatible?: boolean;
  runtime?: McpRuntime;
  url?: string;
  sandbox?: string;
  command?: string[];
  bundleStorageKey?: string;
  sha256?: string;
  headers?: Record<string, string>;
  oauth?: McpOauth;
  connection?: object;
  allowedTools?: string[];
  sensitive?: boolean | string[] | "hash-only";
  disabled?: boolean;
  status: "active" | "deleted";
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
}

function mcpFromConvex(doc: ConvexMcpDoc | null): McpRecord | null {
  if (!doc) return null;

  return {
    accountId: doc.accountId,
    serverId: doc._id,
    projectId: doc.projectId,
    stageId: doc.stageId,
    name: doc.name,
    ...(doc.description !== undefined ? { description: doc.description } : {}),
    transport: doc.transport,
    ...(doc.workersCompatible !== undefined
      ? { workersCompatible: doc.workersCompatible }
      : {}),
    ...(doc.runtime !== undefined ? { runtime: doc.runtime } : {}),
    ...(doc.url !== undefined ? { url: doc.url } : {}),
    ...(doc.sandbox !== undefined ? { sandbox: doc.sandbox } : {}),
    ...(doc.command !== undefined ? { command: doc.command } : {}),
    ...(doc.bundleStorageKey !== undefined
      ? { bundleStorageKey: doc.bundleStorageKey }
      : {}),
    ...(doc.sha256 !== undefined ? { sha256: doc.sha256 } : {}),
    ...(doc.headers !== undefined ? { headers: doc.headers } : {}),
    ...(doc.oauth !== undefined ? { oauth: doc.oauth } : {}),
    ...(doc.connection ? { connected: true } : {}),
    ...(doc.allowedTools !== undefined
      ? { allowedTools: doc.allowedTools }
      : {}),
    ...(doc.sensitive !== undefined ? { sensitive: doc.sensitive } : {}),
    ...(doc.disabled !== undefined ? { disabled: doc.disabled } : {}),
    status: doc.status,
    createdAt: new Date(doc.createdAt).toISOString(),
    updatedAt: new Date(doc.updatedAt).toISOString(),
    ...(doc.deletedAt
      ? { deletedAt: new Date(doc.deletedAt).toISOString() }
      : {}),
  };
}

interface ConvexAgentPolicyDoc {
  _id: string;
  accountId: string;
  name: string;
  description?: string;
  document: PolicyRecord["document"];
  status: "active" | "deleted";
  createdAt: number;
  updatedAt: number;
}

function agentPolicyFromConvex(
  doc: ConvexAgentPolicyDoc | null,
): PolicyRecord | null {
  if (!doc) return null;

  return {
    accountId: doc.accountId,
    policyId: doc._id,
    name: doc.name,
    ...(doc.description ? { description: doc.description } : {}),
    document: doc.document,
    status: doc.status,
    createdAt: new Date(doc.createdAt).toISOString(),
    updatedAt: new Date(doc.updatedAt).toISOString(),
  };
}

interface ConvexAccountHookDoc {
  _id: string;
  accountId: string;
  name: string;
  description?: string;
  events: AccountHookRecord["events"];
  bundleStorageKey: string;
  sha256: string;
  status: "active" | "deleted";
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
}

function accountHookFromConvex(
  doc: ConvexAccountHookDoc | null,
): AccountHookRecord | null {
  if (!doc) return null;

  return {
    accountId: doc.accountId,
    hookId: doc._id,
    name: doc.name,
    ...(doc.description !== undefined ? { description: doc.description } : {}),
    events: doc.events,
    bundleStorageKey: doc.bundleStorageKey,
    sha256: doc.sha256,
    status: doc.status,
    createdAt: new Date(doc.createdAt).toISOString(),
    updatedAt: new Date(doc.updatedAt).toISOString(),
    ...(doc.deletedAt
      ? { deletedAt: new Date(doc.deletedAt).toISOString() }
      : {}),
  };
}

const agentPolicies: Storage["agentPolicies"] = {
  getById: async function (accountId, policyId) {
    const doc = await adminQuery(internal.runtimeLookups.policyById, {
      accountId: accountId,
      policyId: policyId,
    });

    return agentPolicyFromConvex(doc);
  },
};

const mcp: Storage["mcp"] = {
  loadExplorerToken: async function (accountId, serverId, url, authorization) {
    return await adminQuery(internal.account.mcp.loadExplorerToken, {
      accountId: accountId,
      serverId: serverId,
      url: url,
      authorization: authorization,
    });
  },
  getById: async function (accountId, serverId) {
    const doc = await adminQuery(internal.runtimeLookups.mcpById, {
      accountId: accountId,
      serverId: serverId,
    });

    return mcpFromConvex(doc);
  },
  removeAllForAccount: async function (accountId) {
    const docs = await adminQuery(internal.account.mcp.list, {
      accountId: accountId,
    });
    await removeInBatches(docs, (doc) =>
      adminMutation(internal.account.mcp.remove, {
        accountId: accountId,
        serverId: doc._id,
      }),
    );

    return docs.length;
  },
  loadConnection: async function (accountId, serverId) {
    return await adminQuery(internal.account.mcp.loadConnection, {
      accountId: accountId,
      serverId: serverId,
    });
  },
  setConnection: async function (connection) {
    return await adminMutation(internal.account.mcp.setConnection, connection);
  },
  saveRefreshedConnection: async function (
    accountId,
    serverId,
    loaded,
    refreshed,
  ) {
    return await adminMutation(internal.account.mcp.saveRefreshedConnection, {
      accountId: accountId,
      serverId: serverId,
      loadedUpdatedAt: loaded.updatedAt,
      ...refreshed,
      ...(loaded.clientSecret ? { clientSecret: loaded.clientSecret } : {}),
    });
  },
  disconnect: async function (accountId, serverId) {
    return await adminMutation(internal.account.mcp.disconnect, {
      accountId: accountId,
      serverId: serverId,
    });
  },
};

const accountHooks: Storage["accountHooks"] = {
  getById: async function (accountId, hookId) {
    const doc = await adminQuery(internal.runtimeLookups.accountHookById, {
      accountId: accountId,
      hookId: hookId,
    });

    return accountHookFromConvex(doc);
  },
  removeAllForAccount: async function (accountId) {
    const docs = await adminQuery(internal.account.hooks.list, {
      accountId: accountId,
    });
    await removeInBatches(docs, (doc) =>
      adminMutation(internal.account.hooks.remove, {
        accountId: accountId,
        hookId: doc._id,
      }),
    );

    return docs.length;
  },
};

const machineConnections: Storage["machineConnections"] = {
  connected: async function (connection) {
    await adminMutation(internal.sandbox.machines.connected, connection);
  },
  disconnected: async function (ref) {
    await adminMutation(internal.sandbox.machines.disconnected, ref);
  },
  endMounts: async function (daemon) {
    await adminMutation(internal.sandbox.machineMounts.end, daemon);
  },
  openMount: async function (daemon, namespace) {
    return await adminMutation(internal.sandbox.machineMounts.open, {
      ...daemon,
      namespace: namespace,
    });
  },
  seen: async function (ref) {
    await adminMutation(internal.sandbox.machines.seen, ref);
  },
};

const connections: Storage["connections"] = {
  load: async function (accountId, type) {
    return await adminQuery(internal.account.connections.load, {
      accountId: accountId,
      type: type,
    });
  },
  saveRefreshed: async function (accountId, type, loaded, refreshed) {
    return await adminMutation(internal.account.connections.saveRefreshed, {
      accountId: accountId,
      type: type,
      loadedUpdatedAt: loaded.updatedAt,
      ...refreshed,
    });
  },
};

const roleSessions: Storage["roleSessions"] = {
  resolveByTokenHash: async function (tokenHash) {
    return await adminQuery(internal.runtimeLookups.roleSessionByTokenHash, {
      tokenHash: tokenHash,
    });
  },
};

const accountApiKeys: Storage["accountApiKeys"] = {
  resolveByKeyHash: async function (keyHash) {
    const key = await adminQuery(internal.account.apiKeys.resolve, {
      keyHash: keyHash,
      now: Date.now(),
    });
    const account = accountFromConvex(key?.account ?? null);

    return key && account ? { ...key, account: account } : null;
  },
  touchLastUsed: async function (keyId, usedAt) {
    await adminMutation(internal.account.apiKeys.touchLastUsed, {
      keyId: keyId,
      usedAt: usedAt,
    });
  },
};

const machineKeys: Storage["machineKeys"] = {
  registered: async function (sandboxConfigId) {
    return await adminQuery(internal.account.machineKeys.registered, {
      sandboxId: sandboxConfigId,
    });
  },
  resolveByKeyHash: async function (keyHash) {
    return await adminQuery(internal.account.machineKeys.resolve, {
      keyHash: keyHash,
    });
  },
};

export const convexStorage: Storage = {
  auditLedger: auditLedger,
  accounts: accounts,
  accountApiKeys: accountApiKeys,
  agents: agents,
  budgets: budgets,
  agentDeployments: agentDeployments,
  directLookups: directLookups,
  channelRecords: channelRecords,
  crons: crons,
  dreams: dreams,
  sandboxConfigs: sandboxConfigs,
  workspaceConfigs: workspaceConfigs,
  agentPolicies: agentPolicies,
  accountHooks: accountHooks,
  machineConnections: machineConnections,
  machineKeys: machineKeys,
  mcp: mcp,
  connections: connections,
  roleSessions: roleSessions,
  taskUsage: taskUsage,
};

async function removeInBatches<T>(
  docs: T[],
  remove: (doc: T) => Promise<unknown>,
): Promise<void> {
  for (let offset = 0; offset < docs.length; offset += DELETE_CONCURRENCY) {
    await Promise.all(
      docs.slice(offset, offset + DELETE_CONCURRENCY).map(remove),
    );
  }
}
