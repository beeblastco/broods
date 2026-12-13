import { afterEach, describe, expect, it } from "bun:test";
import { WORKSPACE_SANDBOX_HINT } from "@broods/convex/model/sandboxProviders";
import { ingestChannelAttachments } from "../src/harness/session.ts";
import { normalizeFilesystemNamespace } from "../src/shared/runtime-keys.ts";
import {
  agentSandboxReservation,
  agentSandboxReservationKey,
  isolatedWorkspaceNamespace,
  pinnedSandboxReservationKey,
  resolveAgentRuntime,
  runsOnOwnCredentials,
  workspaceNamespace,
} from "../src/shared/workspaces.ts";
import { setStorageForTests } from "../src/shared/storage.ts";

const OWN_BUCKET_STORAGE = {
  provider: "s3",
  bucket: "dev-bucket",
  prefix: "agents/",
  auth: {
    type: "assumeRole",
    roleArn: "arn:aws:iam::123456789012:role/broods-mount",
  },
};

afterEach(() => {
  setStorageForTests(null);
});

describe("workspaceNamespace", () => {
  it("scopes by accountId:workspaceId so the workspace is shared across agents", () => {
    expect(workspaceNamespace("acct_1", "ws_a")).toBe(
      normalizeFilesystemNamespace("acct_1:ws_a"),
    );
    expect(workspaceNamespace("acct_1", "ws_a")).not.toBe(
      workspaceNamespace("acct_1", "ws_b"),
    );
    expect(workspaceNamespace("acct_1", "ws_a")).toBe(
      workspaceNamespace("acct_1", "ws_a"),
    );
  });

  it("mounts channel scope at the workspace root and conversation scope under its alias", () => {
    const base = workspaceNamespace("acct_1", "ws_a");
    const scope = {
      channelName: "github",
      channelScopeKey: "slack:T123:C456",
      conversationKey: "slack:T123:C456:1719760000.000000",
      partition: { by: "shared" as const },
    };

    expect(isolatedWorkspaceNamespace(base, undefined, scope)).toBe(base);
    expect(isolatedWorkspaceNamespace(base, "conversation")).toBe(base);
    expect(isolatedWorkspaceNamespace(base, "conversation", scope)).toBe(base);
    expect(
      isolatedWorkspaceNamespace(base, "conversation", {
        ...scope,
        partition: { alias: "support", by: "conversation" },
      }),
    ).toBe(
      `${base}/support/${normalizeFilesystemNamespace(scope.conversationKey)}`,
    );
    expect(() =>
      isolatedWorkspaceNamespace(base, "conversation", {
        channelName: "slack",
      }),
    ).toThrow(
      "Workspace isolation requires the active channel to define partition",
    );
  });

  it("a user's conversation folder is the same for its subagents under conversation partitions", () => {
    const base = workspaceNamespace("acct_1", "ws_a");
    const user = "acct:acct_1:agent:ag_1:api:bsu:alice:chat";
    const scope = (conversationKey: string) => ({
      channelName: "api",
      conversationKey: conversationKey,
      partition: { alias: "chats", by: "conversation" as const },
      userConversationKey: user,
    });

    expect(isolatedWorkspaceNamespace(base, "conversation", scope(user))).toBe(
      `${base}/users/${normalizeFilesystemNamespace(user)}`,
    );
    expect(
      isolatedWorkspaceNamespace(
        base,
        "conversation",
        scope(`${user}:subagent~1`),
      ),
    ).toBe(isolatedWorkspaceNamespace(base, "conversation", scope(user)));
  });

  it("gives each agent its own folder under agent isolation, shared across its conversations", () => {
    const base = workspaceNamespace("acct_1", "ws_a");
    const conversationA = {
      agentId: "agent_1",
      channelName: "github",
      channelScopeKey: "gh:owner/repo",
      conversationKey: "gh:owner/repo:issue:1",
      partition: { alias: "support", by: "conversation" as const },
    };
    const conversationB = {
      ...conversationA,
      conversationKey: "gh:owner/repo:issue:2",
    };
    const agentOne = isolatedWorkspaceNamespace(base, "agent", conversationA);

    expect(agentOne).toBe(
      `${base}/agent/${normalizeFilesystemNamespace("agent_1")}`,
    );
    expect(isolatedWorkspaceNamespace(base, "agent", conversationB)).toBe(
      agentOne,
    );
    expect(
      isolatedWorkspaceNamespace(base, "agent", {
        ...conversationA,
        agentId: "agent_2",
      }),
    ).not.toBe(agentOne);
    expect(() => isolatedWorkspaceNamespace(base, "agent", {})).toThrow(
      'Workspace isolation "agent" requires an agent identity',
    );
  });

  it("shares channel roots while separating aliased sibling conversations", () => {
    const base = workspaceNamespace("acct_1", "ws_a");
    const parentScope = {
      channelName: "slack",
      channelScopeKey: "slack:T123:C456",
      conversationKey: "slack:T123:C456:1719760000.000000",
      partition: { by: "shared" as const },
    };
    const sameAliasParent = {
      ...parentScope,
      channelName: "discord",
      channelScopeKey: "discord:G1:C456",
      conversationKey: "discord:G1:C456",
    };
    const firstIssue = {
      ...parentScope,
      channelName: "github",
      channelScopeKey: "gh:owner/repo",
      conversationKey: "gh:owner/repo:issue:123",
      partition: { alias: "support", by: "conversation" as const },
    };
    const secondIssue = {
      ...firstIssue,
      conversationKey: "gh:owner/repo:issue:456",
    };

    expect(isolatedWorkspaceNamespace(base, "conversation", parentScope)).toBe(
      isolatedWorkspaceNamespace(base, "conversation", sameAliasParent),
    );
    expect(isolatedWorkspaceNamespace(base, "conversation", firstIssue)).toBe(
      `${base}/support/${normalizeFilesystemNamespace("gh:owner/repo:issue:123")}`,
    );
    expect(
      isolatedWorkspaceNamespace(base, "conversation", firstIssue),
    ).not.toBe(isolatedWorkspaceNamespace(base, "conversation", secondIssue));
  });
});

