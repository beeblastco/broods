"use client";

import { useStage } from "@/app/hooks/useStage";
import { pickTab, SETTINGS_TABS } from "@/app/lib/navigation";
import { cn } from "@/app/lib/utils";
import type { Id } from "@broods/convex/_generated/dataModel";
import dynamic from "next/dynamic";
import { useParams, useSearchParams } from "next/navigation";
import { ProjectGeneralPanel } from "./components/ProjectGeneralPanel";
import {
  loadDangerPanel,
  loadEnvironmentVariablesPanel,
  loadGitPanel,
  loadKeysPanel,
  loadPoliciesPanel,
  loadWebhooksPanel,
} from "./panels";

function PanelLoading(): React.JSX.Element {
  return <p className="text-sm text-muted-foreground">Loading…</p>;
}

// `loading` gives each its own Suspense boundary instead of the route's loading.tsx.
// Turbopack reads the options statically, so each call spells them out.
// Tabs framed as tables, like Keys, take the wide column.
const TABLE_TABS = new Set(["keys", "variables", "webhooks", "policies"]);

const EnvironmentVariablesPanel = dynamic(loadEnvironmentVariablesPanel, {
  loading: PanelLoading,
});
const GitPanel = dynamic(loadGitPanel, { loading: PanelLoading });
const KeysPanel = dynamic(loadKeysPanel, { loading: PanelLoading });
const WebhooksPanel = dynamic(loadWebhooksPanel, { loading: PanelLoading });
const PoliciesPanel = dynamic(loadPoliciesPanel, { loading: PanelLoading });
const DangerPanel = dynamic(loadDangerPanel, { loading: PanelLoading });

export function SettingsPage(): React.JSX.Element {
  const params = useParams<{ projectId: string }>();
  const searchParams = useSearchParams();
  const projectId = params.projectId as Id<"projects">;
  const { isLoading, stageId: activeStageId } = useStage();
  const loadedStageId = isLoading ? undefined : activeStageId;

  const tab = pickTab(SETTINGS_TABS, searchParams.get("tab"));

  const renderPanel = (): React.JSX.Element => {
    switch (tab.id) {
      case "general":
        return <ProjectGeneralPanel projectId={projectId} />;
      case "git":
        return <GitPanel projectId={projectId} />;
      case "variables":
        return (
          <EnvironmentVariablesPanel
            projectId={projectId}
            stageId={loadedStageId}
          />
        );
      case "keys":
        return <KeysPanel projectId={projectId} stageId={activeStageId} />;
      case "webhooks":
        return <WebhooksPanel projectId={projectId} stageId={loadedStageId} />;
      case "policies":
        return <PoliciesPanel projectId={projectId} stageId={loadedStageId} />;
      case "danger":
        return <DangerPanel projectId={projectId} stageId={activeStageId} />;
      default:
        return <ProjectGeneralPanel projectId={projectId} />;
    }
  };

  return (
    <div className="flex h-full min-w-0 flex-col overflow-auto">
      <h1 className="sr-only">{tab.label}</h1>
      <div
        className={cn(
          "w-full",
          TABLE_TABS.has(tab.id)
            ? "flex flex-col pb-12"
            : "mx-auto max-w-2xl px-6 pt-6 pb-12",
        )}
      >
        {renderPanel()}
      </div>
    </div>
  );
}
