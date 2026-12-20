import { subdirectoryParts } from "@broods/convex/model/agentRules";
import {
  sandboxHoldsWorkspace,
  SHELL_ONLY_SANDBOX_PROVIDERS,
  WORKSPACE_SANDBOX_HINT,
} from "@broods/convex/model/sandboxProviders";
import { assertNoRetiredOptions } from "@broods/convex/model/sandboxRules";
import type {
  AgentConfig,
  AgentWorkspaceRef,
  ChannelPartition,
} from "./domain/agent-config.ts";
import type {
  SandboxConfig,
  SandboxConfigRecord,
  SandboxWorkspaceMount,
} from "./domain/sandbox-config.ts";
import type {
  WorkspaceIsolation,
  WorkspaceRuntimeConfig,
  WorkspaceStorageConfig,
} from "./domain/workspace-config.ts";
import {
  agentNamespaceFolder,
  normalizeFilesystemNamespace,
} from "./runtime-keys.ts";
import { resolveSandboxLifecycle } from "./sandbox.ts";
import {
  resolveSandboxSpecs,
  type SandboxControlPlane,
} from "./sandbox-sizes.ts";
import { getStorage } from "./storage.ts";

const USER_PARTITION_ALIAS = "users";

export type WorkspaceSandboxConfig = SandboxConfig & {
  storage?: WorkspaceStorageConfig;
  mount?: SandboxWorkspaceMount;
  controlPlane?: SandboxControlPlane;
};

export interface ResolvedWorkspace {
  name: string;
  workspaceId: string;
  namespace: string;
  description?: string;
  config: WorkspaceRuntimeConfig;
  // Unset: the workspace is read-only (no write, edit, grep or bash).
  sandbox?: WorkspaceSandboxConfig;
  // The disk directory this attach sees as its root, `/a/b`.
  subdirectory?: string;
}

export interface ResolvedAgentSandbox {
  name: string;
  description?: string;
  sandbox: WorkspaceSandboxConfig;
}

// In both lists the first entry is the default.
export interface ResolvedAgentRuntime {
  sandboxes: ResolvedAgentSandbox[];
  workspaces: ResolvedWorkspace[];
}

export interface WorkspaceIsolationScope {
  agentId?: string;
  channelName?: string;
  channelScopeKey?: string;
  conversationKey?: string;
  partition?: ChannelPartition;
  /** A user-token conversation (`bsu:`): its folder, never the root, whatever the isolation. */
  userConversationKey?: string;
}

export interface AgentRuntimeIdentity {
  accountId?: string;
  agentId?: string;
}

interface LoadedSandbox {
  record: SandboxConfigRecord;
  sandbox: WorkspaceSandboxConfig;
}

// Account cleanup asks this too, so the machine it releases is the one reserved.
export function agentSandboxReservation(
  sandbox: WorkspaceSandboxConfig,
  accountId: string | undefined,
  agentId: string | undefined,
  sandboxId: string,
): string | undefined {
  if (sandbox.persistent !== true || !accountId) {
    return undefined;
  }
  const pinned = sandbox.options?.reservationKey;
  if (typeof pinned === "string" && pinned.trim().length > 0) {
    return pinnedSandboxReservationKey(accountId, pinned.trim());
  }
  if (!agentId) {
    return undefined;
  }

  return agentSandboxReservationKey(accountId, agentId, sandboxId);
}

export function agentSandboxReservationKey(
  accountId: string,
  agentId: string,
  sandboxId: string,
): string {
  return normalizeFilesystemNamespace(`${accountId}:${agentId}:${sandboxId}`);
}

export function isolatedWorkspaceNamespace(
  baseNamespace: string,
  isolation: WorkspaceIsolation | undefined,
  scope: WorkspaceIsolationScope = {},
): string {
  if (!scope.userConversationKey)
    return sharedWorkspaceNamespace(baseNamespace, isolation, scope);
  // The user folder is already one conversation's, so its subagents share it; only an
  // agent folder still splits it.
  const namespace =
    isolation === "agent"
      ? sharedWorkspaceNamespace(baseNamespace, isolation, scope)
      : baseNamespace;

  return `${namespace}/${USER_PARTITION_ALIAS}/${normalizeFilesystemNamespace(scope.userConversationKey)}`;
}

