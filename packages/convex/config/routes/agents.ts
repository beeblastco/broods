import { type ActionCtx } from "../../_generated/server";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import {
  collectEnvPlaceholderNames,
  substituteAccountEnvPlaceholders,
} from "../../model/agentConfigCodec";
import type { AccountCipher, EncryptedBlob } from "../../model/envelope";
import {
  normalizeCreateAgentInput,
  normalizeUpdateAgentInput,
  type AgentConfig,
} from "../../model/agentRules";
import { auditDetailsJson, type AuditActor } from "../../model/auditEvents";
import { toPublicAgentResponse } from "../../model/responses";
import { fetchSlackChannelDirectory } from "../../model/slackDirectory";
import type { RolePrincipal } from "../../model/apiAuthorization";
import { hookRefIds } from "../../model/hookRefs";
import type { StageScopedRef } from "../../model/projectScope";
import {
  accountCipherForAction,
  assertRefsInPin,
  assertRoleMayReadEnv,
  json,
  jsonError,
  methodNotAllowed,
  collectionPage,
  writeAudit,
} from "./shared";
import { ClientError } from "../../model/clientError";
import { validateSkillName } from "../../model/skillRules";

type PreparedAccountAgentConfig = {
  encrypted: EncryptedBlob;
  source?: EncryptedBlob;
};

// Mutates in place, so callers run it before the config is encrypted.
export function canonicalizeAgentSkillPaths(
  accountId: Id<"accounts">,
  config: AgentConfig | undefined,
): void {
  const skills = config?.skills;
  if (!skills?.allowed) return;
  skills.allowed = skills.allowed.map((skillPath) =>
    skillPath.includes("/") ? skillPath : `${accountId}/${skillPath}`,
  );
}

// The stored bot token is used server-side only and never returned.
export async function handleAgentChannelDirectoryRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  agentId: string,
  channelType: string,
): Promise<Response> {
  if (req.method !== "GET") return methodNotAllowed(["GET"]);
  const record: Doc<"agents"> | null = await ctx.runQuery(
    internal.runtimeLookups.agentById,
    {
      accountId: accountId,
      agentId: agentId,
    },
  );
  if (!record) return jsonError(404, "Agent not found");
  if (channelType !== "slack") {
    return jsonError(
      400,
      `Channel directory is not supported for ${channelType}`,
      { code: "unsupported_channel_type", param: "channelType" },
    );
  }
  // The resolved config (placeholders substituted): the view the runtime posts with.
  const config = await decryptAgentConfig(
    await accountCipherForAction(ctx, accountId, "read"),
    record,
  );
  const slack = config.channels?.slack;
  const botToken =
    typeof slack?.botToken === "string" ? slack.botToken.trim() : "";
  if (!botToken) {
    return jsonError(409, "config.channels.slack.botToken is not configured", {
      code: "not_configured",
      param: "config.channels.slack.botToken",
    });
  }

  const directory = await fetchSlackChannelDirectory(botToken);
  if (!directory.ok) {
    return jsonError(
      directory.status,
      directory.error,
      { code: directory.reason },
      directory.retryAfterSeconds === undefined
        ? {}
        : { "Retry-After": String(directory.retryAfterSeconds) },
    );
  }

  return json({ channels: directory.channels, truncated: directory.truncated });
}

export async function handleAgentConfigRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  actor: AuditActor,
  agentId: string | undefined,
  role: RolePrincipal | undefined,
): Promise<Response> {
  if (!agentId)
    return await handleAgentCollectionRoute(ctx, req, accountId, actor, role);

  if (req.method === "GET") {
    const record: Doc<"agents"> | null = await ctx.runQuery(
      internal.runtimeLookups.agentById,
      {
        accountId: accountId,
        agentId: agentId,
      },
    );

    return record
      ? json(
          toPublicAgentResponse(
            record,
            await decryptAgentConfigForPublicRead(
              await accountCipherForAction(ctx, accountId, "read"),
              record,
            ),
          ),
        )
      : jsonError(404, "Agent not found");
  }
  if (req.method === "PATCH") {
    return await patchAgentConfigRoute(
      ctx,
      req,
      accountId,
      actor,
      agentId,
      role,
    );
  }
  if (req.method === "DELETE") {
    const existing: Doc<"agents"> | null = await ctx.runQuery(
      internal.runtimeLookups.agentById,
      {
        accountId: accountId,
        agentId: agentId,
      },
    );
    if (!existing) return jsonError(404, "Agent not found");
    const scope = await ctx.runMutation(internal.agent.agents.remove, {
      accountId: accountId,
      agentId: agentId,
    });
    await writeAudit(ctx, {
      accountId: accountId,
      projectId: scope?.projectId,
      stageId: scope?.stageId,
      actor: actor,
      action: "deleted",
      resource: { kind: "agent", id: existing._id, name: existing.name },
      summary: "Agent deleted",
      detailsJson: auditDetailsJson({
        agentId: existing._id,
        managedBy: scope?.managedBy,
      }),
    });

    return json({ deleted: true });
  }

  return methodNotAllowed(["GET", "PATCH", "DELETE"]);
}

