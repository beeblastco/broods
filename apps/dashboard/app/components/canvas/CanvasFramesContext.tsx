"use client";

import type { StageMcpServer } from "@/app/lib/canvasFrameNodes";
import type { WorkspaceMountTarget } from "@/app/lib/canvasFrameEdits";
import type { StageDeploy } from "@/app/lib/deploys";
import type { MachineConnection } from "@/app/lib/machineConnection";
import type { RunHour } from "@/app/components/RunStrip";
import type { AgentCanvasBadge } from "@broods/convex/model/agentConfigCodec";
import type { Doc, Id } from "@broods/convex/_generated/dataModel";
import { createContext, useContext } from "react";

export interface AgentRuns {
  hours: readonly RunHour[];
  lastFinishedAt: number | null;
}

/** Finished runs of the last 24 hours. */
export type AgentRunsValue = ReadonlyMap<Id<"agentConfigs">, AgentRuns>;

/** A cloud sandbox's machines on this stage, by sandbox config id. */
export type SandboxInstancesValue = ReadonlyMap<
  string,
  readonly Doc<"sandboxInstances">[]
>;

export type CanvasFramesValue = {
  agentBadges:
    | Readonly<Record<Id<"agentConfigs">, AgentCanvasBadge>>
    | undefined;
  canWrite: boolean;
  /** The newest deploy that worked and changed this card's resource. */
  lastDeployOf?: (kind: string, name: string) => StageDeploy | undefined;
  expandedMemberId: string | null;
  machineConnections: readonly MachineConnection[] | undefined;
  mcpServers: ReadonlyMap<string, StageMcpServer>;
  /** Read on open, not held here: the rows depend on every edge, which a drag rewrites. */
  mountTargetsOf: (workspaceId: string) => WorkspaceMountTarget[];
  onSetWorkspaceMount: (
    workspaceId: string,
    target: WorkspaceMountTarget,
  ) => void;
  /** Opens the deploy list on the deploys that changed one resource. */
  onOpenDeploys?: (resource: { kind: string; name: string }) => void;
  onRenameNode?: (nodeId: string, label: string) => void;
  /** Opens (an id) or closes (null) the inline name field on one card. */
  onRenaming?: (nodeId: string | null) => void;
  onToggleFrame: (frameId: string) => void;
  renamingNodeId?: string | null;
  /** 1-based place in `sandboxes`, only where all of a sandbox's agents agree. */
  sandboxOrderNumbers: ReadonlyMap<string, number>;
  workspaceOnlySandboxIds: ReadonlySet<string>;
};

const EMPTY_VALUE: CanvasFramesValue = {
  agentBadges: undefined,
  canWrite: false,
  expandedMemberId: null,
  machineConnections: undefined,
  mcpServers: new Map(),
  mountTargetsOf: () => [],
  onSetWorkspaceMount: () => {},
  onToggleFrame: () => {},
  sandboxOrderNumbers: new Map(),
  workspaceOnlySandboxIds: new Set(),
};

const CanvasFramesContext = createContext<CanvasFramesValue>(EMPTY_VALUE);

// Apart from the frames: a finished run must redraw agent cards only.
const AgentRunsContext = createContext<AgentRunsValue | null>(null);

// Apart from the frames too: a machine reports in on every command it runs.
const SandboxInstancesContext = createContext<SandboxInstancesValue | null>(
  null,
);

export const AgentRunsProvider = AgentRunsContext.Provider;

export const CanvasFramesProvider = CanvasFramesContext.Provider;

export const SandboxInstancesProvider = SandboxInstancesContext.Provider;

export function useAgentRuns(): AgentRunsValue | null {
  return useContext(AgentRunsContext);
}

export function useCanvasFrames(): CanvasFramesValue {
  return useContext(CanvasFramesContext);
}

/** Null until the stage's machines have loaded. */
export function useSandboxInstances(): SandboxInstancesValue | null {
  return useContext(SandboxInstancesContext);
}
