"use client";

import {
  CANVAS_EDGE_TYPES,
  CANVAS_NODE_TYPES,
} from "@/app/components/canvas/Canvas";
import { FIT_VIEW_OPTIONS } from "@/app/components/canvas/CanvasControl";
import {
  CanvasFramesProvider,
  type CanvasFramesValue,
} from "@/app/components/canvas/CanvasFramesContext";
import { CanvasNodeMenu } from "@/app/components/canvas/CanvasNodeMenu";
import { InfraAnalysisProvider } from "@/app/components/canvas/InfraAnalysisContext";
import { DataTable, DataTableBody } from "@/app/components/DataTable";
import { ProjectRow } from "@/app/components/ProjectRow";
import { Button } from "@/app/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from "@/app/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/app/components/ui/dropdown-menu";
import { InlineEdit } from "@/app/components/ui/inline-edit";
import { Input } from "@/app/components/ui/input";
import { useHydrated } from "@/app/hooks/useHydrated";
import { useRouteIntent } from "@/app/hooks/useRouteIntent";
import { analyzeCanvasInfra } from "@/app/lib/canvasRuntimeRefs";
import {
  applyNodeChanges,
  Background,
  ReactFlow,
  type Node,
} from "@xyflow/react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useMemo, useState } from "react";

const PAGE = "/ui-gallery?tab=inline-edit";

const CARD_NODES: Node[] = [
  {
    data: { label: "triage" },
    id: "triage",
    position: { x: 0, y: 0 },
    type: "agent",
  },
];

const NO_STAGES: readonly never[] = [];

const HOUR_MS = 60 * 60 * 1000;

// Counted from `runsSince` 0: a quiet night, a busy day, one hour with failures.
const ALPHA_RUNS = [9, 10, 11, 12, 13, 14, 15, 16, 20, 23].map(
  (hour, index) => ({
    start: hour * HOUR_MS,
    completed: 2 + ((index * 5) % 9),
    failed: hour === 14 ? 2 : 0,
  }),
);

const CARD_ANALYSIS = analyzeCanvasInfra(CARD_NODES, []);

export function InlineEditStandIn(): React.JSX.Element {
  const hydrated = useHydrated();
  const [renamed, setRenamed] = useState<
    ReadonlyArray<{ id: number; entry: string }>
  >([]);
  const record = (entry: string): void =>
    setRenamed((current) => [...current, { id: current.length, entry: entry }]);

  return (
    <main
      className="flex flex-col gap-10 p-8"
      data-hydrated={hydrated ? "true" : undefined}
    >
      <section data-fixture="inline-edit" className="flex flex-col gap-2">
        <h2 className="text-sm font-medium">Inline edit</h2>
        <NameField onRename={(name) => record(`field ${name}`)} />
        <Input aria-label="Somewhere else" className="w-48" />
      </section>

      <section data-fixture="inline-edit-card" className="flex flex-col gap-2">
        <h2 className="text-sm font-medium">Canvas card</h2>
        <CardCanvas onRename={(name) => record(`card ${name}`)} />
      </section>

      <section data-fixture="inline-edit-project" className="max-w-3xl">
        <DataTable>
          <DataTableBody>
            <ProjectCardStandIn
              initialName="alpha"
              href={`${PAGE}&opened=alpha`}
              canWrite={true}
              onRename={(name) => {
                record(`project ${name}`);

                return Promise.resolve();
              }}
            />
            <ProjectCardStandIn
              initialName="beta"
              href={`${PAGE}&opened=beta`}
              canWrite={true}
              onRename={() => Promise.reject(new Error("Name already taken."))}
            />
            <ProjectCardStandIn
              initialName="gamma"
              href={`${PAGE}&opened=gamma`}
              canWrite={false}
              onRename={() => Promise.resolve()}
            />
          </DataTableBody>
        </DataTable>
      </section>

      <section data-fixture="press-links" className="flex flex-col gap-2">
        <h2 className="text-sm font-medium">Links that go on the press</h2>
        <PressLinks />
      </section>

      <ol data-renamed className="font-mono text-xs text-muted-foreground">
        {renamed.map(({ id, entry }) => (
          <li key={id} data-renamed-entry>
            {entry}
          </li>
        ))}
      </ol>
    </main>
  );
}

function NameField({
  onRename,
}: {
  onRename: (name: string) => void;
}): React.JSX.Element {
  const [name, setName] = useState("Support bot");
  const [editing, setEditing] = useState(false);

  return (
    <div className="flex w-72 items-center gap-2 text-sm font-medium">
      {editing ? (
        <InlineEdit
          value={name}
          label="Agent name"
          onCommit={(next) => {
            setEditing(false);
            setName(next);
            onRename(next);
          }}
          onCancel={() => setEditing(false)}
        />
      ) : (
        <span data-name className="min-w-0 flex-1 truncate">
          {name}
        </span>
      )}
      <Button
        variant="outline"
        size="sm"
        className="cursor-pointer"
        onClick={() => setEditing(true)}
      >
        Rename
      </Button>
    </div>
  );
}

