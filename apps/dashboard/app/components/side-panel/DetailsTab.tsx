"use client";

import { PageLink } from "@/app/components/EmptyState";
import { CopyButton } from "@/app/components/CopyButton";
import { ChannelsSection } from "@/app/components/side-panel/ChannelsSection";
import {
  CodeSetLock,
  CodeSetRow,
  ExpandBlock,
  ToggleRow,
} from "@/app/components/side-panel/ConfigControls";
import { Button } from "@/app/components/ui/button";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { Input } from "@/app/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/app/components/ui/select";
import { Separator } from "@/app/components/ui/separator";
import { Switch } from "@/app/components/ui/switch";
import { Textarea } from "@/app/components/ui/textarea";
import { SectionHeader } from "@/app/components/side-panel/SectionHeader";
import type { ModelKeyGap } from "@broods/convex/model/agentConfigCodec";
import {
  ACCOUNT_MODEL_PROVIDER_NAMES,
  MODEL_PROVIDERS,
  type AccountModelProviderName,
} from "@broods/convex/model/modelProviders";
import {
  readAgentBranch,
  readModelReasoning,
} from "@/app/lib/agentConfigCodec";
import { resolveCoreEndpoint } from "@/app/lib/coreEndpoint";
import { toErrorMessage } from "@/app/lib/errors";
import { configObject, parseOr } from "@broods/convex/model/storedJson";
import { api } from "@broods/convex/_generated/api";
import type { Doc, Id } from "@broods/convex/_generated/dataModel";
import { useMutation, useQuery } from "convex/react";
import { Eye, EyeOff, KeyRound, Wifi } from "lucide-react";
import Link from "next/link";
import { useId, useRef, useState } from "react";

/** `agentDeployments.getForStage` minus the key hash. One key per stage, not per agent. */
export type StageDeployment = {
  _id: Id<"agentDeployments">;
  endpointId: string;
  projectSlug: string;
  stageSlug: string;
  keyHint?: string;
  updatedAt: number;
};

export type AgentProvider = AccountModelProviderName;

type SaveSection = "name" | "model" | "reasoning" | "access" | "tools";

const providerOptions: Array<{ value: AgentProvider; label: string }> =
  ACCOUNT_MODEL_PROVIDER_NAMES.map((name) => ({
    value: name,
    label: MODEL_PROVIDERS[name].label,
  }));

const REASONING_EFFORT_LABELS: Record<string, string> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

const DEFAULT_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: true,
  properties: {
    answer: { type: "string" },
  },
  required: ["answer"],
};

