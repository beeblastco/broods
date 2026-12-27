// Single writer of the `channelEndpoints` projection the forwarders subscribe to. Every seam
// that changes channels, deployments or stages refreshes it; `endpointReconcile.ts` heals misses.
// Gmail projects what `channel/gmail.ts` needs to keep its watch; every other channel its token.

import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { accountCipherForWrite, hasEncryptionSecret } from "./accountKeys";
import { sha256Hex } from "./accountSecrets";
import type { AccountCipher } from "./envelope";
import { stableJson } from "./objects";
import { agentsInStage } from "./projectScope";

// All required: a channel missing one is not projected.
const PROJECTED_KEYS: Readonly<Record<string, readonly string[]>> = {
  gmail: ["clientId", "clientSecret", "mailbox", "refreshToken", "topicName"],
};
const BOT_TOKEN_KEYS = ["botToken"] as const;

interface ChannelsConfigView {
  channels?: Record<string, Record<string, unknown> | undefined>;
}

interface DesiredEndpoint {
  agentId: string;
  agentName: string;
  endpointId: string;
  platform: string;
  secrets: Record<string, string>;
  webhookPath: string;
}

type StoredAgentConfig = Pick<
  Doc<"agents">,
  "encryptedConfig" | "encryptionIv" | "encryptionTag"
>;

type WrittenAgent = StoredAgentConfig &
  Pick<Doc<"agents">, "accountId" | "name">;

export async function channelEndpointSecrets(
  row: Doc<"channelEndpoints">,
  cipher: AccountCipher,
): Promise<Record<string, string>> {
  const decrypted = await cipher.decrypt("channelEndpoints:tokenCiphertext", {
    ciphertext: row.tokenCiphertext,
    iv: row.tokenIv,
    tag: row.tokenTag,
  });
  const secrets: Record<string, string> = {};
  for (const [key, value] of Object.entries(decrypted ?? {})) {
    if (typeof value === "string" && value) secrets[key] = value;
  }

  return secrets;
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
    const encrypted = await cipher.encrypt(
      "channelEndpoints:tokenCiphertext",
      entry.secrets,
    );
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
    let rowId = current?._id;
    if (rowId) {
      await ctx.db.patch(rowId, fields);
    } else {
      rowId = await ctx.db.insert("channelEndpoints", fields);
    }
    // A new or changed mailbox starts its watch now; the daily cron renews it.
    if (entry.platform === "gmail") {
      await ctx.scheduler.runAfter(0, internal.channel.gmail.watch, {
        rowId: rowId,
      });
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

async function agentChannelSecrets(
  agent: Doc<"agents">,
  cipher: AccountCipher,
): Promise<Map<string, Record<string, string>>> {
  const projected = new Map<string, Record<string, string>>();
  const channels = await storedChannels(agent, cipher);
  for (const [platform, channel] of Object.entries(channels ?? {})) {
    const secrets = channel && projectedSecrets(platform, channel);
    if (secrets) projected.set(platform, secrets);
  }

  return projected;
}

function projectedSecrets(
  platform: string,
  channel: Record<string, unknown>,
): Record<string, string> | null {
  const secrets: Record<string, string> = {};
  for (const key of PROJECTED_KEYS[platform] ?? BOT_TOKEN_KEYS) {
    const value = channel[key];
    if (typeof value !== "string" || !value) return null;
    secrets[key] = value;
  }

  return secrets;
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
      const projected = await agentChannelSecrets(agent, cipher);
      for (const [platform, secrets] of projected) {
        const entry: DesiredEndpoint = {
          agentId: agent._id,
          agentName: agent.name,
          endpointId: deployment.endpointId,
          platform: platform,
          secrets: secrets,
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
    entry.secrets,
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
