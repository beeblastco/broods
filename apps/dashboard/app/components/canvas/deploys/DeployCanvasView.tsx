"use client";

import {
  CANVAS_MIN_ZOOM,
  FIT_VIEW_OPTIONS,
} from "@/app/components/canvas/CanvasControl";
import {
  CanvasFramesProvider,
  type CanvasFramesValue,
} from "@/app/components/canvas/CanvasFramesContext";
import { InfraAnalysisProvider } from "@/app/components/canvas/InfraAnalysisContext";
import { useNow } from "@/app/hooks/useNow";
import { buildFramedGraph } from "@/app/lib/canvasFrameNodes";
import { analyzeCanvasInfra } from "@/app/lib/canvasRuntimeRefs";
import type { StageDeploy } from "@/app/lib/deploys";
import { cn } from "@/app/lib/utils";
import { relativeTime } from "@/app/(main)/[projectId]/sandbox/components/sandboxFormat";
import { api } from "@broods/convex/_generated/api";
import {
  agreedSandboxOrderNumbers,
  workspaceOnlySandboxIds,
} from "@broods/convex/model/canvasFrames";
import { applyTidyLayout, GRID } from "@broods/convex/model/canvasLayout";
import {
  Background,
  ConnectionMode,
  ReactFlow,
  ReactFlowProvider,
  type Edge,
  type EdgeTypes,
  type Node,
  type NodeTypes,
} from "@xyflow/react";
import { useQuery } from "convex/react";
import { useTheme } from "next-themes";
import { useMemo } from "react";

const MARK: Record<"added" | "changed", string> = {
  added: "rounded-lg outline-2 outline-offset-2 outline-success",
  changed: "rounded-lg outline-2 outline-offset-2 outline-warning",
};
const NO_FRAMES: ReadonlySet<string> = new Set();
const PRO_OPTIONS = { hideAttribution: true };

/** The canvas as one deploy left it, read only, over the live one. */
export function DeployCanvasView({
  deploy,
  edgeTypes,
  frames,
  nodeTypes,
  onBack,
}: {
  deploy: StageDeploy;
  edgeTypes: EdgeTypes;
  frames: CanvasFramesValue;
  nodeTypes: NodeTypes;
  onBack: () => void;
}): React.JSX.Element {
  const now = useNow();
  const { resolvedTheme } = useTheme();
  const canvas = useQuery(api.stageDeploys.canvas, { deployId: deploy.id });
  const graph = useMemo(() => {
    const edges = (canvas?.edges ?? []) as Edge[];
    // A deploy saved before the card grew holds positions too tight for today's card.
    const nodes = applyTidyLayout(
      (canvas?.nodes ?? []) as Node[],
      edges,
      frames.mcpServers,
    );
    const framed = buildFramedGraph(
      nodes,
      edges,
      [...frames.mcpServers.values()],
      NO_FRAMES,
      null,
      null,
    );
    const marks = new Map(
      deploy.changes.flatMap((entry): [string, string][] =>
        entry.change === "removed"
          ? []
          : [[`${entry.kind}:${entry.name}`, MARK[entry.change]]],
      ),
    );

    return {
      analysis: analyzeCanvasInfra(nodes, edges),
      edges: framed.edges,
      nodes: framed.nodes.map((node) => {
        const mark = marks.get(`${node.type}:${String(node.data.label)}`);

        return mark ? { ...node, className: cn(node.className, mark) } : node;
      }),
      orderNumbers: agreedSandboxOrderNumbers(nodes, edges),
      workspaceOnly: workspaceOnlySandboxIds(nodes, edges),
    };
  }, [canvas, deploy.changes, frames.mcpServers]);
  const readOnly = useMemo(
    (): CanvasFramesValue => ({
      ...frames,
      canWrite: false,
      lastDeployOf: undefined,
      expandedMemberId: null,
      mountTargetsOf: () => [],
      onOpenDeploys: undefined,
      onRenameNode: undefined,
      onRenaming: undefined,
      sandboxOrderNumbers: graph.orderNumbers,
      workspaceOnlySandboxIds: graph.workspaceOnly,
    }),
    [frames, graph],
  );

  return (
    <div
      data-slot="deploy-view"
      className="absolute inset-0 z-10 bg-background"
    >
      <ReactFlowProvider>
        <InfraAnalysisProvider value={graph.analysis}>
          <CanvasFramesProvider value={readOnly}>
            <ReactFlow
              key={deploy.id}
              nodes={graph.nodes}
              edges={graph.edges}
              nodeTypes={nodeTypes}
              edgeTypes={edgeTypes}
              colorMode={resolvedTheme === "dark" ? "dark" : "light"}
              connectionMode={ConnectionMode.Loose}
              fitView
              fitViewOptions={FIT_VIEW_OPTIONS}
              minZoom={CANVAS_MIN_ZOOM}
              maxZoom={1.5}
              nodesConnectable={false}
              nodesDraggable={false}
              elementsSelectable={false}
              deleteKeyCode={null}
              proOptions={PRO_OPTIONS}
            >
              <Background
                bgColor="var(--canvas-bg)"
                color="var(--canvas-grid)"
                gap={GRID}
                size={2}
              />
            </ReactFlow>
          </CanvasFramesProvider>
        </InfraAnalysisProvider>
      </ReactFlowProvider>
      <div className="absolute top-3 left-1/2 flex -translate-x-1/2 items-center gap-3 rounded-lg border border-border bg-card px-3 py-1.5 text-xs">
        <span className="text-muted-foreground">
          {canvas === null
            ? "This deploy kept no canvas"
            : `As deployed ${relativeTime(deploy.createdAt, now)}, read only`}
        </span>
        <button
          type="button"
          className="cursor-pointer font-medium text-foreground hover:underline"
          onClick={onBack}
        >
          Back to live
        </button>
      </div>
    </div>
  );
}