// The registry is keyed by reservation key alone, so unscoped pinned text could
// reconnect to another account's reserved machine.
export function pinnedSandboxReservationKey(
  accountId: string,
  reservationKey: string,
): string {
  return normalizeFilesystemNamespace(`${accountId}:pinned:${reservationKey}`);
}

export async function resolveAgentRuntime(
  agentConfig: AgentConfig,
  identity: AgentRuntimeIdentity,
  isolationScope: WorkspaceIsolationScope = {},
): Promise<ResolvedAgentRuntime> {
  const accountId = identity.accountId;
  const storage = getStorage();
  const sandboxCache = new Map<string, Promise<LoadedSandbox>>();

  // Workspaces inheriting the default take the unreserved copy and reserve on their namespace.
  async function loadAgentSandbox(
    sandboxId: string,
  ): Promise<ResolvedAgentSandbox> {
    const loaded = await loadSandbox(sandboxId);
    const plane = loaded.sandbox.controlPlane;

    return {
      name: loaded.record.name,
      ...(loaded.record.description
        ? { description: loaded.record.description }
        : {}),
      sandbox: reservedAgentSandbox(
        loaded.sandbox.provider === "machine" && plane && identity.agentId
          ? {
              ...loaded.sandbox,
              controlPlane: { ...plane, agentId: identity.agentId },
            }
          : loaded.sandbox,
        accountId,
        identity.agentId,
        sandboxId,
        isolationScope.userConversationKey,
      ),
    };
  }

  function loadSandbox(sandboxId: string): Promise<LoadedSandbox> {
    if (!accountId) {
      throw new Error("Cannot resolve sandbox reference without an account");
    }
    const cached = sandboxCache.get(sandboxId);
    if (cached) {
      return cached;
    }
    const loading = storage.sandboxConfigs
      .getById(accountId, sandboxId)
      .then((record): LoadedSandbox => {
        if (!record) {
          throw new Error(`Referenced sandbox not found: ${sandboxId}`);
        }
        // Write-time validation misses rows stored before `snapshot` replaced these.
        assertNoRetiredOptions(
          record.config.provider,
          record.config.options ?? {},
        );

        return {
          record: record,
          sandbox: {
            ...record.config,
            controlPlane: sandboxControlPlane(accountId, record),
          },
        };
      });
    sandboxCache.set(sandboxId, loading);

    return loading;
  }

  async function loadWorkspaces(
    defaultSandboxId: string | undefined,
  ): Promise<ResolvedWorkspace[]> {
    const refs = agentConfig.workspaces ?? [];
    if (refs.length === 0) return [];
    if (!accountId) {
      throw new Error("Cannot resolve workspace reference without an account");
    }
    const [defaultSandbox, loadedRefs] = await Promise.all([
      defaultSandboxId
        ? loadSandbox(defaultSandboxId).then((loaded) => loaded.sandbox)
        : Promise.resolve(undefined),
      Promise.all(
        refs.map(async (ref) => {
          const [record, customSandbox] = await Promise.all([
            storage.workspaceConfigs.getById(accountId, ref.workspaceId),
            typeof ref.sandbox === "string" && ref.sandbox.length > 0
              ? loadSandbox(ref.sandbox).then((loaded) => loaded.sandbox)
              : Promise.resolve(undefined),
          ]);

          return {
            ref: ref,
            record: record,
            customSandbox: customSandbox,
          };
        }),
      ),
    ]);
    const workspaces: ResolvedWorkspace[] = [];
    for (const { ref, record, customSandbox } of loadedRefs) {
      if (!record) {
        throw new Error(
          `Referenced workspace not found: ${ref.workspaceId} (as "${ref.name}")`,
        );
      }
      const effectiveSandbox: WorkspaceSandboxConfig | undefined =
        ref.sandbox === null
          ? undefined
          : typeof ref.sandbox === "string" && ref.sandbox.length > 0
            ? customSandbox
            : defaultSandbox;
      assertSandboxReachesWorkspace(ref.name, effectiveSandbox);
      const mount = attachMount(ref, effectiveSandbox);
      const subdirectory = mount.root;
      workspaces.push({
        name: ref.name,
        workspaceId: ref.workspaceId,
        namespace: isolatedWorkspaceNamespace(
          workspaceNamespace(accountId, ref.workspaceId),
          record.config.isolation,
          { ...isolationScope, agentId: identity.agentId },
        ),
        ...(record.description ? { description: record.description } : {}),
        config: record.config,
        ...(effectiveSandbox
          ? {
              sandbox: {
                ...effectiveSandbox,
                ...(record.config.storage
                  ? { storage: record.config.storage }
                  : {}),
                ...(Object.keys(mount).length > 0 ? { mount: mount } : {}),
              },
            }
          : {}),
        ...(subdirectory ? { subdirectory: subdirectory } : {}),
      });
    }

    return workspaces;
  }

  const sandboxIds = agentConfig.sandboxes ?? [];
  const [sandboxes, workspaces] = await Promise.all([
    Promise.all(sandboxIds.map(loadAgentSandbox)),
    loadWorkspaces(sandboxIds[0]),
  ]);
  assertDistinctSandboxNames(sandboxes);

  return {
    sandboxes: sandboxes,
    workspaces: workspaces,
  };
}

