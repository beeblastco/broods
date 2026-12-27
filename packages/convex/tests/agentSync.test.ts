/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { accountCipherForWrite } from "../model/accountKeys";
import {
  fromNestedAgentConfig,
  type NestedAgentConfig,
} from "../model/agentConfigCodec";
import { saveAgentRuntimeSecrets } from "../model/agentRuntimeSecrets";
import {
  deleteAgentRow,
  ensureAgentsRowForConfig,
  pushEncryptedConfigToAgentRow,
} from "../model/agentSync";
import { ensureStageDeployment } from "../agent/deployments";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const t = () => convexTest(schema, modules);
type T = ReturnType<typeof t>;

async function seedOrg(
  tt: T,
  opts: {
    orgName: string;
    slug: string;
    username: string;
    email: string;
    onboardedAt?: number;
  },
): Promise<{
  orgId: Id<"orgs">;
  userId: Id<"users">;
  accountId: Id<"accounts">;
}> {
  return await tt.run(async (ctx) => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: opts.orgName,
      slug: opts.slug,
      ownerAuthId: "auth_" + opts.email,
      plan: "free" as const,
      createdAt: now,
      onboardedAt: opts.onboardedAt,
    });

    let user = await ctx.db
      .query("users")
      .withIndex("by_email", (q) => q.eq("email", opts.email))
      .unique();
    const userId =
      user?._id ??
      (await ctx.db.insert("users", {
        authId: "auth_" + opts.email,
        email: opts.email,
        name: "Owner",
        plan: "free" as const,
      }));

    await ctx.db.insert("orgMembers", {
      orgId: orgId,
      userId: userId,
      role: "owner" as const,
      createdAt: now,
    });

    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: opts.username,
      secretHash: "hash-" + opts.username,
      status: "active" as const,
      createdAt: now,
      updatedAt: now,
    });

    return { orgId: orgId, userId: userId, accountId: accountId };
  });
}

const createAgent = (tt: T, accountId: Id<"accounts">, name: string) =>
  tt.mutation(internal.agent.agents.create, {
    accountId: accountId,
    name: name,
  });

// As `PATCH /v1/agents/{id}` writes it: the resolved blob plus the `${NAME}` source blob.
async function seedConfig(
  tt: T,
  args: {
    agentId: Id<"agents">;
    config: NestedAgentConfig;
    name?: string;
    source?: NestedAgentConfig;
  },
): Promise<null> {
  const { accountId, resolved, source } = await tt.run(async (ctx) => {
    const agent = await ctx.db.get(args.agentId);
    const cipher = await accountCipherForWrite(ctx, agent!.accountId);

    return {
      accountId: agent!.accountId,
      resolved: await cipher.encrypt("agents:encryptedConfig", args.config),
      source: args.source
        ? await cipher.encrypt("agents:encryptedSourceConfig", args.source)
        : null,
    };
  });

  return await tt.mutation(internal.agent.agents.update, {
    accountId: accountId,
    agentId: args.agentId,
    ...(args.name !== undefined ? { name: args.name } : {}),
    encryptedConfig: resolved.ciphertext,
    encryptionIv: resolved.iv,
    encryptionTag: resolved.tag,
    ...(source
      ? {
          encryptedSourceConfig: source.ciphertext,
          sourceEncryptionIv: source.iv,
          sourceEncryptionTag: source.tag,
        }
      : {}),
  });
}

const configFor = (tt: T, agentId: Id<"agents">) =>
  tt.run(async (ctx) =>
    ctx.db
      .query("agentConfigs")
      .withIndex("by_agentId", (q) => q.eq("agentId", agentId))
      .first(),
  );