function CardCanvas({
  onRename,
}: {
  onRename: (name: string) => void;
}): React.JSX.Element {
  const [nodes, setNodes] = useState<Node[]>(CARD_NODES);
  const [renamingNodeId, setRenamingNodeId] = useState<string | null>(null);
  const frames = useMemo(
    (): CanvasFramesValue => ({
      agentBadges: {},
      canWrite: true,
      expandedMemberId: null,
      machineConnections: [],
      mcpServers: new Map(),
      mountTargetsOf: () => [],
      onRenameNode: (nodeId, label) => {
        setNodes((current) =>
          current.map((node) =>
            node.id === nodeId
              ? { ...node, data: { ...node.data, label: label } }
              : node,
          ),
        );
        onRename(label);
      },
      onRenaming: setRenamingNodeId,
      onSetWorkspaceMount: () => undefined,
      onToggleFrame: () => undefined,
      renamingNodeId: renamingNodeId,
      sandboxOrderNumbers: new Map(),
      workspaceOnlySandboxIds: new Set(),
    }),
    [onRename, renamingNodeId],
  );

  return (
    <InfraAnalysisProvider value={CARD_ANALYSIS}>
      <CanvasFramesProvider value={frames}>
        <ContextMenu>
          <ContextMenuTrigger className="block h-60 w-xl rounded-lg border border-border">
            <ReactFlow
              nodes={nodes}
              edges={[]}
              nodeTypes={CANVAS_NODE_TYPES}
              edgeTypes={CANVAS_EDGE_TYPES}
              colorMode="dark"
              fitView
              fitViewOptions={FIT_VIEW_OPTIONS}
              maxZoom={1}
              onNodesChange={(changes) =>
                setNodes((current) => applyNodeChanges(changes, current))
              }
              proOptions={{ hideAttribution: true }}
            >
              <Background bgColor="#000" />
            </ReactFlow>
          </ContextMenuTrigger>
          <ContextMenuContent className="w-60">
            <CanvasNodeMenu
              nodeId="triage"
              links={[]}
              groups={[]}
              mounts={[]}
              deleteLocked={false}
              onOpen={() => undefined}
              onDelete={() => undefined}
              onMakeDefault={() => undefined}
              onRemoveEdge={() => undefined}
              onRename={setRenamingNodeId}
              onSetMount={() => undefined}
              onSetUngrouped={() => undefined}
            />
          </ContextMenuContent>
        </ContextMenu>
      </CanvasFramesProvider>
    </InfraAnalysisProvider>
  );
}

function ProjectCardStandIn({
  initialName,
  href,
  canWrite,
  onRename,
}: {
  initialName: string;
  href: string;
  canWrite: boolean;
  onRename: (name: string) => Promise<void>;
}): React.JSX.Element {
  const [name, setName] = useState(initialName);

  return (
    <ProjectRow
      name={name}
      description={`The ${initialName} project`}
      href={href}
      stages={NO_STAGES}
      runs={
        initialName === "alpha"
          ? ALPHA_RUNS
          : initialName === "beta"
            ? NO_STAGES
            : undefined
      }
      runsSince={0}
      updated="2h"
      canWrite={canWrite}
      onRename={(next) => {
        setName(next);

        return onRename(next).catch((error: unknown) => {
          setName(initialName);
          throw error;
        });
      }}
    />
  );
}

function PressLinks(): React.JSX.Element {
  const { handlers } = useRouteIntent();
  const opened = useSearchParams().get("opened");
  const linkHref = `${PAGE}&opened=link`;
  const buttonHref = `${PAGE}&opened=button`;
  const menuHref = `${PAGE}&opened=menu`;

  return (
    <nav aria-label="Press links" className="flex items-center gap-4 text-sm">
      <Link
        href={linkHref}
        prefetch={false}
        {...handlers(linkHref)}
        draggable={false}
      >
        Open by link
      </Link>
      <Button
        variant="outline"
        size="sm"
        className="cursor-pointer"
        {...handlers(buttonHref)}
      >
        Open by button
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button variant="outline" size="sm" className="cursor-pointer">
              Projects
            </Button>
          }
        />
        <DropdownMenuContent>
          <DropdownMenuItem className="cursor-pointer" {...handlers(menuHref)}>
            Open by menu
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Link
        href={PAGE}
        prefetch={false}
        {...handlers(PAGE, true)}
        draggable={false}
      >
        Reset
      </Link>
      <span data-opened className="font-mono text-mono">
        {opened ?? "none"}
      </span>
    </nav>
  );
}
