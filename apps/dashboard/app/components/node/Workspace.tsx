"use client";

import { useCanvasFrames } from "@/app/components/canvas/CanvasFramesContext";
import { useInfraAnalysis } from "@/app/components/canvas/InfraAnalysisContext";
import { BaseNode, type BaseNodeData } from "@/app/components/node/BaseNode";
import {
  ResourceChip,
  type ChipStatus,
} from "@/app/components/node/ResourceChip";
import type { WorkspaceSandboxState } from "@/app/lib/canvasRuntimeRefs";
import { statusConfig, workspaceMemberStatus } from "@/app/lib/memberStatus";
import { workspaceStateText } from "@broods/convex/model/canvasLayout";
import type { NodeProps } from "@xyflow/react";
import { FolderOpen } from "lucide-react";

export function WorkspaceNode({
  id,
  data,
  parentId,
}: NodeProps): React.JSX.Element {
  const nodeData = data as BaseNodeData;
  const expandedMemberId = useCanvasFrames().expandedMemberId;
  const infraAnalysis = useInfraAnalysis();
  const state = infraAnalysis.workspaceStates[id];
  const sharedCount = infraAnalysis.agentRefCounts[id] ?? 0;
  const status = workspaceChipStatus(state, sharedCount);

  if (parentId !== undefined) {
    const expanded = expandedMemberId === id;

    return (
      <ResourceChip
        details={status.text}
        expanded={expanded}
        icon={<FolderOpen className="size-3.5" />}
        label={nodeData.label}
        mountable={true}
        nodeId={id}
        nodeType="workspace"
        status={expanded ? runStatus(nodeData) : status}
      />
    );
  }

  return (
    <BaseNode
      id={id}
      nodeType="workspace"
      data={nodeData}
      icon={<FolderOpen className="size-3.5" />}
      showSideHandles={true}
    />
  );
}

// The details line already says mounted, inherited or read-only: show only the run state.
function runStatus(data: BaseNodeData): ChipStatus {
  const config = statusConfig[data.status ?? "idle"];

  return { color: config.color, text: config.text };
}

function workspaceChipStatus(
  state: WorkspaceSandboxState | undefined,
  sharedCount: number,
): ChipStatus {
  const status = workspaceMemberStatus(state);
  const shared = sharedCount > 1 ? ` · shared ×${sharedCount}` : "";
  if (!state || state.kind === "readonly") {
    return { color: status.color, text: `${status.label}${shared}` };
  }

  return {
    color: status.color,
    text: `↳ ${workspaceStateText(state.kind, state.sandboxLabels)}${shared}`,
    title: state.sandboxLabels.join(", "),
  };
}