// Unmetered and outside the plan budget. Mirrors each executor's credential pick: its own
// key wins over the platform env, and a blank one falls back to the platform's.
export function runsOnOwnCredentials(config: SandboxConfig): boolean {
  const options = config.options ?? {};
  const has = (key: string): boolean => {
    const value = options[key];

    return typeof value === "string" && value.trim() !== "";
  };
  switch (config.provider) {
    case "daytona":
    case "e2b":
      return has("apiKey");
    case "vercel":
      return has("token");
    case "sandbox":
      return has("workdirUrl");
    case "machine":
    case "custom":
      return true;
    case "cloudflare":
    case "worker":
    case "lambda":
      return false;
  }
}

export function workspaceNamespace(
  accountId: string | undefined,
  workspaceId: string,
): string {
  const scope = accountId ? `${accountId}:${workspaceId}` : workspaceId;

  return normalizeFilesystemNamespace(scope);
}

// The CLI sync's rule, held here so an API-made config cannot skip it. A fallback must mount too.
function assertSandboxReachesWorkspace(
  workspaceName: string,
  sandbox: WorkspaceSandboxConfig | undefined,
): void {
  if (!sandbox) return;
  const unmountable = !sandboxHoldsWorkspace(sandbox)
    ? sandbox.provider
    : sandbox.fallbackProvider &&
        !sandboxHoldsWorkspace({ provider: sandbox.fallbackProvider })
      ? sandbox.fallbackProvider
      : undefined;
  if (unmountable)
    throw new Error(
      `Workspace "${workspaceName}" cannot run on a ${unmountable} sandbox: ${WORKSPACE_SANDBOX_HINT}`,
    );
}

function assertDistinctSandboxNames(sandboxes: ResolvedAgentSandbox[]): void {
  const seen = new Set<string>();
  for (const entry of sandboxes) {
    if (seen.has(entry.name)) {
      throw new Error(
        `Sandbox "${entry.name}" is attached twice; bash picks a sandbox by name`,
      );
    }
    seen.add(entry.name);
  }
}