/** `locked`: a code-managed agent; each field its deploy writes reads as code-set. */
export function DetailsTab({
  agentConfig,
  locked,
  projectId,
  stageId,
  activeDeployment,
  deploymentApiKey,
  editName,
  setEditName,
  onSaveName,
  onUpdateOutputFormat,
  onGenerateKey,
  isSavingKey,
  selectedProvider,
  modelKeyMissing,
  onSaveModelSettings,
  onUpdateToolConfig,
  onUpdateChannelConfig,
  onUpdateModelReasoning,
  onUpdatePublicAccess,
  onUpdateBrowser,
}: {
  agentConfig: Doc<"agentConfigs"> | null | undefined;
  locked: boolean;
  projectId: Id<"projects"> | undefined;
  stageId: Id<"stages"> | null | undefined;
  activeDeployment: StageDeployment | undefined;
  deploymentApiKey?: string;
  editName: string;
  setEditName: (name: string) => void;
  onSaveName: () => Promise<void>;
  onUpdateOutputFormat?: (outputFormat: Record<string, unknown> | null) => void;
  onGenerateKey?: () => Promise<boolean>;
  isSavingKey?: boolean;
  selectedProvider: AgentProvider;
  modelKeyMissing: ModelKeyGap | null | undefined;
  onSaveModelSettings?: (next: {
    provider: AgentProvider;
    modelId: string;
    customBaseUrl?: string;
  }) => Promise<void>;
  onUpdateToolConfig?: (
    toolName: string,
    config: Record<string, unknown> | null,
  ) => Promise<void>;
  onUpdateChannelConfig?: (
    kind: string,
    config: Record<string, unknown> | null,
  ) => Promise<void>;
  onUpdateModelReasoning?: (next: {
    budgetTokens?: number;
    effort?: string;
  }) => Promise<void>;
  onUpdatePublicAccess?: (enabled: boolean) => Promise<void>;
  onUpdateBrowser?: (enabled: boolean) => Promise<void>;
}): React.JSX.Element {
  const { canWrite } = useOrgRole();
  const [showApiKey, setShowApiKey] = useState(false);
  const [saveError, setSaveError] = useState<{
    section: SaveSection;
    message: string;
  } | null>(null);
  const [syncedApiKey, setSyncedApiKey] = useState(deploymentApiKey);
  if (deploymentApiKey !== syncedApiKey) {
    setSyncedApiKey(deploymentApiKey);
    setShowApiKey(false);
  }
  const [outputSchemaText, setOutputSchemaText] = useState("");
  const [hasEditedOutputSchema, setHasEditedOutputSchema] = useState(false);
  const [outputSchemaError, setOutputSchemaError] = useState<string | null>(
    null,
  );
  const [editProvider, setEditProvider] =
    useState<AgentProvider>(selectedProvider);
  const [editModelId, setEditModelId] = useState(agentConfig?.modelId ?? "");
  const [editCustomBaseUrl, setEditCustomBaseUrl] = useState(
    readCustomBaseUrl(agentConfig),
  );
  const storedModel = `${selectedProvider}:${agentConfig?.modelId ?? ""}`;
  const [syncedModel, setSyncedModel] = useState(storedModel);
  if (storedModel !== syncedModel) {
    setSyncedModel(storedModel);
    setEditProvider(selectedProvider);
    setEditModelId(agentConfig?.modelId ?? "");
    setEditCustomBaseUrl(readCustomBaseUrl(agentConfig));
  }
  const schemaFileInputRef = useRef<HTMLInputElement | null>(null);
  const fieldId = useId();

  const allTools = agentConfig
    ? (readAgentBranch(agentConfig, "tools") as Record<string, unknown>)
    : {};
  const googleSearchCfg: Record<string, unknown> = parseOr(
    configObject,
    allTools.googleSearch,
  ) ?? { enabled: agentConfig?.searchToolEnabled };
  const googleSearchEnabled = googleSearchCfg.enabled === true;

  const modelBranch = agentConfig
    ? (readAgentBranch(agentConfig, "model") as Record<string, unknown>)
    : {};
  const { budgetTokens: reasoningBudget, effort: reasoningEffortValue } =
    readModelReasoning(modelBranch);
  const reasoningEffort = reasoningEffortValue ?? "";
  const reasoningEnabled =
    reasoningBudget !== undefined || reasoningEffort !== "";
  const [reasoningBudgetText, setReasoningBudgetText] = useState(() =>
    reasoningBudget !== undefined ? String(reasoningBudget) : "",
  );
  const [syncedReasoningBudget, setSyncedReasoningBudget] =
    useState(reasoningBudget);
  if (!Object.is(reasoningBudget, syncedReasoningBudget)) {
    setSyncedReasoningBudget(reasoningBudget);
    setReasoningBudgetText(
      reasoningBudget !== undefined ? String(reasoningBudget) : "",
    );
  }

  const coreEndpoint = resolveCoreEndpoint();
  const scopePrefix =
    activeDeployment?.projectSlug && activeDeployment?.stageSlug
      ? `/projects/${activeDeployment.projectSlug}/stages/${activeDeployment.stageSlug}`
      : "";
  const endpointUrl =
    activeDeployment && coreEndpoint.ok
      ? `${coreEndpoint.httpBaseUrl}/v1${scopePrefix}/agents/${activeDeployment.endpointId}`
      : "";
  const websocketUrl =
    activeDeployment && coreEndpoint.ok
      ? `${coreEndpoint.websocketBaseUrl}/v1${scopePrefix}/agents/${activeDeployment.endpointId}/ws`
      : "";

  const publicAccess = agentConfig?.extraConfig?.publicAccess === true;
  const browserEnabled =
    readAgentBranch<{ enabled?: boolean }>(agentConfig, "browser").enabled ===
    true;

  const outputFormat = agentConfig?.outputFormat;
  const outputFormatEnabled = outputFormat !== undefined;
  const configSchema = parseOr(configObject, outputFormat?.schema);
  const schemaFromConfigText = configSchema
    ? JSON.stringify(configSchema, null, 2)
    : "";
  const displayOutputSchemaText = hasEditedOutputSchema
    ? outputSchemaText
    : schemaFromConfigText;
  function buildOutputFormatPayload(
    schema: Record<string, unknown>,
  ): Record<string, unknown> {
    const next: Record<string, unknown> = {
      type: "object",
      schema: schema,
    };

    if (
      typeof outputFormat?.name === "string" &&
      outputFormat.name.trim().length > 0
    ) {
      next.name = outputFormat.name.trim();
    }
    if (
      typeof outputFormat?.description === "string" &&
      outputFormat.description.trim().length > 0
    ) {
      next.description = outputFormat.description.trim();
    }

    return next;
  }

  function parseSchemaText(input: string): Record<string, unknown> | null {
    try {
      const parsed = parseOr(configObject, JSON.parse(input));
      if (!parsed) {
        setOutputSchemaError("Schema must be a JSON object.");

        return null;
      }
      setOutputSchemaError(null);

      return parsed;
    } catch {
      setOutputSchemaError("Invalid schema JSON.");

      return null;
    }
  }

  function handleToggleOutputFormat(enabled: boolean): void {
    if (!enabled) {
      setOutputSchemaError(null);
      setHasEditedOutputSchema(false);
      setOutputSchemaText("");
      onUpdateOutputFormat?.(null);

      return;
    }

    const existingSchema = parseOr(configObject, outputFormat?.schema);
    setOutputSchemaError(null);

    if (existingSchema) {
      setHasEditedOutputSchema(true);
      setOutputSchemaText(JSON.stringify(existingSchema, null, 2));
      onUpdateOutputFormat?.(buildOutputFormatPayload(existingSchema));
    } else {
      setHasEditedOutputSchema(true);
      setOutputSchemaText(JSON.stringify(DEFAULT_OUTPUT_SCHEMA, null, 2));
      onUpdateOutputFormat?.(buildOutputFormatPayload(DEFAULT_OUTPUT_SCHEMA));
    }
  }

  function handleApplySchema(): void {
    const parsed = parseSchemaText(displayOutputSchemaText);
    if (!parsed) {
      return;
    }
    setHasEditedOutputSchema(true);
    setOutputSchemaText(JSON.stringify(parsed, null, 2));
    onUpdateOutputFormat?.(buildOutputFormatPayload(parsed));
  }

  function handleImportSchemaFile(file: File | undefined): void {
    if (!file) return;

    const reader = new FileReader();
    reader.onload = () => {
      const content = typeof reader.result === "string" ? reader.result : "";
      const parsed = parseSchemaText(content);
      if (!parsed) {
        return;
      }
      setHasEditedOutputSchema(true);
      setOutputSchemaText(JSON.stringify(parsed, null, 2));
      onUpdateOutputFormat?.(buildOutputFormatPayload(parsed));
    };
    reader.onerror = () => {
      setOutputSchemaError("Failed to read schema file.");
    };
    reader.readAsText(file);
  }

  function saveModel(
    provider: AgentProvider,
    modelId: string,
    customBaseUrl = editCustomBaseUrl,
  ): void {
    const trimmed = modelId.trim();
    if (!trimmed) {
      return;
    }
    const trimmedBaseUrl = customBaseUrl.trim();
    if (provider === "custom" && !trimmedBaseUrl) {
      return;
    }

    save(
      "model",
      onSaveModelSettings?.({
        provider: provider,
        modelId: trimmed,
        ...(provider === "custom" ? { customBaseUrl: trimmedBaseUrl } : {}),
      }),
    );
  }

  function save(
    section: SaveSection,
    write: Promise<unknown> | undefined,
  ): void {
    setSaveError(null);
    write?.catch((err: unknown): void => {
      setSaveError({ section: section, message: toErrorMessage(err) });
    });
  }

  function saveErrorFor(section: SaveSection): React.JSX.Element | null {
    return saveError?.section === section ? (
      <p role="alert" className="text-xs text-destructive">
        {saveError.message}
      </p>
    ) : null;
  }

  return (
    <div className="flex flex-1 flex-col gap-5 p-4">
      <CodeSetRow locked={locked} className="flex flex-col gap-1.5">
        <SectionHeader locked={locked}>Name</SectionHeader>
        <Input
          value={editName}
          onChange={(e) => setEditName(e.target.value)}
          disabled={locked}
          className="h-8 text-sm"
          onBlur={() => save("name", onSaveName())}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing)
              save("name", onSaveName());
          }}
        />
        {saveErrorFor("name")}
      </CodeSetRow>

      {agentConfig && (
        <>
          {agentConfig.description && (
            <CodeSetRow locked={locked} className="flex flex-col gap-1.5">
              <SectionHeader locked={locked}>Description</SectionHeader>
              <p className="text-xs text-foreground">
                {agentConfig.description}
              </p>
            </CodeSetRow>
          )}
          <CodeSetRow locked={locked} className="flex flex-col gap-2">
            <SectionHeader locked={locked}>Provider & Model</SectionHeader>
            <Select
              items={providerOptions}
              value={editProvider}
              disabled={locked}
              onValueChange={(value) => {
                if (value === null) return;
                const nextProvider = value as AgentProvider;
                setEditProvider(nextProvider);
                saveModel(nextProvider, editModelId, editCustomBaseUrl);
              }}
            >
              <SelectTrigger className="h-8 w-full cursor-pointer text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {providerOptions.map((providerOption) => (
                  <SelectItem
                    key={providerOption.value}
                    value={providerOption.value}
                  >
                    {providerOption.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input
              value={editModelId}
              onChange={(event) => setEditModelId(event.target.value)}
              disabled={locked}
              className="h-8 text-xs"
              placeholder="Model ID"
              aria-label="Model ID"
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              onBlur={() => saveModel(editProvider, editModelId)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing)
                  saveModel(editProvider, editModelId);
              }}
            />
            {editProvider === "custom" && (
              <Input
                value={editCustomBaseUrl}
                onChange={(event) => setEditCustomBaseUrl(event.target.value)}
                disabled={locked}
                className="h-8 text-xs"
                placeholder="https://api.example.com/v1"
                onBlur={() =>
                  saveModel(editProvider, editModelId, editCustomBaseUrl)
                }
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing)
                    saveModel(editProvider, editModelId, editCustomBaseUrl);
                }}
              />
            )}
            {modelKeyMissing && (
              <ModelKeyHint
                gap={modelKeyMissing}
                variablesHref={`/${projectId}/settings?tab=variables&stage=${stageId}`}
              />
            )}
            {saveErrorFor("model")}
          </CodeSetRow>

          {onUpdateModelReasoning && (
            <div className="flex flex-col gap-2">
              <ToggleRow
                label="Reasoning"
                description="Thinking / extended reasoning"
                checked={reasoningEnabled}
                locked={locked}
                onCheckedChange={(next) => {
                  if (next) {
                    // OpenAI reasons by effort, the others by a thinking-token budget.
                    if (selectedProvider === "openai") {
                      save(
                        "reasoning",
                        onUpdateModelReasoning({ effort: "medium" }),
                      );
                    } else {
                      setReasoningBudgetText("4096");
                      save(
                        "reasoning",
                        onUpdateModelReasoning({ budgetTokens: 4096 }),
                      );
                    }
                  } else {
                    setReasoningBudgetText("");
                    save("reasoning", onUpdateModelReasoning({}));
                  }
                }}
              />
              {reasoningEnabled && (
                <ExpandBlock>
                  <CodeSetRow
                    locked={locked}
                    className="flex items-center justify-between gap-3"
                  >
                    <span className="flex items-center gap-1 text-2xs text-muted-foreground">
                      Budget tokens (Anthropic / MiniMax / Google)
                      {locked && <CodeSetLock />}
                    </span>
                    <Input
                      type="number"
                      min={0}
                      disabled={locked}
                      className="h-7 w-24 text-xs"
                      placeholder="4096"
                      value={reasoningBudgetText}
                      onChange={(e) => setReasoningBudgetText(e.target.value)}
                      onBlur={() => {
                        const n = parseInt(reasoningBudgetText, 10);
                        const budget =
                          Number.isFinite(n) && n > 0 ? n : undefined;
                        save(
                          "reasoning",
                          onUpdateModelReasoning({
                            budgetTokens: budget,
                            effort: reasoningEffort || undefined,
                          }),
                        );
                      }}
                    />
                  </CodeSetRow>
                  <CodeSetRow
                    locked={locked}
                    className="flex items-center justify-between gap-3"
                  >
                    <span className="flex items-center gap-1 text-2xs text-muted-foreground">
                      Effort (OpenAI / Anthropic)
                      {locked && <CodeSetLock />}
                    </span>
                    <Select
                      items={REASONING_EFFORT_LABELS}
                      value={reasoningEffort || "none"}
                      disabled={locked}
                      onValueChange={(v) => {
                        const effort = !v || v === "none" ? undefined : v;
                        const n = parseInt(reasoningBudgetText, 10);
                        const budget =
                          Number.isFinite(n) && n > 0 ? n : undefined;
                        save(
                          "reasoning",
                          onUpdateModelReasoning({
                            budgetTokens: budget,
                            effort: effort,
                          }),
                        );
                      }}
                    >
                      <SelectTrigger className="h-7 w-28 cursor-pointer text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {Object.entries(REASONING_EFFORT_LABELS).map(
                          ([value, label]) => (
                            <SelectItem key={value} value={value}>
                              {label}
                            </SelectItem>
                          ),
                        )}
                      </SelectContent>
                    </Select>
                  </CodeSetRow>
                  <p className="text-2xs text-muted-foreground">
                    Set budget for Anthropic/MiniMax/Google, effort for OpenAI.
                    Anthropic honors either.
                  </p>
                </ExpandBlock>
              )}
              {saveErrorFor("reasoning")}
            </div>
          )}
        </>
      )}

      <Separator />

      <div className="flex flex-col gap-3">
        <SectionHeader>Public API</SectionHeader>
        {onUpdatePublicAccess && (
          <ToggleRow
            label="Public access"
            description="Reachable over HTTP/SSE and WebSocket with the runtime key"
            checked={publicAccess}
            locked={locked}
            onCheckedChange={(next) =>
              save("access", onUpdatePublicAccess(next))
            }
          />
        )}
        {saveErrorFor("access")}
        {publicAccess && agentConfig && (
          <UserTokenToggle configId={agentConfig._id} canWrite={canWrite} />
        )}
        <div className="rounded-lg border border-border/70 bg-muted/20 p-3">
          <p className="text-2xs text-muted-foreground">
            {publicAccess
              ? "This agent is reachable over HTTP/SSE and WebSocket with the stage's runtime key. Select the agent per request with its Agent ID below."
              : "Secured by default. This agent is not publicly accessible. Reach it through an internal endpoint or a channel webhook, or enable public access above."}
          </p>
        </div>

        {!activeDeployment ? (
          <div className="flex flex-col gap-2 rounded-md border border-dashed border-border/70 bg-muted/40 p-3">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
              <KeyRound className="size-3.5" />
              No runtime key yet
            </span>
            <p className="text-2xs text-muted-foreground">
              Generate the stage&apos;s key to reveal the endpoint URLs.{" "}
              <code>broods deploy</code> also mints it automatically.
            </p>
            {canWrite && (
              <Button
                size="sm"
                variant="outline"
                className="h-8 w-fit cursor-pointer text-xs"
                disabled={isSavingKey}
                onClick={() => save("access", onGenerateKey?.())}
              >
                {isSavingKey ? "Generating…" : "Generate runtime key"}
              </Button>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-2.5">
            {!publicAccess ? (
              <p className="rounded-md border border-border bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground">
                Endpoint URLs are hidden while public access is off. Requests to
                this agent over the public endpoint are refused until you enable
                public access above.
              </p>
            ) : !coreEndpoint.ok ? (
              <p className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive">
                {coreEndpoint.message}
              </p>
            ) : (
              <>
                <div className="flex flex-col gap-1.5">
                  <SectionHeader>Endpoint URL (HTTP/SSE)</SectionHeader>
                  <div className="flex items-center gap-2 rounded-md border border-border bg-muted/50 px-2.5 py-1.5">
                    <code className="flex-1 text-xs text-foreground break-all">
                      {endpointUrl}
                    </code>
                    <CopyButton value={endpointUrl} label="endpoint URL" />
                  </div>
                </div>

                <div className="flex flex-col gap-1.5">
                  <span className="inline-flex items-center gap-1 text-2xs uppercase tracking-wider text-muted-foreground">
                    <Wifi className="size-3" />
                    WebSocket URL
                  </span>
                  <div className="flex items-center gap-2 rounded-md border border-border bg-muted/50 px-2.5 py-1.5">
                    <code className="flex-1 text-xs text-foreground break-all">
                      {websocketUrl}
                    </code>
                    <CopyButton value={websocketUrl} label="WebSocket URL" />
                  </div>
                </div>
              </>
            )}

            {agentConfig?.agentId && (
              <div className="flex flex-col gap-1.5">
                <SectionHeader>Agent ID</SectionHeader>
                <div className="flex items-center gap-2 rounded-md border border-border bg-muted/50 px-2.5 py-1.5">
                  <code className="flex-1 text-xs text-foreground break-all">
                    {agentConfig.agentId}
                  </code>
                  <CopyButton
                    value={agentConfig.agentId as string}
                    label="agent ID"
                  />
                </div>
                <span className="text-2xs text-muted-foreground">
                  Pass this as <code>agentId</code> in the invoke payload.
                </span>
              </div>
            )}

            <div className="flex flex-col gap-1.5">
              <SectionHeader>Runtime key</SectionHeader>
              {deploymentApiKey && (
                <div className="flex items-center gap-2 rounded-md border border-border bg-muted/50 px-2.5 py-1.5">
                  <code className="flex-1 text-xs text-foreground break-all">
                    {showApiKey ? deploymentApiKey : "\u2022".repeat(20)}
                  </code>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    tone="muted"
                    className="shrink-0 cursor-pointer"
                    onClick={() => setShowApiKey(!showApiKey)}
                    aria-label={
                      showApiKey ? "Hide runtime key" : "Show runtime key"
                    }
                  >
                    {showApiKey ? (
                      <EyeOff className="size-3" />
                    ) : (
                      <Eye className="size-3" />
                    )}
                  </Button>
                  <CopyButton value={deploymentApiKey} label="runtime key" />
                </div>
              )}
              <p className="text-xs text-muted-foreground">
                {deploymentApiKey
                  ? "Copy it now. "
                  : "One per stage, shared by its agents. "}
                See or rotate it on{" "}
                <PageLink href={`/${projectId}/dashboard?tab=api-key`}>
                  Runtime key
                </PageLink>
                .
              </p>
            </div>
          </div>
        )}
      </div>

      {agentConfig && onUpdateToolConfig && (
        <>
          <Separator />
          <div className="flex flex-col gap-3">
            <SectionHeader>Provider Tools</SectionHeader>

            {onUpdateBrowser && (
              <ToggleRow
                label="Web browsing"
                description="Read pages and take screenshots. Needs a first sandbox on Lambda with the Obscura image and internet."
                checked={browserEnabled}
                locked={locked}
                onCheckedChange={(next) => save("tools", onUpdateBrowser(next))}
              />
            )}

            <ToggleRow
              label="Google Search"
              description={
                selectedProvider === "google"
                  ? "Grounded search via Google"
                  : "Requires Google provider"
              }
              checked={googleSearchEnabled}
              disabled={selectedProvider !== "google"}
              locked={locked}
              onCheckedChange={(next) =>
                save(
                  "tools",
                  onUpdateToolConfig("googleSearch", {
                    ...googleSearchCfg,
                    enabled: next,
                  }),
                )
              }
            />
            {googleSearchEnabled && selectedProvider === "google" && (
              <ExpandBlock>
                <ToggleRow
                  label="Needs approval"
                  checked={googleSearchCfg.needsApproval === true}
                  locked={locked}
                  onCheckedChange={(next) =>
                    save(
                      "tools",
                      onUpdateToolConfig("googleSearch", {
                        ...googleSearchCfg,
                        needsApproval: next,
                      }),
                    )
                  }
                />
              </ExpandBlock>
            )}
            {saveErrorFor("tools")}
          </div>
        </>
      )}

      {agentConfig && (
        <>
          <Separator />
          <div className="flex flex-col gap-3">
            <SectionHeader>Output Format</SectionHeader>
            <CodeSetRow locked={locked} className="flex flex-col gap-3">
              <div className="flex items-center justify-between">
                <div className="flex flex-col gap-0.5">
                  <span
                    id={`${fieldId}-output-label`}
                    className="flex items-center gap-1 text-xs font-medium text-foreground"
                  >
                    Structured Output
                    {locked && <CodeSetLock />}
                  </span>
                  <span
                    id={`${fieldId}-output-description`}
                    className="text-2xs text-muted-foreground"
                  >
                    Import a JSON schema or write one manually
                  </span>
                </div>
                <Switch
                  aria-labelledby={`${fieldId}-output-label`}
                  aria-describedby={`${fieldId}-output-description`}
                  checked={outputFormatEnabled}
                  onCheckedChange={(checked) =>
                    handleToggleOutputFormat(checked)
                  }
                  disabled={locked}
                  className={locked ? "cursor-not-allowed" : "cursor-pointer"}
                />
              </div>

              {outputFormatEnabled && (
                <div className="ml-1 flex flex-col gap-2.5 border-l-2 border-border pl-3">
                  <input
                    ref={schemaFileInputRef}
                    type="file"
                    accept="application/json,.json"
                    className="hidden"
                    onChange={(e) => {
                      handleImportSchemaFile(e.target.files?.[0]);
                      e.currentTarget.value = "";
                    }}
                  />
                  {canWrite && !locked && (
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 cursor-pointer text-2xs"
                        onClick={() => schemaFileInputRef.current?.click()}
                      >
                        Import Schema
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 cursor-pointer text-2xs"
                        onClick={handleApplySchema}
                      >
                        Save Schema
                      </Button>
                    </div>
                  )}
                  <Textarea
                    value={displayOutputSchemaText}
                    onChange={(e) => {
                      setHasEditedOutputSchema(true);
                      setOutputSchemaText(e.target.value);
                      setOutputSchemaError(null);
                    }}
                    placeholder={
                      '{\n  "type": "object",\n  "additionalProperties": true,\n  "properties": {\n    "answer": { "type": "string" }\n  },\n  "required": ["answer"]\n}'
                    }
                    spellCheck={false}
                    readOnly={locked}
                    aria-label="Output schema"
                    aria-invalid={outputSchemaError !== null}
                    aria-describedby={
                      outputSchemaError !== null
                        ? `${fieldId}-output-error`
                        : undefined
                    }
                    className="min-h-36 resize-y font-mono text-xs"
                  />
                  {outputSchemaError && (
                    <p
                      id={`${fieldId}-output-error`}
                      role="alert"
                      className="text-xs text-destructive"
                    >
                      {outputSchemaError}
                    </p>
                  )}
                </div>
              )}
            </CodeSetRow>
          </div>
        </>
      )}

      {agentConfig && onUpdateChannelConfig && (
        <>
          <Separator />
          <ChannelsSection
            agentConfig={agentConfig}
            locked={locked}
            onUpdateChannel={onUpdateChannelConfig}
          />
        </>
      )}
    </div>
  );
}

