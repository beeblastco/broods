"use client";

import { useInfraAnalysis } from "@/app/components/canvas/InfraAnalysisContext";
import { CodeManagedLock } from "@/app/components/CodeManagedLock";
import { IconTooltip } from "@/app/components/IconTooltip";
import { useShortcut } from "@/app/components/ShortcutProvider";
import type { NodeType } from "@/app/components/canvas/nodeTemplates";
import {
  NodeStatusLabel,
  type BaseNodeData,
} from "@/app/components/node/BaseNode";
import {
  CONFIG_TAB_BRANCHES,
  ConfigTab,
} from "@/app/components/side-panel/ConfigTab";
import {
  DetailsTab,
  type AgentProvider,
} from "@/app/components/side-panel/DetailsTab";
import {
  ResourceConfigTab,
  SandboxResourceDetailsTab,
  WorkspaceResourceDetailsTab,
} from "@/app/components/side-panel/ResourceNodeTabs";
import { SettingsTab } from "@/app/components/side-panel/SettingsTab";
import { SkillConfigTab } from "@/app/components/side-panel/SkillConfigTab";
import { SkillDetailsTab } from "@/app/components/side-panel/SkillDetailsTab";
import { SkillFilesTab } from "@/app/components/side-panel/SkillFilesTab";
import { McpDetailsTab } from "@/app/components/side-panel/McpDetailsTab";
import { PoliciesTab } from "@/app/components/side-panel/PoliciesTab";
import { McpTab } from "@/app/components/side-panel/McpTab";
import {
  WorkspaceFilesTab,
  type OpenFileRequest,
} from "@/app/components/side-panel/WorkspaceFilesTab";
import { WorkspaceHistoryTab } from "@/app/components/side-panel/WorkspaceHistoryTab";
import { Button } from "@/app/components/ui/button";
import { Separator } from "@/app/components/ui/separator";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/app/components/ui/tabs";
import { useGatewayHealth } from "@/app/hooks/useGatewayHealth";
import { useConnectedAgentConfig } from "@/app/hooks/useConnectedAgentConfig";
import { useMachineConnection } from "@/app/hooks/useMachineConnection";
import { useNodeOwnership } from "@/app/hooks/useNodeOwnership";
import { useNow } from "@/app/hooks/useNow";
import { useStage } from "@/app/hooks/useStage";
import { useStageSession } from "@/app/hooks/useStageSession";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import {
  applyModelReasoning,
  fromNestedAgentConfig,
  readAgentBranch,
  toNestedAgentConfig,
  type FlatAgentConfig,
} from "@/app/lib/agentConfigCodec";
import { applyAgentConfigUpdate } from "@/app/lib/agentConfigOptimistic";
import { machineState } from "@/app/lib/machineConnection";
import {
  agentReadiness,
  enabledMemberStatus,
  mcpMemberStatus,
  nodeStatus,
  sandboxLiveStatus,
  sandboxMemberStatus,
  workspaceMemberStatus,
  type StatusLabel,
} from "@/app/lib/memberStatus";
import { includesSkillRef } from "@/app/lib/skillRefs";
import { reportPerf } from "@/app/lib/perfReport";
import { SCROLL_NEAREST } from "@/app/lib/scrollNearest";
import { configObject, parseOr } from "@broods/convex/model/storedJson";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import { providerApiKeyEnvName } from "@broods/convex/model/modelProviders";
import type { Node } from "@xyflow/react";
import { useMutation, useQuery } from "convex/react";
import { ArrowLeft, X } from "lucide-react";
import dynamic from "next/dynamic";
import { useParams } from "next/navigation";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

// The back arrow is hidden from md up, where focus() does nothing and the canvas stays reachable.
function focusWhenShown(element: HTMLButtonElement | null): void {
  element?.focus();
}

const loadAgentTestTab = () =>
  import("@/app/components/side-panel/TestTab").then((mod) => mod.TestTab);

const loadMcpToolsTab = () =>
  import("@/app/components/side-panel/McpToolsTab").then(
    (mod) => mod.McpToolsTab,
  );

const TestTab = dynamic(loadAgentTestTab, {
  loading: () => (
    <div className="flex flex-1 items-center justify-center p-4">
      <p className="text-center text-sm text-muted-foreground">
        Loading test tab…
      </p>
    </div>
  ),
});

