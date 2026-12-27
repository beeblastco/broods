"use client";

import {
  CANVAS_MIN_ZOOM,
  FarZoomScope,
  CanvasControls,
  CanvasDeploysButton,
  FIT_VIEW_OPTIONS,
} from "@/app/components/canvas/CanvasControl";
import {
  CanvasSaveStatus,
  type CanvasSaveState,
} from "@/app/components/canvas/CanvasSaveStatus";
import {
  AgentRunsProvider,
  CanvasFramesProvider,
  SandboxInstancesProvider,
  type SandboxInstancesValue,
} from "@/app/components/canvas/CanvasFramesContext";
import {
  CanvasNodeMenu,
  type CanvasNodeMenuEntries,
} from "@/app/components/canvas/CanvasNodeMenu";
import { CanvasDropPreview } from "@/app/components/canvas/CanvasDropPreview";
import { CanvasKeyReady } from "@/app/components/canvas/CanvasKeyReady";
import { CanvasNoticeStrip } from "@/app/components/canvas/CanvasNotice";
import {
  CanvasRefusal,
  type CanvasRefusalHandle,
} from "@/app/components/canvas/CanvasRefusal";
import { DeletableEdge } from "@/app/components/canvas/DeletableEdge";
import {
  connectionEdge,
  isCodeManagedEdge,
  isCodeManagedOwner,
} from "@/app/components/canvas/edgeOwnership";
import { EmptyCanvasGuide } from "@/app/components/canvas/EmptyCanvasGuide";
import { DeployCanvasView } from "@/app/components/canvas/deploys/DeployCanvasView";
import { DeploysPanel } from "@/app/components/canvas/deploys/DeploysPanel";
import { useDeploys } from "@/app/components/canvas/deploys/useDeploys";
import { SidePanelSlot } from "@/app/components/canvas/SidePanelSlot";
import { useProposedNodes } from "@/app/components/copilot/CopilotProvider";
import { DockApplyBar } from "@/app/components/copilot/DockApplyBar";
import { useEverTrue } from "@/app/hooks/useEverTrue";
import { useLatestRef } from "@/app/hooks/useLatestRef";
import { useOptionalQuery } from "@/app/hooks/useOptionalQuery";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { useRunWindow } from "@/app/hooks/useRunWindow";
import { InfraAnalysisProvider } from "@/app/components/canvas/InfraAnalysisContext";
import { MountEdge } from "@/app/components/canvas/MountEdge";
import {
  NODE_TEMPLATES,
  NODE_TYPE_SHORTCUTS,
} from "@/app/components/canvas/nodeTemplates";
import type { ServiceKind } from "@/app/lib/serviceCode";
import { RunsOnEdge } from "@/app/components/canvas/RunsOnEdge";
import { SubagentEdge } from "@/app/components/canvas/SubagentEdge";
import { AgentNode } from "@/app/components/node/Agent";
import type { BaseNodeData } from "@/app/components/node/BaseNode";
import type {
  AddedService,
  ServiceDraft,
} from "@/app/components/AddServiceDialog";
import { FrameNode } from "@/app/components/node/FrameNode";
import { SandboxNode } from "@/app/components/node/Sandbox";
import { SkillNode } from "@/app/components/node/Skill";
import { McpNode } from "@/app/components/node/Mcp";
import { ProposedNode } from "@/app/components/node/ProposedNode";
import { WorkspaceNode } from "@/app/components/node/Workspace";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/app/components/ui/context-menu";
import { ShortcutKeys } from "@/app/components/ShortcutKeys";
import { useShortcut } from "@/app/components/ShortcutProvider";
import { useStage } from "@/app/hooks/useStage";
import {
  lastDeployOf,
  type DeployResource,
  type StageDeploy,
} from "@/app/lib/deploys";
import {
  acceptsNewMember,
  autoWiredAgentIds,
  boardRects,
  frameGroupActions,
  introducedRuntimeRefsProblem,
  makeDefaultSandbox,
  nodeLinkActions,
  reconcileFramePositions,
  setUngrouped,
  setWorkspaceMount,
  workspaceMountTargets,
  type WorkspaceMountTarget,
} from "@/app/lib/canvasFrameEdits";
import {
  applyCanvasDrop,
  canvasDropTarget,
  pendingDropOf,
  sameCanvasDrop,
  type CanvasDrop,
} from "@/app/lib/canvasDropTarget";
import {
  applyFramedNodeChanges,
  buildFramedGraph,
  expandBundleEdgeRemoval,
  serversByNode,
  type FramedGraph,
} from "@/app/lib/canvasFrameNodes";
import {
  connectionRefusal,
  type ConnectionGraph,
} from "@/app/lib/canvasConnections";
import { canvasRefusal, onCanvasAction } from "@/app/lib/canvasActions";
import { toErrorMessage } from "@/app/lib/errors";
import { MOTION_MS, prefersReducedMotion } from "@/app/lib/motion";
import { reportPerf } from "@/app/lib/perfReport";
import { focusedNodeIds } from "@/app/lib/canvasFocus";
import { withProposal } from "@/app/lib/proposedNodes";
import {
  analyzeCanvasInfra,
  defaultRuntimeNodeData,
  deriveAgentRuntimeRefs,
  deriveSubagentRefs,
  runtimeRefsProblemText,
  serializeRuntimeRefs,
  serializeSubagentRefs,
  writeChangedRefs,
} from "@/app/lib/canvasRuntimeRefs";
import {
  applyPositions,
  applyTidyLayout,
  findFreePosition,
  GRID,
  SNAP_GRID,
} from "@broods/convex/model/canvasLayout";
import { defaultStage } from "@broods/convex/model/defaultStage";
import { api } from "@broods/convex/_generated/api";
import {
  agreedSandboxOrderNumbers,
  workspaceOnlySandboxIds,
  type CanvasFrame,
} from "@broods/convex/model/canvasFrames";
import type { Doc, Id } from "@broods/convex/_generated/dataModel";
import {
  addEdge,
  applyEdgeChanges,
  Background,
  ConnectionMode,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Connection,
  type Edge,
  type EdgeChange,
  type Node,
  type NodeMouseHandler,
  type OnConnect,
  type OnConnectEnd,
  type OnEdgesChange,
  type OnNodeDrag,
  type OnNodesChange,
} from "@xyflow/react";
import type { OptimisticLocalStore } from "convex/browser";
import { useAction, useMutation, useQuery } from "convex/react";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { Group } from "lucide-react";
import { useTheme } from "next-themes";
import dynamic from "next/dynamic";
import { useSearchParams } from "next/navigation";
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

// Mounted only once wanted: a loading chunk holds the transition that mounts the canvas.
// `loading` gives each its own Suspense boundary; Turbopack rejects a shared options object.
const NodeSidePanel = dynamic(
  () =>
    import("@/app/components/NodeSidePanel").then((mod) => mod.NodeSidePanel),
  { loading: () => <div className="h-full w-full border-l bg-card" /> },
);
const AgentSourcePickerDialog = dynamic(
  () =>
    import("@/app/components/AgentSourcePickerDialog").then(
      (mod) => mod.AgentSourcePickerDialog,
    ),
  { loading: (): null => null },
);
const CreateAgentConfigDialog = dynamic(
  () =>
    import("@/app/components/CreateAgentConfigDialog").then(
      (mod) => mod.CreateAgentConfigDialog,
    ),
  { loading: (): null => null },
);
const NodeDeleteDialog = dynamic(
  () =>
    import("@/app/components/canvas/NodeDeleteDialog").then(
      (mod) => mod.NodeDeleteDialog,
    ),
  { loading: (): null => null },
);
const AddServiceDialog = dynamic(
  () =>
    import("@/app/components/AddServiceDialog").then(
      (mod) => mod.AddServiceDialog,
    ),
  { loading: (): null => null },
);

// React Flow's 20px misses a drop on a card's body; 128 spans a 224x120 card from its handles.
export const CONNECTION_RADIUS = 128;

export const CANVAS_NODE_TYPES = {
  agent: AgentNode,
  frame: FrameNode,
  sandbox: SandboxNode,
  workspace: WorkspaceNode,
  mcp: McpNode,
  proposed: ProposedNode,
  skill: SkillNode,
};

export const CANVAS_EDGE_TYPES = {
  default: DeletableEdge,
  mount: MountEdge,
  runsOn: RunsOnEdge,
  subagent: SubagentEdge,
};

const PRO_OPTIONS = { hideAttribution: true } as const;
const DEFAULT_EDGE_OPTIONS = {
  style: { stroke: "var(--canvas-edge)", strokeWidth: 1.5 },
  // An animated edge repaints the canvas layer on every frame.
  animated: false,
};