// Same answer as the card's "No model key", from the badges query.
function ModelKeyHint({
  gap,
  variablesHref,
}: {
  gap: ModelKeyGap;
  variablesHref: string;
}): React.JSX.Element {
  if (gap.names.length === 0) {
    return (
      <p className="text-xs text-warning">
        The config sets no <code>apiKey</code> for this provider, so the agent
        cannot run.
      </p>
    );
  }
  const names = gap.names.map((name, index) => (
    <span key={name}>
      {index > 0 && ", "}
      <code>{name}</code>
    </span>
  ));

  return gap.scope === "account" ? (
    <p className="text-xs text-warning">
      Set {names} as an account env var (<code>PUT /v1/env</code>) before
      running the agent.
    </p>
  ) : (
    <p className="text-xs text-warning">
      Set {names} in{" "}
      <Link
        href={variablesHref}
        className="cursor-pointer underline underline-offset-4"
      >
        Environment variables
      </Link>{" "}
      before running the agent.
    </p>
  );
}

function readCustomBaseUrl(
  agentConfig: Doc<"agentConfigs"> | null | undefined,
): string {
  const custom = agentConfig?.extraConfig?.provider?.custom ?? {};
  const value =
    typeof custom.base_url === "string" ? custom.base_url : custom.baseURL;

  return typeof value === "string" ? value : "";
}

function UserTokenToggle({
  configId,
  canWrite,
}: {
  configId: Id<"agentConfigs">;
  canWrite: boolean;
}): React.JSX.Element | null {
  const required = useQuery(api.agent.config.userTokenRequirement, {
    configId: configId,
  });
  const setRequired = useMutation(api.agent.config.setRequireUserToken);
  const [error, setError] = useState<string | null>(null);
  if (required === undefined || required === null) return null;
  return (
    <div className="flex flex-col gap-1">
      <ToggleRow
        label="Require user token"
        description="Runtime-key callers must send a signed user token"
        checked={required}
        disabled={!canWrite}
        onCheckedChange={(next) => {
          setError(null);
          setRequired({ configId: configId, required: next }).catch(
            (err: unknown) => {
              setError(toErrorMessage(err));
            },
          );
        }}
      />
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
