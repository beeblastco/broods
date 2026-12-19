import type {
  WorkspaceConfig,
  WorkspaceStorageConfig as StoredWorkspaceStorageConfig,
} from "@broods/convex/model/workspaceRules";

export type { WorkspaceIsolation } from "@broods/convex/model/workspaceIsolation";
export type { WorkspaceConfig } from "@broods/convex/model/workspaceRules";

// `owner` is stamped on load (shared/convex/storage.ts), never stored or accepted: an own-bucket
// disk sends it to Convex to mint scoped R2 credentials or fetch the account's external id.
export type WorkspaceStorageConfig = StoredWorkspaceStorageConfig & {
  owner?: { accountId: string; workspaceId: string };
};

export type WorkspaceRuntimeConfig = Omit<WorkspaceConfig, "storage"> & {
  storage: WorkspaceStorageConfig;
};

export interface WorkspaceConfigRecord {
  accountId: string;
  workspaceId: string;
  name: string;
  description?: string;
  config: WorkspaceRuntimeConfig;
  createdAt: string;
  updatedAt: string;
}

export function workspaceGuidanceEnabled(
  config: WorkspaceConfig | undefined,
): boolean {
  return config?.harness?.workspace?.enabled !== false;
}

export function workspaceCheckpointsEachTurn(
  config: WorkspaceConfig | undefined,
): boolean {
  return config?.checkpoints?.eachTurn === true;
}

export function workspaceCheckpointTool(
  config: WorkspaceConfig | undefined,
): boolean {
  return config?.checkpoints?.tool === true;
}

export function workspaceSearchTool(
  config: WorkspaceConfig | undefined,
): boolean {
  return config?.search !== undefined;
}

export function workspaceMemoryHarnessEnabled(
  config: WorkspaceConfig | undefined,
): boolean {
  return config?.harness?.memory?.enabled !== false;
}
