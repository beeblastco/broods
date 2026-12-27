/// <reference types="vite/client" />

import { convexTest, type TestConvex } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ChannelConnection } from "../channel/connections";
import { accountCipherForWrite } from "../model/accountKeys";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const SECRET = "test-config-encryption-secret";

type Scope = {
  accountId: Id<"accounts">;
  projectId: Id<"projects">;
  stageId: Id<"stages">;
};

const t = (): TestConvex<typeof schema> => convexTest(schema, modules);
type T = ReturnType<typeof t>;

beforeEach(() => {
  process.env.ACCOUNT_CONFIG_ENCRYPTION_SECRET = SECRET;
});

async function seedScope(
  tt: T,
  kind: "development" | "production" = "development",
): Promise<Scope> {
  return await tt.run(async (ctx) => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "beeblast",
      slug: "beeblast",
      ownerAuthId: "auth_owner@example.com",
      plan: "free" as const,
      createdAt: now,
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "beeblast-dev",
      secretHash: "hash-channel-connections",
      status: "active" as const,
      createdAt: now,
      updatedAt: now,
    });
    const projectId = await ctx.db.insert("projects", {
      authId: "auth_owner@example.com",
      orgId: orgId,
      name: "support",
      slug: "support",
      updatedAt: now,
    });
    const stageId = await ctx.db.insert("stages", {
      authId: "auth_owner@example.com",
      projectId: projectId,
      name: "Development",
      kind: kind,
      isDefault: true,
      updatedAt: now,
    });

    return {
      accountId: accountId,
      projectId: projectId,
      stageId: stageId,
    };
  });
}

