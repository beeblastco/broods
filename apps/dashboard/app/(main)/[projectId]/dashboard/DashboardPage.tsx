"use client";

import { EmptyState } from "@/app/components/EmptyState";
import { lazyComponent } from "@/app/components/LazyComponent";
import { useEverTrue } from "@/app/hooks/useEverTrue";
import { useOptionalQuery } from "@/app/hooks/useOptionalQuery";
import { usePermissions } from "@/app/hooks/usePermissions";
import { useStage } from "@/app/hooks/useStage";
import { useStageSession } from "@/app/hooks/useStageSession";
import { useWarmPanel } from "@/app/hooks/useWarmPanel";
import { DASHBOARD_TABS, pickTab } from "@/app/lib/navigation";
import type { AgentName } from "@/app/lib/queryTokens";
import { cn } from "@/app/lib/utils";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import { useMutation, useQuery } from "convex/react";
import { useParams, useSearchParams } from "next/navigation";
import { useCallback, useMemo, useState } from "react";
import { MonitoringPanel } from "./components/MonitoringPanel";
import { ObservabilityKeyPrompt } from "./components/ObservabilityKeyPrompt";
import { DashboardLoading } from "./DashboardLoading";
import {
  DASHBOARD_PANELS,
  loadBillingPanel,
  loadResourcesPanel,
  loadRuntimeKeyDialog,
  loadRuntimeKeyView,
  loadTokensUsagePanel,
  loadTracingPanel,
} from "./panels";
import { toErrorMessage } from "@/app/lib/errors";

function ObservabilityLoading(): React.JSX.Element {
  return (
    <div className="flex h-full min-h-64 items-center justify-center">
      <p className="text-sm text-muted-foreground">Loading…</p>
    </div>
  );
}

function ColumnLoading(): React.JSX.Element {
  return <p className="text-sm text-muted-foreground">Loading…</p>;
}

const TracingPanel = lazyComponent(loadTracingPanel, ObservabilityLoading);

const TokensUsagePanel = lazyComponent(loadTokensUsagePanel, ColumnLoading);
const BillingPanel = lazyComponent(loadBillingPanel, ColumnLoading);
const ResourcesPanel = lazyComponent(loadResourcesPanel, ColumnLoading);
const RuntimeKeyView = lazyComponent(loadRuntimeKeyView, ColumnLoading);
const RuntimeKeyDialog = lazyComponent(loadRuntimeKeyDialog, (): null => null);

// Reads the viewer's reveal permission only while the Tracing tab is open.
function TracingTab({
  projectId,
  stageId,
  ...panel
}: {
  projectSlug: string | undefined;
  stageSlug: string | undefined;
  apiKey: string;
  revealKey: string | undefined;
  agents: readonly AgentName[] | undefined;
  onAgentsWanted: () => void;
  projectId: Id<"projects">;
  stageId: Id<"stages"> | undefined;
}): React.JSX.Element {
  const { can } = usePermissions(projectId, stageId);
  const agents = useOptionalQuery(
    api.logs.fetchAgentNames,
    stageId ? { projectId: projectId, stageId: stageId } : "skip",
  );
  const agentNames = useMemo(
    () => new Map((agents ?? []).map((agent) => [agent.agentId, agent.name])),
    [agents],
  );

  return (
    <TracingPanel
      {...panel}
      canReveal={can("traces:reveal")}
      agentNames={agentNames}
    />
  );
}

