"use client";

import { useNow } from "@/app/hooks/useNow";
import type { StageDeploy } from "@/app/lib/deploys";
import {
  useCanvasFrames,
  type AgentRuns,
} from "@/app/components/canvas/CanvasFramesContext";
import { useInfraAnalysis } from "@/app/components/canvas/InfraAnalysisContext";
import { DitherAvatarSVG } from "@/app/components/DitherAvatar";
import { runTotals } from "@/app/components/RunStrip";
import { InlineEdit } from "@/app/components/ui/inline-edit";
import { formatAge, formatDateTime } from "@/app/lib/formatTime";
import type { WorkspaceSandboxState } from "@/app/lib/canvasRuntimeRefs";
import {
  failedRunsLabel,
  lastRunLabel,
  nodeStatus,
  type AgentReadiness,
  type StatusLabel,
} from "@/app/lib/memberStatus";
import { cn } from "@/app/lib/utils";
import type { FrameSlot } from "@broods/convex/model/canvasFrames";
import {
  NODE_HEIGHT,
  workspaceStateText,
} from "@broods/convex/model/canvasLayout";
import { Handle, Position, useConnection } from "@xyflow/react";
import { Globe, History, Slash } from "lucide-react";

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

// Zoomed far out (`FarZoomScope`), a card keeps its icon, name and status dot, and drops the rest.
const SECOND_LINE =
  "mt-0.5 truncate text-xs leading-4 text-muted-foreground group-data-far/canvas:hidden";
const TITLE_ICON = "shrink-0 group-data-far/canvas:scale-110";

const STATE_TEXT_TONE: Record<WorkspaceSandboxState["kind"], string> = {
  inherited: "text-muted-foreground",
  override: "text-canvas-mount/90",
  readonly: "text-muted-foreground",
};

export function BaseNode({
  id,
  nodeType,
  data,
  icon,
  agentReadiness,
  liveStatus,
  subtitle,
  featureRows,
  note,
  runs,
  showSideHandles,
  statusEnd,
}: {
  id: string;
  nodeType: string;
  data: BaseNodeData;
  icon: React.ReactNode;
  agentReadiness?: AgentReadiness;
  liveStatus?: StatusLabel;
  subtitle?: React.ReactNode;
  featureRows?: { key: string; icon?: React.ReactNode; label: string }[];
  /** A second line under the details, for a node with no runs. */
  note?: string;
  /** An agent's finished runs of the last 24 hours; the card speaks up only when one failed. */
  runs?: AgentRuns;
  showSideHandles?: boolean;
  /** The right end of the status line, where an agent card counts failed runs. */
  statusEnd?: React.ReactNode;
}): React.JSX.Element {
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

  return (
    <div
      data-slot="card"
      data-min-height={NODE_HEIGHT}
      className={`relative w-56 h-(--card-height) flex flex-col rounded-lg border bg-card shadow-xs transition duration-200 hover:shadow-md ${borderClass}`}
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
          {/* top-15 is SIDE_HANDLE_TOP (canvasEdgeRoutes.ts); MCP sides only anchor runs-on. */}
          <Handle
            id="left"
            type="source"
            position={Position.Left}
            isConnectable={nodeType !== "mcp"}
            isConnectableEnd={sideHandlesConnectable}
            className="top-15! bg-transparent! w-2.5! h-2.5! border-transparent!"
          />
          <Handle
            id="right"
            type="source"
            position={Position.Right}
            isConnectable={nodeType !== "mcp"}
            isConnectableEnd={sideHandlesConnectable}
            className="top-15! bg-transparent! w-2.5! h-2.5! border-transparent!"
          />
        </>
      )}

      <div data-slot="card-header" className="min-h-0 flex-1 px-3.5 pt-3.5">
        <div
          className={cn(
            "flex items-center gap-1.5 min-w-0 text-sm font-medium group-data-far/canvas:gap-2",
            renaming && "nodrag nopan",
          )}
        >
          {nodeType === "agent" ? (
            <DitherAvatarSVG
              seed={data.label}
              size={16}
              className={TITLE_ICON}
            />
          ) : data.properties?.color ? (
            <span
              className={cn(
                "inline-block size-3 rounded-full bg-(--dot-color)",
                TITLE_ICON,
              )}
              style={{ "--dot-color": data.properties.color }}
            />
          ) : (
            <span className={cn("text-muted-foreground", TITLE_ICON)}>
              {icon}
            </span>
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
              className="text-sm font-medium text-foreground truncate min-w-0 group-data-far/canvas:text-lg group-data-far/canvas:leading-5"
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
          {showNetwork && (
            <span className="contents group-data-far/canvas:hidden">
              <NetworkBadge
                nodeType={nodeType}
                on={isNetworkOn(nodeType, data)}
              />
            </span>
          )}
        </div>
        {details.length > 0 && (
          <div className={SECOND_LINE}>
            {details.map(({ key, part }, index) => (
              <span key={key} className={cn(index > 0 && "ml-2")}>
                {index > 0 && " "}
                {part}
              </span>
            ))}
          </div>
        )}
        {runs ? (
          <LastRun at={runs.lastFinishedAt} />
        ) : (
          note && <div className={SECOND_LINE}>{note}</div>
        )}
      </div>

      <div
        data-slot="card-status"
        className="flex h-9 shrink-0 items-center gap-2 overflow-hidden px-3.5"
      >
        {/* One line tall: an age with no room wraps out of sight, whole, until a key focuses it. */}
        <div className="relative flex h-4 min-w-0 flex-1 flex-wrap items-center justify-between gap-x-1.5 overflow-clip">
          {status && <NodeStatusLabel status={status} />}
          {lastDeploy && (
            <LastDeploy
              deploy={lastDeploy}
              onOpen={() =>
                onOpenDeploys?.({ kind: nodeType, name: data.label })
              }
            />
          )}
        </div>
        {runs && (
          <FailedRuns runs={runs} statusChars={status?.label.length ?? 0} />
        )}
        {statusEnd}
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
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full group-data-far/canvas:size-2.5",
          status.color,
        )}
      />
      <span className="truncate text-xs leading-4 text-muted-foreground group-data-far/canvas:sr-only">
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