// An agent on a deployed stage; `push` saves it with its bot token held in `${BOT}`.
async function seedDeployedAgent(): Promise<{
  agentId: Id<"agents">;
  clear: () => Promise<void>;
  digests: () => Promise<string[]>;
  push: (
    token: string,
    agent: { system: string },
    channel?: boolean,
  ) => Promise<void>;
  tt: T;
}> {
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
  const tt = t();
  const { accountId } = await seedOrg(tt, {
    orgName: "beeblast",
    slug: "beeblast",
    username: "beeblast",
    email: "owner@example.com",
  });
  const agentId = await createAgent(tt, accountId, "support");
  const config = (await configFor(tt, agentId))!;
  await tt.run(async (ctx): Promise<void> => {
    await ensureStageDeployment(ctx, {
      authId: config.authId,
      accountId: accountId,
      projectId: config.projectId,
      stageId: config.stageId,
      projectSlug: "beeblast",
      stageSlug: "development",
    });
  });

  return {
    agentId: agentId,
    clear: async (): Promise<void> => {
      await tt.run(async (ctx): Promise<void> => {
        for (const row of await ctx.db.query("channelEndpoints").collect()) {
          await ctx.db.delete(row._id);
        }
      });
    },
    digests: async (): Promise<string[]> =>
      await tt.run(async (ctx): Promise<string[]> => {
        const rows = await ctx.db.query("channelEndpoints").collect();

        return rows.map((row): string => row.digest);
      }),
    push: async (token, agent, channel = true): Promise<void> => {
      await tt.run(async (ctx): Promise<void> => {
        await ctx.db.patch(
          config._id,
          fromNestedAgentConfig({
            agent: { ...agent },
            ...(channel
              ? { channels: { discord: { botToken: "${BOT}" } } }
              : {}),
          }),
        );
        await saveAgentRuntimeSecrets(ctx, config._id, [
          { key: "BOT", value: token },
        ]);
        await pushEncryptedConfigToAgentRow(ctx, config._id, accountId);
      });
    },
    tt: tt,
  };
}

describe("backSyncCanvasFromAgentRow", () => {
  test("puts an API-created agent under a project named after the account", async () => {
    const tt = t();
    const { orgId, accountId } = await seedOrg(tt, {
      orgName: "beeblast",
      slug: "beeblast",
      username: "service-dev",
      email: "owner@example.com",
    });

    const agentId = await createAgent(tt, accountId, "agent-one");

    const config = await configFor(tt, agentId);
    expect(config).not.toBeNull();

    await tt.run(async (ctx) => {
      const project = await ctx.db.get(config!.projectId);
      // Made on demand for an org that skipped onboarding, named for the account.
      expect(project?.name).toBe("service-dev");
      expect(project?.orgId).toBe(orgId);

      const stage = await ctx.db.get(config!.stageId);
      expect(stage?.projectId).toBe(config!.projectId);
    });
  });

  test("never places an agent in another org's project owned by the same user", async () => {
    const tt = t();
    // The personal org comes first by authId: an authId-keyed lookup would pick its project.
    const personal = await seedOrg(tt, {
      orgName: "personal",
      slug: "personal",
      username: "personal-account",
      email: "owner@example.com",
    });
    const personalProjectId = await tt.run(
      async (ctx) =>
        await ctx.db.insert("projects", {
          authId: "auth_owner@example.com",
          orgId: personal.orgId,
          name: "agent-hooks",
          slug: "agent-hooks",
          updatedAt: Date.now(),
        }),
    );

    const beeblast = await seedOrg(tt, {
      orgName: "beeblast",
      slug: "beeblast",
      username: "service-dev",
      email: "owner@example.com",
    });

    const agentId = await createAgent(tt, beeblast.accountId, "agent-one");

    const config = await configFor(tt, agentId);
    expect(config!.projectId).not.toBe(personalProjectId);
    await tt.run(async (ctx) => {
      const project = await ctx.db.get(config!.projectId);
      expect(project?.orgId).toBe(beeblast.orgId);
    });
  });

  test("reuses the org's existing project instead of minting one per agent", async () => {
    const tt = t();
    const { orgId, accountId } = await seedOrg(tt, {
      orgName: "beeblast",
      slug: "beeblast",
      username: "service-dev",
      email: "owner@example.com",
    });

    const first = await createAgent(tt, accountId, "agent-one");
    const second = await createAgent(tt, accountId, "agent-two");

    const a = await configFor(tt, first);
    const b = await configFor(tt, second);
    // The project selector must not grow an entry per customer.
    expect(a!.projectId).toBe(b!.projectId);

    await tt.run(async (ctx) => {
      const projects = await ctx.db
        .query("projects")
        .withIndex("by_orgId_and_slug", (q) => q.eq("orgId", orgId))
        .collect();
      expect(projects).toHaveLength(1);
    });
  });

  test("no-ops for an account bound to no org", async () => {
    const tt = t();
    const accountId = await tt.run(
      async (ctx) =>
        await ctx.db.insert("accounts", {
          orgId: "external:service-dev",
          username: "service-dev",
          secretHash: "hash-x",
          status: "active" as const,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }),
    );

    const agentId = await createAgent(tt, accountId, "agent-one");

    expect(await configFor(tt, agentId)).toBeNull();
  });
});