export function DashboardPage(): React.JSX.Element {
  const params = useParams<{ projectId: string }>();
  const searchParams = useSearchParams();
  const projectId = params.projectId as Id<"projects">;
  // The list, not a get: the header's subscription answers it from cache on navigation.
  const projects = useQuery(api.dashboardReads.projects, {});
  const project =
    projects === undefined
      ? undefined
      : (projects.find((candidate) => candidate._id === projectId) ?? null);
  const { isLoading: stagesLoading, stageId: activeStageId } = useStage();
  const tab = pickTab(DASHBOARD_TABS, searchParams.get("tab"));
  const activeTab = tab.id;
  useWarmPanel(DASHBOARD_PANELS[activeTab]);

  const activeDeployment = useQuery(
    api.agent.deployments.getForStage,
    activeStageId ? { projectId: projectId, stageId: activeStageId } : "skip",
  );

  // Not on a cold load: only once the picker opens or the link names an agent.
  const [agentsOpened, setAgentsOpened] = useState(false);
  const wantAgents = useCallback((): void => setAgentsOpened(true), []);
  const agentRows = useQuery(
    api.agent.agents.listForProject,
    activeStageId &&
      (activeTab === "monitoring" || activeTab === "tracing") &&
      (agentsOpened || /(^|\s)agent:/i.test(searchParams.get("q") ?? ""))
      ? { projectId: projectId, stageId: activeStageId }
      : "skip",
  );
  const stageAgents = useMemo(
    () =>
      agentRows?.map((agent): AgentName => ({
        id: agent._id,
        name: agent.name,
      })),
    [agentRows],
  );

  const ensureKey = useMutation(api.agent.deployments.ensureForStage);
  const rotateKey = useMutation(api.agent.deployments.rotate);
  const [generated, setGenerated] = useState<{
    endpointId: string;
    key: string;
  } | null>(null);
  const [generatingKey, setGeneratingKey] = useState(false);
  const [keyError, setKeyError] = useState<{
    stageId: string;
    msg: string;
  } | null>(null);
  const [keyDialogOpen, setKeyDialogOpen] = useState(false);
  const keyDialogWanted = useEverTrue(keyDialogOpen);
  const [keyJustCreated, setKeyJustCreated] = useState(false);

  const stageSession = useStageSession(projectId, activeStageId);
  // Decrypts the permanent key, so only the tab and the dialog that show it subscribe.
  const revealedKey = useQuery(
    api.agent.deployments.revealKeyForStage,
    activeStageId && (activeTab === "api-key" || keyDialogWanted)
      ? { projectId: projectId, stageId: activeStageId }
      : "skip",
  );
  const generatedKey =
    generated && generated.endpointId === activeDeployment?.endpointId
      ? generated.key
      : undefined;
  // Session first: core refuses a channel-session continue on the permanent key.
  const observabilityApiKey = stageSession ?? generatedKey;
  const copyableKey = generatedKey ?? revealedKey?.apiKey;
  const currentKeyError =
    keyError && keyError.stageId === activeStageId ? keyError.msg : null;

  const generateViewingKey = useCallback(async () => {
    if (!activeStageId) return;
    void loadRuntimeKeyDialog().catch((): void => {});
    setGeneratingKey(true);
    setKeyError(null);
    try {
      const result = await ensureKey({
        projectId: projectId,
        stageId: activeStageId,
      });
      if (result.rawApiKey) {
        setGenerated({ endpointId: result.endpointId, key: result.rawApiKey });
        setKeyJustCreated(true);
        setKeyDialogOpen(true);
      } else {
        setKeyError({
          stageId: activeStageId,
          msg: "Couldn't load the key. Try again.",
        });
      }
    } catch (err) {
      setKeyError({
        stageId: activeStageId,
        msg: toErrorMessage(err),
      });
    } finally {
      setGeneratingKey(false);
    }
  }, [activeStageId, projectId, ensureKey]);

  // No catch: the Rotate control shows the rejection inline.
  const rotateViewingKey = useCallback(async () => {
    if (!activeStageId) return;
    const result = await rotateKey({
      projectId: projectId,
      stageId: activeStageId,
    });
    if (result.rawApiKey) {
      setGenerated({ endpointId: result.endpointId, key: result.rawApiKey });
    }
  }, [activeStageId, projectId, rotateKey]);

  const projectSlug = activeDeployment?.projectSlug;
  const stageSlug = activeDeployment?.stageSlug;

  if (project === undefined) return <DashboardLoading />;

  if (project === null) {
    return (
      <div className="flex h-full items-center justify-center">
        <p className="text-sm text-muted-foreground">Project not found.</p>
      </div>
    );
  }

  const isObservabilityTab =
    activeTab === "monitoring" || activeTab === "tracing";
  // These tabs fill the page and scroll inside themselves.
  const fillsPage = isObservabilityTab || activeTab === "resources";
  const contentMaxWidth =
    activeTab === "billing"
      ? "max-w-2xl"
      : fillsPage
        ? "max-w-none"
        : "max-w-6xl";

  const keyResolving =
    (stagesLoading || Boolean(activeStageId)) &&
    stageSession === undefined &&
    !observabilityApiKey;
  const observabilityFallback = keyResolving ? (
    <ObservabilityLoading />
  ) : (
    <ObservabilityKeyPrompt
      generating={generatingKey}
      error={currentKeyError}
      onGenerate={generateViewingKey}
    />
  );

  const renderPanel = (): React.JSX.Element => {
    switch (activeTab) {
      case "monitoring":
        return observabilityApiKey ? (
          <MonitoringPanel
            projectSlug={projectSlug}
            stageSlug={stageSlug}
            apiKey={observabilityApiKey}
            agents={stageAgents}
            onAgentsWanted={wantAgents}
          />
        ) : (
          observabilityFallback
        );
      case "tracing":
        return observabilityApiKey ? (
          <TracingTab
            projectSlug={projectSlug}
            stageSlug={stageSlug}
            apiKey={observabilityApiKey}
            revealKey={stageSession ?? undefined}
            agents={stageAgents}
            onAgentsWanted={wantAgents}
            projectId={projectId}
            stageId={activeStageId ?? undefined}
          />
        ) : (
          observabilityFallback
        );
      case "usage":
        return (
          <TokensUsagePanel
            projectId={projectId}
            stageId={activeStageId}
            projectSlug={projectSlug}
            stageSlug={stageSlug}
            apiKey={observabilityApiKey ?? undefined}
          />
        );
      case "resources":
        return <ResourcesPanel projectId={projectId} />;
      case "billing":
        return <BillingPanel basePath={`/${projectId}/dashboard`} />;
      case "api-key":
        return activeDeployment ? (
          <RuntimeKeyView
            hint={activeDeployment.keyHint}
            apiKey={copyableKey}
            revealed={revealedKey}
            onRotate={rotateViewingKey}
            projectId={projectId}
            stageId={activeStageId ?? undefined}
            projectSlug={projectSlug}
            stageSlug={stageSlug}
          />
        ) : (stagesLoading || activeStageId) &&
          activeDeployment === undefined ? (
          <ColumnLoading />
        ) : observabilityApiKey ? (
          <EmptyState
            title="No permission"
            detail="Only an organization admin can reveal the runtime key."
          />
        ) : (
          observabilityFallback
        );
      default:
        return observabilityApiKey ? (
          <MonitoringPanel
            projectSlug={projectSlug}
            stageSlug={stageSlug}
            apiKey={observabilityApiKey}
            agents={stageAgents}
            onAgentsWanted={wantAgents}
          />
        ) : (
          observabilityFallback
        );
    }
  };

  return (
    <div className="flex h-full">
      <div
        className={cn(
          "flex flex-1 flex-col",
          fillsPage ? "overflow-hidden" : "overflow-auto",
        )}
      >
        <h1 className="sr-only">{tab.label}</h1>
        <div
          className={cn(
            "mx-auto w-full",
            contentMaxWidth,
            fillsPage ? "flex min-h-0 flex-1 flex-col" : "px-6 pt-6 pb-12",
          )}
        >
          {renderPanel()}
        </div>
      </div>

      {copyableKey && keyDialogWanted && (
        <RuntimeKeyDialog
          open={keyDialogOpen}
          onOpenChange={setKeyDialogOpen}
          apiKey={copyableKey}
          justCreated={keyJustCreated}
        />
      )}
    </div>
  );
}