describe("agentSandboxReservationKey", () => {
  it("scopes a reserved agent sandbox by account, agent and sandbox record", () => {
    const key = agentSandboxReservationKey("acct_1", "ag_1", "sb_1");
    expect(key).toBe(normalizeFilesystemNamespace("acct_1:ag_1:sb_1"));
    expect(key).not.toBe(agentSandboxReservationKey("acct_2", "ag_1", "sb_1"));
    expect(key).not.toBe(agentSandboxReservationKey("acct_1", "ag_2", "sb_1"));
    expect(key).not.toBe(agentSandboxReservationKey("acct_1", "ag_1", "sb_2"));
    expect(key).not.toBe(workspaceNamespace("acct_1", "sb_1"));
  });
});

describe("runsOnOwnCredentials", () => {
  it("treats a blank credential as the platform's, as the executors do", () => {
    expect(
      runsOnOwnCredentials({ provider: "e2b", options: { apiKey: " " } }),
    ).toBe(false);
    expect(
      runsOnOwnCredentials({ provider: "vercel", options: { token: "\t" } }),
    ).toBe(false);
    expect(
      runsOnOwnCredentials({ provider: "daytona", options: { apiKey: "key" } }),
    ).toBe(true);
  });
});

describe("agentSandboxReservation", () => {
  // Account deletion asks the same question; disagreeing would leave machines running.
  const persistent = { provider: "sandbox", persistent: true } as const;

  it("scopes a pinned key to its account rather than passing it raw", () => {
    const pinned = {
      ...persistent,
      options: { reservationKey: "team-shared" },
    };
    expect(agentSandboxReservation(pinned, "acct_1", "ag_1", "sb_1")).toBe(
      pinnedSandboxReservationKey("acct_1", "team-shared"),
    );
    // Registry lookups are not account-checked: raw text could name another account's machine.
    expect(agentSandboxReservation(pinned, "acct_1", "ag_1", "sb_1")).not.toBe(
      "team-shared",
    );
    expect(pinnedSandboxReservationKey("acct_1", "team-shared")).not.toBe(
      pinnedSandboxReservationKey("acct_2", "team-shared"),
    );
    expect(
      agentSandboxReservation(
        { ...persistent, options: { reservationKey: "ag_1:sb_1" } },
        "acct_1",
        "ag_1",
        "sb_1",
      ),
    ).not.toBe(agentSandboxReservationKey("acct_1", "ag_1", "sb_1"));
  });

  it("reserves nothing without persistence or an identity to derive from", () => {
    expect(
      agentSandboxReservation(
        { provider: "sandbox" },
        "acct_1",
        "ag_1",
        "sb_1",
      ),
    ).toBeUndefined();
    expect(
      agentSandboxReservation(persistent, undefined, "ag_1", "sb_1"),
    ).toBeUndefined();
    expect(
      agentSandboxReservation(persistent, "acct_1", undefined, "sb_1"),
    ).toBeUndefined();
  });
});

