"use client";

import { useCanvasFrames } from "@/app/components/canvas/CanvasFramesContext";
import { useInfraAnalysis } from "@/app/components/canvas/InfraAnalysisContext";
import { BaseNode, type BaseNodeData } from "@/app/components/node/BaseNode";
import {
  ResourceChip,
  type ChipStatus,
} from "@/app/components/node/ResourceChip";
import type { WorkspaceSandboxState } from "@/app/lib/canvasRuntimeRefs";
import { workspaceMemberStatus } from "@/app/lib/memberStatus";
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
        details={status?.text}
        expanded={expanded}
        icon={<FolderOpen className="size-3.5" />}
        label={nodeData.label}
        managedBy={nodeData.managedBy}
        mountable={true}
        nodeId={id}
        nodeType="workspace"
        status={expanded ? undefined : status}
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

function workspaceChipStatus(
  state: WorkspaceSandboxState | undefined,
  sharedCount: number,
): ChipStatus | undefined {
  const shared = sharedCount > 1 ? `shared ×${sharedCount}` : undefined;
  if (!state) return shared ? { text: shared } : undefined;
  const status = workspaceMemberStatus(state);
  if (!status || state.kind === "readonly") {
    return {
      color: status?.color,
      text: [status?.label, shared].filter(Boolean).join(" · "),
    };
  }

  return {
    color: status.color,
    text: [`↳ ${workspaceStateText(state.kind, state.sandboxLabels)}`, shared]
      .filter(Boolean)
      .join(" · "),
    title: state.sandboxLabels.join(", "),
  };
}