// A pinned key is the owner's choice to share; otherwise each user conversation gets its own.
function reservedAgentSandbox(
  sandbox: WorkspaceSandboxConfig,
  accountId: string | undefined,
  agentId: string | undefined,
  sandboxId: string,
  userConversationKey: string | undefined,
): WorkspaceSandboxConfig {
  const agentKey = agentSandboxReservation(
    sandbox,
    accountId,
    agentId,
    sandboxId,
  );
  const pinned = sandbox.options?.reservationKey;
  const reservationKey =
    agentKey &&
    userConversationKey &&
    !(typeof pinned === "string" && pinned.trim().length > 0)
      ? normalizeFilesystemNamespace(`${agentKey}:${userConversationKey}`)
      : agentKey;
  if (!reservationKey || reservationKey === sandbox.options?.reservationKey) {
    return sandbox;
  }

  return {
    ...sandbox,
    options: {
      ...sandbox.options,
      reservationKey: reservationKey,
    },
  };
}

export function sandboxControlPlane(
  accountId: string,
  record: SandboxConfigRecord,
): SandboxControlPlane {
  const { idleTimeoutSeconds } = resolveSandboxLifecycle(
    record.config.lifecycle,
  );
  const ingressPorts = (record.config.services ?? []).flatMap((service) =>
    service.ingress && service.port ? [service.port] : [],
  );

  return {
    accountId: accountId,
    ...(record.projectId ? { projectId: record.projectId } : {}),
    ...(record.stageId ? { stageId: record.stageId } : {}),
    sandboxConfigId: record.sandboxId,
    name: record.name,
    specs: resolveSandboxSpecs({
      provider: record.config.provider,
      size: record.config.size,
      options: record.config.options,
    }),
    ...(record.config.snapshot ? { snapshotId: record.config.snapshot } : {}),
    ...(record.config.network ? { egress: record.config.network.mode } : {}),
    ...(record.config.permissionMode
      ? { permissionMode: record.config.permissionMode }
      : {}),
    ...(runsOnOwnCredentials(record.config) ? { ownCredentials: true } : {}),
    idleTimeoutSeconds: idleTimeoutSeconds,
    // The reservation then expires once idle, and the sandbox sweep terminates it.
    ...(record.config.lifecycle?.onTimeout === "terminate"
      ? { releaseAfterIdleSeconds: idleTimeoutSeconds }
      : {}),
    ...(ingressPorts.length ? { ingressPorts: ingressPorts } : {}),
  };
}

// A subdirectory only a mounted sandbox confines: core would read the whole disk.
function attachMount(
  ref: AgentWorkspaceRef,
  sandbox: WorkspaceSandboxConfig | undefined,
): SandboxWorkspaceMount {
  const root = ref.subdirectory
    ? `/${(subdirectoryParts(ref.subdirectory) ?? []).join("/")}`
    : undefined;
  if (root && (!sandbox || SHELL_ONLY_SANDBOX_PROVIDERS.has(sandbox.provider)))
    throw new Error(
      `Workspace "${ref.name}" sets a subdirectory, which only a mounted sandbox confines; this attach is read by core on the whole disk`,
    );

  return {
    ...(ref.path ? { path: ref.path } : {}),
    ...(root ? { root: root } : {}),
  };
}

function sharedWorkspaceNamespace(
  baseNamespace: string,
  isolation: WorkspaceIsolation | undefined,
  scope: WorkspaceIsolationScope,
): string {
  if (isolation === undefined) {
    return baseNamespace;
  }
  if (isolation === "agent") {
    if (!scope.agentId) {
      throw new Error('Workspace isolation "agent" requires an agent identity');
    }

    return `${baseNamespace}/${agentNamespaceFolder(scope.agentId)}`;
  }

  const partition = scope.partition;
  if (!partition) {
    if (!scope.channelName) {
      return baseNamespace;
    }
    throw new Error(
      "Workspace isolation requires the active channel to define partition",
    );
  }

  if (partition.by === "shared") {
    return baseNamespace;
  }

  const conversationKey = scope.conversationKey ?? scope.channelScopeKey;
  if (!conversationKey) {
    throw new Error(
      "Conversation workspace isolation requires an active conversation key",
    );
  }

  return `${baseNamespace}/${partition.alias}/${normalizeFilesystemNamespace(conversationKey)}`;
}