async function seedAgent(
  tt: T,
  scope: Scope,
  name: string,
  config: Record<string, unknown>,
): Promise<Id<"agents">> {
  return await tt.run(async (ctx) => {
    const cipher = await accountCipherForWrite(ctx, scope.accountId);
    const blob = await cipher.encrypt("agents:encryptedConfig", config);
    const now = Date.now();
    const agentId = await ctx.db.insert("agents", {
      accountId: scope.accountId,
      name: name,
      encryptedConfig: blob.ciphertext,
      encryptionIv: blob.iv,
      encryptionTag: blob.tag,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert("agentConfigs", {
      authId: "auth_owner@example.com",
      name: name,
      agentId: agentId,
      projectId: scope.projectId,
      stageId: scope.stageId,
      updatedAt: now,
    });

    return agentId;
  });
}

async function seedDeployment(
  tt: T,
  scope: Scope,
  endpointId: string,
  status: "active" | "revoked" = "active",
): Promise<void> {
  await tt.run(async (ctx) => {
    await ctx.db.insert("agentDeployments", {
      authId: "auth_owner@example.com",
      accountId: scope.accountId,
      projectId: scope.projectId,
      stageId: scope.stageId,
      status: status,
      endpointId: endpointId,
      projectSlug: "support",
      stageSlug: "development",
      apiKeyHash: `hash-${endpointId}`,
      keyHint: "bsk_…abcd",
      apiKeyCiphertext: "ct",
      apiKeyIv: "iv",
      apiKeyTag: "tag",
      updatedAt: Date.now(),
    });
  });
}

// Raw seeding skips the mutations that keep the projection live; reconcile rebuilds it.
async function listConnections(
  tt: T,
  channel: string,
): Promise<ChannelConnection[]> {
  await reconcile(tt);

  return await tt.query(internal.channel.connections.listConnections, {
    channel: channel,
  });
}

/** Runs the hourly reconcile sweep and settles every account it schedules. */
async function reconcile(tt: T): Promise<void> {
  vi.useFakeTimers();
  try {
    await tt.mutation(internal.channel.endpointReconcile.reconcile, {});
    await tt.finishAllScheduledFunctions(vi.runAllTimers);
  } finally {
    vi.useRealTimers();
  }
}

const discordConfig = (botToken: string): Record<string, unknown> => ({
  channels: { discord: { botToken: botToken, publicKey: "pk" } },
});

const channelConfig = (
  channel: string,
  botToken: string,
): Record<string, unknown> => ({
  channels: { [channel]: { botToken: botToken } },
});

describe("listConnections", () => {
  test("returns the bot token and the stage-scoped webhook path", async () => {
    const tt = t();
    const scope = await seedScope(tt);
    const agentId = await seedAgent(
      tt,
      scope,
      "support",
      discordConfig("bot-token-1"),
    );
    await seedDeployment(tt, scope, "endpoint-1");

    expect(await listConnections(tt, "discord")).toEqual([
      {
        agentId: agentId,
        agentName: "support",
        botToken: "bot-token-1",
        webhookPath: `/v1/webhooks/${scope.accountId}/dev/endpoint-1/discord`,
      },
    ]);
  });

  test("a production stage keeps the bare webhook path", async () => {
    const tt = t();
    const scope = await seedScope(tt, "production");
    await seedAgent(tt, scope, "support", discordConfig("bot-token-1"));
    await seedDeployment(tt, scope, "endpoint-1");

    const connections = await listConnections(tt, "discord");

    expect(connections[0]?.webhookPath).toBe(
      `/v1/webhooks/${scope.accountId}/discord`,
    );
  });

  test("skips an agent whose Discord config has no bot token", async () => {
    const tt = t();
    const scope = await seedScope(tt);
    await seedAgent(tt, scope, "interactions-only", {
      channels: { discord: { publicKey: "pk" } },
    });
    await seedDeployment(tt, scope, "endpoint-1");

    expect(await listConnections(tt, "discord")).toEqual([]);
  });

  test("skips a revoked deployment, which has no live webhook", async () => {
    const tt = t();
    const scope = await seedScope(tt);
    await seedAgent(tt, scope, "support", discordConfig("bot-token-1"));
    await seedDeployment(tt, scope, "endpoint-1", "revoked");

    expect(await listConnections(tt, "discord")).toEqual([]);
  });

  test("skips an undeployed stage, which has no endpointId to address", async () => {
    const tt = t();
    const scope = await seedScope(tt);
    await seedAgent(tt, scope, "support", discordConfig("bot-token-1"));

    expect(await listConnections(tt, "discord")).toEqual([]);
  });

  test("a deleted connection leaves the projection on reconcile", async () => {
    const tt = t();
    const scope = await seedScope(tt);
    const agentId = await seedAgent(
      tt,
      scope,
      "support",
      discordConfig("bot-token-1"),
    );
    await seedDeployment(tt, scope, "endpoint-1");
    expect(await listConnections(tt, "discord")).toHaveLength(1);

    await tt.run(async (ctx) => {
      const normalized = ctx.db.normalizeId("agents", agentId);
      await ctx.db.delete(normalized!);
    });

    expect(await listConnections(tt, "discord")).toEqual([]);
  });

  test("a revoked deployment's rows leave the projection on reconcile", async () => {
    const tt = t();
    const scope = await seedScope(tt);
    await seedAgent(tt, scope, "support", discordConfig("bot-token-1"));
    await seedDeployment(tt, scope, "endpoint-1");
    expect(await listConnections(tt, "discord")).toHaveLength(1);

    // No active deployment names the account now: only the pass over stored rows reaches it.
    await tt.run(async (ctx) => {
      const deployment = await ctx.db.query("agentDeployments").first();
      await ctx.db.patch(deployment!._id, { status: "revoked" });
    });

    expect(await listConnections(tt, "discord")).toEqual([]);
  });

  test("reconciles each account with an active deployment", async () => {
    const tt = t();
    const first = await seedScope(tt);
    const second = await seedScope(tt);
    await seedAgent(tt, first, "support", discordConfig("bot-token-1"));
    await seedAgent(tt, second, "triage", discordConfig("bot-token-2"));
    await seedDeployment(tt, first, "endpoint-1");
    await seedDeployment(tt, second, "endpoint-2");

    const connections = await listConnections(tt, "discord");

    expect(connections.map((entry) => entry.botToken).sort()).toEqual([
      "bot-token-1",
      "bot-token-2",
    ]);
  });

  test("returns one row per agent when two share a bot token", async () => {
    const tt = t();
    const scope = await seedScope(tt);
    await seedAgent(tt, scope, "support", discordConfig("shared-token"));
    await seedAgent(tt, scope, "triage", discordConfig("shared-token"));
    await seedDeployment(tt, scope, "endpoint-1");

    const connections = await listConnections(tt, "discord");

    expect(connections).toHaveLength(2);
    expect(new Set(connections.map((entry) => entry.botToken))).toEqual(
      new Set(["shared-token"]),
    );
    // Named, not counted: two rows for the same agent would also be length 2.
    expect(new Set(connections.map((entry) => entry.agentName))).toEqual(
      new Set(["support", "triage"]),
    );
  });

  test("refuses to answer at all without the encryption secret", async () => {
    const tt = t();
    const scope = await seedScope(tt);
    await seedAgent(tt, scope, "support", discordConfig("bot-token-1"));
    await seedDeployment(tt, scope, "endpoint-1");
    delete process.env.ACCOUNT_CONFIG_ENCRYPTION_SECRET;

    // Read as "no Discord agents", the forwarder would quietly close every socket.
    await expect(
      tt.query(internal.channel.connections.listConnections, {
        channel: "discord",
      }),
    ).rejects.toThrow("ACCOUNT_CONFIG_ENCRYPTION_SECRET");
  });

  test("reads another channel the same way, with the channel in the webhook path", async () => {
    const tt = t();
    const scope = await seedScope(tt);
    await seedAgent(tt, scope, "support", channelConfig("slack", "token-1"));
    await seedDeployment(tt, scope, "endpoint-1");

    expect(await listConnections(tt, "slack")).toEqual([
      {
        agentId: expect.any(String),
        agentName: "support",
        botToken: "token-1",
        webhookPath: `/v1/webhooks/${scope.accountId}/dev/endpoint-1/slack`,
      },
    ]);
  });

  test("one channel's token never answers for another", async () => {
    const tt = t();
    const scope = await seedScope(tt);
    await seedAgent(tt, scope, "support", channelConfig("slack", "xoxb-1"));
    await seedDeployment(tt, scope, "endpoint-1");

    expect(await listConnections(tt, "discord")).toEqual([]);
  });
});

describe("gmail watch targets", () => {
  const gmail = {
    clientId: "client",
    clientSecret: "secret",
    mailbox: "agent@example.com",
    refreshToken: "refresh",
    topicName: "projects/p/topics/gmail",
  };
  const WATCH_URL =
    "https://gmail.googleapis.com/gmail/v1/users/agent%40example.com/watch";

  /** Google grants a token and answers every watch with `watchStatus`. */
  function stubGoogle(watchStatus = 200): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn(
      async (url: string | URL | Request): Promise<Response> =>
        (url instanceof Request ? url.url : url.toString()).startsWith(
          "https://oauth2.googleapis.com/token",
        )
          ? Response.json({ access_token: "token" })
          : new Response(JSON.stringify({ historyId: "1" }), {
              status: watchStatus,
            }),
    );
    vi.stubGlobal("fetch", fetchMock);

    return fetchMock;
  }

  function watchCalls(fetchMock: ReturnType<typeof vi.fn>): unknown[][] {
    return fetchMock.mock.calls.filter(([url]) => String(url) === WATCH_URL);
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("a deployed mailbox starts its watch and answers what renewing it needs", async () => {
    const fetchMock = stubGoogle();
    const tt = t();
    const scope = await seedScope(tt);
    await seedAgent(tt, scope, "tracy", { channels: { gmail: gmail } });
    await seedDeployment(tt, scope, "endpoint-1");
    await reconcile(tt);

    expect(await tt.query(internal.channel.gmail.targets, {})).toEqual([gmail]);
    const calls = watchCalls(fetchMock);
    expect(calls).toHaveLength(1);
    const [, init] = calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      labelIds: ["INBOX"],
      topicName: gmail.topicName,
    });
    expect(init.headers).toMatchObject({ Authorization: "Bearer token" });
  });

  test("a watch Google could not start is tried three more times", async () => {
    const fetchMock = stubGoogle(503);
    const tt = t();
    const scope = await seedScope(tt);
    await seedAgent(tt, scope, "tracy", { channels: { gmail: gmail } });
    await seedDeployment(tt, scope, "endpoint-1");
    await reconcile(tt);

    expect(watchCalls(fetchMock)).toHaveLength(4);
  });

  test("a watch Google refused is left to the operator", async () => {
    const fetchMock = stubGoogle(400);
    const tt = t();
    const scope = await seedScope(tt);
    await seedAgent(tt, scope, "tracy", { channels: { gmail: gmail } });
    await seedDeployment(tt, scope, "endpoint-1");
    await reconcile(tt);

    expect(watchCalls(fetchMock)).toHaveLength(1);
  });

  test("renewal skips a mailbox whose rows name two topics", async () => {
    const fetchMock = stubGoogle();
    const tt = t();
    const scope = await seedScope(tt);
    await seedAgent(tt, scope, "tracy", { channels: { gmail: gmail } });
    await seedAgent(tt, scope, "triage", {
      channels: {
        gmail: { ...gmail, topicName: "projects/p/topics/other" },
      },
    });
    await seedAgent(tt, scope, "sales", {
      channels: { gmail: { ...gmail, mailbox: "sales@example.com" } },
    });
    await seedDeployment(tt, scope, "endpoint-1");
    await reconcile(tt);
    fetchMock.mockClear();

    await tt.action(internal.channel.gmail.renewAll, {});

    expect(watchCalls(fetchMock)).toHaveLength(0);
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        String(url).endsWith("/users/sales%40example.com/watch"),
      ),
    ).toHaveLength(1);
  });

  test("a mailbox without a watch topic has nothing to renew", async () => {
    const tt = t();
    const scope = await seedScope(tt);
    const { topicName: _topicName, ...withoutTopic } = gmail;
    await seedAgent(tt, scope, "tracy", { channels: { gmail: withoutTopic } });
    await seedDeployment(tt, scope, "endpoint-1");
    await reconcile(tt);

    expect(await tt.query(internal.channel.gmail.targets, {})).toEqual([]);
  });
});