export async function decryptAgentConfig(
  cipher: AccountCipher,
  doc: Doc<"agents">,
): Promise<AgentConfig> {
  if (!doc.encryptedConfig || !doc.encryptionIv || !doc.encryptionTag) {
    return {};
  }
  const decrypted = await cipher.decrypt("agents:encryptedConfig", {
    ciphertext: doc.encryptedConfig,
    iv: doc.encryptionIv,
    tag: doc.encryptionTag,
  });
  if (!decrypted) throw new Error("Failed to decrypt agent config");

  return decrypted as AgentConfig;
}

// The unresolved source config when present, so reads and PATCHes keep env placeholders.
async function decryptAgentConfigForPublicRead(
  cipher: AccountCipher,
  doc: Doc<"agents">,
): Promise<AgentConfig> {
  if (
    !doc.encryptedSourceConfig ||
    !doc.sourceEncryptionIv ||
    !doc.sourceEncryptionTag
  ) {
    return await decryptAgentConfig(cipher, doc);
  }
  const decrypted = await cipher.decrypt("agents:encryptedSourceConfig", {
    ciphertext: doc.encryptedSourceConfig,
    iv: doc.sourceEncryptionIv,
    tag: doc.sourceEncryptionTag,
  });
  if (!decrypted) throw new Error("Failed to decrypt agent source config");

  return decrypted as AgentConfig;
}

async function handleAgentCollectionRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  actor: AuditActor,
  role: RolePrincipal | undefined,
): Promise<Response> {
  if (req.method === "GET") {
    const cipher = await accountCipherForAction(ctx, accountId, "read");

    return collectionPage("agents", req, {
      all: () =>
        ctx.runQuery(internal.agent.agents.list, { accountId: accountId }),
      item: async (record) =>
        toPublicAgentResponse(
          record,
          await decryptAgentConfigForPublicRead(cipher, record),
        ),
      page: (options) =>
        ctx.runQuery(internal.agent.agents.listPage, {
          accountId: accountId,
          paginationOpts: options,
        }),
    });
  }
  if (req.method === "POST") {
    const input = normalizeCreateAgentInput(await req.json());
    // Clients upsert by name (lookup-before-create), so a duplicate 409s instead of forking.
    const duplicate: Doc<"agents"> | null = await ctx.runQuery(
      internal.agent.agents.getByName,
      {
        accountId: accountId,
        name: input.name,
      },
    );
    if (duplicate) {
      return jsonError(
        409,
        `Agent name already exists: ${input.name} (${duplicate._id})`,
        { code: "agent_name_exists", param: "name" },
      );
    }
    assertRoleMayReadEnv(role, undefined, input.config);
    canonicalizeAgentSkillPaths(accountId, input.config);
    const config = await prepareAccountAgentConfig(
      ctx,
      await accountCipherForAction(ctx, accountId, "write"),
      accountId,
      input.config,
    );
    await validateAgentReferences(ctx, accountId, input.config);
    const createdId: Id<"agents"> = await ctx.runMutation(
      internal.agent.agents.create,
      {
        accountId: accountId,
        name: input.name,
        description: input.description,
        encryptedConfig: config.encrypted.ciphertext,
        encryptionIv: config.encrypted.iv,
        encryptionTag: config.encrypted.tag,
        dreaming: input.config?.dreaming === true,
        ...(config.source
          ? {
              encryptedSourceConfig: config.source.ciphertext,
              sourceEncryptionIv: config.source.iv,
              sourceEncryptionTag: config.source.tag,
            }
          : {}),
      },
    );
    const created: Doc<"agents"> | null = await ctx.runQuery(
      internal.runtimeLookups.agentById,
      {
        accountId: accountId,
        agentId: createdId,
      },
    );
    if (!created) throw new Error("Failed to fetch created agent");
    await writeAudit(ctx, {
      accountId: accountId,
      actor: actor,
      action: "created",
      resource: { kind: "agent", id: created._id, name: created.name },
      summary: "Agent created",
      detailsJson: auditDetailsJson({ agentId: created._id }),
    });

    return json(
      {
        accountId: created.accountId,
        agentId: created._id,
        name: created.name,
        ...(created.description ? { description: created.description } : {}),
      },
      201,
    );
  }

  return methodNotAllowed(["GET", "POST"]);
}

