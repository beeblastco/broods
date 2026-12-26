import {
  isMachineUpgrade,
  machineWebSocketHandler,
  upgradeMachineSocket,
  type MachineSocketData,
} from "../../src/harness/sandbox/machine-executor.ts";
import type { SandboxExecutorConfig } from "../../src/harness/sandbox/types.ts";
import {
  hashAccountSecret,
  type AccountRecord,
} from "../../src/shared/domain/accounts.ts";
import {
  createMachineKey,
  machineProof,
} from "../../../../packages/broods/src/machine-key.ts";
import type { McpRecord } from "../../src/shared/domain/mcp.ts";
import type { SandboxConfigRecord } from "../../src/shared/domain/sandbox-config.ts";
import type {
  MachineConnectionRecord,
  MachineConnectionRef,
  MachineDaemonRef,
  Storage,
} from "../../src/shared/storage.ts";

export const MACHINE_ACCOUNT_ID = "acct_machine";
export const MACHINE_ACCOUNT_SECRET = `bask_${crypto.randomUUID()}`;
export const MACHINE_EMBEDDABLE_KEY = `bsk_${crypto.randomUUID()}`;
export const MACHINE_READ_ONLY_ROLE_TOKEN = `bsts_${crypto.randomUUID()}`;
export const MACHINE_SANDBOX_ID = "sbx_machine";
export const MACHINE_KEY = await createMachineKey();
export const OTHER_MACHINE_SANDBOX_ID = "sbx_machine_other";
export const DEV_STAGE_SANDBOX_ID = "sbx_stage_dev";
export const PROD_STAGE_SANDBOX_ID = "sbx_stage_prod";

/** The registration of my-mac; a test changes it to revoke or re-list. */
export interface MachineKeyGrant {
  allowedAgents: string[];
  revoked?: boolean;
}

/** A fresh proof from my-mac's key: each one opens a single socket. */
export function machineKeyProof(): Promise<string> {
  return machineProof(MACHINE_KEY);
}

export type MachineConnectionWrite =
  | { kind: "connected"; ref: MachineConnectionRecord }
  | { kind: "disconnected" | "seen"; ref: MachineConnectionRef }
  | { kind: "endMounts"; ref: MachineDaemonRef }
  | { kind: "openMount"; ref: MachineDaemonRef; namespace: string };

export function closeOf(socket: WebSocket): Promise<CloseEvent> {
  return new Promise((resolve): void => {
    socket.onclose = resolve;
  });
}

export function machineExecutorConfig(
  overrides: Partial<SandboxExecutorConfig> = {},
): SandboxExecutorConfig {
  return {
    provider: "machine",
    controlPlane: {
      accountId: MACHINE_ACCOUNT_ID,
      sandboxConfigId: MACHINE_SANDBOX_ID,
      name: "my-mac",
      specs: { vcpu: 0, memoryMb: 0, storageGb: 0 },
    },
    ...overrides,
  };
}

export function machineMcpRecord(): McpRecord {
  return {
    accountId: MACHINE_ACCOUNT_ID,
    serverId: "mcp_echo",
    projectId: "proj",
    stageId: "stage",
    name: "echo",
    transport: "machine",
    sandbox: "my-mac",
    status: "active",
    createdAt: "2026-06-06T00:00:00.000Z",
    updatedAt: "2026-06-06T00:00:00.000Z",
  };
}

