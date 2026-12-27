// Single writer of the `channelEndpoints` projection the forwarders subscribe to. Every seam
// that changes channels, deployments or stages refreshes it; `endpointReconcile.ts` heals misses.

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { accountCipherForWrite, hasEncryptionSecret } from "./accountKeys";
import { sha256Hex } from "./accountSecrets";
import type { AccountCipher } from "./envelope";
import { stableJson } from "./objects";
import { agentsInStage } from "./projectScope";

interface ChannelsConfigView {
  channels?: Record<string, { botToken?: unknown } | undefined>;
}

interface DesiredEndpoint {
  agentId: string;
  agentName: string;
  botToken: string;
  endpointId: string;
  platform: string;
  webhookPath: string;
}

type StoredAgentConfig = Pick<
  Doc<"agents">,
  "encryptedConfig" | "encryptionIv" | "encryptionTag"
>;

type WrittenAgent = StoredAgentConfig &
  Pick<Doc<"agents">, "accountId" | "name">;

export async function channelEndpointBotToken(
  row: Doc<"channelEndpoints">,
  cipher: AccountCipher,
): Promise<string | null> {
  const decrypted = await cipher.decrypt("channelEndpoints:tokenCiphertext", {
    ciphertext: row.tokenCiphertext,
    iv: row.tokenIv,
    tag: row.tokenTag,
  });
  const botToken = decrypted?.botToken;

  return typeof botToken === "string" && botToken ? botToken : null;
}

export async function refreshAccountChannelEndpoints(
  ctx: MutationCtx,
  accountId: Id<"accounts">,
): Promise<void> {
  if (!hasEncryptionSecret()) return;

  const cipher = await accountCipherForWrite(ctx, accountId);
  const desired = await desiredEndpoints(ctx, accountId, cipher);
  const existing = await ctx.db
    .query("channelEndpoints")
    .withIndex("by_accountId", (q) => q.eq("accountId", accountId))
    .collect();
  const existingByKey = new Map(
    existing.map((row) => [endpointKey(row), row] as const),
  );

  for (const entry of desired.values()) {
    const digest = await endpointDigest(entry);
    const current = existingByKey.get(endpointKey(entry));
    existingByKey.delete(endpointKey(entry));
    // Re-encrypting mints a fresh IV, so rewriting an unchanged row would wake every forwarder.
    if (current?.digest === digest) continue;
    const encrypted = await cipher.encrypt("channelEndpoints:tokenCiphertext", {
      botToken: entry.botToken,
    });
    const fields = {
      accountId: accountId,
      agentId: entry.agentId,
      agentName: entry.agentName,
      digest: digest,
      endpointId: entry.endpointId,
      platform: entry.platform,
      tokenCiphertext: encrypted.ciphertext,
      tokenIv: encrypted.iv,
      tokenTag: encrypted.tag,
      updatedAt: Date.now(),
      webhookPath: entry.webhookPath,
    };
    if (current) {
      await ctx.db.patch(current._id, fields);
    } else {
      await ctx.db.insert("channelEndpoints", fields);
    }
  }
  for (const stale of existingByKey.values()) {
    await ctx.db.delete(stale._id);
  }
}

// For a write to one agent's row, with `before` null when the write creates it. The refresh reads
// every deployed agent, so it runs only when this agent's part of the projection can differ.
export async function refreshWrittenAgentChannelEndpoints(
  ctx: MutationCtx,
  before: WrittenAgent | null,
  after: WrittenAgent,
): Promise<void> {
  if (!hasEncryptionSecret()) return;

  if (!before || before.name === after.name) {
    const cipher = await accountCipherForWrite(ctx, after.accountId);
    const previous = before ? await storedChannels(before, cipher) : {};
    const next = await storedChannels(after, cipher);
    if (previous && next && stableJson(previous) === stableJson(next)) return;
  }

  await refreshAccountChannelEndpoints(ctx, after.accountId);
}

// Also built in `packages/broods/src/codegen.ts` and parsed by `matchWebhookPath` in
// `apps/core/src/harness/integrations.ts`: change all three together.
export function webhookPath(
  accountId: string,
  endpointId: string,
  channel: string,
  stage: Doc<"stages">,
): string {
  const account = encodeURIComponent(accountId);
  const name = encodeURIComponent(channel);
  if (stage.kind === "production") {
    return `/v1/webhooks/${account}/${name}`;
  }

  return `/v1/webhooks/${account}/dev/${encodeURIComponent(endpointId)}/${name}`;
}

async function agentChannelBotTokens(
  agent: Doc<"agents">,
  cipher: AccountCipher,
): Promise<Map<string, string>> {
  const botTokens = new Map<string, string>();
  const channels = await storedChannels(agent, cipher);
  for (const [platform, channel] of Object.entries(channels ?? {})) {
    const botToken = channel?.botToken;
    if (typeof botToken !== "string" || !botToken) continue;
    botTokens.set(platform, botToken);
  }

  return botTokens;
}

async function desiredEndpoints(
  ctx: MutationCtx,
  accountId: Id<"accounts">,
  cipher: AccountCipher,
): Promise<Map<string, DesiredEndpoint>> {
  const deployments = await ctx.db
    .query("agentDeployments")
    .withIndex("by_accountId_and_status", (q) =>
      q.eq("accountId", accountId).eq("status", "active"),
    )
    .collect();
  const desired = new Map<string, DesiredEndpoint>();

  for (const deployment of deployments) {
    const stage = await ctx.db.get(deployment.stageId);
    if (!stage) continue;
    const agents = await agentsInStage(
      ctx,
      { projectId: deployment.projectId, stageId: deployment.stageId },
      accountId,
    );
    for (const agent of agents) {
      const botTokens = await agentChannelBotTokens(agent, cipher);
      for (const [platform, botToken] of botTokens) {
        const entry: DesiredEndpoint = {
          agentId: agent._id,
          agentName: agent.name,
          botToken: botToken,
          endpointId: deployment.endpointId,
          platform: platform,
          webhookPath: webhookPath(
            accountId,
            deployment.endpointId,
            platform,
            stage,
          ),
        };
        desired.set(endpointKey(entry), entry);
      }
    }
  }

  return desired;
}

async function endpointDigest(entry: DesiredEndpoint): Promise<string> {
  const value = JSON.stringify([
    entry.agentId,
    entry.agentName,
    entry.botToken,
    entry.endpointId,
    entry.platform,
    entry.webhookPath,
  ]);

  return await sha256Hex(value);
}

function endpointKey(entry: {
  agentId: string;
  endpointId: string;
  platform: string;
}): string {
  return `${entry.agentId}\u0000${entry.platform}\u0000${entry.endpointId}`;
}

// Null when the config is missing or cannot be read, unlike a config without channels.
async function storedChannels(
  agent: StoredAgentConfig,
  cipher: AccountCipher,
): Promise<NonNullable<ChannelsConfigView["channels"]> | null> {
  if (!agent.encryptedConfig || !agent.encryptionIv || !agent.encryptionTag) {
    return null;
  }
  const config = (await cipher.decrypt("agents:encryptedConfig", {
    ciphertext: agent.encryptedConfig,
    iv: agent.encryptionIv,
    tag: agent.encryptionTag,
  })) as ChannelsConfigView | null;

  return config ? (config.channels ?? {}) : null;
}
