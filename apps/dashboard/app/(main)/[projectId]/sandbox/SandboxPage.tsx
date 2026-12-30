"use client";

import { EmptyState } from "@/app/components/EmptyState";
import { lazyComponent } from "@/app/components/LazyComponent";
import { useStage } from "@/app/hooks/useStage";
import { useStageSession } from "@/app/hooks/useStageSession";
import { chunk } from "@/app/lib/chunk";
import { pickTab, SANDBOX_TABS } from "@/app/lib/navigation";
import { cn } from "@/app/lib/utils";
import { api } from "@broods/convex/_generated/api";
import { configObject, parseOr } from "@broods/convex/model/storedJson";
import type { Id } from "@broods/convex/_generated/dataModel";
import type { CanvasNode } from "@broods/convex/model/canvasShapes";
import { useQuery } from "convex/react";
import { useParams, useSearchParams } from "next/navigation";
import { useMemo } from "react";
import {
  type ConfiguredSandbox,
  SandboxInstancesTable,
} from "./components/SandboxInstancesTable";
import type { SandboxLogsPanel as SandboxLogsPanelType } from "./components/SandboxLogsPanel";
import type { SandboxObservabilityScope } from "./components/SandboxLogTail";
import { SandboxPolicyTable } from "./components/SandboxPolicyTable";
import { SandboxSnapshotsTable } from "./components/SandboxSnapshotsTable";

const SandboxLogsPanel = lazyComponent(
  chunk((): Promise<typeof SandboxLogsPanelType> =>
    import("./components/SandboxLogsPanel").then((mod) => mod.SandboxLogsPanel),
  ),
  LogsLoading,
);

export function SandboxPage(): React.JSX.Element {
  const params = useParams<{ projectId: string }>();
  const projectId = params.projectId as Id<"projects">;
  const { stageId: activeStageId, stageArgs } = useStage();
  const instances = useQuery(
    api.sandbox.instances.listForActiveOrg,
    activeStageId ? { projectId: projectId, stageId: activeStageId } : "skip",
  );
  const machines = useQuery(api.sandbox.machines.listForActiveOrg, stageArgs);
  const layout = useQuery(
    api.canvas.getByProject,
    activeStageId ? { projectId: projectId, stageId: activeStageId } : "skip",
  );
  const snapshots = useQuery(api.sandbox.snapshots.listForActiveOrg, {});
  const agents = useQuery(api.agent.agents.listForProject, {
    projectId: projectId,
  });
  const account = useQuery(api.dashboardReads.activeAccount, {});
  const observability = useObservabilityScope(projectId, activeStageId);

  const agentNames = useMemo(
    () => (agents ?? []).map(({ _id, name }) => ({ id: _id, name: name })),
    [agents],
  );
  const searchParams = useSearchParams();
  const tab = pickTab(SANDBOX_TABS, searchParams.get("tab"));
  const view = tab.id;

  // Undefined until the open tab's own data lands: the other tabs' data never holds it up.
  let table: React.JSX.Element | undefined;
  if (view === "snapshots") {
    if (snapshots) {
      table = (
        <SandboxSnapshotsTable projectId={projectId} snapshots={snapshots} />
      );
    }
  } else if (view === "logs") {
    if (observability === null) {
      table = (
        <EmptyState
          title="Nothing deployed to this stage yet"
          detail="Background jobs print here once an agent of this stage runs one."
        />
      );
    } else if (observability && !observability.keyResolving) {
      table = (
        <SandboxLogsPanel
          key={activeStageId}
          agents={agentNames}
          projectId={projectId}
          scope={observability}
          stageId={activeStageId}
        />
      );
    }
  } else if (instances && layout !== undefined) {
    if (view !== "instances") {
      table = (
        <SandboxPolicyTable
          instances={instances}
          dimension={view}
          nodes={layout?.nodes ?? []}
        />
      );
    } else if (machines && snapshots) {
      table = (
        <SandboxInstancesTable
          instances={instances}
          machines={machines}
          configured={configuredSandboxes(layout?.nodes ?? [])}
          agents={agents ?? []}
          snapshots={snapshots}
          projectId={projectId}
          observability={observability ?? null}
        />
      );
    }
  }

  return (
    <div className="flex h-full min-w-0 flex-col overflow-auto">
      <h1 className="sr-only">{tab.label}</h1>
      <div
        className={cn(
          "mx-auto flex min-h-0 w-full flex-1 flex-col",
          account && table ? "max-w-none" : "max-w-6xl gap-4 px-6 pt-6 pb-12",
        )}
      >
        {account === null ? (
          <div className="rounded-lg border border-border bg-card px-4 py-8 text-center">
            <p className="text-sm text-muted-foreground">
              Your organization is not provisioned yet. Provision the broods
              account in settings before using sandboxes.
            </p>
          </div>
        ) : account && table ? (
          table
        ) : (
          <p data-loading="" className="text-sm text-muted-foreground">
            Loading…
          </p>
        )}
      </div>
    </div>
  );
}

// Two cards can share one record, so rows are keyed by the record.
function configuredSandboxes(nodes: CanvasNode[]): ConfiguredSandbox[] {
  const byId = new Map<string, ConfiguredSandbox>();
  for (const node of nodes) {
    const { label, resourceId, config } = node.data;
    if (node.type !== "sandbox" || typeof resourceId !== "string") continue;
    const provider = parseOr(configObject, config, {}).provider;
    byId.set(resourceId, {
      id: resourceId,
      name: typeof label === "string" ? label : "sandbox",
      provider: typeof provider === "string" ? provider : "lambda",
    });
  }

  return [...byId.values()];
}

// A stage session any member can mint, so the permanent runtime key never reaches this page.
// Undefined while loading, null for a stage with no deployment.
function useObservabilityScope(
  projectId: Id<"projects">,
  stageId: Id<"stages"> | null,
): (SandboxObservabilityScope & { keyResolving: boolean }) | null | undefined {
  const deployment = useQuery(
    api.agent.deployments.getForStage,
    stageId ? { projectId: projectId, stageId: stageId } : "skip",
  );
  const session = useStageSession(projectId, stageId);

  return deployment
    ? {
        projectSlug: deployment.projectSlug,
        stageSlug: deployment.stageSlug,
        apiKey: session ?? undefined,
        keyResolving: session === undefined,
      }
    : deployment;
}

// Where the page's own loading line sits, so the text does not move when the panel takes over.
function LogsLoading(): React.JSX.Element {
  return (
    <p
      data-loading=""
      className="mx-auto w-full max-w-6xl px-6 pt-6 text-sm text-muted-foreground"
    >
      Loading…
    </p>
  );
}