// One dimmed clone per source object, so a drag frame does not re-render every dimmed card.
const dimmedNodeCache = new WeakMap<Node, Node>();
const dimmedEdgeCache = new WeakMap<Edge, Edge>();

// Once per document: performance.now() counts from the first navigation.
let firstCanvasReported = false;

type FlowPosition = { x: number; y: number };

type StageData = {
  agentBadges:
    | FunctionReturnType<typeof api.agent.config.canvasBadges>
    | undefined;
  agentRuns: FunctionReturnType<typeof api.logs.fetchAgentRuns> | undefined;
  canvasLayout: FunctionReturnType<typeof api.canvas.getByProject> | undefined;
  mcpServers: FunctionReturnType<typeof api.mcp.listByStage> | undefined;
  machineConnections:
    | FunctionReturnType<typeof api.sandbox.machines.listForActiveOrg>
    | undefined;
  sandboxInstances:
    | FunctionReturnType<typeof api.sandbox.instances.listForActiveOrg>
    | undefined;
};

export function Canvas({
  projectId,
}: {
  projectId: Id<"projects">;
}): React.JSX.Element {
  const { stageId, stageArgs } = useStage();
  const canvasLayout = useQuery(api.canvas.getByProject, stageArgs);
  const agentBadges = useQuery(api.agent.config.canvasBadges, stageArgs);
  const runsSince = useRunWindow();
  const agentRuns = useOptionalQuery(
    api.logs.fetchAgentRuns,
    stageArgs === "skip" ? "skip" : { ...stageArgs, since: runsSince },
  );
  const mcpServers = useQuery(api.mcp.listByStage, stageArgs);
  const machineConnections = useQuery(
    api.sandbox.machines.listForActiveOrg,
    stageArgs,
  );
  const sandboxInstances = useQuery(
    api.sandbox.instances.listForActiveOrg,
    stageId ? { projectId: projectId, stageId: stageId } : "skip",
  );

  // Keyed per stage, or a pending save writes the old stage's graph into the new one.
  // The queries live out here so their subscriptions survive the remount.
  return (
    <ReactFlowProvider>
      <CanvasInner
        key={`${projectId}:${stageId ?? "loading"}`}
        projectId={projectId}
        agentBadges={stageId ? agentBadges : undefined}
        agentRuns={stageId ? agentRuns : undefined}
        canvasLayout={stageId ? canvasLayout : undefined}
        mcpServers={stageId ? mcpServers : undefined}
        machineConnections={stageId ? machineConnections : undefined}
        sandboxInstances={stageId ? sandboxInstances : undefined}
      />
    </ReactFlowProvider>
  );
}

function instancesBySandbox(
  instances: readonly Doc<"sandboxInstances">[],
): SandboxInstancesValue {
  const bySandbox = new Map<string, Doc<"sandboxInstances">[]>();
  for (const instance of instances) {
    if (!instance.sandboxConfigId) continue;
    const rows = bySandbox.get(instance.sandboxConfigId) ?? [];
    rows.push(instance);
    bySandbox.set(instance.sandboxConfigId, rows);
  }

  return bySandbox;
}

/** Whether the document was opened on the canvas, or on `/`, which forwards to it. */
function isLandingPage(): boolean {
  const landing = performance.getEntriesByType("navigation")[0]?.name;

  return (
    landing !== undefined &&
    ["/", window.location.pathname].includes(new URL(landing).pathname)
  );
}

// Ids read "<type>:{source}-{sourceHandle}-{target}-{targetHandle}"; CLI node ids hold hyphens.
function hydrateEncodedHandleEdge(
  edge: Edge,
  prefix: "mount:" | "subagent:",
  type: "mount" | "subagent",
): Edge {
  if (!edge.id.startsWith(prefix)) return edge;
  const payload = edge.id.slice(prefix.length);
  const parts = payload.split("-");
  if (parts.length === 4) {
    const [source, sourceHandle, target, targetHandle] = parts;

    return {
      ...edge,
      source: source,
      sourceHandle: sourceHandle,
      target: target,
      targetHandle: targetHandle,
      type: type,
      animated: false,
    };
  }

  const { source, target } = edge;
  if (source && target && payload.startsWith(`${source}-`)) {
    const rest = payload.slice(source.length + 1);
    const marker = `-${target}-`;
    const markerIndex = rest.indexOf(marker);
    if (markerIndex > -1) {
      return {
        ...edge,
        source: source,
        sourceHandle: rest.slice(0, markerIndex),
        target: target,
        targetHandle: rest.slice(markerIndex + marker.length),
        type: type,
        animated: false,
      };
    }
  }

  return edge;
}

function applyLayoutSave(
  localStore: OptimisticLocalStore,
  args: FunctionArgs<typeof api.canvas.saveLayout>,
): void {
  // A bare URL reads the stage-less entry, which mirrors only the default stage.
  const layout = {
    nodes: args.nodes,
    edges: args.edges,
    updatedAt: args.seen ?? 0,
  };
  localStore.setQuery(
    api.canvas.getByProject,
    { projectId: args.projectId, stageId: args.stageId },
    layout,
  );
  const stages = localStore.getQuery(api.dashboardReads.stages, {
    projectId: args.projectId,
  });
  if (stages && defaultStage(stages)?._id === args.stageId) {
    localStore.setQuery(
      api.canvas.getByProject,
      { projectId: args.projectId },
      layout,
    );
  }
}

function hydrateMountEdge(edge: Edge): Edge {
  return hydrateEncodedHandleEdge(edge, "mount:", "mount");
}

function hydrateSubagentEdge(edge: Edge): Edge {
  return hydrateEncodedHandleEdge(edge, "subagent:", "subagent");
}

function lockCodeManagedEdge(edge: Edge, nodesById: Map<string, Node>): Edge {
  if (!isCodeManagedEdge(edge, (nodeId) => nodesById.get(nodeId))) {
    return edge;
  }

  return { ...edge, deletable: false, reconnectable: false };
}

// Two nodes sharing an id make React Flow drag both at once.
function dedupeNodes(nodes: Node[]): Node[] {
  const seen = new Set<string>();

  return nodes.filter((node) => {
    if (seen.has(node.id)) return false;
    seen.add(node.id);

    return true;
  });
}

// Subagent links are directional (A→B and B→A coexist); other edges dedupe by unordered pair.
function dedupeEdges(edges: Edge[]): Edge[] {
  const seenIds = new Set<string>();
  const seenPairs = new Set<string>();

  return edges.filter((e) => {
    const pair =
      e.type === "subagent"
        ? `sub:${e.source}>${e.target}`
        : e.source < e.target
          ? `${e.source}|${e.target}`
          : `${e.target}|${e.source}`;
    if (seenIds.has(e.id) || seenPairs.has(pair)) return false;
    seenIds.add(e.id);
    seenPairs.add(pair);

    return true;
  });
}

// Lets the DB sync skip our own save's echo: a reset to raw rows re-measures and flickers.
function layoutSignature(nodes: Node[], edges: Edge[]): string {
  return JSON.stringify({
    n: nodes.map((n) => [n.id, n.type, n.position.x, n.position.y, n.data]),
    e: edges.map((e) => [e.id, e.source, e.target, e.animated ?? false]),
  });
}

function readCollapsedFrames(key: string): ReadonlySet<string> {
  try {
    const stored: unknown = JSON.parse(
      window.localStorage.getItem(key) ?? "[]",
    );

    return new Set(
      Array.isArray(stored)
        ? stored.filter((id): id is string => typeof id === "string")
        : [],
    );
  } catch {
    return new Set();
  }
}

function writeCollapsedFrames(key: string, ids: ReadonlySet<string>): void {
  try {
    window.localStorage.setItem(key, JSON.stringify([...ids]));
  } catch {
    // Storage blocked or full: the toggle holds for this visit.
  }
}

// The dock names nodes by label; an agent pair or a workspace mount joins side to side.
function dockConnection(
  nodes: readonly Node[],
  names: { source: string; target: string },
): Connection | string {
  const source = nodeByLabel(nodes, names.source);
  const target = nodeByLabel(nodes, names.target);
  if (!source || !target) {
    return `${source ? names.target : names.source} is not on this canvas, or more than one node has that name.`;
  }
  const mounts = new Set(["sandbox", "workspace"]);
  const sideways =
    (source.type === "agent" && target.type === "agent") ||
    (mounts.has(source.type ?? "") && mounts.has(target.type ?? ""));

  return {
    source: source.id,
    sourceHandle: sideways ? "right" : null,
    target: target.id,
    targetHandle: sideways ? "left" : null,
  };
}

// The agent a dock step wires a new node to, or why the canvas cannot.
function dockAgent(
  nodes: readonly Node[],
  name: string | undefined,
): Node | undefined | string {
  if (!name) return undefined;
  const agent = nodeByLabel(nodes, name);
  if (!agent) {
    return `${name} is not on this canvas, or more than one node has that name.`;
  }
  if (agent.type !== "agent") return `${name} is not an agent on this canvas.`;
  if (isCodeManagedOwner(agent.data.managedBy)) {
    return `${name} is defined in code, so the canvas cannot change it.`;
  }

  return agent;
}