function FailedRuns({
  runs,
  statusChars,
}: {
  runs: AgentRuns;
  statusChars: number;
}): React.JSX.Element | null {
  const { runs: total, failed } = runTotals(runs.hours);
  if (failed === 0) return null;
  const summary = `${failed} of ${total} ${total === 1 ? "run" : "runs"} failed in the last 24 hours`;

  return (
    <span
      data-slot="card-failed-runs"
      title={
        runs.lastFinishedAt === null
          ? summary
          : `${summary}, last run ${formatDateTime(runs.lastFinishedAt)}`
      }
      className="shrink-0 cursor-help text-xs leading-4 text-destructive tabular-nums"
    >
      <span className="group-data-far/canvas:sr-only">
        {failedRunsLabel(failed, total, statusChars)}
      </span>
      <span className="hidden size-2.5 rounded-full bg-destructive group-data-far/canvas:block" />
      <span className="sr-only"> runs in the last 24 hours</span>
    </span>
  );
}

// Its own component, so the clock tick redraws this line and not every card.
function LastRun({ at }: { at: number | null }): React.JSX.Element {
  return <div className={SECOND_LINE}>{lastRunLabel(at, useNow())}</div>;
}

function LastDeploy({
  deploy,
  onOpen,
}: {
  deploy: StageDeploy;
  onOpen: () => void;
}): React.JSX.Element {
  return (
    <button
      type="button"
      title={`Deployed ${formatDateTime(deploy.createdAt)} by ${deploy.by}`}
      className="nodrag ml-auto flex cursor-pointer items-center gap-1 bg-card text-xs leading-4 whitespace-nowrap text-muted-foreground group-data-far/canvas:hidden hover:text-foreground focus-visible:absolute focus-visible:top-0 focus-visible:right-0 focus-visible:-outline-offset-1"
      onClick={(event) => {
        event.stopPropagation();
        onOpen();
      }}
    >
      <History aria-hidden className="size-3" />
      {formatAge(deploy.createdAt, useNow())}
    </button>
  );
}