describe("syncApiAgentCanvasWiring", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const seedWiringFixtures = (tt: T, accountId: Id<"accounts">) =>
    tt.run(async (ctx) => {
      const now = Date.now();
      const workspaceId = await ctx.db.insert("workspaceConfigs", {
        accountId: accountId,
        name: "ws-one",
        config: { storage: { provider: "s3" }, isolation: "conversation" },
        createdAt: now,
        updatedAt: now,
      });
      const sandboxId = await ctx.db.insert("sandboxConfigs", {
        accountId: accountId,
        name: "shared-sandbox",
        createdAt: now,
        updatedAt: now,
      });

      return { workspaceId: workspaceId, sandboxId: sandboxId };
    });

  const layoutFor = (tt: T, config: Doc<"agentConfigs">) =>
    tt.run(async (ctx) =>
      ctx.db
        .query("canvasLayouts")
        .withIndex("by_projectId_and_stageId", (q) =>
          q.eq("projectId", config.projectId).eq("stageId", config.stageId),
        )
        .unique(),
    );

  test("mirrors sandbox/workspace/skill wiring as locked api nodes and edges", async () => {
    vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
    const tt = t();
    const { accountId } = await seedOrg(tt, {
      orgName: "beeblast",
      slug: "beeblast",
      username: "service-dev",
      email: "owner@example.com",
    });
    const { workspaceId, sandboxId } = await seedWiringFixtures(tt, accountId);

    const agentId = await createAgent(tt, accountId, "agent-one");
    await seedConfig(tt, {
      agentId: agentId,
      config: {
        model: { provider: "custom", modelId: "Qwen3.6-27B" },
        sandboxes: [sandboxId],
        workspaces: [{ name: "memory", workspaceId: workspaceId }],
        skills: { enabled: true, allowed: ["acme/example-skill"] },
      },
    });

    const config = await configFor(tt, agentId);
    expect(config!.managedBy).toBe("api");

    const layout = await layoutFor(tt, config!);
    const nodes = layout!.nodes as Array<{
      id: string;
      type: string;
      data: Record<string, unknown>;
    }>;
    const agentNode = nodes.find((n) => n.data.agentConfigId === config!._id)!;
    expect(agentNode.data.managedBy).toBe("api");

    const workspaceNode = nodes.find((n) => n.type === "workspace")!;
    expect(workspaceNode.data.resourceId).toBe(workspaceId);
    // The agent's ref name, not the row name: a round-trip must derive the runtime's mount.
    expect(workspaceNode.data.mountName).toBe("memory");
    expect(workspaceNode.data.managedBy).toBe("api");
    // The agent-level default sandbox makes the workspace writable.
    expect(workspaceNode.data.readOnly).toBe(false);

    const sandboxNode = nodes.find((n) => n.type === "sandbox")!;
    expect(sandboxNode.data.resourceId).toBe(sandboxId);
    const skillNode = nodes.find((n) => n.type === "skill")!;
    expect(skillNode.data.resourceId).toBe("example-skill");

    const edges = layout!.edges as Array<{ source: string; target: string }>;
    for (const target of [workspaceNode.id, sandboxNode.id, skillNode.id]) {
      expect(edges).toContainEqual(
        expect.objectContaining({ source: agentNode.id, target: target }),
      );
    }
    // Animated edges repaint the canvas every frame.
    expect(edges.filter((edge) => "animated" in edge)).toEqual([]);

    // Referenced account rows join the canvas stage so the dashboard's save accepts them.
    await tt.run(async (ctx) => {
      const workspace = await ctx.db.get(workspaceId);
      expect(workspace!.stageId).toBe(config!.stageId);
      expect(workspace!.managedBy).toBe("api");
      const sandbox = await ctx.db.get(sandboxId);
      expect(sandbox!.stageId).toBe(config!.stageId);
      expect(sandbox!.managedBy).toBe("api");
    });
  });

  test("draws a registered computer without moving it into the stage", async () => {
    vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
    const tt = t();
    const { accountId } = await seedOrg(tt, {
      orgName: "beeblast",
      slug: "beeblast",
      username: "service-dev",
      email: "owner@example.com",
    });
    const { sandboxId } = await seedWiringFixtures(tt, accountId);
    await tt.run(async (ctx) => {
      const now = Date.now();
      await ctx.db.insert("machineKeys", {
        accountId: accountId,
        sandboxConfigId: sandboxId,
        publicKey: "public-key",
        keyHash: "key-hash",
        allowedAgents: [],
        createdAt: now,
        updatedAt: now,
      });
    });

    const agentId = await createAgent(tt, accountId, "agent-one");
    await seedConfig(tt, {
      agentId: agentId,
      config: { sandboxes: [sandboxId] },
    });

    const layout = await layoutFor(tt, (await configFor(tt, agentId))!);
    const nodes = layout!.nodes as Array<{
      type: string;
      data: Record<string, unknown>;
    }>;
    expect(nodes.find((node) => node.type === "sandbox")?.data).toMatchObject({
      resourceId: sandboxId,
      config: { provider: "machine", network: { mode: "allow-all" } },
    });
    const row = await tt.run(async (ctx) => await ctx.db.get(sandboxId));
    expect(row?.stageId).toBeUndefined();
    expect(row?.managedBy).toBeUndefined();
  });

  test("re-sync prunes wiring the API config no longer declares", async () => {
    vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
    const tt = t();
    const { accountId } = await seedOrg(tt, {
      orgName: "beeblast",
      slug: "beeblast",
      username: "service-dev",
      email: "owner@example.com",
    });
    const { workspaceId, sandboxId } = await seedWiringFixtures(tt, accountId);

    const agentId = await createAgent(tt, accountId, "agent-one");
    const seed = (config: Record<string, unknown>) =>
      seedConfig(tt, {
        agentId: agentId,
        config: config,
      });
    await seed({
      sandboxes: [sandboxId],
      workspaces: [{ name: "memory", workspaceId: workspaceId }],
    });
    await seed({ sandboxes: [sandboxId] });

    const config = await configFor(tt, agentId);
    const layout = await layoutFor(tt, config!);
    const nodes = layout!.nodes as Array<{
      id: string;
      type: string;
      data: Record<string, unknown>;
    }>;
    expect(nodes.find((n) => n.type === "workspace")).toBeUndefined();
    const sandboxNode = nodes.find((n) => n.type === "sandbox")!;
    expect(sandboxNode.data.resourceId).toBe(sandboxId);
    const edges = layout!.edges as Array<{ source: string; target: string }>;
    expect(edges.some((e) => e.target === sandboxNode.id)).toBe(true);
    expect(edges).toHaveLength(1);
  });

  test("draws an edge to every sandbox and stamps their order", async () => {
    vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
    const tt = t();
    const { accountId } = await seedOrg(tt, {
      orgName: "beeblast",
      slug: "beeblast",
      username: "service-dev",
      email: "owner@example.com",
    });
    const { sandboxId } = await seedWiringFixtures(tt, accountId);
    const defaultSandboxId = await tt.run(async (ctx) =>
      ctx.db.insert("sandboxConfigs", {
        accountId: accountId,
        name: "default-sandbox",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
    );

    const agentId = await createAgent(tt, accountId, "agent-one");
    const seed = (config: Record<string, unknown>) =>
      seedConfig(tt, {
        agentId: agentId,
        config: config,
      });
    await seed({ sandboxes: [sandboxId] });
    await seed({ sandboxes: [defaultSandboxId, sandboxId] });

    const config = await configFor(tt, agentId);
    const layout = await layoutFor(tt, config!);
    const nodes = layout!.nodes as Array<{
      id: string;
      type: string;
      data: Record<string, unknown>;
    }>;
    const extraNode = nodes.find((n) => n.data.resourceId === sandboxId)!;
    const defaultNode = nodes.find(
      (n) => n.data.resourceId === defaultSandboxId,
    )!;
    const agentNode = nodes.find((n) => n.type === "agent")!;
    const edges = layout!.edges as Array<{ source: string; target: string }>;
    expect(edges.some((e) => e.target === extraNode.id)).toBe(true);
    expect(edges.some((e) => e.target === defaultNode.id)).toBe(true);
    expect(agentNode.data.sandboxOrder).toEqual([defaultNode.id, extraNode.id]);
  });

  test("preserves an agent's wiring while its blob cannot be decrypted", async () => {
    vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
    const tt = t();
    const { accountId } = await seedOrg(tt, {
      orgName: "beeblast",
      slug: "beeblast",
      username: "service-dev",
      email: "owner@example.com",
    });
    const { workspaceId, sandboxId } = await seedWiringFixtures(tt, accountId);

    const first = await createAgent(tt, accountId, "agent-one");
    await seedConfig(tt, {
      agentId: first,
      config: {
        sandboxes: [sandboxId],
        workspaces: [{ name: "memory", workspaceId: workspaceId }],
      },
    });

    // A second agent's sync must not prune the wiring of a blob it cannot read.
    await tt.run(async (ctx) => {
      await ctx.db.patch(first, {
        encryptedConfig: "not-decodable",
        encryptionIv: "bad",
        encryptionTag: "bad",
      });
    });
    const second = await createAgent(tt, accountId, "agent-two");
    await seedConfig(tt, {
      agentId: second,
      config: { sandboxes: [sandboxId] },
    });

    const config = await configFor(tt, first);
    const layout = await layoutFor(tt, config!);
    const nodes = layout!.nodes as Array<{
      id: string;
      type: string;
      data: Record<string, unknown>;
    }>;
    const firstNode = nodes.find((n) => n.data.agentConfigId === config!._id)!;
    const workspaceNode = nodes.find((n) => n.type === "workspace")!;
    expect(workspaceNode.data.resourceId).toBe(workspaceId);
    const edges = layout!.edges as Array<{ source: string; target: string }>;
    expect(edges).toContainEqual(
      expect.objectContaining({
        source: firstNode.id,
        target: workspaceNode.id,
      }),
    );
  });

  test("an unchanged API update leaves the canvas layout untouched", async () => {
    vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
    const tt = t();
    const { accountId } = await seedOrg(tt, {
      orgName: "beeblast",
      slug: "beeblast",
      username: "beeblast",
      email: "owner@example.com",
    });
    const { sandboxId } = await seedWiringFixtures(tt, accountId);
    const agentId = await createAgent(tt, accountId, "planner");
    const config = { sandboxes: [sandboxId] };
    await seedConfig(tt, { agentId: agentId, config: config });
    const agentConfig = await configFor(tt, agentId);
    const before = await layoutFor(tt, agentConfig!);

    await seedConfig(tt, { agentId: agentId, config: config });

    expect(await layoutFor(tt, agentConfig!)).toEqual(before);
  });
});

describe("pushEncryptedConfigToAgentRow", () => {
  test("refuses what a harness agent cannot use, for CLI sync and dashboard saves", async () => {
    vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
    const tt = t();
    const { accountId } = await seedOrg(tt, {
      orgName: "beeblast",
      slug: "beeblast",
      username: "beeblast",
      email: "owner@example.com",
    });
    const agentId = await createAgent(tt, accountId, "coder");
    const model = { provider: "openai", modelId: "gpt-5" };
    await seedConfig(tt, { agentId: agentId, config: { model: model } });
    const configId = (await configFor(tt, agentId))!._id;
    const save = (nested: NestedAgentConfig): Promise<void> =>
      tt.run(async (ctx): Promise<void> => {
        await ctx.db.patch(configId, fromNestedAgentConfig(nested));
        await pushEncryptedConfigToAgentRow(ctx, configId, accountId);
      });
    const harnessAgent = {
      harness: { type: "codex", permissionMode: "allow-all" },
      sandboxes: ["sandbox_1"],
      model: model,
    };

    await expect(
      save({
        ...harnessAgent,
        model: {
          ...model,
          providerOptions: { openai: { reasoningEffort: "high" } },
        },
      }),
    ).rejects.toThrow(
      "config.model.providerOptions is not supported with config.harness",
    );
    await expect(save(harnessAgent)).resolves.toBeNull();
  });

  test("keeps dreaming off for the next API update, with its placeholders", async () => {
    vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
    const tt = t();
    const { accountId } = await seedOrg(tt, {
      orgName: "beeblast",
      slug: "beeblast",
      username: "beeblast",
      email: "owner@example.com",
    });
    const agentId = await createAgent(tt, accountId, "support");
    const configOf = (apiKey: string): NestedAgentConfig => ({
      dreaming: true,
      provider: { openai: { apiKey: apiKey } },
    });
    const source = configOf("${MODEL_KEY}");
    await seedConfig(tt, {
      agentId: agentId,
      config: configOf("resolved-key"),
      source: source,
    });
    const configId = (await configFor(tt, agentId))!._id;

    const stored = await tt.run(async (ctx) => {
      await ctx.db.patch(
        configId,
        fromNestedAgentConfig({ ...source, dreaming: false }),
      );
      await pushEncryptedConfigToAgentRow(ctx, configId, accountId);
      const agent = (await ctx.db.get(agentId))!;
      const cipher = await accountCipherForWrite(ctx, accountId);

      return {
        dreaming: agent.dreaming,
        source: await cipher.decrypt("agents:encryptedSourceConfig", {
          ciphertext: agent.encryptedSourceConfig!,
          iv: agent.sourceEncryptionIv!,
          tag: agent.sourceEncryptionTag!,
        }),
      };
    });

    expect(stored).toEqual({
      dreaming: false,
      source: { ...source, dreaming: false },
    });
  });

  test("rebuilds the channel projection only when the resolved channels change", async () => {
    const { clear, digests, push } = await seedDeployedAgent();

    await push("first", { system: "One." });
    const [first] = await digests();
    expect(first).toBeDefined();
    // Same `${BOT}` reference, new value.
    await push("second", { system: "One." });
    const [second] = await digests();
    expect(second).not.toBe(first);

    // A cleared projection shows whether the push rebuilt it.
    await clear();
    await push("second", { system: "Two." });
    expect(await digests()).toEqual([]);
    await push("third", { system: "Two." });
    expect(await digests()).toHaveLength(1);
    await push("third", { system: "Two." }, false);
    expect(await digests()).toEqual([]);
  });

  test("rebuilds the channel projection over a stored config it cannot read", async () => {
    const { agentId, digests, push, tt } = await seedDeployedAgent();
    await push("first", { system: "One." });
    await tt.run(async (ctx): Promise<void> => {
      await ctx.db.patch(agentId, { encryptedConfig: "not-decodable" });
    });

    await push("first", { system: "One." }, false);

    expect(await digests()).toEqual([]);
  });
});

describe("channel projection after an API agent write", () => {
  const withBot = (token: string, system = "One."): NestedAgentConfig => ({
    agent: { system: system },
    channels: { discord: { botToken: token } },
  });

  test("an update rebuilds it when the resolved channels or the name change, never otherwise", async () => {
    const { agentId, clear, digests, tt } = await seedDeployedAgent();
    const write = (config: NestedAgentConfig, name?: string): Promise<null> =>
      seedConfig(tt, {
        agentId: agentId,
        config: config,
        name: name,
        source: withBot("${BOT}"),
      });

    await write(withBot("first"));
    const [first] = await digests();
    expect(first).toBeDefined();
    // Same `${BOT}` source, new value.
    await write(withBot("second"));
    const [second] = await digests();
    expect(second).not.toBe(first);
    await write(withBot("second"), "renamed");
    const [renamed] = await digests();
    expect(renamed).not.toBe(second);

    // A cleared projection shows whether the write rebuilt it.
    await clear();
    await write(withBot("second", "Two."), "renamed");
    expect(await digests()).toEqual([]);
    await write(withBot("third", "Two."));
    expect(await digests()).toHaveLength(1);
    await write({ agent: { system: "Two." } });
    expect(await digests()).toEqual([]);
  });

  test.each(["not-decodable", undefined])(
    "an update rebuilds it over a stored config that is %s",
    async (stored) => {
      const { agentId, digests, tt } = await seedDeployedAgent();
      await seedConfig(tt, { agentId: agentId, config: withBot("first") });
      await tt.run(async (ctx): Promise<void> => {
        await ctx.db.patch(agentId, { encryptedConfig: stored });
      });

      await seedConfig(tt, { agentId: agentId, config: {} });

      expect(await digests()).toEqual([]);
    },
  );

  test("a create rebuilds it only for an agent with channels", async () => {
    const { agentId, clear, digests, tt } = await seedDeployedAgent();
    await seedConfig(tt, { agentId: agentId, config: withBot("first") });
    const { accountId } = (await tt.run((ctx) => ctx.db.get(agentId)))!;
    const create = async (
      name: string,
      config: NestedAgentConfig,
    ): Promise<void> => {
      const blob = await tt.run(async (ctx) =>
        (await accountCipherForWrite(ctx, accountId)).encrypt(
          "agents:encryptedConfig",
          config,
        ),
      );
      await tt.mutation(internal.agent.agents.create, {
        accountId: accountId,
        name: name,
        encryptedConfig: blob.ciphertext,
        encryptionIv: blob.iv,
        encryptionTag: blob.tag,
      });
    };

    await clear();
    await create("plain", { agent: { system: "One." } });
    expect(await digests()).toEqual([]);
    await create("with-bot", withBot("other"));
    expect(await digests()).toHaveLength(2);
  });

  test("channels saved before the stage is deployed are routed by the deploy", async () => {
    const { agentId, digests, tt } = await seedDeployedAgent();
    const deployment = await tt.run(async (ctx) => {
      const row = (await ctx.db.query("agentDeployments").first())!;
      await ctx.db.delete(row._id);

      return row;
    });
    await seedConfig(tt, { agentId: agentId, config: withBot("first") });
    expect(await digests()).toEqual([]);

    await tt.run(async (ctx): Promise<void> => {
      await ensureStageDeployment(ctx, {
        authId: deployment.authId,
        accountId: deployment.accountId,
        projectId: deployment.projectId,
        stageId: deployment.stageId,
        projectSlug: deployment.projectSlug,
        stageSlug: deployment.stageSlug,
      });
    });

    expect(await digests()).toHaveLength(1);
  });
});

describe("deleteAgentRow", () => {
  test("takes the agent's channel endpoints with it", async () => {
    const { agentId, digests, push, tt } = await seedDeployedAgent();
    await push("first", { system: "One." });
    expect(await digests()).toHaveLength(1);

    await tt.run(async (ctx): Promise<void> => {
      await deleteAgentRow(ctx, (await ctx.db.get(agentId))!);
    });

    expect(await digests()).toEqual([]);
  });
});

describe("mirrorAgentRowOntoConfig", () => {
  test("mirrors the ${NAME} source, never the resolved secret", async () => {
    vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
    const tt = t();
    const { accountId } = await seedOrg(tt, {
      orgName: "beeblast",
      slug: "beeblast",
      username: "beeblast",
      email: "owner@example.com",
    });
    const agentId = await createAgent(tt, accountId, "planner");
    const withKey = (apiKey: string): NestedAgentConfig => ({
      model: { provider: "openai", modelId: "gpt-5" },
      provider: { openai: { apiKey: apiKey } },
    });

    await seedConfig(tt, {
      agentId: agentId,
      config: withKey("sk-live-resolved"),
      source: withKey("${OPENAI_API_KEY}"),
    });

    const mirrored = JSON.stringify(await configFor(tt, agentId));
    expect(mirrored).not.toContain("sk-live-resolved");
    expect(mirrored).toContain("${OPENAI_API_KEY}");
  });

  test("masks secrets when the row has no source blob", async () => {
    vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
    const tt = t();
    const { accountId } = await seedOrg(tt, {
      orgName: "beeblast",
      slug: "beeblast",
      username: "beeblast",
      email: "owner@example.com",
    });
    const agentId = await createAgent(tt, accountId, "planner");

    await seedConfig(tt, {
      agentId: agentId,
      config: {
        model: { provider: "openai", modelId: "gpt-5" },
        provider: { openai: { apiKey: "sk-live-resolved" } },
      },
    });

    expect(JSON.stringify(await configFor(tt, agentId))).not.toContain(
      "sk-live-resolved",
    );
  });
});

describe("ensureAgentsRowForConfig", () => {
  test("files the agent under the syncing account, not the user's active org", async () => {
    const tt = t();
    const personal = await seedOrg(tt, {
      orgName: "personal",
      slug: "personal",
      username: "personal-account",
      email: "owner@example.com",
    });
    const beeblast = await seedOrg(tt, {
      orgName: "beeblast",
      slug: "beeblast",
      username: "service-dev",
      email: "owner@example.com",
    });

    // The dashboard sits on an org owning neither the project nor the runtime key.
    await tt.run(async (ctx) => {
      await ctx.db.patch(personal.userId, { activeOrgId: beeblast.orgId });
    });

    const configId = await tt.run(async (ctx) => {
      const projectId = await ctx.db.insert("projects", {
        authId: "auth_owner@example.com",
        orgId: personal.orgId,
        name: "sched-test",
        slug: "sched-test",
        updatedAt: Date.now(),
      });
      const stageId = await ctx.db.insert("stages", {
        authId: "auth_owner@example.com",
        projectId: projectId,
        name: "development",
        kind: "development" as const,
        isDefault: true,
        updatedAt: Date.now(),
      });

      return await ctx.db.insert("agentConfigs", {
        authId: "auth_owner@example.com",
        name: "scheduled-task-agent",
        projectId: projectId,
        stageId: stageId,
        updatedAt: Date.now(),
      });
    });

    const agentId = await tt.run(async (ctx) =>
      ensureAgentsRowForConfig(
        ctx,
        configId,
        "auth_owner@example.com",
        personal.accountId,
      ),
    );
    expect(agentId).not.toBeNull();

    await tt.run(async (ctx) => {
      const agent = await ctx.db.get(agentId!);
      expect(agent?.accountId).toBe(personal.accountId);
      // A new agent asks runtime-key callers for a signed user token.
      expect(agent?.requireUserToken).toBe(true);
    });
  });

  test("recreates an agent already mis-filed under another account", async () => {
    const tt = t();
    const personal = await seedOrg(tt, {
      orgName: "personal",
      slug: "personal",
      username: "personal-account",
      email: "owner@example.com",
    });
    const beeblast = await seedOrg(tt, {
      orgName: "beeblast",
      slug: "beeblast",
      username: "service-dev",
      email: "owner@example.com",
    });

    const seeded = await tt.run(async (ctx) => {
      const now = Date.now();
      const projectId = await ctx.db.insert("projects", {
        authId: "auth_owner@example.com",
        orgId: personal.orgId,
        name: "sched-test",
        slug: "sched-test",
        updatedAt: now,
      });
      const stageId = await ctx.db.insert("stages", {
        authId: "auth_owner@example.com",
        projectId: projectId,
        name: "development",
        kind: "development" as const,
        isDefault: true,
        updatedAt: now,
      });
      // Filed under the wrong tenant.
      const strayAgentId = await ctx.db.insert("agents", {
        accountId: beeblast.accountId,
        name: "scheduled-task-agent",
        createdAt: now,
        updatedAt: now,
      });
      const configId = await ctx.db.insert("agentConfigs", {
        authId: "auth_owner@example.com",
        name: "scheduled-task-agent",
        agentId: strayAgentId,
        projectId: projectId,
        stageId: stageId,
        updatedAt: now,
      });

      return { configId: configId, strayAgentId: strayAgentId };
    });

    const agentId = await tt.run(async (ctx) =>
      ensureAgentsRowForConfig(
        ctx,
        seeded.configId,
        "auth_owner@example.com",
        personal.accountId,
      ),
    );

    expect(agentId).not.toBe(seeded.strayAgentId);
    await tt.run(async (ctx) => {
      const agent = await ctx.db.get(agentId!);
      expect(agent?.accountId).toBe(personal.accountId);
      const config = await ctx.db.get(seeded.configId);
      expect(config?.agentId).toBe(agentId);
    });
  });
});