// Two nodes sharing a label are ambiguous, so neither is picked.
function serviceNodeData(draft: ServiceDraft): Partial<BaseNodeData> {
  if (draft.kind === "mcp") return { config: { mcpSource: draft.mcpSource } };
  if (draft.kind === "skill") {
    return { config: { skillSource: draft.skillSource } };
  }
  if (draft.kind === "workspace") return {};

  return {
    config: {
      provider: draft.provider,
      permissionMode: "ask",
      // Convex rejects egress rules on a machine record.
      ...(draft.provider === "machine"
        ? { network: { mode: "allow-all" } }
        : {}),
    },
  };
}

function nodeByLabel(nodes: readonly Node[], label: string): Node | undefined {
  const matches = nodes.filter(
    (node) =>
      typeof node.data.label === "string" &&
      node.data.label.toLowerCase() === label.toLowerCase(),
  );

  return matches.length === 1 ? matches[0] : undefined;
}

function findNearestAgentNode(
  nodes: Node[],
  position: { x: number; y: number },
): Node | null {
  let nearest: Node | null = null;
  let nearestDist = Infinity;

  for (const node of nodes) {
    if (node.type !== "agent") continue;
    const dist = Math.hypot(
      node.position.x - position.x,
      node.position.y - position.y,
    );
    if (dist < nearestDist) {
      nearest = node;
      nearestDist = dist;
    }
  }

  return nearest;
}

