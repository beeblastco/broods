"use client";

import { useNow } from "@/app/hooks/useNow";
import type { StageDeploy } from "@/app/lib/deploys";
import { relativeTime } from "@/app/(main)/[projectId]/sandbox/components/sandboxFormat";
import { useCanvasFrames } from "@/app/components/canvas/CanvasFramesContext";
import { useInfraAnalysis } from "@/app/components/canvas/InfraAnalysisContext";
import { isCodeManagedOwner } from "@/app/components/canvas/edgeOwnership";
import { CodeManagedLock } from "@/app/components/CodeManagedLock";
import { DitherAvatarSVG } from "@/app/components/DitherAvatar";
import { RunCount, RunStrip, type RunHour } from "@/app/components/RunStrip";
import { InlineEdit } from "@/app/components/ui/inline-edit";
import { formatDateTime } from "@/app/lib/formatTime";
import type { WorkspaceSandboxState } from "@/app/lib/canvasRuntimeRefs";
import {
  nodeStatus,
  type AgentReadiness,
  type StatusLabel,
} from "@/app/lib/memberStatus";
import { observeResize } from "@/app/lib/observeResize";
import { cn } from "@/app/lib/utils";
import type { FrameSlot } from "@broods/convex/model/canvasFrames";
import {
  CARD_STATUS_ROW,
  NODE_HEIGHT,
  workspaceStateText,
} from "@broods/convex/model/canvasLayout";
import { Handle, Position, useConnection, useStore } from "@xyflow/react";
import { Globe, Slash } from "lucide-react";
import { useCallback, useState } from "react";

export type BaseNodeData = {
  label: string;
  status?: "running" | "idle" | "error";
  agentConfigId?: string;
  resourceId?: string;
  managedBy?: string;
  mountName?: string;
  description?: string;
  config?: Record<string, unknown>;
  properties?: { color: string };
  ungrouped?: boolean;
  frameSlot?: FrameSlot;
  /** Set by the CLI (a `sandbox: null` ref); analysis prefers it over the inferred state. */
  readOnly?: boolean;
  /** A dock proposal removes this node; `failed` once its deploy failed. */
  proposal?: "failed" | "remove";
};

// A node a dock proposal removes: dimmed and dashed, red once the deploy failed.
const REMOVED_BORDER: Record<NonNullable<BaseNodeData["proposal"]>, string> = {
  failed: "border-dashed border-destructive opacity-50",
  remove: "border-dashed border-muted-foreground opacity-50",
};

const STATE_TEXT_TONE: Record<WorkspaceSandboxState["kind"], string> = {
  inherited: "text-muted-foreground",
  override: "text-canvas-mount/90",
  readonly: "text-muted-foreground",
};

// Rounded here, so a node renders on a visible size change, not on every zoom frame.
const scaleSelector = (state: {
  transform: [number, number, number];
}): number =>
  Math.round(
    Math.min(Math.max(1 / Math.sqrt(state.transform[2]), 0.9), 1.2) * 100,
  ) / 100;