const McpToolsTab = dynamic(loadMcpToolsTab, {
  loading: () => (
    <div className="flex flex-1 items-center justify-center p-4">
      <p className="text-center text-sm text-muted-foreground">
        Loading tools…
      </p>
    </div>
  ),
});

interface PanelTab {
  label: string;
  value: string;
  warms?: boolean;
}

const PANEL_TITLES: Record<NodeType, string> = {
  agent: "Agent",
  mcp: "MCP Server",
  workspace: "Workspace",
  sandbox: "Sandbox",
  skill: "Skill",
};

export const NodeSidePanel = memo(function NodeSidePanel({
  node,
  selectedAt,
  onClose,
  onRequestDelete,
  onUpdateNodeLabel,
  onUpdateNodeData,
  closing = false,
}: {
  node: Node | null;
  /** `performance.now()` of the selecting click. */
  selectedAt: number;
  onClose: () => void;
  onRequestDelete: (nodeId: string) => void;
  onUpdateNodeLabel: (nodeId: string, label: string) => void;
  onUpdateNodeData: (nodeId: string, patch: Partial<BaseNodeData>) => void;
  /** True while the panel fades out with its last node, which it still renders. */
  closing?: boolean;
}): React.JSX.Element {
  const nodeData = node?.data as BaseNodeData | undefined;
  const nodeType = (node?.type ?? "agent") as NodeType;
  const isAgent = nodeType === "agent";
  const isMcp = nodeType === "mcp";
  const isWorkspace = nodeType === "workspace";
  const isSandbox = nodeType === "sandbox";
  const isSkill = nodeType === "skill";
  const { stageArgs, stageId } = useStage();
  const params = useParams<{ projectId: string }>();
  const projectId = params.projectId as Id<"projects"> | undefined;
  const agentConfigId = nodeData?.agentConfigId as
    | Id<"agentConfigs">
    | undefined;
  const nodeId = node?.id;
  const resourceId = nodeData?.resourceId;
  const canQueryMcpStatus = isMcp && !!projectId && !!stageId && !!nodeId;

  const measuredSelection = useRef(0);
  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- perf beacon, click to commit
  useEffect((): void => {
    if (!nodeId || !selectedAt || measuredSelection.current === selectedAt)
      return;

    measuredSelection.current = selectedAt;
    reportPerf("side-panel.open", performance.now() - selectedAt, {
      attributes: { node_type: nodeType },
    });
  }, [nodeId, nodeType, selectedAt]);

  const gatewayUp = useGatewayHealth(isAgent && agentConfigId !== undefined);
  // The canvas holds the same subscription, so this costs no second query.
  const agentBadges = useQuery(
    api.agent.config.canvasBadges,
    isAgent ? stageArgs : "skip",
  );
  const readiness = isAgent
    ? agentReadiness({
        agentBadges: agentBadges,
        agentConfigId: agentConfigId,
        gatewayUp: gatewayUp,
      })
    : undefined;

  const { agentConfig: connectedAgentConfig } = useConnectedAgentConfig(
    isSkill ? nodeId : undefined,
  );

  const infraAnalysis = useInfraAnalysis();
  const isConnectedToAgent =
    nodeType === "agent" ||
    !nodeId ||
    (infraAnalysis.connectedToAgent[nodeId] ?? false);

  const { agentConfig, codeOwner, isCodeManaged, isOwnershipLoading } =
    useNodeOwnership(node);
  const updateConfig = useMutation(
    api.agent.config.update,
  ).withOptimisticUpdate(applyAgentConfigUpdate);
  const ensureDeployment = useMutation(api.agent.deployments.ensureForStage);

  const activeDeployment = useQuery(
    api.agent.deployments.getForStage,
    isAgent && projectId && stageId
      ? { projectId: projectId, stageId: stageId }
      : "skip",
  );
  const stageSession = useStageSession(
    projectId,
    isAgent && projectId && stageId ? stageId : null,
  );

  const mcpServer = useQuery(
    api.mcp.getByNode,
    canQueryMcpStatus
      ? {
          projectId: projectId,
          stageId: stageId,
          nodeId: nodeId,
        }
      : "skip",
  );
  const { canWrite } = useOrgRole();

  const [editName, setEditName] = useState("");
  const [isSaving, setIsSaving] = useState(false);

  const [isSavingKey, setIsSavingKey] = useState(false);
  // Opening the panel or switching node starts a new opening; an older key reply never shows.
  const [opening, setOpening] = useState(0);
  const [generatedKey, setGeneratedKey] = useState<
    { opening: number; key: string } | undefined
  >(undefined);
  const deploymentApiKey =
    generatedKey?.opening === opening ? generatedKey.key : undefined;
  const [activeTab, setActiveTab] = useState("details");
  const [fileToOpen, setFileToOpen] = useState<OpenFileRequest>();

  // nameSource is never undefined, so the first render syncs the name too.
  const nameSource = isAgent ? (agentConfig ?? null) : (nodeData ?? null);
  const [syncedNameSource, setSyncedNameSource] = useState<unknown>(undefined);
  if (nameSource !== syncedNameSource) {
    setSyncedNameSource(nameSource);
    if (isAgent && agentConfig) {
      setEditName(agentConfig.name);
    } else if (nodeData) {
      setEditName(nodeData.label);
    }
  }

  const openNodeId = closing ? undefined : node?.id;
  const [tabSyncedNodeId, setTabSyncedNodeId] = useState(openNodeId);
  if (openNodeId !== tabSyncedNodeId) {
    setTabSyncedNodeId(openNodeId);
    if (openNodeId !== undefined) setActiveTab("details");
    setOpening(opening + 1);
    setGeneratedKey(undefined);
  }

  const nameChanged = isAgent
    ? agentConfig && editName.trim() !== agentConfig.name
    : nodeData && editName.trim() !== nodeData.label;

  const selectedProvider = useMemo<AgentProvider>(() => {
    if (!agentConfig) return "openai";

    const provider = agentConfig.provider as AgentProvider | undefined;
    if (provider) {
      return provider;
    }

    return inferProviderFromModelId(agentConfig.modelId ?? "");
  }, [agentConfig]);
  const isMachine = isSandbox && nodeData?.config?.provider === "machine";
  const headerStatus = useMemo<StatusLabel | null>(() => {
    let live: StatusLabel | undefined;
    if (isSkill && connectedAgentConfig) {
      const skills = readAgentBranch<{ enabled?: boolean; allowed?: string[] }>(
        connectedAgentConfig as FlatAgentConfig,
        "skills",
      );
      const path = (nodeData?.label ?? "").trim();
      live = enabledMemberStatus(
        skills.enabled === true && includesSkillRef(skills.allowed, path),
      );
    }

    if (nodeType === "workspace") {
      live = workspaceMemberStatus(undefined, nodeData?.config) ?? undefined;
    }

    return nodeStatus({
      agentReadiness: readiness,
      connectedToAgent: isConnectedToAgent,
      live: live,
      nodeType: nodeType,
    });
  }, [
    readiness,
    isConnectedToAgent,
    isSkill,
    connectedAgentConfig,
    nodeType,
    nodeData?.config,
    nodeData?.label,
  ]);

  async function handleSaveName(): Promise<void> {
    if (!editName.trim() || !nameChanged) return;

    if (isAgent && agentConfigId) {
      setIsSaving(true);
      try {
        await updateConfig({ configId: agentConfigId, name: editName.trim() });
      } finally {
        setIsSaving(false);
      }
    } else if (node) {
      onUpdateNodeLabel(node.id, editName.trim());
    }
  }

  const handleSaveConfig = useCallback(
    async (value: unknown) => {
      if (!agentConfigId || !agentConfig) return;

      const edited = (value as Record<string, unknown>) ?? {};
      const base = toNestedAgentConfig(agentConfig) as Record<string, unknown>;
      const merged: Record<string, unknown> = { ...base };
      for (const branch of CONFIG_TAB_BRANCHES) {
        if (branch in edited) {
          merged[branch] = edited[branch];
        } else {
          delete merged[branch];
        }
      }
      const patch = fromNestedAgentConfig(merged);
      await updateConfig({
        configId: agentConfigId,
        provider: patch.provider as AgentProvider | undefined,
        modelId: patch.modelId,
        systemPrompt: patch.systemPrompt,
        temperature: patch.temperature,
        maxTokens: patch.maxTokens,
        maxTurns: patch.maxTurns,
        outputFormat: patch.outputFormat,
        providerOptions: patch.providerOptions,
        memoryToolEnabled: patch.memoryToolEnabled,
        searchToolEnabled: patch.searchToolEnabled,
        searchToolConfig: patch.searchToolConfig,
        extraConfig: patch.extraConfig,
      });
    },
    [agentConfigId, agentConfig, updateConfig],
  );

  async function handleSaveModelSettings(next: {
    provider: AgentProvider;
    modelId: string;
    customBaseUrl?: string;
  }): Promise<void> {
    if (!agentConfigId) return;

    const base = agentConfig
      ? (toNestedAgentConfig(agentConfig) as Record<string, unknown>)
      : {};
    const currentProvider = readAgentBranch<
      Partial<Record<AgentProvider, Record<string, unknown>>>
    >(agentConfig, "provider");
    // No key yet: read the `${NAME}` stage variable, as a newly created agent does.
    const keyVariable = providerApiKeyEnvName(next.provider);
    const nextProviderConfig = {
      ...currentProvider,
      [next.provider]: {
        ...(keyVariable ? { apiKey: `\${${keyVariable}}` } : {}),
        ...currentProvider[next.provider],
        ...(next.provider === "custom"
          ? { base_url: next.customBaseUrl, baseURL: next.customBaseUrl }
          : {}),
      },
    };
    const patch = fromNestedAgentConfig({
      ...base,
      model: {
        ...parseOr(configObject, base.model, {}),
        provider: next.provider,
        modelId: next.modelId,
      },
      provider: nextProviderConfig,
    });

    await updateConfig({
      configId: agentConfigId,
      provider: next.provider,
      modelId: next.modelId,
      extraConfig: patch.extraConfig,
    });
  }

  const cliManagedNames = useQuery(
    api.canvas.cliManagedResourceNames,
    (isAgent || isWorkspace || isSandbox) && projectId && stageId
      ? { projectId: projectId, stageId: stageId }
      : "skip",
  );
  const currentResourceName = isAgent
    ? agentConfig?.name
    : (nodeData?.mountName ?? nodeData?.label);
  const collidesWithCode =
    !isCodeManaged &&
    !!currentResourceName &&
    !!cliManagedNames &&
    (isAgent || isWorkspace || isSandbox) &&
    cliManagedNames[nodeType as "agent" | "workspace" | "sandbox"].includes(
      currentResourceName,
    );

  const handleUpdateOutputFormat = useCallback(
    (outputFormat: Record<string, unknown> | null) => {
      if (agentConfigId) {
        void updateConfig({
          configId: agentConfigId,
          outputFormat: outputFormat,
        }).catch((error: unknown): void => {
          console.error("Failed to update output format", error);
        });
      }
    },
    [agentConfigId, updateConfig],
  );

  // The plaintext comes back once: keep it so the panel can show it until the panel closes.
  const handleGenerateKey = useCallback(async (): Promise<boolean> => {
    if (!isAgent || !projectId || !stageId) return false;

    const forOpening = opening;
    setIsSavingKey(true);
    try {
      const result = await ensureDeployment({
        projectId: projectId,
        stageId: stageId,
      });
      if (result?.rawApiKey) {
        setGeneratedKey({ opening: forOpening, key: result.rawApiKey });
      }

      return true;
    } finally {
      setIsSavingKey(false);
    }
  }, [isAgent, projectId, stageId, opening, ensureDeployment]);

  const handleUpdateToolConfig = useCallback(
    async (toolName: string, config: Record<string, unknown> | null) => {
      if (!agentConfigId || !agentConfig) return;

      const currentExtra = agentConfig.extraConfig ?? {};
      const nextTools = { ...currentExtra.tools };
      if (config === null) {
        delete nextTools[toolName];
      } else {
        nextTools[toolName] = config;
      }
      await updateConfig({
        configId: agentConfigId,
        extraConfig: {
          ...currentExtra,
          tools: Object.keys(nextTools).length > 0 ? nextTools : undefined,
        },
      });
    },
    [agentConfigId, agentConfig, updateConfig],
  );

  const handleUpdateExtraEntry = useCallback(
    async (
      key: "publicAccess" | "browser" | "dreaming",
      value: boolean | { enabled: true } | undefined,
    ): Promise<void> => {
      if (!agentConfigId || !agentConfig) return;

      const currentExtra = agentConfig.extraConfig ?? {};
      await updateConfig({
        configId: agentConfigId,
        extraConfig: { ...currentExtra, [key]: value },
      });
    },
    [agentConfigId, agentConfig, updateConfig],
  );

  const handleUpdatePolicyConfig = useCallback(
    async (policies: string[] | null) => {
      if (!agentConfigId || !agentConfig) return;

      const currentExtra = agentConfig.extraConfig ?? {};
      await updateConfig({
        configId: agentConfigId,
        extraConfig: {
          ...currentExtra,
          policies: policies ?? undefined,
        },
      });
    },
    [agentConfigId, agentConfig, updateConfig],
  );

  const handleUpdateModelReasoning = useCallback(
    async (next: { budgetTokens?: number; effort?: string }) => {
      if (!agentConfigId || !agentConfig) return;

      const currentExtra = agentConfig.extraConfig ?? {};
      const nextModel = applyModelReasoning(
        currentExtra.model ?? {},
        selectedProvider,
        next,
      );
      await updateConfig({
        configId: agentConfigId,
        extraConfig: {
          ...currentExtra,
          model: Object.keys(nextModel).length > 0 ? nextModel : undefined,
        },
      });
    },
    [agentConfigId, agentConfig, selectedProvider, updateConfig],
  );

  const handleUpdateChannelConfig = useCallback(
    async (kind: string, config: Record<string, unknown> | null) => {
      if (!agentConfigId || !agentConfig) return;

      const currentExtra = agentConfig.extraConfig ?? {};
      const nextChannels = { ...currentExtra.channels };
      if (config === null) {
        delete nextChannels[kind];
      } else {
        nextChannels[kind] = config;
      }
      await updateConfig({
        configId: agentConfigId,
        extraConfig: {
          ...currentExtra,
          channels:
            Object.keys(nextChannels).length > 0 ? nextChannels : undefined,
        },
      });
    },
    [agentConfigId, agentConfig, updateConfig],
  );

  // Tab intent only: warming on open fetches the heavy chat bundle for every panel view.
  const warmTestTab = useCallback(() => {
    if (isAgent) {
      void loadAgentTestTab();

      return;
    }

    if (isMcp) {
      void loadMcpToolsTab();
    }
  }, [isAgent, isMcp]);

  const visibleTabs = useMemo((): readonly PanelTab[] => {
    const hasSkillFiles =
      isSkill && (nodeData?.config?.skillSource ?? "") === "files";

    return [
      { label: "Details", value: "details" },
      ...(isWorkspace || hasSkillFiles
        ? [{ label: "Files", value: "files" }]
        : []),
      ...(isWorkspace && resourceId
        ? [{ label: "History", value: "history" }]
        : []),
      ...(isMcp ? [{ label: "Server", value: "server" }] : []),
      ...(isAgent || isWorkspace || isSandbox || isSkill
        ? [{ label: "Config", value: "config" }]
        : []),
      ...(isMcp ? [{ label: "Tools", value: "tools", warms: true }] : []),
      ...(isAgent ? [{ label: "Policies", value: "policies" }] : []),
      ...(isAgent ? [{ label: "Test", value: "test", warms: true }] : []),
      ...(canWrite ? [{ label: "Settings", value: "settings" }] : []),
    ];
  }, [
    canWrite,
    isAgent,
    isMcp,
    isSandbox,
    isSkill,
    isWorkspace,
    nodeData,
    resourceId,
  ]);

  useShortcut("panel.toggle", onClose);
  useShortcut("panel.tab", (event) => {
    const tab = visibleTabs[Number(event.key) - 1];
    if (tab) setActiveTab(tab.value);
  });
  const tabRowRef = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- DOM scroll of the tab row
  useEffect(() => {
    tabRowRef.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView(SCROLL_NEAREST);
  }, [activeTab]);

  return (
    <div className="flex h-full w-full flex-col border-l border-border bg-card">
      <div className="flex items-center justify-between px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <Button
            variant="ghost"
            size="icon-xs"
            className="cursor-pointer md:hidden"
            aria-label="Back to canvas"
            ref={focusWhenShown}
            onClick={onClose}
          >
            <ArrowLeft className="size-4" />
          </Button>
          <h2 className="truncate text-base font-semibold text-foreground">
            {(isAgent && agentConfig?.name) ||
              nodeData?.label ||
              (PANEL_TITLES[nodeType] ?? "Node")}
          </h2>
          {nodeData?.label && (
            <span className="shrink-0 text-xs text-muted-foreground">
              {PANEL_TITLES[nodeType]}
            </span>
          )}
          {codeOwner && <CodeManagedLock owner={codeOwner} />}
          {isMachine && nodeData ? (
            <MachineStatus
              connectedToAgent={isConnectedToAgent}
              data={nodeData}
            />
          ) : nodeType === "sandbox" && nodeData ? (
            <SandboxStatus
              connectedToAgent={isConnectedToAgent}
              data={nodeData}
            />
          ) : isMcp ? (
            mcpServer !== undefined && (
              <McpStatus
                connectedToAgent={isConnectedToAgent}
                server={mcpServer}
              />
            )
          ) : (
            headerStatus && <NodeStatusLabel status={headerStatus} />
          )}
        </div>
        <IconTooltip label="Close panel">
          <Button
            variant="ghost"
            size="icon-xs"
            className="cursor-pointer max-md:hidden"
            onClick={onClose}
          >
            <X className="size-4" />
          </Button>
        </IconTooltip>
      </div>

      <Separator />

      {isAgent && agentConfigId && agentConfig === null && (
        <div className="border-b border-warning/30 bg-warning/10 px-4 py-2.5">
          <p className="text-sm text-warning">
            This agent&apos;s configuration is gone. Deploy the agent again, or
            delete the node in Settings.
          </p>
        </div>
      )}

      {collidesWithCode && (
        <div className="border-b border-warning/30 bg-warning/10 px-4 py-2.5">
          <p className="text-sm text-warning">
            Name matches a code-managed {nodeType}, next deploy overwrites this.
            Rename to keep it.
          </p>
        </div>
      )}

      {nodeData && (
        <Tabs
          value={activeTab}
          onValueChange={(value: string) => {
            setActiveTab(value);
            setFileToOpen(undefined);
          }}
          className="flex flex-1 flex-col overflow-hidden"
        >
          {/* Scrolls when the tabs overflow; pb-0.5 keeps the line underline inside it. */}
          <div
            ref={tabRowRef}
            className="-mb-0.5 shrink-0 overflow-x-auto pb-0.5"
          >
            <TabsList
              variant="line"
              className="w-full min-w-max justify-start px-2 pt-2"
            >
              {visibleTabs.map((tab) => (
                <TabsTrigger
                  key={tab.value}
                  value={tab.value}
                  onMouseEnter={tab.warms ? warmTestTab : undefined}
                  onFocus={tab.warms ? warmTestTab : undefined}
                  onPointerDown={tab.warms ? warmTestTab : undefined}
                >
                  {tab.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>

          <TabsContent
            value="details"
            className="flex flex-col overflow-hidden"
            render={<fieldset disabled={!canWrite} />}
          >
            <div className="flex min-h-0 flex-1 flex-col fade-block overflow-y-auto">
              {isAgent ? (
                <DetailsTab
                  key={agentConfigId ?? "agent-details"}
                  agentConfig={agentConfig}
                  locked={isCodeManaged}
                  projectId={projectId}
                  stageId={stageId}
                  activeDeployment={activeDeployment}
                  deploymentApiKey={deploymentApiKey}
                  editName={editName}
                  setEditName={setEditName}
                  onSaveName={handleSaveName}
                  onUpdateOutputFormat={handleUpdateOutputFormat}
                  onGenerateKey={handleGenerateKey}
                  isSavingKey={isSavingKey}
                  selectedProvider={selectedProvider}
                  modelKeyMissing={
                    agentConfigId
                      ? agentBadges?.[agentConfigId]?.modelKeyMissing
                      : undefined
                  }
                  onSaveModelSettings={handleSaveModelSettings}
                  onUpdateToolConfig={handleUpdateToolConfig}
                  onUpdateChannelConfig={handleUpdateChannelConfig}
                  onUpdateModelReasoning={handleUpdateModelReasoning}
                  onUpdatePublicAccess={(enabled) =>
                    handleUpdateExtraEntry("publicAccess", enabled)
                  }
                  onUpdateDreaming={(enabled) =>
                    handleUpdateExtraEntry("dreaming", enabled)
                  }
                  onUpdateBrowser={(enabled) =>
                    handleUpdateExtraEntry(
                      "browser",
                      enabled ? { enabled: true } : undefined,
                    )
                  }
                />
              ) : isMcp && node ? (
                <McpDetailsTab
                  locked={isCodeManaged}
                  projectId={projectId}
                  stageId={stageId}
                  nodeId={node.id}
                  nodeLabel={editName || nodeData.label}
                  editName={editName}
                  setEditName={setEditName}
                  onSaveName={handleSaveName}
                  nameChanged={!!nameChanged}
                  isSavingName={isSaving}
                />
              ) : isWorkspace && node ? (
                <WorkspaceResourceDetailsTab
                  key={node.id}
                  data={nodeData}
                  editName={editName}
                  setEditName={setEditName}
                  onSaveName={handleSaveName}
                  managedByCode={isCodeManaged}
                  onUpdateNodeData={(patch): void =>
                    onUpdateNodeData(node.id, patch)
                  }
                />
              ) : isSandbox && node ? (
                <SandboxResourceDetailsTab
                  key={node.id}
                  data={nodeData}
                  editName={editName}
                  setEditName={setEditName}
                  onSaveName={handleSaveName}
                  managedByCode={isCodeManaged}
                  onUpdateNodeData={(patch): void =>
                    onUpdateNodeData(node.id, patch)
                  }
                />
              ) : isSkill && node ? (
                <SkillDetailsTab
                  key={node.id}
                  nodeId={node.id}
                  nodeConfig={nodeData?.config}
                  editName={editName}
                  setEditName={setEditName}
                  onSaveName={handleSaveName}
                  onUpdateNodeConfig={(patch): void =>
                    onUpdateNodeData(node.id, {
                      config: { ...nodeData?.config, ...patch },
                    })
                  }
                  onUpdateSkillPath={(p): void => {
                    setEditName(p);
                    onUpdateNodeLabel(node.id, p);
                  }}
                />
              ) : null}
            </div>
          </TabsContent>

          {isWorkspace && node && (
            <TabsContent
              value="files"
              className="flex flex-col overflow-hidden"
            >
              <WorkspaceFilesTab
                projectId={projectId}
                nodeId={node.id}
                workspaceId={resourceId}
                openRequest={fileToOpen}
              />
            </TabsContent>
          )}

          {isWorkspace && resourceId && (
            <TabsContent
              value="history"
              className="flex flex-col overflow-hidden"
            >
              <WorkspaceHistoryTab
                key={resourceId}
                projectId={projectId}
                workspaceId={resourceId}
                ownBucket={
                  typeof parseOr(configObject, nodeData.config?.storage, {})
                    .bucket === "string"
                }
                onOpenFile={(path): void => {
                  setFileToOpen({ path: path });
                  setActiveTab("files");
                }}
              />
            </TabsContent>
          )}

          {isSkill && node && (
            <TabsContent
              value="files"
              className="flex flex-col overflow-hidden"
            >
              <SkillFilesTab
                projectId={projectId}
                nodeId={node.id}
                skillPath={editName}
                onUpdateSkillPath={(path): void => {
                  setEditName(path);
                  onUpdateNodeLabel(node.id, path);
                }}
              />
            </TabsContent>
          )}

          {isAgent && (
            <TabsContent
              value="config"
              className="flex flex-col overflow-hidden"
            >
              <ConfigTab
                agentConfig={agentConfig}
                locked={isCodeManaged}
                onSave={handleSaveConfig}
              />
            </TabsContent>
          )}
          {isMcp && node && (
            <TabsContent
              value="server"
              className="flex flex-col overflow-hidden"
            >
              <McpTab
                key={node.id}
                locked={isCodeManaged}
                projectId={projectId}
                stageId={stageId}
                nodeId={node.id}
                nodeLabel={editName || nodeData.label}
                nodeConfig={nodeData.config}
                server={mcpServer}
              />
            </TabsContent>
          )}
          {(isWorkspace || isSandbox) && node && (
            <TabsContent
              value="config"
              className="flex flex-col overflow-hidden"
            >
              <ResourceConfigTab
                nodeType={isWorkspace ? "workspace" : "sandbox"}
                data={nodeData}
                managedByCode={isCodeManaged}
                onUpdateNodeData={(patch): void =>
                  onUpdateNodeData(node.id, patch)
                }
              />
            </TabsContent>
          )}
          {isSkill && node && (
            <TabsContent
              value="config"
              className="flex flex-col overflow-hidden"
            >
              <SkillConfigTab nodeId={node.id} />
            </TabsContent>
          )}

          {isMcp && node && (
            <TabsContent
              value="tools"
              className="flex flex-col overflow-hidden"
            >
              <McpToolsTab
                key={node.id}
                projectId={projectId}
                stageId={stageId}
                nodeId={node.id}
                server={mcpServer}
              />
            </TabsContent>
          )}
          {isAgent && (
            <TabsContent
              value="policies"
              className="flex flex-col overflow-y-auto"
            >
              <PoliciesTab
                assignedPolicyIds={agentConfig?.extraConfig?.policies ?? []}
                locked={isCodeManaged}
                onUpdatePolicyConfig={
                  canWrite ? handleUpdatePolicyConfig : undefined
                }
              />
            </TabsContent>
          )}

          {isAgent && (
            <TabsContent value="test" className="flex flex-col overflow-hidden">
              <TestTab
                activeDeployment={activeDeployment}
                // Ticket first: core limits the permanent key's run overrides.
                deploymentApiKey={stageSession ?? deploymentApiKey}
                agentId={agentConfig?.agentId ?? ""}
                nodeColor={nodeData?.properties?.color}
                stageId={stageId}
              />
            </TabsContent>
          )}

          {canWrite && (
            <TabsContent
              value="settings"
              className="flex flex-col overflow-hidden"
            >
              <div className="flex min-h-0 flex-1 flex-col fade-block overflow-y-auto">
                <SettingsTab
                  nodeType={nodeType}
                  onDelete={() => node && onRequestDelete(node.id)}
                  managedByCode={isCodeManaged}
                  codeOwner={codeOwner}
                  deleteLocked={isCodeManaged || isOwnershipLoading}
                />
              </div>
            </TabsContent>
          )}
        </Tabs>
      )}
    </div>
  );
});

function inferProviderFromModelId(modelId: string): AgentProvider {
  const normalized = modelId.trim().toLowerCase();

  if (
    normalized.startsWith("bedrock/") ||
    normalized.startsWith("anthropic.") ||
    normalized.startsWith("amazon.") ||
    normalized.startsWith("cohere.") ||
    normalized.startsWith("mistral.") ||
    normalized.startsWith("meta.") ||
    normalized.startsWith("us.")
  ) {
    return "bedrock";
  }
  if (normalized.startsWith("google/") || normalized.includes("gemini")) {
    return "google";
  }
  if (normalized.startsWith("anthropic/") || normalized.includes("claude")) {
    return "anthropic";
  }

  return "openai";
}

// Its own component, so only a computer's panel runs the clock, as its canvas card does.
function MachineStatus({
  connectedToAgent,
  data,
}: {
  connectedToAgent: boolean;
  data: BaseNodeData;
}): React.JSX.Element | null {
  const connection = useMachineConnection(data.label);
  const now = useNow();
  const state =
    connection === undefined ? undefined : machineState(connection, now);
  const status = nodeStatus({
    connectedToAgent: connectedToAgent,
    live: sandboxMemberStatus(state) ?? undefined,
    nodeType: "sandbox",
  });

  return status && <NodeStatusLabel status={status} />;
}

// Its own component, as MachineStatus: only a cloud sandbox's panel reads its machines.
function SandboxStatus({
  connectedToAgent,
  data,
}: {
  connectedToAgent: boolean;
  data: BaseNodeData;
}): React.JSX.Element | null {
  const { stageArgs, stageId } = useStage();
  const now = useNow();
  const instances = useQuery(
    api.sandbox.instances.listForActiveOrg,
    stageArgs !== "skip" && stageId
      ? { projectId: stageArgs.projectId, stageId: stageId }
      : "skip",
  );
  const status = nodeStatus({
    connectedToAgent: connectedToAgent,
    live:
      (instances &&
        sandboxLiveStatus(
          instances.filter(
            (instance) => instance.sandboxConfigId === data.resourceId,
          ),
          now,
        )) ??
      undefined,
    nodeType: "sandbox",
  });

  return status && <NodeStatusLabel status={status} />;
}

// Its own component, as MachineStatus: only an MCP panel runs the clock.
function McpStatus({
  connectedToAgent,
  server,
}: {
  connectedToAgent: boolean;
  server: { disabled?: boolean; sandbox?: string | null } | null;
}): React.JSX.Element | null {
  const connection = useMachineConnection(server?.sandbox ?? "");
  const now = useNow();
  const machine =
    server?.sandbox && connection !== undefined
      ? machineState(connection, now)
      : undefined;
  const status = nodeStatus({
    connectedToAgent: connectedToAgent,
    live: mcpMemberStatus(server, machine),
    nodeType: "mcp",
  });

  return status && <NodeStatusLabel status={status} />;
}