function CanvasInner({
  projectId,
  agentBadges,
  agentRuns,
  canvasLayout,
  mcpServers,
  machineConnections,
  sandboxInstances,
}: {
  projectId: Id<"projects">;
} & StageData): React.JSX.Element {
  const runsContext = useMemo(
    () => new Map((agentRuns ?? []).map((runs) => [runs.agentConfigId, runs])),
    [agentRuns],
  );
  const instancesContext = useMemo(
    () => sandboxInstances && instancesBySandbox(sandboxInstances),
    [sandboxInstances],
  );
  const { stageId } = useStage();
  const mcpServersByNode = useMemo(
    () => serversByNode(mcpServers ?? []),
    [mcpServers],
  );
  const { resolvedTheme } = useTheme();

  // Flat state, the shape that is saved. React Flow draws `framedGraph`.
  const [nodes, setNodes] = useNodesState<Node>([]);
  const [edges, setEdges] = useEdgesState<Edge>([]);
  const collapsedKey = `canvas-collapsed-frames:${projectId}:${stageId}`;
  const [collapsedFrames, setCollapsedFrames] = useState(() =>
    readCollapsedFrames(collapsedKey),
  );
  const [drop, setDrop] = useState<CanvasDrop | null>(null);
  const [focusedFrameId, setFocusedFrameId] = useState<string | null>(null);
  const [menuNodeId, setMenuNodeId] = useState<string | null>(null);
  const [nodeMenu, setNodeMenu] = useState<CanvasNodeMenuEntries | null>(null);
  const [selectedNode, setSelectedNode] = useState<Node | null>(null);
  const [selectedAt, setSelectedAt] = useState(0);
  const deploys = useDeploys(stageId);
  const closeDeploys = deploys.close;
  const showDeploys = deploys.show;
  const [saveState, setSaveState] = useState<CanvasSaveState>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [resyncToken, setResyncToken] = useState(0);
  // Outlives the dialog's close, so its name does not blank mid fade-out.
  const [deleteNode, setDeleteNode] = useState<Node | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [renamingNodeId, setRenamingNodeId] = useState<string | null>(null);
  const [sourcePickerOpen, setSourcePickerOpen] = useState(false);
  const emptyGuideRef = useRef<HTMLDivElement>(null);
  const [addService, setAddService] = useState<{
    kind: ServiceKind;
    position: FlowPosition;
    agentId: string | null;
    open: boolean;
  } | null>(null);
  const [configDialogOpen, setConfigDialogOpen] = useState(false);
  const [agentCreatePosition, setAgentCreatePosition] =
    useState<FlowPosition | null>(null);
  const { screenToFlowPosition, setCenter, getZoom, fitView, zoomIn, zoomOut } =
    useReactFlow();
  const searchParams = useSearchParams();
  // The live canvas sits under a past deploy's view: nothing edits what is not on screen.
  const pastShown =
    deploys.picked !== null && deploys.picked.status !== "failed";
  const refusedWrite = canvasRefusal(useOrgRole().role, pastShown);
  const canWrite = refusedWrite === null;
  const nextId = useRef(1);
  const canvasContainerRef = useRef<HTMLDivElement | null>(null);
  const lastRightClick = useRef<FlowPosition | null>(null);
  const nodesRef = useRef(nodes);
  const edgesRef = useRef(edges);
  const isDraggingNode = useRef(false);
  // Read on release, when the state the preview renders from is a render behind.
  const dropRef = useRef<CanvasDrop | null>(null);
  const didInitialFit = useRef(false);
  const framedGraphRef = useRef<FramedGraph | null>(null);
  const savedLayoutRef = useRef(canvasLayout);

  const expandedMemberId = selectedNode?.id ?? null;
  const framedGraph = useMemo(
    () =>
      buildFramedGraph(
        nodes,
        edges,
        mcpServers,
        collapsedFrames,
        expandedMemberId,
        framedGraphRef.current,
        pendingDropOf(drop),
      ),
    [nodes, edges, mcpServers, collapsedFrames, expandedMemberId, drop],
  );

  useLatestRef(nodesRef, nodes);
  useLatestRef(edgesRef, edges);
  useLatestRef(framedGraphRef, framedGraph);

  const onNodesChange: OnNodesChange = useCallback(
    (changes) => {
      setNodes((current) =>
        applyFramedNodeChanges(
          changes,
          current,
          edgesRef.current,
          mcpServers,
          collapsedFrames,
        ),
      );
    },
    [setNodes, mcpServers, collapsedFrames],
  );

  const toggleFrame = useCallback(
    (frameId: string) => {
      const next = new Set(collapsedFrames);
      if (!next.delete(frameId)) next.add(frameId);
      setCollapsedFrames(next);
      writeCollapsedFrames(collapsedKey, next);
    },
    [collapsedFrames, collapsedKey],
  );
  const saveLayout = useMutation(api.canvas.saveLayout);
  // One function for the page's life: every card reads callbacks built on it.
  const saveLayoutMutation = useMemo(
    () => saveLayout.withOptimisticUpdate(applyLayoutSave),
    [saveLayout],
  );
  const updateRuntimeRefs = useMutation(api.agent.config.updateRuntimeRefs);
  const updateSubagentRefs = useMutation(api.agent.config.updateSubagentRefs);
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSave = useRef<(() => void) | null>(null);
  // Survives the rollback to the database, so Retry can send the edit that failed.
  const failedLayout = useRef<{ edges: Edge[]; nodes: Node[] } | null>(null);
  const hasLocalChanges = useRef(false);
  // The layout version last drawn: the save keeps cards added elsewhere after it.
  const seenLayoutAt = useRef<number | undefined>(undefined);
  // A save from an older generation must not clear the dirty flag a newer edit set.
  const editGeneration = useRef(0);
  const lastRuntimeRefs = useRef(new Map<string, string>());
  const lastSubagentRefs = useRef(new Map<string, string>());

  // Sets no React state up front, so an effect may queue a save without a cascading render.
  const queueSave = useCallback((): void => {
    hasLocalChanges.current = true;
    editGeneration.current += 1;
    if (debounceTimer.current) clearTimeout(debounceTimer.current);
    const save = (): void => {
      debounceTimer.current = null;
      pendingSave.current = null;
      if (!stageId) return;
      const generation = editGeneration.current;
      const currentNodes = nodesRef.current;
      const currentEdges = edgesRef.current;
      failedLayout.current = null;
      // Config would refuse these refs once the layout landed: save nothing, restore the last.
      const saved = savedLayoutRef.current;
      const problem = introducedRuntimeRefsProblem(
        {
          edges: (saved?.edges ?? []) as Edge[],
          nodes: (saved?.nodes ?? []) as Node[],
        },
        { edges: currentEdges, nodes: currentNodes },
      );
      if (problem) {
        setSaveError(runtimeRefsProblemText(problem));
        setSaveState("error");
        hasLocalChanges.current = false;
        setResyncToken((token) => token + 1);

        return;
      }
      setSaveError(null);
      setSaveState("saving");
      const startedAt = performance.now();
      let refsFailed = false;
      saveLayoutMutation({
        projectId: projectId,
        stageId: stageId,
        seen: seenLayoutAt.current,
        nodes: currentNodes.map((n) => ({
          id: n.id,
          type: n.type as "agent" | "sandbox" | "workspace" | "mcp" | "skill",
          position: n.position,
          data: n.data as {
            label: string;
            status?: "running" | "idle" | "error";
            agentConfigId?: Id<"agentConfigs">;
            resourceId?: string;
            mountName?: string;
            description?: string;
            config?: Record<string, unknown>;
            properties?: { color: string };
            readOnly?: boolean;
          },
        })),
        edges: currentEdges.map((e) => ({
          id: e.id,
          source: e.source,
          target: e.target,
          animated: e.animated,
        })),
      })
        .then(async (savedLayout) => {
          // Merge back only changed `data` (fresh resourceIds): whole nodes drop sizes and drags.
          const persistedNodes = savedLayout.nodes as Node[];
          const persistedById = new Map(persistedNodes.map((n) => [n.id, n]));
          // A newer edit keeps its data and takes only the id the server minted.
          const superseded = editGeneration.current !== generation;
          setNodes((current) => {
            let changed = false;
            const next = current.map((n) => {
              const persisted = persistedById.get(n.id);
              if (!persisted) return n;
              const data = superseded
                ? {
                    ...n.data,
                    resourceId: persisted.data.resourceId ?? n.data.resourceId,
                  }
                : persisted.data;
              if (JSON.stringify(data) === JSON.stringify(n.data)) return n;
              changed = true;

              return { ...n, data: data };
            });

            return changed ? next : current;
          });

          // Settled together, so one failed group does not skip the other.
          const refWrites = await Promise.allSettled([
            writeChangedRefs(
              deriveAgentRuntimeRefs(persistedNodes, currentEdges),
              lastRuntimeRefs.current,
              serializeRuntimeRefs,
              (ref) =>
                updateRuntimeRefs({
                  configId: ref.configId,
                  sandboxes: ref.sandboxes,
                  workspaces: ref.workspaces.length > 0 ? ref.workspaces : null,
                }),
            ),
            writeChangedRefs(
              deriveSubagentRefs(persistedNodes, currentEdges),
              lastSubagentRefs.current,
              serializeSubagentRefs,
              (ref) =>
                updateSubagentRefs({
                  configId: ref.configId,
                  calleeConfigIds: ref.calleeConfigIds,
                }),
            ),
          ]);
          const failed = refWrites.find((r) => r.status === "rejected");
          if (failed?.status === "rejected") {
            refsFailed = true;
            throw failed.reason;
          }
        })
        .then(() => {
          reportPerf("optimistic-save", performance.now() - startedAt, {
            attributes: { outcome: "committed", nodes: currentNodes.length },
          });
          if (editGeneration.current !== generation) return;
          hasLocalChanges.current = false;
          setSaveState("saved");
        })
        .catch((error: unknown) => {
          reportPerf("optimistic-save", performance.now() - startedAt, {
            attributes: {
              outcome: refsFailed ? "refs-failed" : "rolled-back",
              nodes: currentNodes.length,
            },
          });
          // Back to the database: a held dirty flag let a later save overwrite CLI deploys.
          if (editGeneration.current !== generation) return;
          hasLocalChanges.current = false;
          failedLayout.current = { edges: currentEdges, nodes: currentNodes };
          setSaveError(toErrorMessage(error));
          setSaveState("error");
        });
    };
    pendingSave.current = save;
    debounceTimer.current = setTimeout(save, 500);
  }, [
    stageId,
    projectId,
    saveLayoutMutation,
    setNodes,
    updateRuntimeRefs,
    updateSubagentRefs,
  ]);

  const scheduleSave = useCallback((): void => {
    if (stageId) setSaveState("pending");
    queueSave();
  }, [stageId, queueSave]);

  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- flushes the save timer on exit
  useEffect(() => {
    const flush = (): void => {
      if (debounceTimer.current) clearTimeout(debounceTimer.current);
      pendingSave.current?.();
    };
    window.addEventListener("pagehide", flush);

    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, []);

  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- Convex layout into flow state
  useEffect(() => {
    savedLayoutRef.current = canvasLayout;
    if (hasLocalChanges.current || isDraggingNode.current) return;
    seenLayoutAt.current = canvasLayout?.updatedAt;

    if (canvasLayout) {
      const persistedEdges = canvasLayout.edges as Edge[];
      const incoming = layoutSignature(
        canvasLayout.nodes as Node[],
        persistedEdges,
      );
      if (incoming !== layoutSignature(nodesRef.current, edgesRef.current)) {
        const nextNodes = dedupeNodes(canvasLayout.nodes as Node[]);
        const nodesById = new Map(nextNodes.map((node) => [node.id, node]));
        setNodes(nextNodes);
        setEdges(
          dedupeEdges(
            persistedEdges
              .map(hydrateMountEdge)
              .map(hydrateSubagentEdge)
              .map((edge) => lockCodeManagedEdge(edge, nodesById)),
          ),
        );
        const maxId = canvasLayout.nodes.reduce(
          (max: number, n: { id: string }) => Math.max(max, Number(n.id) || 0),
          0,
        );
        nextId.current = Math.max(nextId.current, maxId + 1);
      }

      // The `fitView` prop fires on mount, before the layout has loaded.
      if (!didInitialFit.current) {
        didInitialFit.current = true;
        if (canvasLayout.nodes.length > 0) {
          void fitView(FIT_VIEW_OPTIONS).catch((error: unknown): void => {
            console.error("Failed to fit the canvas view", error);
          });
        }
        if (!firstCanvasReported && isLandingPage()) {
          requestAnimationFrame(() =>
            reportPerf("first-load.canvas", performance.now(), {
              attributes: { nodes: canvasLayout.nodes.length },
            }),
          );
        }
        firstCanvasReported = true;
      }
    } else {
      setNodes([]);
      setEdges([]);
    }
  }, [canvasLayout, resyncToken, setNodes, setEdges, fitView]);

  // The refs update at once, so a second edit in the same event builds on this one.
  const editGraph = useCallback(
    (
      edit: (nodes: Node[], edges: Edge[]) => { edges: Edge[]; nodes: Node[] },
    ): void => {
      const next = edit(nodesRef.current, edgesRef.current);
      const settled = reconcileFramePositions(
        {
          edges: edgesRef.current,
          mcpServers: mcpServers,
          nodes: nodesRef.current,
        },
        { edges: next.edges, mcpServers: mcpServers, nodes: next.nodes },
      );
      nodesRef.current = settled;
      edgesRef.current = next.edges;
      setNodes(settled);
      setEdges(next.edges);
      scheduleSave();
    },
    [mcpServers, setNodes, setEdges, scheduleSave],
  );

  const retrySave = useCallback((): void => {
    const failed = failedLayout.current;
    if (failed) {
      nodesRef.current = failed.nodes;
      edgesRef.current = failed.edges;
      setNodes(failed.nodes);
      setEdges(failed.edges);
      nextId.current = Math.max(
        nextId.current,
        ...failed.nodes.map((node) => (Number(node.id) || 0) + 1),
      );
    }
    scheduleSave();
  }, [scheduleSave, setEdges, setNodes]);

  const onEdgesChange: OnEdgesChange = useCallback(
    (changes) => {
      const bundles =
        framedGraphRef.current?.bundles ?? new Map<string, string[]>();
      const expanded: EdgeChange[] = expandBundleEdgeRemoval(changes, bundles);
      if (!expanded.some((change) => change.type === "remove")) {
        setEdges((current) => applyEdgeChanges(expanded, current));

        return;
      }
      editGraph((nodes, edges) => ({
        edges: applyEdgeChanges(expanded, edges),
        nodes: nodes,
      }));
    },
    [setEdges, editGraph],
  );

  const lastMcpServers = useRef(mcpServers);
  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- Convex MCP transports re-frame
  useEffect(() => {
    const before = lastMcpServers.current;
    lastMcpServers.current = mcpServers;
    if (before === undefined || mcpServers === undefined) return;
    const settled = reconcileFramePositions(
      { edges: edgesRef.current, mcpServers: before, nodes: nodesRef.current },
      {
        edges: edgesRef.current,
        mcpServers: mcpServers,
        nodes: nodesRef.current,
      },
    );
    if (settled === nodesRef.current) return;
    nodesRef.current = settled;
    setNodes(settled);
    if (canWrite) queueSave();
  }, [mcpServers, canWrite, setNodes, queueSave]);

  // Waits out the panel's enter: a pan during it re-renders every card per frame.
  const lastFocusedNode = useRef<Node | null>(null);
  // A pan the user starts cancels a re-centre still waiting for the panel.
  const recenterTimer = useRef<number | undefined>(undefined);
  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- a timer that moves the React Flow viewport
  useEffect(() => {
    const node = selectedNode ?? lastFocusedNode.current;
    if (selectedNode) lastFocusedNode.current = selectedNode;
    if (!node) return;

    const id = window.setTimeout(
      () => {
        recenterTimer.current = undefined;
        const width = node.measured?.width ?? node.width ?? 0;
        const height = node.measured?.height ?? node.height ?? 0;
        void setCenter(
          node.position.x + width / 2,
          node.position.y + height / 2,
          {
            zoom: getZoom(),
            duration: prefersReducedMotion() ? 0 : MOTION_MS.slow,
          },
        ).catch((error: unknown): void => {
          console.error("Failed to center the selected canvas node", error);
        });
        if (!selectedNode) lastFocusedNode.current = null;
        // Under reduced motion the panel is there at once, so the node is centred at once too.
      },
      prefersReducedMotion() ? 0 : MOTION_MS.base,
    );
    recenterTimer.current = id;

    return () => window.clearTimeout(id);
  }, [selectedNode, setCenter, getZoom]);

  const getConnectionGraph = useCallback(
    (): ConnectionGraph => ({
      edges: edgesRef.current,
      nodes: nodesRef.current,
    }),
    [],
  );
  const isValidConnection = useCallback(
    (connection: Connection | Edge): boolean =>
      connectionRefusal(getConnectionGraph(), connection) === null,
    [getConnectionGraph],
  );
  const refusalRef = useRef<CanvasRefusalHandle>(null);
  const clearRefusal = useCallback((): void => refusalRef.current?.clear(), []);
  const onConnectEnd: OnConnectEnd = useCallback(
    (event, connection): void =>
      refusalRef.current?.onConnectEnd(event, connection),
    [],
  );

  const onConnect: OnConnect = useCallback(
    (params) => {
      const edge = connectionEdge(
        params,
        nodesRef.current.find((n): boolean => n.id === params.source)?.type ===
          "agent",
      );

      editGraph((nodes, edges) => ({
        edges: addEdge(edge, edges),
        nodes: nodes,
      }));
    },
    [editGraph],
  );

  const getViewportCenterPosition = useCallback((): FlowPosition => {
    const bounds = canvasContainerRef.current?.getBoundingClientRect();
    const clientX = bounds
      ? bounds.left + bounds.width / 2
      : typeof window !== "undefined"
        ? window.innerWidth / 2
        : 0;
    const clientY = bounds
      ? bounds.top + bounds.height / 2
      : typeof window !== "undefined"
        ? window.innerHeight / 2
        : 0;

    return screenToFlowPosition({ x: clientX, y: clientY });
  }, [screenToFlowPosition]);

  // Built on demand: a memo on the graph would rebuild on every frame of a drag.
  const buildNodeMenu = useCallback(
    (nodeId: string): CanvasNodeMenuEntries | null => {
      const menuNode = nodesRef.current.find((node) => node.id === nodeId);
      if (!menuNode) return null;

      return {
        deleteLocked: isCodeManagedOwner(menuNode.data.managedBy),
        groups: frameGroupActions(
          {
            edges: edgesRef.current,
            mcpServers: mcpServers,
            nodes: nodesRef.current,
          },
          menuNode.id,
        ),
        links: nodeLinkActions(nodesRef.current, edgesRef.current, menuNode.id),
        mounts: workspaceMountTargets(
          nodesRef.current,
          edgesRef.current,
          menuNode.id,
        ),
        nodeId: menuNode.id,
      };
    },
    [mcpServers],
  );

  const onContextMenu = useCallback(
    (event: React.MouseEvent): void => {
      clearRefusal();
      lastRightClick.current = screenToFlowPosition({
        x: event.clientX,
        y: event.clientY,
      });
      const nodeElement =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>(".react-flow__node")
          : null;
      const nodeId = nodeElement?.dataset.id ?? null;
      setMenuNodeId(nodeId);
      setNodeMenu(nodeId === null ? null : buildNodeMenu(nodeId));
    },
    [buildNodeMenu, clearRefusal, screenToFlowPosition],
  );

  // Consumes the right-click point, so a later add from a key lands in view.
  const getFreeAddPosition = useCallback((): FlowPosition => {
    const requested = lastRightClick.current ?? getViewportCenterPosition();
    lastRightClick.current = null;

    const graph = framedGraphRef.current;

    return findFreePosition(
      requested,
      graph ? boardRects(graph.nodes, graph.frames) : [],
    );
  }, [getViewportCenterPosition]);

  const addNode = useCallback(
    (
      type: string,
      label: string,
      extraData?: Partial<BaseNodeData>,
      agentIds?: readonly string[],
      reservation?: { id: string; position: FlowPosition },
    ) => {
      const position = reservation?.position ?? getFreeAddPosition();
      const id = reservation?.id ?? String(nextId.current++);
      const nodeLabel = extraData?.label ?? `${label} ${id}`;

      const newNode: Node = {
        id: id,
        type: type,
        position: position,
        data: { ...defaultRuntimeNodeData(type, nodeLabel, id), ...extraData },
      };

      const nearest = findNearestAgentNode(nodesRef.current, position);
      const sources = autoWiredAgentIds(
        nodesRef.current,
        agentIds ?? (nearest ? [nearest.id] : []),
      );
      const newEdges: Edge[] = sources.map((source) =>
        connectionEdge(
          {
            source: source,
            sourceHandle: null,
            target: id,
            targetHandle: null,
          },
          true,
        ),
      );
      editGraph((nodes, edges) => ({
        edges: [...edges, ...newEdges],
        nodes: [...nodes, newNode],
      }));
    },
    [getFreeAddPosition, editGraph],
  );

  const addToFrame = useCallback(
    (frame: CanvasFrame) => {
      const template = NODE_TEMPLATES.find((item) => item.type === frame.kind);
      if (!template) return;
      addNode(
        template.type,
        template.label,
        frame.kind === "mcp" && frame.key === "http"
          ? { config: { mcpSource: "http" } }
          : undefined,
        frame.ownerIds,
      );
    },
    [addNode],
  );

  const tidyLayout = useCallback(() => {
    setNodes((nds) => applyTidyLayout(nds, edgesRef.current, mcpServersByNode));
    scheduleSave();
    window.requestAnimationFrame(() => fitView(FIT_VIEW_OPTIONS));
  }, [setNodes, scheduleSave, fitView, mcpServersByNode]);

  const makeDefault = useCallback(
    (agentId: string, sandboxId: string) => {
      editGraph((nodes, edges) => ({
        edges: edges,
        nodes: makeDefaultSandbox(nodes, edges, agentId, sandboxId),
      }));
    },
    [editGraph],
  );

  const removeEdge = useCallback(
    (edgeId: string) => {
      editGraph((nodes, edges) => ({
        edges: edges.filter((edge) => edge.id !== edgeId),
        nodes: nodes,
      }));
    },
    [editGraph],
  );

  const setNodesUngrouped = useCallback(
    (nodeIds: readonly string[], ungrouped: boolean) => {
      editGraph((nodes, edges) => ({
        edges: edges,
        nodes: setUngrouped(nodes, nodeIds, ungrouped),
      }));
    },
    [editGraph],
  );

  const onNodeDragStart: OnNodeDrag = useCallback(() => {
    isDraggingNode.current = true;
    clearRefusal();
  }, [clearRefusal]);

  const onNodeDrag: OnNodeDrag = useCallback(
    (_event, grabbed, dragged) => {
      const next =
        dragged.length === 1 && grabbed.type !== "frame"
          ? canvasDropTarget({
              collapsedFrames: collapsedFrames,
              expandedMemberId: expandedMemberId,
              graph: {
                edges: edgesRef.current,
                mcpServers: mcpServers,
                nodes: nodesRef.current,
              },
              nodeId: grabbed.id,
              position: grabbed.position,
            })
          : null;
      if (sameCanvasDrop(dropRef.current, next)) return;
      dropRef.current = next;
      setDrop(next);
    },
    [collapsedFrames, expandedMemberId, mcpServers],
  );

  // React Flow's grid snap lets cards land on each other: each steps to a clear spot.
  const onNodeDragStop: OnNodeDrag = useCallback(
    (_event, grabbed, dragged) => {
      isDraggingNode.current = false;
      const pending = dropRef.current;
      dropRef.current = null;
      setDrop(null);
      if (pending?.refusal === null && pending.nodeId === grabbed.id) {
        editGraph((nodes, edges) =>
          applyCanvasDrop(
            { edges: edges, mcpServers: mcpServers, nodes: nodes },
            pending,
          ),
        );

        return;
      }
      const draggedIds = new Set(dragged.map((node) => node.id));
      const graph = framedGraphRef.current;
      // Dragged frames count where they were dropped, which the last render does not know.
      const occupied = boardRects(
        [
          ...(graph?.nodes ?? []).filter((node) => !draggedIds.has(node.id)),
          ...dragged.filter((node) => node.type === "frame"),
        ],
        graph?.frames ?? [],
      );
      const settled = new Map<string, FlowPosition>();
      const ordered = [
        grabbed,
        ...dragged.filter((node) => node.id !== grabbed.id),
      ].filter((node) => node.type !== "frame");
      for (const node of ordered) {
        const position = findFreePosition(node.position, occupied);
        occupied.push(...boardRects([{ ...node, position: position }], []));
        settled.set(node.id, position);
      }
      setNodes((nds) => applyPositions(nds, settled));
      scheduleSave();
    },
    [setNodes, scheduleSave, editGraph, mcpServers],
  );

  const onNodesDelete = useCallback(() => {
    setSelectedNode(null);
    scheduleSave();
  }, [scheduleSave]);

  const openNode = useCallback(
    (nodeId: string): void => {
      // The flat node, so the panel and the re-centre read absolute positions.
      const node = nodesRef.current.find((item) => item.id === nodeId);
      if (!node) return;
      setFocusedFrameId(null);
      setSelectedAt(performance.now());
      setSelectedNode(node);
      closeDeploys();
    },
    [closeDeploys],
  );
  const openDeploys = useCallback(
    (resource?: DeployResource): void => {
      setSelectedNode(null);
      showDeploys(resource);
    },
    [showDeploys],
  );
  const stageDeploys = deploys.deploys;
  const lastDeploy = useCallback(
    (kind: string, name: string): StageDeploy | undefined =>
      lastDeployOf(stageDeploys, { kind: kind, name: name }),
    [stageDeploys],
  );

  const requestNodeDelete = useCallback((nodeId: string): void => {
    const node = nodesRef.current.find((item) => item.id === nodeId);
    if (!node) return;
    setDeleteNode(node);
    setDeleteOpen(true);
  }, []);

  const pickNode = useCallback(
    (node: Node): void => {
      clearRefusal();
      if (node.type === "frame") {
        setSelectedNode(null);
        setFocusedFrameId(node.id);

        return;
      }
      openNode(node.id);
    },
    [clearRefusal, openNode],
  );
  const onNodeClick: NodeMouseHandler = useCallback(
    (_event, node) => pickNode(node),
    [pickNode],
  );

  const onPaneClick = useCallback(() => {
    clearRefusal();
    setSelectedNode(null);
    setFocusedFrameId(null);
  }, [clearRefusal]);
  const onOpenCreateConfig = useCallback(
    (position?: FlowPosition) => {
      setAgentCreatePosition(position ?? getFreeAddPosition());
      setConfigDialogOpen(true);
    },
    [getFreeAddPosition],
  );
  const onConfigDialogOpenChange = useCallback((open: boolean) => {
    setConfigDialogOpen(open);
    if (!open) setAgentCreatePosition(null);
  }, []);
  const onOpenSourcePicker = useCallback(() => {
    // The empty guide lists the sources: focus it after a closing menu hands focus back.
    const emptyGuide = emptyGuideRef.current;
    if (emptyGuide) {
      requestAnimationFrame(() =>
        emptyGuide
          .querySelector<HTMLButtonElement>("button:enabled")
          ?.focus({ focusVisible: true }),
      );

      return;
    }
    setAgentCreatePosition(getFreeAddPosition());
    setSourcePickerOpen(true);
  }, [getFreeAddPosition]);
  useShortcut("canvas.addAgent", () => canWrite && onOpenSourcePicker());
  const openAddService = useCallback(
    (kind: ServiceKind): void => {
      const position = getFreeAddPosition();
      const nearest = findNearestAgentNode(nodesRef.current, position);
      const [agentId = null] = autoWiredAgentIds(
        nodesRef.current,
        nearest ? [nearest.id] : [],
      );
      setAddService({
        kind: kind,
        agentId: agentId,
        open: true,
        position: position,
      });
    },
    [getFreeAddPosition],
  );
  useShortcut("canvas.addSkill", () => canWrite && openAddService("skill"));
  useShortcut("canvas.addSandbox", () => canWrite && openAddService("sandbox"));
  useShortcut(
    "canvas.addWorkspace",
    () => canWrite && openAddService("workspace"),
  );
  useShortcut("canvas.addMcp", () => canWrite && openAddService("mcp"));

  // The Broods agent dock's canvas steps land here, checked like a drag would be.
  const saveMcp = useAction(api.mcp.saveForNode);
  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- a window event listener
  useEffect(
    () =>
      onCanvasAction(async (action): Promise<string | undefined> => {
        if (refusedWrite) return refusedWrite;
        if (action.kind === "checkWrite") return undefined;
        if (action.kind === "connect") {
          const connection = dockConnection(nodesRef.current, action);
          if (typeof connection === "string") return connection;
          const refusal = connectionRefusal(getConnectionGraph(), connection);
          if (refusal) return refusal;
          onConnect(connection);

          return undefined;
        }
        const agent = dockAgent(nodesRef.current, action.agent);
        if (typeof agent === "string") return agent;
        if (action.kind === "addNode") {
          const template = NODE_TEMPLATES.find(
            (item) => item.type === action.nodeType,
          );
          if (!template || !agent) return "Nothing to add.";
          addNode(template.type, template.label, undefined, [agent.id]);

          return undefined;
        }
        if (!stageId) return "Pick a stage first.";
        const nodeId = String(nextId.current);
        addNode(
          "mcp",
          action.name,
          { label: action.name },
          agent ? [agent.id] : undefined,
        );
        try {
          await saveMcp({
            nodeId: nodeId,
            nodeLabel: action.name,
            projectId: projectId,
            stageId: stageId,
            url: action.url,
          });
        } catch (error) {
          // No server row means no node, so a retried Apply does not add a second one.
          editGraph((nodes, edges) => ({
            edges: edges.filter(
              (edge) => edge.source !== nodeId && edge.target !== nodeId,
            ),
            nodes: nodes.filter((node) => node.id !== nodeId),
          }));
          throw error;
        }

        return undefined;
      }),
    [
      addNode,
      editGraph,
      getConnectionGraph,
      onConnect,
      projectId,
      refusedWrite,
      saveMcp,
      stageId,
    ],
  );
  useShortcut("canvas.rename", () => {
    if (canWrite && selectedNode) setRenamingNodeId(selectedNode.id);
  });
  useShortcut("canvas.delete", () => {
    if (canWrite && selectedNode) requestNodeDelete(selectedNode.id);
  });
  useShortcut("canvas.open", () => {
    if (selectedNode) openNode(selectedNode.id);
  });
  useShortcut("canvas.group", () => {
    if (!canWrite || !selectedNode) return;
    const action = buildNodeMenu(selectedNode.id)?.groups[0];
    if (action) setNodesUngrouped(action.nodeIds, action.kind !== "rejoin");
  });
  useShortcut("canvas.makeDefault", () => {
    if (!canWrite || !selectedNode) return;
    const link = buildNodeMenu(selectedNode.id)?.links.find(
      (entry) => entry.kind === "make-default" && !entry.disabledReason,
    );
    if (link?.kind === "make-default")
      makeDefault(link.agentId, selectedNode.id);
  });
  useShortcut("canvas.fitView", () => fitView(FIT_VIEW_OPTIONS));
  useShortcut("canvas.tidy", () => canWrite && tidyLayout());
  useShortcut("canvas.deploys", () =>
    deploys.open ? closeDeploys() : openDeploys(),
  );
  useShortcut("canvas.zoomIn", () => zoomIn());
  useShortcut("canvas.zoomOut", () => zoomOut());

  const requestedNodeId = searchParams.get("node");
  const hasRequestedNode = nodes.some((node) => node.id === requestedNodeId);
  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- router ?node= opens its card
  useEffect(() => {
    if (requestedNodeId && hasRequestedNode) openNode(requestedNodeId);
  }, [hasRequestedNode, openNode, requestedNodeId]);

  const onCreateAgentFromPicker = useCallback(() => {
    onOpenCreateConfig(agentCreatePosition ?? getFreeAddPosition());
  }, [agentCreatePosition, getFreeAddPosition, onOpenCreateConfig]);

  const onEdgesDeleteHandler = useCallback(() => {
    scheduleSave();
  }, [scheduleSave]);

  const onAddServiceOpenChange = useCallback((open: boolean): void => {
    setAddService((current) => (current ? { ...current, open: open } : null));
  }, []);

  const isServiceNameTaken = useCallback(
    (kind: ServiceKind, name: string): boolean =>
      nodesRef.current.some(
        (node) => node.type === kind && node.data.label === name,
      ),
    [],
  );

  // A URL server is saved first: the save connects to it, and a refusal adds no node.
  const onAddService = useCallback(
    async (draft: ServiceDraft): Promise<AddedService> => {
      if (!addService) throw new Error("Open the service dialog first.");
      const nodeId = String(nextId.current++);
      let tools: number | null = null;
      if (draft.kind === "mcp" && draft.mcpSource === "http") {
        if (!stageId) throw new Error("Pick a stage first.");
        const agent: Node<{ agentConfigId?: Id<"agentConfigs"> }> | undefined =
          nodesRef.current.find(
            (item) => item.type === "agent" && item.id === draft.agentId,
          );
        if (draft.agentId && !agent?.data.agentConfigId) {
          throw new Error("Select an agent that is still on the canvas.");
        }
        const saved = await saveMcp({
          enableOnAgent: agent?.data.agentConfigId,
          nodeId: nodeId,
          nodeLabel: draft.name,
          projectId: projectId,
          stageId: stageId,
          url: draft.url,
          token: draft.token || undefined,
        });
        tools = saved.verified ? saved.tools.length : null;
      }
      addNode(
        draft.kind,
        draft.name,
        { label: draft.name, ...serviceNodeData(draft) },
        draft.agentId ? [draft.agentId] : [],
        { id: nodeId, position: addService.position },
      );

      return { nodeId: nodeId, tools: tools };
    },
    [addNode, addService, projectId, saveMcp, stageId],
  );

  const removeNode = useCallback(
    (nodeId: string) => {
      editGraph((nodes, edges) => ({
        edges: edges.filter((e) => e.source !== nodeId && e.target !== nodeId),
        nodes: nodes.filter((n) => n.id !== nodeId),
      }));
      setSelectedNode(null);
    },
    [editGraph],
  );

  const updateNodeLabel = useCallback(
    (nodeId: string, label: string) => {
      editGraph((nodes, edges) => ({
        edges: edges,
        nodes: nodes.map((n) =>
          n.id === nodeId ? { ...n, data: { ...n.data, label: label } } : n,
        ),
      }));
      setSelectedNode((current) =>
        current?.id === nodeId
          ? { ...current, data: { ...current.data, label: label } }
          : current,
      );
    },
    [editGraph],
  );

  const updateNodeData = useCallback(
    (nodeId: string, patch: Partial<BaseNodeData>) => {
      editGraph((nodes, edges) => ({
        edges: edges,
        nodes: nodes.map((n) =>
          n.id === nodeId ? { ...n, data: { ...n.data, ...patch } } : n,
        ),
      }));
      setSelectedNode((current) =>
        current?.id === nodeId
          ? { ...current, data: { ...current.data, ...patch } }
          : current,
      );
    },
    [editGraph],
  );

  const mountTargetsOf = useCallback(
    (workspaceId: string): WorkspaceMountTarget[] =>
      canWrite
        ? workspaceMountTargets(nodesRef.current, edgesRef.current, workspaceId)
        : [],
    [canWrite],
  );

  const setWorkspaceMountTarget = useCallback(
    (workspaceId: string, target: WorkspaceMountTarget): void => {
      editGraph((nodes, edges) =>
        setWorkspaceMount(
          { edges: edges, mcpServers: mcpServers, nodes: nodes },
          workspaceId,
          target,
        ),
      );
    },
    [editGraph, mcpServers],
  );

  const isLoading = canvasLayout === undefined;
  const isEmpty = !isLoading && nodes.length === 0;

  const infraKey = useMemo(
    () =>
      JSON.stringify({
        n: nodes.map((n) => {
          const d = n.data as BaseNodeData;

          return [
            n.id,
            n.type,
            d?.resourceId,
            d?.label,
            d?.mountName,
            d?.readOnly === true,
            n.data.sandboxOrder,
          ];
        }),
        e: edges.map((e) => [e.source, e.target, e.type]),
      }),
    [nodes, edges],
  );
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- infraKey has no positions: drags skip
  const topology = useMemo(() => ({ edges: edges, nodes: nodes }), [infraKey]);
  const { infraAnalysis, orderNumbers, workspaceOnly } = useMemo(
    () => ({
      infraAnalysis: analyzeCanvasInfra(topology.nodes, topology.edges),
      orderNumbers: agreedSandboxOrderNumbers(topology.nodes, topology.edges),
      workspaceOnly: workspaceOnlySandboxIds(topology.nodes, topology.edges),
    }),
    [topology],
  );
  const framesContext = useMemo(
    () => ({
      agentBadges: agentBadges,
      canWrite: canWrite,
      lastDeployOf: lastDeploy,
      expandedMemberId: expandedMemberId,
      machineConnections: machineConnections,
      mcpServers: mcpServersByNode,
      mountTargetsOf: mountTargetsOf,
      onOpenDeploys: openDeploys,
      onRenameNode: updateNodeLabel,
      onRenaming: setRenamingNodeId,
      onSetWorkspaceMount: setWorkspaceMountTarget,
      onToggleFrame: toggleFrame,
      renamingNodeId: renamingNodeId,
      sandboxOrderNumbers: orderNumbers,
      workspaceOnlySandboxIds: workspaceOnly,
    }),
    [
      agentBadges,
      canWrite,
      lastDeploy,
      openDeploys,
      expandedMemberId,
      machineConnections,
      mcpServersByNode,
      mountTargetsOf,
      updateNodeLabel,
      setWorkspaceMountTarget,
      toggleFrame,
      renamingNodeId,
      orderNumbers,
      workspaceOnly,
    ],
  );
  const frameMenu = useMemo(() => {
    const frame = framedGraph.frames.find((item) => item.id === menuNodeId);

    return frame && acceptsNewMember(frame) ? frame : null;
  }, [menuNodeId, framedGraph]);

  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- rAF commit-to-paint sample
  useEffect(() => {
    const startedAt = performance.now();
    const frame = requestAnimationFrame(() => {
      reportPerf("canvas.render", performance.now() - startedAt, {
        attributes: {
          nodes: topology.nodes.length,
          edges: topology.edges.length,
        },
      });
    });

    return () => cancelAnimationFrame(frame);
  }, [topology]);

  const focusedFrameMembers = useMemo(
    () =>
      framedGraph.frames.find((frame) => frame.id === focusedFrameId)
        ?.memberIds ?? [],
    [framedGraph.frames, focusedFrameId],
  );
  const focusedFrameKey = focusedFrameMembers.join("\n");
  const focusedIds = useMemo(() => {
    const seeds = selectedNode
      ? [selectedNode.id]
      : focusedFrameKey
        ? focusedFrameKey.split("\n")
        : [];

    return seeds.length === 0
      ? null
      : focusedNodeIds(topology.nodes, topology.edges, seeds);
  }, [selectedNode, focusedFrameKey, topology]);

  const litIds = useMemo(() => {
    if (!focusedIds) return null;
    const lit = new Set(focusedIds);
    for (const frame of framedGraph.frames) {
      if (frame.memberIds.some((id) => focusedIds.has(id))) lit.add(frame.id);
    }

    return lit;
  }, [focusedIds, framedGraph.frames]);

  const displayNodes = useMemo(() => {
    if (!litIds) return framedGraph.nodes;

    return framedGraph.nodes.map((n) => {
      if (litIds.has(n.id)) return n;
      let dimmed = dimmedNodeCache.get(n);
      if (!dimmed) {
        dimmed = { ...n, style: { ...n.style, opacity: 0.5 } };
        dimmedNodeCache.set(n, dimmed);
      }

      return dimmed;
    });
  }, [framedGraph.nodes, litIds]);

  const displayEdges = useMemo(() => {
    const base = dedupeEdges(framedGraph.edges);
    if (!litIds) return base;

    return base.map((e) => {
      if (litIds.has(e.source) && litIds.has(e.target)) return e;
      let dimmed = dimmedEdgeCache.get(e);
      if (!dimmed) {
        dimmed = { ...e, style: { ...e.style, opacity: 0.12 } };
        dimmedEdgeCache.set(e, dimmed);
      }

      return dimmed;
    });
  }, [framedGraph.edges, litIds]);

  // A focused card opens as a click opens it. Once open, Enter is left to rename.
  function onCardKeyDown(event: React.KeyboardEvent<HTMLElement>): void {
    if (event.key !== "Enter" && event.key !== " ") return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (!(event.target instanceof HTMLElement)) return;
    if (!event.target.matches(".react-flow__node")) return;
    const id = event.target.dataset.id;
    const node = displayNodes.find((item) => item.id === id);
    if (!node || node.id === selectedNode?.id) return;
    event.preventDefault();
    pickNode(node);
  }

  const proposed = useProposedNodes();
  const drawn = useMemo(
    () =>
      withProposal(displayNodes, displayEdges, proposed.nodes, proposed.failed),
    [displayNodes, displayEdges, proposed],
  );

  const flow = (
    <ReactFlow
      nodes={drawn.nodes}
      edges={drawn.edges}
      onNodesChange={onNodesChange}
      onEdgesChange={onEdgesChange}
      onConnect={onConnect}
      onConnectStart={clearRefusal}
      onConnectEnd={onConnectEnd}
      isValidConnection={isValidConnection}
      onNodeDrag={onNodeDrag}
      onNodeDragStart={onNodeDragStart}
      onNodeDragStop={onNodeDragStop}
      onNodesDelete={onNodesDelete}
      onEdgesDelete={onEdgesDeleteHandler}
      onNodeClick={onNodeClick}
      onKeyDown={onCardKeyDown}
      onPaneClick={onPaneClick}
      onMoveStart={(event) => {
        if (event) window.clearTimeout(recenterTimer.current);
      }}
      nodesDraggable={canWrite}
      nodesConnectable={canWrite}
      snapToGrid
      snapGrid={SNAP_GRID}
      nodeTypes={CANVAS_NODE_TYPES}
      edgeTypes={CANVAS_EDGE_TYPES}
      connectionMode={ConnectionMode.Loose}
      connectionRadius={CONNECTION_RADIUS}
      fitView
      fitViewOptions={FIT_VIEW_OPTIONS}
      minZoom={CANVAS_MIN_ZOOM}
      maxZoom={1.5}
      deleteKeyCode={null}
      colorMode={resolvedTheme === "dark" ? "dark" : "light"}
      proOptions={PRO_OPTIONS}
      defaultEdgeOptions={DEFAULT_EDGE_OPTIONS}
    >
      <Background
        bgColor="var(--canvas-bg)"
        color="var(--canvas-grid)"
        gap={GRID}
        size={2}
      />
      <Panel position="top-left">
        <div className="flex flex-col gap-1">
          <CanvasControls onTidy={tidyLayout} />
          <CanvasDeploysButton
            active={deploys.open}
            news={deploys.news}
            onClick={() => (deploys.open ? closeDeploys() : openDeploys())}
          />
        </div>
      </Panel>
      <CanvasNoticeStrip>
        <DockApplyBar />
        <CanvasKeyReady projectId={projectId} stageId={stageId} />
        <CanvasRefusal ref={refusalRef} getGraph={getConnectionGraph} />
        <CanvasDropPreview drop={drop} />
        <CanvasSaveStatus
          state={saveState}
          message={saveError}
          onRetry={retrySave}
        />
      </CanvasNoticeStrip>
    </ReactFlow>
  );

  const agentOptions = useMemo(
    () =>
      autoWiredAgentIds(
        nodes,
        nodes.filter((node) => node.type === "agent").map((node) => node.id),
      ).map((id) => {
        const label = nodes.find((node) => node.id === id)?.data.label;

        return { id: id, label: typeof label === "string" ? label : id };
      }),
    [nodes],
  );
  const sidePanelWanted = useEverTrue(selectedNode !== null);
  const sourcePickerWanted = useEverTrue(sourcePickerOpen);
  const configDialogWanted = useEverTrue(configDialogOpen);
  const addServiceWanted = useEverTrue(addService !== null);

  return (
    <InfraAnalysisProvider value={infraAnalysis}>
      <div className="relative flex size-full overflow-hidden">
        <div
          ref={canvasContainerRef}
          data-save-state={saveState}
          className="relative h-full min-w-0 flex-1 overflow-hidden"
        >
          <ContextMenu>
            <ContextMenuTrigger
              className="size-full"
              onContextMenu={onContextMenu}
            >
              <CanvasFramesProvider value={framesContext}>
                <AgentRunsProvider value={runsContext}>
                  <SandboxInstancesProvider value={instancesContext ?? null}>
                    <FarZoomScope>{flow}</FarZoomScope>
                  </SandboxInstancesProvider>
                </AgentRunsProvider>
              </CanvasFramesProvider>
            </ContextMenuTrigger>
            {canWrite && nodeMenu && (
              <ContextMenuContent className="w-60">
                <CanvasNodeMenu
                  {...nodeMenu}
                  onOpen={openNode}
                  onDelete={requestNodeDelete}
                  onMakeDefault={makeDefault}
                  onRemoveEdge={removeEdge}
                  onRename={setRenamingNodeId}
                  onSetMount={setWorkspaceMountTarget}
                  onSetUngrouped={setNodesUngrouped}
                />
              </ContextMenuContent>
            )}
            {canWrite && !nodeMenu && frameMenu && (
              <ContextMenuContent className="w-56">
                <ContextMenuGroup>
                  <ContextMenuLabel variant="muted">
                    {frameMenu.label}
                  </ContextMenuLabel>
                  <ContextMenuItem
                    className="cursor-pointer"
                    onClick={() => addToFrame(frameMenu)}
                  >
                    <Group />
                    Add to this group
                  </ContextMenuItem>
                </ContextMenuGroup>
              </ContextMenuContent>
            )}
            {canWrite && !nodeMenu && !frameMenu && (
              <ContextMenuContent className="w-48">
                <ContextMenuGroup>
                  <ContextMenuLabel variant="muted">
                    Add service
                  </ContextMenuLabel>
                </ContextMenuGroup>
                {NODE_TEMPLATES.map(({ type, label, icon: Icon }, index) => (
                  <Fragment key={type}>
                    {index === NODE_TEMPLATES.length - 1 && (
                      <ContextMenuSeparator />
                    )}
                    <ContextMenuItem
                      className="cursor-pointer"
                      onClick={() =>
                        type === "agent"
                          ? onOpenSourcePicker()
                          : openAddService(type)
                      }
                    >
                      <Icon />
                      {label}
                      <ShortcutKeys
                        id={NODE_TYPE_SHORTCUTS[type]}
                        className="ml-auto"
                      />
                    </ContextMenuItem>
                  </Fragment>
                ))}
              </ContextMenuContent>
            )}
          </ContextMenu>

          {deploys.picked && pastShown && (
            <DeployCanvasView
              deploy={deploys.picked}
              edgeTypes={CANVAS_EDGE_TYPES}
              frames={framesContext}
              nodeTypes={CANVAS_NODE_TYPES}
              onBack={() => deploys.pick(null)}
            />
          )}
          {isEmpty && canWrite && (
            <EmptyCanvasGuide
              ref={emptyGuideRef}
              onCreateConfig={() => onOpenCreateConfig()}
            />
          )}
          {isEmpty && !canWrite && !pastShown && (
            <p className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center text-sm text-muted-foreground">
              No services yet. An organization admin can add one.
            </p>
          )}
        </div>

        {sidePanelWanted && (
          <SidePanelSlot node={selectedNode}>
            {(node) => (
              <NodeSidePanel
                node={node}
                closing={selectedNode === null}
                selectedAt={selectedAt}
                onClose={() => {
                  const closed = document.querySelector<HTMLElement>(
                    `.react-flow__node[data-id="${CSS.escape(selectedNode?.id ?? "")}"]`,
                  );
                  onPaneClick();
                  // React Flow blurs a node on Escape; focus it once that has run.
                  setTimeout(() => closed?.focus());
                }}
                onRequestDelete={requestNodeDelete}
                onUpdateNodeLabel={updateNodeLabel}
                onUpdateNodeData={updateNodeData}
              />
            )}
          </SidePanelSlot>
        )}

        {stageId && (
          <SidePanelSlot node={deploys.open ? deploys : null}>
            {(state) =>
              state && (
                <DeploysPanel
                  closing={!deploys.open}
                  projectId={projectId}
                  stageId={stageId}
                  state={state}
                />
              )
            }
          </SidePanelSlot>
        )}

        {deleteNode && (
          <NodeDeleteDialog
            key={deleteNode.id}
            node={deleteNode}
            open={deleteOpen}
            onOpenChange={setDeleteOpen}
            onRemoved={removeNode}
          />
        )}

        {sourcePickerWanted && (
          <AgentSourcePickerDialog
            open={sourcePickerOpen}
            onOpenChange={setSourcePickerOpen}
            onCreateNew={onCreateAgentFromPicker}
          />
        )}

        {configDialogWanted && (
          <CreateAgentConfigDialog
            projectId={projectId}
            stageId={stageId}
            open={configDialogOpen}
            onOpenChange={onConfigDialogOpenChange}
            initialCanvasPosition={agentCreatePosition}
          />
        )}

        {addServiceWanted && addService && (
          <AddServiceDialog
            key={addService.kind}
            kind={addService.kind}
            open={addService.open}
            onOpenChange={onAddServiceOpenChange}
            agents={agentOptions}
            defaultAgentId={addService.agentId}
            isNameTaken={isServiceNameTaken}
            onAdd={onAddService}
            onOpenNode={openNode}
          />
        )}
      </div>
    </InfraAnalysisProvider>
  );
}