async function patchAgentConfigRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  actor: AuditActor,
  agentId: string,
  role: RolePrincipal | undefined,
): Promise<Response> {
  const existing: Doc<"agents"> | null = await ctx.runQuery(
    internal.runtimeLookups.agentById,
    {
      accountId: accountId,
      agentId: agentId,
    },
  );
  if (!existing) return jsonError(404, "Agent not found");
  const cipher = await accountCipherForAction(ctx, accountId, "write");
  const existingConfig = await decryptAgentConfigForPublicRead(
    cipher,
    existing,
  );
  const patch = normalizeUpdateAgentInput(existingConfig, await req.json());
  if (patch.name !== undefined && patch.name !== existing.name) {
    const collision: Doc<"agents"> | null = await ctx.runQuery(
      internal.agent.agents.getByName,
      {
        accountId: accountId,
        name: patch.name,
      },
    );
    if (collision) {
      return jsonError(
        409,
        `Agent name already exists: ${patch.name} (${collision._id})`,
        { code: "agent_name_exists", param: "name" },
      );
    }
  }
  assertRoleMayReadEnv(role, existingConfig, patch.config);
  canonicalizeAgentSkillPaths(accountId, patch.config);
  const config = await prepareAccountAgentConfig(
    ctx,
    cipher,
    accountId,
    patch.config,
  );
  await validateAgentReferences(ctx, accountId, patch.config);
  const listedHooks = new Set(hookRefIds(existingConfig));
  await assertRefsInPin(ctx, accountId, role, [
    ...agentConfigRefs(patch.config),
    // Only the hooks it adds: the agent may still list an account-wide one, which has no stage.
    ...hookRefIds(patch.config)
      .filter((id) => !listedHooks.has(id))
      .map((id) => ({ type: "hooks" as const, id: id })),
  ]);
  await ctx.runMutation(internal.agent.agents.update, {
    accountId: accountId,
    agentId: agentId,
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.description !== undefined
      ? { description: patch.description ?? "" }
      : {}),
    encryptedConfig: config.encrypted.ciphertext,
    encryptionIv: config.encrypted.iv,
    encryptionTag: config.encrypted.tag,
    dreaming: patch.config.dreaming === true,
    ...(config.source
      ? {
          encryptedSourceConfig: config.source.ciphertext,
          sourceEncryptionIv: config.source.iv,
          sourceEncryptionTag: config.source.tag,
        }
      : { clearSourceConfig: true }),
  });
  const updated: Doc<"agents"> | null = await ctx.runQuery(
    internal.runtimeLookups.agentById,
    {
      accountId: accountId,
      agentId: agentId,
    },
  );
  if (updated) {
    await writeAudit(ctx, {
      accountId: accountId,
      actor: actor,
      action: "updated",
      resource: { kind: "agent", id: updated._id, name: updated.name },
      summary: "Agent updated",
      detailsJson: auditDetailsJson({ agentId: updated._id }),
    });
  }

  return updated
    ? json(
        toPublicAgentResponse(
          updated,
          await decryptAgentConfigForPublicRead(cipher, updated),
        ),
      )
    : jsonError(404, "Agent not found");
}

