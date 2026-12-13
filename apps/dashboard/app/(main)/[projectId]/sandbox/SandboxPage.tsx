"use client";

import { useStage } from "@/app/hooks/useStage";
import { useStageSession } from "@/app/hooks/useStageSession";
import { pickTab, SANDBOX_TABS } from "@/app/lib/navigation";
import { cn } from "@/app/lib/utils";
import { api } from "@broods/convex/_generated/api";
import { configObject, parseOr } from "@broods/convex/model/storedJson";
import type { Doc, Id } from "@broods/convex/_generated/dataModel";
import type { CanvasNode } from "@broods/convex/model/canvasShapes";
import { useQuery } from "convex/react";
import { useParams, useSearchParams } from "next/navigation";
import {
  type ConfiguredSandbox,
  SandboxInstancesTable,
} from "./components/SandboxInstancesTable";
import type { SandboxObservabilityScope } from "./components/SandboxLogTail";
import { SandboxPolicyTable } from "./components/SandboxPolicyTable";
import { SandboxSnapshotsTable } from "./components/SandboxSnapshotsTable";

export function SandboxPage(): React.JSX.Element {
  const params = useParams<{ projectId: string }>();
  const projectId = params.projectId as Id<"projects">;
  const { stageId: activeStageId, stageArgs } = useStage();
  const stages = useQuery(api.dashboardReads.stages, {
    projectId: projectId,
  }) as Doc<"stages">[] | undefined;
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

  const searchParams = useSearchParams();
  const tab = pickTab(SANDBOX_TABS, searchParams.get("tab"));
  const view = tab.id;

  const loading =
    stages === undefined ||
    instances === undefined ||
    machines === undefined ||
    layout === undefined ||
    snapshots === undefined ||
    account === undefined;
  const flush = view === "instances" && !loading && Boolean(account);

  return (
    <div
      className={cn(
        "flex h-full min-w-0 flex-col",
        flush ? "overflow-hidden" : "overflow-auto",
      )}
    >
      <h1 className="sr-only">{tab.label}</h1>
      <div
        className={cn(
          "mx-auto flex min-h-0 w-full flex-1 flex-col",
          flush ? "max-w-none" : "max-w-6xl gap-4 px-6 pt-6 pb-12",
        )}
      >
        {loading ? (
          <p className="text-sm text-muted-foreground">Loading...</p>
        ) : !account ? (
          <div className="rounded-lg border border-border bg-card px-4 py-8 text-center">
            <p className="text-sm text-muted-foreground">
              Your organization is not provisioned yet. Provision the broods
              account in settings before using sandboxes.
            </p>
          </div>
        ) : view === "instances" ? (
          <SandboxInstancesTable
            instances={instances}
            machines={machines}
            configured={configuredSandboxes(layout?.nodes ?? [])}
            agents={agents ?? []}
            snapshots={snapshots}
            projectId={projectId}
            observability={observability}
          />
        ) : view === "snapshots" ? (
          <SandboxSnapshotsTable projectId={projectId} snapshots={snapshots} />
        ) : view === "security" ? (
          <SandboxPolicyTable instances={instances} dimension="security" />
        ) : (
          <SandboxPolicyTable instances={instances} dimension="networking" />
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
function useObservabilityScope(
  projectId: Id<"projects">,
  stageId: Id<"stages"> | null,
): SandboxObservabilityScope | null {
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
      }
    : null;
}