export function BaseNode({
  id,
  nodeType,
  data,
  icon,
  agentReadiness,
  liveStatus,
  subtitle,
  featureRows,
  runs,
  showSideHandles,
}: {
  id: string;
  nodeType: string;
  data: BaseNodeData;
  icon: React.ReactNode;
  agentReadiness?: AgentReadiness;
  liveStatus?: StatusLabel;
  subtitle?: React.ReactNode;
  featureRows?: { key: string; icon?: React.ReactNode; label: string }[];
  /** An agent's finished runs of the last 24 hours, drawn beside its status. */
  runs?: {
    hours: readonly RunHour[];
    since: number;
    lastFinishedAt: number | null;
  };
  showSideHandles?: boolean;
}): React.JSX.Element {
  const scale = useStore(scaleSelector);
  const {
    canWrite,
    lastDeployOf,
    onOpenDeploys,
    onRenameNode,
    onRenaming,
    renamingNodeId,
  } = useCanvasFrames();
  const lastDeploy = lastDeployOf?.(nodeType, data.label);
  const renaming = renamingNodeId === id;

  const sideHandlesConnectable = useSideHandlesConnectable(nodeType);

  const infraAnalysis = useInfraAnalysis();
  const workspaceState =
    nodeType === "workspace" ? infraAnalysis.workspaceStates[id] : undefined;
  const sharedAgentCount =
    nodeType === "workspace" || nodeType === "sandbox"
      ? (infraAnalysis.agentRefCounts[id] ?? 0)
      : 0;

  // A transform reserves no space: measure the unscaled header, reserve height * scale.
  const [contentHeight, setContentHeight] = useState<number | null>(null);
  const measureContent = useCallback(
    (el: HTMLDivElement | null) =>
      el
        ? observeResize(el, () => setContentHeight(el.offsetHeight))
        : undefined,
    [],
  );

  // From the shared traversal: a per-node graph walk ran on every ReactFlow update.
  const isConnectedToAgent =
    nodeType === "agent" || (infraAnalysis.connectedToAgent[id] ?? false);

  const status = nodeStatus({
    agentReadiness: agentReadiness,
    connectedToAgent: isConnectedToAgent,
    live: liveStatus,
    nodeType: nodeType,
  });
  const showNetwork =
    nodeType === "agent" ||
    (nodeType === "sandbox" && data.config?.provider !== "machine");

  const borderClass = data.proposal
    ? REMOVED_BORDER[data.proposal]
    : "border-border hover:border-foreground/25";
  const stateText = stateLine(workspaceState);
  const details: Array<{ key: string; part: React.ReactNode }> = [
    { key: "subtitle", part: subtitle },
    ...(featureRows ?? []).map((row) => ({
      key: `feature:${row.key}`,
      part: row.icon ? (
        <>
          {row.icon} {row.label}
        </>
      ) : (
        row.label
      ),
    })),
    {
      key: "state",
      part:
        workspaceState && stateText !== null ? (
          <span className={STATE_TEXT_TONE[workspaceState.kind]}>
            {stateText}
          </span>
        ) : null,
    },
    {
      key: "shared",
      part: sharedAgentCount >= 2 ? `shared ×${sharedAgentCount}` : null,
    },
    {
      key: "ungrouped",
      part: data.ungrouped === true ? "out of group" : null,
    },
  ].filter(({ part }) => part !== undefined && part !== null);
  // With activity, reserve 20px for runs and 32px for status inside the border.
  const headerRoom = NODE_HEIGHT - 2 - (runs ? 20 + 32 : CARD_STATUS_ROW);
  const headerScale = contentHeight
    ? Math.min(scale, headerRoom / contentHeight)
    : scale;

  return (
    <div
      data-slot="card"
      data-min-height={NODE_HEIGHT}
      className={`relative w-44 h-(--card-height) flex flex-col rounded-md border bg-card transition duration-200 hover:shadow-md ${borderClass}`}
      style={{ "--card-height": `${NODE_HEIGHT}px` }}
    >
      {/* Keeps its id: xyflow previews an id-less handle's snap at the first one, a side. */}
      <Handle
        id="top"
        type="target"
        position={Position.Top}
        isConnectableStart={false}
        className="bg-transparent! w-2.5! h-2.5! border-transparent!"
      />

      {/* Before the side handles: xyflow lands a handle-less edge on the first source. */}
      {nodeType === "agent" && (
        <Handle
          type="source"
          position={Position.Bottom}
          isConnectableEnd={false}
          className="bg-transparent! w-2.5! h-2.5! border-transparent!"
        />
      )}

      {showSideHandles && (
        <>
          {/* top-12 is SIDE_HANDLE_TOP (canvasEdgeRoutes.ts); MCP sides only anchor runs-on. */}
          <Handle
            id="left"
            type="source"
            position={Position.Left}
            isConnectable={nodeType !== "mcp"}
            isConnectableEnd={sideHandlesConnectable}
            className="top-12! bg-transparent! w-2.5! h-2.5! border-transparent!"
          />
          <Handle
            id="right"
            type="source"
            position={Position.Right}
            isConnectable={nodeType !== "mcp"}
            isConnectableEnd={sideHandlesConnectable}
            className="top-12! bg-transparent! w-2.5! h-2.5! border-transparent!"
          />
        </>
      )}

      <div
        className="h-(--content-height)"
        style={{
          "--content-height":
            contentHeight != null
              ? `${contentHeight * headerScale}px`
              : undefined,
        }}
      >
        <div
          ref={measureContent}
          data-slot="card-header"
          className={cn(
            "px-3 origin-top-left scale-(--node-scale) w-(--content-width)",
            runs ? "pt-2" : "pt-2.5",
          )}
          style={{
            "--content-width": `${100 / headerScale}%`,
            "--node-scale": headerScale,
          }}
        >
          <div
            className={cn(
              "flex items-center gap-1.5 min-w-0 text-xs font-medium",
              renaming && "nodrag nopan",
            )}
          >
            {nodeType === "agent" ? (
              <DitherAvatarSVG
                seed={data.label}
                size={14}
                className="shrink-0"
              />
            ) : data.properties?.color ? (
              <span
                className="inline-block size-3 rounded-full shrink-0 bg-(--dot-color)"
                style={{ "--dot-color": data.properties.color }}
              />
            ) : (
              <span className="text-muted-foreground shrink-0">{icon}</span>
            )}
            {renaming && onRenameNode && onRenaming ? (
              <InlineEdit
                value={data.label}
                label={`Rename ${data.label}`}
                returnFocusTo=".react-flow__node"
                onCommit={(label) => {
                  onRenaming(null);
                  onRenameNode(id, label);
                }}
                onCancel={() => onRenaming(null)}
              />
            ) : (
              <span
                className="text-xs font-medium text-foreground truncate min-w-0"
                title={data.label}
                onDoubleClick={
                  canWrite && onRenameNode && onRenaming
                    ? () => onRenaming(id)
                    : undefined
                }
              >
                {data.label}
              </span>
            )}
            {isCodeManagedOwner(data.managedBy) && (
              <CodeManagedLock className="ml-auto" owner={data.managedBy} />
            )}
          </div>
          {details.length > 0 && (
            <div
              className={cn(
                "truncate text-2xs text-muted-foreground",
                runs ? "mt-0.5 leading-4" : "mt-1",
              )}
            >
              {details.map(({ key, part }, index) => (
                <span key={key} className={cn(index > 0 && "ml-2")}>
                  {index > 0 && " "}
                  {part}
                </span>
              ))}
            </div>
          )}
          {lastDeploy && (
            <button
              type="button"
              className="nodrag mt-1 block max-w-full cursor-pointer truncate text-2xs text-muted-foreground hover:text-foreground"
              onClick={(event) => {
                event.stopPropagation();
                onOpenDeploys?.({ kind: nodeType, name: data.label });
              }}
            >
              <DeployAge deploy={lastDeploy} />
            </button>
          )}
        </div>
      </div>

      {runs && (
        <div
          data-slot="card-runs"
          className={cn(
            "mt-1 flex shrink-0 items-center gap-2 px-3 text-2xs leading-4 text-muted-foreground tabular-nums",
            runs.lastFinishedAt !== null && "cursor-help",
          )}
          title={
            runs.lastFinishedAt === null
              ? undefined
              : `Last run ${formatDateTime(runs.lastFinishedAt)}`
          }
        >
          <RunStrip
            hours={runs.hours}
            since={runs.since}
            className="min-w-0 flex-1"
          />
          <RunCount hours={runs.hours} />
        </div>
      )}

      <div
        data-slot="card-status"
        className={cn(
          "mt-auto shrink-0 px-3 flex items-center gap-1.5",
          runs ? "pt-1 pb-2" : "pt-2 pb-2.5",
        )}
      >
        {status && <NodeStatusLabel status={status} />}
        {showNetwork && (
          <NetworkBadge nodeType={nodeType} on={isNetworkOn(nodeType, data)} />
        )}
      </div>
    </div>
  );
}