describe("resolveAgentRuntime", () => {
  it("refuses a stored sandbox config that still picks its image through a removed option", async () => {
    setStorageForTests({
      sandboxConfigs: {
        getById: async (_accountId: string, id: string) => ({
          sandboxId: id,
          name: id,
          config: { provider: "e2b", options: { template: "old-template" } },
        }),
      },
    } as never);

    await expect(
      resolveAgentRuntime({ sandboxes: ["sb_old"] }, { accountId: "acct_1" }),
    ).rejects.toThrow(
      "config.options.template was removed; set config.snapshot",
    );
  });

  it("marks only sandboxes on the account's own credentials as unmetered", async () => {
    const configs: Record<string, Record<string, unknown>> = {
      own_daytona: { provider: "daytona", options: { apiKey: "dtn_own" } },
      platform_daytona: { provider: "daytona" },
      own_vercel: { provider: "vercel", options: { token: "vc_own" } },
      own_workdir: {
        provider: "sandbox",
        options: { workdirUrl: "https://workdir.example.com", apiKey: "k" },
      },
      microvm: { provider: "lambda" },
    };
    setStorageForTests({
      sandboxConfigs: {
        getById: async (_accountId: string, id: string) => ({
          sandboxId: id,
          name: id,
          config: configs[id],
        }),
      },
    } as never);

    const resolved = await resolveAgentRuntime(
      { sandboxes: Object.keys(configs) },
      { accountId: "acct_1" },
    );

    expect(
      Object.fromEntries(
        resolved.sandboxes.map((entry) => [
          entry.name,
          entry.sandbox.controlPlane?.ownCredentials === true,
        ]),
      ),
    ).toEqual({
      own_daytona: true,
      platform_daytona: false,
      own_vercel: true,
      own_workdir: true,
      microvm: false,
    });
  });

  it("expires a reservation once idle when the sandbox terminates on timeout", async () => {
    setStorageForTests({
      sandboxConfigs: {
        getById: async (_accountId: string, id: string) => ({
          sandboxId: id,
          name: id,
          config: {
            provider: "sandbox",
            persistent: true,
            lifecycle:
              id === "sb_terminate"
                ? { idleTimeoutSeconds: 60, onTimeout: "terminate" }
                : { idleTimeoutSeconds: 60 },
          },
        }),
      },
    } as never);

    const resolved = await resolveAgentRuntime(
      { sandboxes: ["sb_terminate", "sb_suspend"] },
      { accountId: "acct_1" },
    );

    expect(
      resolved.sandboxes.map(
        (entry) => entry.sandbox.controlPlane?.releaseAfterIdleSeconds,
      ),
    ).toEqual([60, undefined]);
  });

  it("carries an attach's mount path and subdirectory, and refuses a subdirectory core reads", async () => {
    setStorageForTests({
      sandboxConfigs: {
        getById: async (_accountId: string, id: string) => ({
          sandboxId: id,
          name: id,
          config: { provider: id === "sb_worker" ? "worker" : "sandbox" },
        }),
      },
      workspaceConfigs: {
        getById: async (_accountId: string, id: string) => ({
          workspaceId: id,
          name: id,
          config: {},
        }),
      },
    } as never);

    const resolved = await resolveAgentRuntime(
      {
        sandboxes: ["sb_default"],
        workspaces: [
          {
            name: "team",
            workspaceId: "ws_team",
            path: "/data/team",
            subdirectory: "projects/alpha/",
          },
        ],
      },
      { accountId: "acct_1" },
    );
    expect(resolved.workspaces[0]?.sandbox?.mount).toEqual({
      path: "/data/team",
      root: "/projects/alpha",
    });
    expect(resolved.workspaces[0]?.subdirectory).toBe("/projects/alpha");

    for (const sandbox of [null, "sb_worker"])
      await expect(
        resolveAgentRuntime(
          {
            sandboxes: ["sb_default"],
            workspaces: [
              {
                name: "team",
                workspaceId: "ws_team",
                sandbox: sandbox,
                subdirectory: "projects",
              },
            ],
          },
          { accountId: "acct_1" },
        ),
      ).rejects.toThrow("only a mounted sandbox confines");
  });

  it("resolves sandbox + workspace references through storage", async () => {
    setStorageForTests({
      sandboxConfigs: {
        getById: async (_accountId: string, id: string) =>
          id === "sb_1"
            ? {
                sandboxId: "sb_1",
                name: "primary",
                config: {
                  provider: "sandbox",
                  permissionMode: "ask",
                  snapshot: "img_primary",
                },
              }
            : null,
      },
      workspaceConfigs: {
        getById: async (_accountId: string, id: string) =>
          id === "ws_a"
            ? {
                config: { storage: { provider: "s3" } },
                description: "notes ws",
              }
            : null,
      },
    } as never);

    const resolved = await resolveAgentRuntime(
      {
        sandboxes: ["sb_1"],
        workspaces: [{ name: "notes", workspaceId: "ws_a" }],
      },
      { accountId: "acct_1" },
    );

    expect(resolved.sandboxes).toEqual([
      {
        name: "primary",
        sandbox: expect.objectContaining({
          provider: "sandbox",
          permissionMode: "ask",
        }),
      },
    ]);
    expect(resolved.workspaces).toEqual([
      {
        name: "notes",
        workspaceId: "ws_a",
        namespace: workspaceNamespace("acct_1", "ws_a"),
        description: "notes ws",
        config: { storage: { provider: "s3" } },
        sandbox: {
          provider: "sandbox",
          permissionMode: "ask",
          snapshot: "img_primary",
          storage: { provider: "s3" },
          controlPlane: {
            accountId: "acct_1",
            sandboxConfigId: "sb_1",
            name: "primary",
            specs: { vcpu: 0.5, memoryMb: 1024, storageGb: 8 },
            snapshotId: "img_primary",
            permissionMode: "ask",
            idleTimeoutSeconds: 900,
          },
        },
      },
    ]);
  });

  it("resolves workspace isolation with the active channel workspace scope", async () => {
    setStorageForTests({
      sandboxConfigs: { getById: async () => null },
      workspaceConfigs: {
        getById: async (_accountId: string, id: string) =>
          id === "ws_a"
            ? {
                config: {
                  storage: { provider: "s3" },
                  isolation: "conversation",
                },
              }
            : null,
      },
    } as never);

    const resolved = await resolveAgentRuntime(
      { workspaces: [{ name: "notes", workspaceId: "ws_a" }] },
      { accountId: "acct_1" },
      {
        channelName: "github",
        channelScopeKey: "gh:owner/repo",
        conversationKey: "gh:owner/repo:issue:123",
        partition: { alias: "support", by: "conversation" },
      },
    );

    const base = workspaceNamespace("acct_1", "ws_a");
    expect(resolved.workspaces[0]?.namespace).toBe(
      `${base}/support/${normalizeFilesystemNamespace("gh:owner/repo:issue:123")}`,
    );
  });

  it("resolves isolated workspaces at the root for non-channel runs", async () => {
    setStorageForTests({
      sandboxConfigs: { getById: async () => null },
      workspaceConfigs: {
        getById: async (_accountId: string, id: string) =>
          id === "ws_a"
            ? {
                config: {
                  storage: { provider: "s3" },
                  isolation: "conversation",
                },
              }
            : null,
      },
    } as never);

    const resolved = await resolveAgentRuntime(
      { workspaces: [{ name: "notes", workspaceId: "ws_a" }] },
      { accountId: "acct_1" },
    );

    expect(resolved.workspaces[0]?.namespace).toBe(
      workspaceNamespace("acct_1", "ws_a"),
    );
  });

  it("resolves an agent-isolated workspace to the agent's own namespace", async () => {
    setStorageForTests({
      sandboxConfigs: { getById: async () => null },
      workspaceConfigs: {
        getById: async (_accountId: string, id: string) =>
          id === "ws_a"
            ? { config: { storage: { provider: "s3" }, isolation: "agent" } }
            : null,
      },
    } as never);
    const agentConfig = {
      workspaces: [{ name: "notes", workspaceId: "ws_a" }],
    };
    const resolve = (
      agentId: string,
      conversationKey: string,
    ): ReturnType<typeof resolveAgentRuntime> =>
      resolveAgentRuntime(
        agentConfig,
        { accountId: "acct_1", agentId: agentId },
        {
          channelName: "github",
          channelScopeKey: "gh:owner/repo",
          conversationKey: conversationKey,
          partition: { alias: "support", by: "conversation" },
        },
      );

    const [one, oneAgain, two] = await Promise.all([
      resolve("agent_1", "gh:owner/repo:issue:1"),
      resolve("agent_1", "gh:owner/repo:issue:2"),
      resolve("agent_2", "gh:owner/repo:issue:1"),
    ]);
    const base = workspaceNamespace("acct_1", "ws_a");
    expect(one.workspaces[0]?.namespace).toBe(
      `${base}/agent/${normalizeFilesystemNamespace("agent_1")}`,
    );
    expect(oneAgain.workspaces[0]?.namespace).toBe(
      one.workspaces[0]?.namespace,
    );
    expect(two.workspaces[0]?.namespace).not.toBe(one.workspaces[0]?.namespace);
    await expect(
      resolveAgentRuntime(agentConfig, { accountId: "acct_1" }),
    ).rejects.toThrow('Workspace isolation "agent" requires an agent identity');
  });

  it("ingests a channel attachment on an agent-isolated workspace as that agent", async () => {
    setStorageForTests({
      sandboxConfigs: { getById: async () => null },
      workspaceConfigs: {
        getById: async () => ({
          config: { storage: { provider: "s3" }, isolation: "agent" },
        }),
      },
    } as never);

    await expect(
      ingestChannelAttachments(
        [],
        [
          {
            type: "image",
            name: "photo.png",
            mimeType: "image/png",
            fetchData: async (): Promise<Buffer> => {
              throw new Error("download refused");
            },
          },
        ],
        {
          accountId: "acct_1",
          agentId: "agent_1",
          agentConfig: { workspaces: [{ name: "notes", workspaceId: "ws_a" }] },
          channelName: "slack",
          conversationKey: "slack:C1:T1",
          eventId: "evt_1",
        },
      ),
    ).resolves.toMatchObject({ events: [{ role: "user" }] });
  });

  it("lets a workspace override the agent-level sandbox per agent", async () => {
    setStorageForTests({
      sandboxConfigs: {
        getById: async (_accountId: string, id: string) => {
          if (id === "sb_default")
            return { config: { provider: "sandbox", permissionMode: "ask" } };
          if (id === "sb_bypass")
            return {
              config: { provider: "sandbox", permissionMode: "bypass" },
            };

          return null;
        },
      },
      workspaceConfigs: {
        getById: async (_accountId: string, id: string) =>
          id === "ws_a" ? { config: { storage: { provider: "s3" } } } : null,
      },
    } as never);

    const resolved = await resolveAgentRuntime(
      {
        sandboxes: ["sb_default"],
        workspaces: [
          { name: "notes", workspaceId: "ws_a", sandbox: "sb_bypass" },
        ],
      },
      { accountId: "acct_1" },
    );

    expect(resolved.sandboxes[0]?.sandbox).toMatchObject({
      permissionMode: "ask",
    });
    expect(resolved.workspaces[0]?.sandbox).toMatchObject({
      permissionMode: "bypass",
    });
  });

  it("lets a workspace opt out of the agent-level default with sandbox: null", async () => {
    setStorageForTests({
      sandboxConfigs: {
        getById: async (_accountId: string, id: string) =>
          id === "sb_default"
            ? { config: { provider: "sandbox", permissionMode: "ask" } }
            : null,
      },
      workspaceConfigs: {
        getById: async (_accountId: string, id: string) =>
          ({ ws_rw: true, ws_ro: true })[id]
            ? { config: { storage: { provider: "s3" } } }
            : null,
      },
    } as never);

    const resolved = await resolveAgentRuntime(
      {
        sandboxes: ["sb_default"],
        workspaces: [
          { name: "rw", workspaceId: "ws_rw" }, // inherits the default
          { name: "ro", workspaceId: "ws_ro", sandbox: null }, // forced read-only
        ],
      },
      { accountId: "acct_1" },
    );

    expect(resolved.workspaces[0]?.sandbox).toMatchObject({
      permissionMode: "ask",
    });
    expect(resolved.workspaces[1]?.sandbox).toBeUndefined();
  });

  it("refuses a workspace whose effective sandbox cannot reach its storage", async () => {
    setStorageForTests({
      sandboxConfigs: {
        getById: async (_accountId: string, id: string) => ({
          config:
            id === "sb_mac"
              ? { provider: "machine", permissionMode: "edit" }
              : { provider: "custom" },
        }),
      },
      workspaceConfigs: {
        getById: async (_accountId: string, id: string) => ({
          config: {
            storage: id === "ws_byo" ? OWN_BUCKET_STORAGE : { provider: "s3" },
          },
        }),
      },
    } as never);

    // A machine mounts any workspace, its own bucket's too; a custom server mounts none.
    expect(
      await resolveAgentRuntime(
        {
          sandboxes: ["sb_mac"],
          workspaces: [{ name: "byo", workspaceId: "ws_byo" }],
        },
        { accountId: "acct_1" },
      ),
    ).toHaveProperty("workspaces");
    await expect(
      resolveAgentRuntime(
        {
          sandboxes: ["sb_vm"],
          workspaces: [{ name: "notes", workspaceId: "ws_notes" }],
        },
        { accountId: "acct_1" },
      ),
    ).rejects.toThrow(
      `Workspace "notes" cannot run on a custom sandbox: ${WORKSPACE_SANDBOX_HINT}`,
    );
  });

  it("refuses a workspace whose sandbox falls back to a custom server", async () => {
    setStorageForTests({
      sandboxConfigs: {
        getById: async () => ({
          config: {
            provider: "sandbox",
            fallbackProvider: "custom",
            permissionMode: "edit",
          },
        }),
      },
      workspaceConfigs: {
        getById: async () => ({ config: { storage: { provider: "s3" } } }),
      },
    } as never);

    await expect(
      resolveAgentRuntime(
        {
          sandboxes: ["sb_box"],
          workspaces: [{ name: "notes", workspaceId: "ws_notes" }],
        },
        { accountId: "acct_1" },
      ),
    ).rejects.toThrow('Workspace "notes" cannot run on a custom sandbox');
  });

  it("refuses a custom fallback and runs an e2b or cloudflare one", async () => {
    const runtimeFor = (fallbackProvider: string): Promise<unknown> => {
      setStorageForTests({
        sandboxConfigs: {
          getById: async () => ({
            config: {
              provider: "sandbox",
              fallbackProvider: fallbackProvider,
              permissionMode: "edit",
            },
          }),
        },
        workspaceConfigs: {
          getById: async () => ({ config: { storage: { provider: "s3" } } }),
        },
      } as never);

      return resolveAgentRuntime(
        {
          sandboxes: ["sb_box"],
          workspaces: [{ name: "notes", workspaceId: "ws_notes" }],
        },
        { accountId: "acct_1" },
      );
    };

    await expect(runtimeFor("custom")).rejects.toThrow(
      'Workspace "notes" cannot run on a custom sandbox',
    );
    expect(await runtimeFor("e2b")).toHaveProperty("workspaces");
    expect(await runtimeFor("cloudflare")).toHaveProperty("workspaces");
  });

  it("resolves a read-only workspace (no agent sandbox, no override) without a sandbox", async () => {
    setStorageForTests({
      sandboxConfigs: { getById: async () => null },
      workspaceConfigs: {
        getById: async (_accountId: string, id: string) =>
          id === "ws_a"
            ? { config: { storage: { provider: "s3" } } }
            : { config: { storage: OWN_BUCKET_STORAGE } },
      },
    } as never);

    const resolved = await resolveAgentRuntime(
      {
        workspaces: [
          { name: "notes", workspaceId: "ws_a" },
          { name: "byo", workspaceId: "ws_b" },
        ],
      },
      { accountId: "acct_1" },
    );

    expect(resolved.sandboxes).toEqual([]);
    expect(resolved.workspaces[0]?.sandbox).toBeUndefined();
    expect(resolved.workspaces[1]?.sandbox).toBeUndefined();
  });

  it("reads a read-only workspace through Byeol when the ref opts out with sandbox: null", async () => {
    setStorageForTests({
      sandboxConfigs: { getById: async () => null },
      workspaceConfigs: {
        getById: async (_accountId: string, id: string) =>
          id === "ws_a" ? { config: { storage: { provider: "s3" } } } : null,
      },
    } as never);

    const resolved = await resolveAgentRuntime(
      { workspaces: [{ name: "notes", workspaceId: "ws_a", sandbox: null }] },
      { accountId: "acct_1" },
    );

    expect(resolved.workspaces[0]?.sandbox).toBeUndefined();
  });

  it("backs an unsandboxed workspace with the first listed sandbox, unreserved", async () => {
    setStorageForTests({
      sandboxConfigs: {
        getById: async (_accountId: string, id: string) => ({
          sandboxId: id,
          name: id,
          config: { provider: "sandbox", persistent: true },
        }),
      },
      workspaceConfigs: {
        getById: async () => ({ config: { storage: { provider: "s3" } } }),
      },
    } as never);

    const resolved = await resolveAgentRuntime(
      {
        sandboxes: ["sb_1", "sb_2"],
        workspaces: [{ name: "notes", workspaceId: "ws_a" }],
      },
      { accountId: "acct_1", agentId: "ag_1" },
    );

    expect(resolved.sandboxes[0]?.sandbox.options?.reservationKey).toBe(
      agentSandboxReservationKey("acct_1", "ag_1", "sb_1"),
    );
    expect(resolved.workspaces[0]?.sandbox?.controlPlane?.sandboxConfigId).toBe(
      "sb_1",
    );
    expect(resolved.workspaces[0]?.sandbox?.options).toBeUndefined();
  });

  it("gives each user-token conversation its own folder and sandbox, whatever the isolation", async () => {
    setStorageForTests({
      sandboxConfigs: {
        getById: async (_accountId: string, id: string) => ({
          sandboxId: id,
          name: "primary",
          config: {
            provider: "sandbox",
            persistent: true,
            ...(id === "sb_pinned"
              ? { options: { reservationKey: "team" } }
              : {}),
          },
        }),
      },
      workspaceConfigs: {
        getById: async () => ({ config: { storage: { provider: "s3" } } }),
      },
    } as never);
    const resolve = (sandboxId: string, user: string) =>
      resolveAgentRuntime(
        {
          sandboxes: [sandboxId],
          workspaces: [{ name: "notes", workspaceId: "ws_a" }],
        },
        { accountId: "acct_1", agentId: "ag_1" },
        { userConversationKey: `acct:acct_1:agent:ag_1:api:bsu:${user}:chat` },
      );

    const [alice, bob, pinned] = await Promise.all([
      resolve("sb_1", "alice"),
      resolve("sb_1", "bob"),
      resolve("sb_pinned", "alice"),
    ]);

    const root = workspaceNamespace("acct_1", "ws_a");
    expect(alice.workspaces[0]?.namespace).toBe(
      `${root}/users/${normalizeFilesystemNamespace("acct:acct_1:agent:ag_1:api:bsu:alice:chat")}`,
    );
    expect(bob.workspaces[0]?.namespace).not.toBe(
      alice.workspaces[0]?.namespace,
    );
    const keyOf = (runtime: typeof alice) =>
      runtime.sandboxes[0]?.sandbox.options?.reservationKey;
    expect(keyOf(alice)).not.toBe(
      agentSandboxReservationKey("acct_1", "ag_1", "sb_1"),
    );
    expect(keyOf(bob)).not.toBe(keyOf(alice));
    expect(keyOf(pinned)).toBe(pinnedSandboxReservationKey("acct_1", "team"));
  });

  it("resolves sandboxes by record name and reserves each on its own key", async () => {
    setStorageForTests({
      sandboxConfigs: {
        getById: async (_accountId: string, id: string) => ({
          sandboxId: id,
          name: id === "sb_browser" ? "browser-sandbox" : "primary",
          ...(id === "sb_browser" ? { description: "Headless Chromium." } : {}),
          config: { provider: "lambda", persistent: id === "sb_browser" },
        }),
      },
      workspaceConfigs: { getById: async () => null },
    } as never);

    const resolved = await resolveAgentRuntime(
      { sandboxes: ["sb_1", "sb_browser"] },
      { accountId: "acct_1", agentId: "ag_1" },
    );

    expect(resolved.sandboxes).toEqual([
      {
        name: "primary",
        sandbox: expect.not.objectContaining({ options: expect.anything() }),
      },
      {
        name: "browser-sandbox",
        description: "Headless Chromium.",
        sandbox: expect.objectContaining({
          provider: "lambda",
          persistent: true,
          options: {
            reservationKey: agentSandboxReservationKey(
              "acct_1",
              "ag_1",
              "sb_browser",
            ),
          },
        }),
      },
    ]);
  });

  it("refuses two attached sandboxes that share one record name", async () => {
    setStorageForTests({
      sandboxConfigs: {
        getById: async (_accountId: string, id: string) => ({
          sandboxId: id,
          name: "runner",
          config: { provider: "lambda" },
        }),
      },
      workspaceConfigs: { getById: async () => null },
    } as never);

    await expect(
      resolveAgentRuntime(
        { sandboxes: ["sb_1", "sb_2"] },
        { accountId: "acct_1", agentId: "ag_1" },
      ),
    ).rejects.toThrow('Sandbox "runner" is attached twice');
  });

  it("stamps a pinned key in account-scoped form and leaves a non-persistent sandbox alone", async () => {
    setStorageForTests({
      sandboxConfigs: {
        getById: async (_accountId: string, id: string) => ({
          sandboxId: id,
          name: id,
          config:
            id === "sb_pinned"
              ? {
                  provider: "lambda",
                  persistent: true,
                  options: { reservationKey: "team-shared" },
                }
              : { provider: "lambda" },
        }),
      },
      workspaceConfigs: { getById: async () => null },
    } as never);

    const pinned = await resolveAgentRuntime(
      { sandboxes: ["sb_pinned"] },
      { accountId: "acct_1", agentId: "ag_1" },
    );
    // A pinned key names the machine on purpose; the registry only sees it account-scoped.
    expect(pinned.sandboxes[0]?.sandbox.options?.reservationKey).toBe(
      pinnedSandboxReservationKey("acct_1", "team-shared"),
    );

    const ephemeral = await resolveAgentRuntime(
      { sandboxes: ["sb_plain"] },
      { accountId: "acct_1", agentId: "ag_1" },
    );
    // Inventing a key without `persistent` would quietly make a throwaway sandbox long-lived.
    expect(ephemeral.sandboxes[0]?.sandbox.options).toBeUndefined();
  });

  it("throws a clear error when a referenced sandbox is missing", async () => {
    setStorageForTests({
      sandboxConfigs: { getById: async () => null },
      workspaceConfigs: { getById: async () => null },
    } as never);

    await expect(
      resolveAgentRuntime({ sandboxes: ["missing"] }, { accountId: "acct_1" }),
    ).rejects.toThrow(/Referenced sandbox not found/);
  });
});