export function machineStorage(
  writes: MachineConnectionWrite[] = [],
  grant?: MachineKeyGrant,
): Storage {
  const account: AccountRecord = {
    accountId: MACHINE_ACCOUNT_ID,
    username: "machine",
    secretHash: hashAccountSecret(MACHINE_ACCOUNT_SECRET),
    status: "active",
    createdAt: "2026-06-06T00:00:00.000Z",
    updatedAt: "2026-06-06T00:00:00.000Z",
  };
  const records: SandboxConfigRecord[] = [
    {
      accountId: MACHINE_ACCOUNT_ID,
      sandboxId: MACHINE_SANDBOX_ID,
      name: "my-mac",
      config: {
        provider: "machine",
        permissionMode: "ask",
        network: { mode: "allow-all" },
      },
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    },
    {
      accountId: MACHINE_ACCOUNT_ID,
      sandboxId: OTHER_MACHINE_SANDBOX_ID,
      name: "other-mac",
      config: {
        provider: "machine",
        // Unlike my-mac, so a test can tell the two machines' approval apart.
        permissionMode: "bypass",
        network: { mode: "allow-all" },
      },
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    },
    // Listed production first, so an unscoped name match would pick it.
    {
      accountId: MACHINE_ACCOUNT_ID,
      sandboxId: PROD_STAGE_SANDBOX_ID,
      projectId: "proj",
      stageId: "stage_prod",
      name: "stage-mac",
      config: {
        provider: "machine",
        permissionMode: "ask",
        network: { mode: "allow-all" },
      },
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    },
    {
      accountId: MACHINE_ACCOUNT_ID,
      sandboxId: DEV_STAGE_SANDBOX_ID,
      projectId: "proj",
      stageId: "stage_dev",
      name: "stage-mac",
      config: {
        provider: "machine",
        permissionMode: "ask",
        network: { mode: "allow-all" },
      },
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    },
    {
      accountId: MACHINE_ACCOUNT_ID,
      projectId: "proj",
      stageId: "stage_prod",
      sandboxId: "sbx_prod_only",
      name: "prod-mac",
      config: {
        provider: "machine",
        permissionMode: "ask",
        network: { mode: "allow-all" },
      },
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    },
    {
      accountId: MACHINE_ACCOUNT_ID,
      sandboxId: "sbx_cloud",
      name: "cloud-box",
      config: {
        provider: "lambda",
        permissionMode: "ask",
        network: { mode: "deny-all" },
      },
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    },
  ];
  const runtimeKeyHash = new Bun.CryptoHasher("sha256")
    .update(MACHINE_EMBEDDABLE_KEY)
    .digest("hex");
  const readOnlyRoleHash = new Bun.CryptoHasher("sha256")
    .update(MACHINE_READ_ONLY_ROLE_TOKEN)
    .digest("hex");

  return {
    auditLedger: { append: async (): Promise<void> => {} },
    roleSessions: {
      resolveByTokenHash: async (hash: string) =>
        hash === readOnlyRoleHash
          ? {
              accountId: MACHINE_ACCOUNT_ID,
              roleId: "role_read",
              policy: {
                version: 1,
                mode: "enforce",
                rules: [
                  { id: "read", effect: "allow", actions: ["sandboxes:read"] },
                ],
              },
            }
          : null,
    },
    accountApiKeys: {
      resolveByKeyHash: async () => null,
      touchLastUsed: async (): Promise<void> => {},
    },
    accounts: {
      getById: async (accountId: string) =>
        accountId === MACHINE_ACCOUNT_ID ? account : null,
      getBySecretHash: async (hash: string): Promise<AccountRecord | null> =>
        hash === hashAccountSecret(MACHINE_ACCOUNT_SECRET) ? account : null,
    },
    agentDeployments: {
      getByApiKeyHash: async (hash: string) =>
        hash === runtimeKeyHash
          ? {
              accountId: MACHINE_ACCOUNT_ID,
              endpointId: "endpoint",
              projectSlug: "demo",
              stageSlug: "development",
              account: account,
            }
          : null,
      touchLastUsed: async (): Promise<void> => {},
    },
    machineConnections: {
      connected: async (connection: MachineConnectionRecord): Promise<void> => {
        writes.push({ kind: "connected", ref: connection });
      },
      endMounts: async (ref: MachineDaemonRef): Promise<void> => {
        writes.push({ kind: "endMounts", ref: ref });
      },
      openMount: async (
        ref: MachineDaemonRef,
        namespace: string,
      ): Promise<string> => {
        writes.push({ kind: "openMount", ref: ref, namespace: namespace });

        return `sub-of-${ref.instance}`;
      },
      disconnected: async (ref: MachineConnectionRef): Promise<void> => {
        writes.push({ kind: "disconnected", ref: ref });
      },
      seen: async (ref: MachineConnectionRef): Promise<void> => {
        writes.push({ kind: "seen", ref: ref });
      },
    },
    machineKeys: {
      registered: async (sandboxConfigId: string) =>
        grant !== undefined &&
        !grant.revoked &&
        sandboxConfigId === MACHINE_SANDBOX_ID,
      resolveByKeyHash: async (hash: string) =>
        grant &&
        !grant.revoked &&
        hash === hashAccountSecret(MACHINE_KEY.publicKey)
          ? {
              accountId: MACHINE_ACCOUNT_ID,
              sandboxConfigId: MACHINE_SANDBOX_ID,
              publicKey: MACHINE_KEY.publicKey,
              allowedAgents: grant.allowedAgents,
            }
          : null,
    },
    sandboxConfigs: {
      getById: async (_accountId: string, sandboxId: string) =>
        records.find((record) => record.sandboxId === sandboxId) ?? null,
      list: async () => records,
      removeAllForAccount: async () => 0,
    },
  } as unknown as Storage;
}

export function otherMachineExecutorConfig(
  overrides: Partial<SandboxExecutorConfig> = {},
): SandboxExecutorConfig {
  return machineExecutorConfig({
    controlPlane: {
      accountId: MACHINE_ACCOUNT_ID,
      sandboxConfigId: OTHER_MACHINE_SANDBOX_ID,
      name: "other-mac",
      specs: { vcpu: 0, memoryMb: 0, storageGb: 0 },
    },
    ...overrides,
  });
}

export function startMachineCore(): Bun.Server<MachineSocketData> {
  return Bun.serve<MachineSocketData>({
    port: 0,
    fetch: (request, bunServer) =>
      isMachineUpgrade(request)
        ? upgradeMachineSocket(request, bunServer)
        : new Response("not found", { status: 404 }),
    websocket: machineWebSocketHandler,
  });
}

export async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