async function prepareAccountAgentConfig(
  ctx: ActionCtx,
  cipher: AccountCipher,
  accountId: Id<"accounts">,
  sourceConfig: AgentConfig,
): Promise<PreparedAccountAgentConfig> {
  const names = [...collectEnvPlaceholderNames(sourceConfig)].sort();
  if (names.length === 0)
    return {
      encrypted: await cipher.encrypt("agents:encryptedConfig", sourceConfig),
    };
  const values: Record<string, string> = await ctx.runQuery(
    internal.account.envVars.loadValues,
    { accountId: accountId },
  );
  const missing = names.filter(
    (name) => !Object.prototype.hasOwnProperty.call(values, name),
  );
  if (missing.length > 0)
    throw new ClientError(`unknown env vars: ${missing.join(", ")}`);

  return {
    encrypted: await cipher.encrypt(
      "agents:encryptedConfig",
      substituteAccountEnvPlaceholders(sourceConfig, values),
    ),
    source: await cipher.encrypt("agents:encryptedSourceConfig", sourceConfig),
  };
}

function agentConfigRefs(config: AgentConfig | undefined): StageScopedRef[] {
  return [
    ...(config?.sandboxes ?? []).map((id) => ({
      type: "sandboxes" as const,
      id: id,
    })),
    ...(config?.workspaces ?? []).map((workspace) => ({
      type: "workspaces" as const,
      id: workspace.workspaceId,
    })),
    ...(config?.policies ?? []).map((id) => ({
      type: "policies" as const,
      id: id,
    })),
    ...(config?.subagent?.allowed ?? []).map((id) => ({
      type: "agents" as const,
      id: id,
    })),
    ...Object.keys(config?.mcp ?? {}).map((id) => ({
      type: "mcp" as const,
      id: id,
    })),
  ];
}

// Lookups run at once, once per distinct name; the first failure in input order is thrown,
// skills then subagents then policies, as if each reference were checked in turn.
async function validateAgentReferences(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  config: AgentConfig,
): Promise<void> {
  const skills = (config.skills?.allowed ?? []).map((skillPath) =>
    agentSkillName(accountId, skillPath),
  );
  const skillNames = [
    ...new Set(skills.filter((skill) => typeof skill === "string")),
  ];
  const subagentIds = [...new Set(config.subagent?.allowed ?? [])];
  const policyIds = [...new Set(config.policies ?? [])];
  const [missingSkills, ...found] = await Promise.allSettled([
    skillNames.length === 0
      ? Promise.resolve([])
      : ctx.runAction(internal.aws.skills.missing, {
          accountId: accountId,
          skillNames: skillNames,
        }),
    ...subagentIds.map(async (agentId) =>
      Boolean(
        await ctx.runQuery(internal.runtimeLookups.agentById, {
          accountId: accountId,
          agentId: agentId,
        }),
      ),
    ),
    ...policyIds.map(async (policyId) =>
      Boolean(
        await ctx.runQuery(internal.runtimeLookups.policyById, {
          accountId: accountId,
          policyId: policyId,
        }),
      ),
    ),
  ]);
  for (const skill of skills) {
    if (skill instanceof ClientError) throw skill;
    if (missingSkills.status === "rejected") throw missingSkills.reason;
    if (missingSkills.value.includes(skill))
      throw new ClientError(
        `Skill not found: ${accountId}/${skill}`,
        "not_found",
      );
  }
  const labels = [
    ...subagentIds.map((id) => `Subagent not found: ${id}`),
    ...policyIds.map((id) => `Agent policy not found: ${id}`),
  ];
  found.forEach((result, index) => {
    if (result.status === "rejected") throw result.reason;
    if (!result.value) throw new ClientError(labels[index], "not_found");
  });
}

function agentSkillName(
  accountId: Id<"accounts">,
  skillPath: string,
): string | ClientError {
  try {
    const parts = skillPath.split("/");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new ClientError(`Invalid skill path: ${skillPath}`);
    }
    if (parts[0] !== accountId) {
      throw new ClientError(
        `Skill path belongs to another account: ${skillPath}`,
        "unauthorized",
      );
    }
    validateSkillName(parts[1]);

    return parts[1];
  } catch (error) {
    if (error instanceof ClientError) return error;
    throw error;
  }
}
