"use client";

import { Button } from "@/app/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/app/components/ui/dialog";
import { Input } from "@/app/components/ui/input";
import { Label } from "@/app/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/app/components/ui/select";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import {
  ACCOUNT_MODEL_PROVIDER_NAMES,
  MODEL_PROVIDERS,
  providerApiKeyEnvName,
  type AccountModelProviderName,
} from "@broods/convex/model/modelProviders";
import { useMutation } from "convex/react";
import { useSubmit } from "@/app/hooks/useSubmit";
import { analytics } from "@/app/lib/analytics";
import { NOT_BLANK } from "@/app/lib/notBlank";
import { useRef, useState } from "react";

type AgentProvider = AccountModelProviderName;

const providerOptions: Array<{
  value: AgentProvider;
  label: string;
  modelPlaceholder: string;
}> = ACCOUNT_MODEL_PROVIDER_NAMES.map((name) => ({
  value: name,
  label: MODEL_PROVIDERS[name].label,
  modelPlaceholder: MODEL_PROVIDERS[name].modelPlaceholder,
}));

export function CreateAgentConfigDialog({
  projectId,
  stageId,
  open,
  onOpenChange,
  initialCanvasPosition,
}: {
  projectId: Id<"projects">;
  stageId: Id<"stages"> | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialCanvasPosition?: { x: number; y: number } | null;
}): React.JSX.Element {
  const createAgentConfig = useMutation(api.agent.config.create);

  const [name, setName] = useState("");
  const [provider, setProvider] = useState<AgentProvider>("openai");
  const [modelId, setModelId] = useState("");
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [description, setDescription] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const { pending, error, reset, run } = useSubmit();
  const keyVariable = providerApiKeyEnvName(provider);
  const nameInput = useRef<HTMLInputElement>(null);

  function resetForm(): void {
    setName("");
    setProvider("openai");
    setModelId("");
    setCustomBaseUrl("");
    setDescription("");
    setSystemPrompt("");
    reset();
  }

  function handleClose(): void {
    resetForm();
    onOpenChange(false);
  }

  async function handleCreate(): Promise<void> {
    if (
      !name.trim() ||
      !modelId.trim() ||
      !stageId ||
      (provider === "custom" && !customBaseUrl.trim())
    )
      return;

    const created = await run(() =>
      createAgentConfig({
        projectId: projectId,
        stageId: stageId,
        name: name.trim(),
        provider: provider,
        modelId: modelId.trim(),
        customBaseUrl: provider === "custom" ? customBaseUrl.trim() : undefined,
        description: description.trim() || undefined,
        systemPrompt: systemPrompt.trim() || undefined,
        position: initialCanvasPosition ?? undefined,
      }),
    );
    if (!created) return;

    void analytics.then((posthog): void => {
      posthog.capture("agent_config_created", {
        provider: provider,
        has_custom_base_url: provider === "custom",
        has_description: Boolean(description.trim()),
        has_system_prompt: Boolean(systemPrompt.trim()),
      });
    });
    handleClose();
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          resetForm();
        }
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="sm:max-w-md" initialFocus={nameInput}>
        <DialogHeader>
          <DialogTitle>Create agent config</DialogTitle>
          <DialogDescription>
            Configure a new AI agent for your project.
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void handleCreate();
          }}
        >
          <div className="grid gap-4 py-4">
            <div className="grid gap-2">
              <Label htmlFor="agent-name">
                Name{" "}
                <span aria-hidden="true" className="text-destructive">
                  *
                </span>
              </Label>
              <Input
                ref={nameInput}
                id="agent-name"
                required={true}
                pattern={NOT_BLANK}
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="My Agent"
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="agent-provider">Provider</Label>
              <Select
                items={providerOptions}
                value={provider}
                onValueChange={(value) => {
                  if (value === null) return;
                  setProvider(value as AgentProvider);
                }}
              >
                <SelectTrigger id="agent-provider" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {providerOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {keyVariable ? (
                  <>
                    Reads its key from the stage variable{" "}
                    <code>{keyVariable}</code>.
                  </>
                ) : (
                  "Runs on the account's ChatGPT connection."
                )}
              </p>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="agent-model">
                Model ID{" "}
                <span aria-hidden="true" className="text-destructive">
                  *
                </span>
              </Label>
              <Input
                id="agent-model"
                required={true}
                pattern={NOT_BLANK}
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
                value={modelId}
                onChange={(event) => setModelId(event.target.value)}
                placeholder={
                  providerOptions.find((option) => option.value === provider)
                    ?.modelPlaceholder ?? "gpt-4.1-mini"
                }
              />
            </div>
            {provider === "custom" && (
              <div className="grid gap-2">
                <Label htmlFor="agent-base-url">
                  Base URL{" "}
                  <span aria-hidden="true" className="text-destructive">
                    *
                  </span>
                </Label>
                <Input
                  id="agent-base-url"
                  type="url"
                  required={true}
                  value={customBaseUrl}
                  onChange={(event) => setCustomBaseUrl(event.target.value)}
                  placeholder="https://api.example.com/v1"
                />
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              Agents are private by default. Enable public access later in the
              Details tab when you are ready to deploy.
            </p>
            <div className="grid gap-2">
              <Label htmlFor="agent-description">Description (optional)</Label>
              <Input
                id="agent-description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="What does this agent do?"
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="agent-prompt">System prompt (optional)</Label>
              <Input
                id="agent-prompt"
                value={systemPrompt}
                onChange={(event) => setSystemPrompt(event.target.value)}
                placeholder="You are a helpful assistant..."
              />
            </div>
            {error ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button
              size="sm"
              type="button"
              variant="ghost"
              onClick={handleClose}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              type="submit"
              disabled={!stageId || pending}
              className={
                !stageId || pending ? "cursor-not-allowed" : "cursor-pointer"
              }
            >
              {pending ? "Creating..." : "Create"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
