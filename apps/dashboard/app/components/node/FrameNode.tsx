"use client";

import {
  useCanvasFrames,
  type CanvasFramesValue,
} from "@/app/components/canvas/CanvasFramesContext";
import { useInfraAnalysis } from "@/app/components/canvas/InfraAnalysisContext";
import type { BaseNodeData } from "@/app/components/node/BaseNode";
import { useNow } from "@/app/hooks/useNow";
import type { FrameNodeType } from "@/app/lib/canvasFrameNodes";
import { FRAME_PADDING } from "@broods/convex/model/canvasFrames";
import type { CanvasInfraAnalysis } from "@/app/lib/canvasRuntimeRefs";
import { machineStateByName } from "@/app/lib/machineConnection";
import {
  mcpMemberStatus,
  sandboxMemberStatus,
  summarizeMembers,
  workspaceMemberStatus,
  type MemberStatus,
} from "@/app/lib/memberStatus";
import { cn } from "@/app/lib/utils";
import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { ChevronDown, ChevronRight } from "lucide-react";

const HANDLE_CLASS = "bg-transparent! w-2.5! h-2.5! border-transparent!";

/**
 * Expanded, only the box and header: member chips render themselves inside. Drop growth and
 * chip slides are the frame's own transitions, so nothing here animates by hand.
 */
export function FrameNode({
  id,
  data,
}: NodeProps<FrameNodeType>): React.JSX.Element {
  const { collapsed, drop, frame, members } = data;
  const frames = useCanvasFrames();
  const infraAnalysis = useInfraAnalysis();
  const now = useNow();
  const summary = summarizeMembers(
    members.map((member) => memberStatus(member, frames, infraAnalysis, now)),
  );
  const Chevron = collapsed ? ChevronRight : ChevronDown;

  return (
    <div
      data-slot="canvas-frame"
      data-collapsed={collapsed}
      className={cn(
        "relative flex size-full flex-col rounded-md border",
        collapsed
          ? "border-border bg-card hover:border-foreground/25"
          : "border-dashed border-muted-foreground/45 bg-transparent hover:border-muted-foreground/70",
        drop !== undefined && "border-canvas-mount",
      )}
    >
      {drop?.slotY != null && (
        <div
          data-slot="frame-drop-slot"
          // h-11 w-44 = FRAME_CHIP_HEIGHT × FRAME_CHIP_WIDTH; the chip under it keeps the clicks.
          className="pointer-events-none absolute top-(--drop-slot-y) left-(--drop-slot-x) h-11 w-44 rounded-md border border-dashed border-canvas-mount bg-canvas-mount/10"
          style={{
            "--drop-slot-x": `${FRAME_PADDING}px`,
            "--drop-slot-y": `${drop.slotY}px`,
          }}
        />
      )}
      {/* Bundle edges land on top; mount and runs-on edges move to the sides when collapsed. */}
      <Handle
        id="top"
        type="target"
        position={Position.Top}
        isConnectable={false}
        className={HANDLE_CLASS}
      />
      <Handle
        id="left"
        type="source"
        position={Position.Left}
        isConnectable={false}
        className={HANDLE_CLASS}
      />
      <Handle
        id="right"
        type="source"
        position={Position.Right}
        isConnectable={false}
        className={HANDLE_CLASS}
      />
      <div className="flex h-7 shrink-0 cursor-pointer items-center gap-1.5 px-2.5 text-2xs text-muted-foreground">
        <span className="min-w-0 truncate">{frame.label}</span>
        <span className="ml-auto tabular-nums">{members.length}</span>
        <button
          type="button"
          aria-label={
            collapsed ? `Expand ${frame.label}` : `Collapse ${frame.label}`
          }
          aria-expanded={!collapsed}
          className="nodrag -mr-1.5 flex size-6 shrink-0 cursor-pointer items-center justify-center hover:text-foreground"
          onClick={(event) => {
            // Toggling is not a focus click on the frame.
            event.stopPropagation();
            frames.onToggleFrame(id);
          }}
        >
          <Chevron className="size-3.5" />
        </button>
      </div>
      {collapsed && (
        <>
          <div className="truncate px-2.5 text-2xs text-muted-foreground">
            {members
              .map((member) => (member.data as BaseNodeData).label)
              .join(", ")}
          </div>
          {summary && (
            <div className="mt-auto flex items-center gap-1.5 px-2.5 pb-2 text-2xs text-muted-foreground">
              <span
                data-slot="frame-status"
                className={cn("size-1.5 shrink-0 rounded-full", summary.color)}
              />
              <span className="truncate">{summary.text}</span>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function memberStatus(
  member: Node,
  frames: CanvasFramesValue,
  infraAnalysis: CanvasInfraAnalysis,
  now: number,
): MemberStatus | null {
  const data = member.data as BaseNodeData;
  if (member.type === "mcp") {
    const server = frames.mcpServers.get(member.id);
    const machine = server?.sandbox
      ? machineStateByName(frames.machineConnections, server.sandbox, now)
      : undefined;

    return mcpMemberStatus(server, machine);
  }
  if (member.type === "workspace") {
    return workspaceMemberStatus(
      infraAnalysis.workspaceStates[member.id],
      data.config,
    );
  }

  return sandboxMemberStatus(
    data.config?.provider === "machine"
      ? machineStateByName(frames.machineConnections, data.label, now)
      : undefined,
  );
}