export function isNetworkOn(nodeType: string, data: BaseNodeData): boolean {
  if (nodeType !== "sandbox") return data.config?.publicAccess === true;
  const mode = (data.config?.network as { mode?: string } | undefined)?.mode;

  return mode === "allow-all" || mode === "restricted";
}

/** An agent's public access or a sandbox's internet, named on hover. */
export function NetworkBadge({
  nodeType,
  on,
}: {
  nodeType: string;
  on: boolean;
}): React.JSX.Element {
  const label = `${nodeType === "agent" ? "Public access" : "Internet"} ${on ? "on" : "off"}`;

  return (
    <span
      title={label}
      className="relative ml-auto inline-flex size-5 shrink-0 cursor-help items-center justify-center rounded-full border border-border/70 bg-background/90"
    >
      <Globe
        className={cn(
          "size-3.5",
          on ? "text-success" : "text-muted-foreground",
        )}
      />
      {!on && (
        <Slash className="pointer-events-none absolute size-3.5 text-muted-foreground" />
      )}
      <span className="sr-only">{label}</span>
    </span>
  );
}

/** The dot and word under a canvas card, also in its side panel header. */
export function NodeStatusLabel({
  status,
}: {
  status: StatusLabel;
}): React.JSX.Element {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className={cn("size-1.5 shrink-0 rounded-full", status.color)} />
      <span className="truncate text-2xs text-muted-foreground">
        {status.label}
      </span>
    </span>
  );
}

// Side handles never unmount, since ReactFlow drops an edge whose handle goes:
// mid-drag, agent sides take only subagent links and the others only mounts.
export function useSideHandlesConnectable(nodeType: string): boolean {
  return useConnection((connection) => {
    if (!connection.inProgress) return true;
    const fromType = connection.fromNode?.type;
    const fromSide =
      connection.fromHandle?.id === "left" ||
      connection.fromHandle?.id === "right";

    if (nodeType === "agent") return fromType === "agent" && fromSide;

    return fromType === "workspace" || fromType === "sandbox";
  });
}

function stateLine(state: WorkspaceSandboxState | undefined): string | null {
  if (!state) return null;

  return workspaceStateText(
    state.kind,
    state.kind === "readonly" ? [] : state.sandboxLabels,
  );
}

// Its own component, so the clock tick redraws this line and not every card.
function DeployAge({ deploy }: { deploy: StageDeploy }): string {
  return `${relativeTime(deploy.createdAt, useNow())} by ${deploy.by}`;
}
