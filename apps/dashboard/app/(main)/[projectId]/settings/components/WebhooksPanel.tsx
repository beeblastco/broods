"use client";

// Edits write straight to `config.hooks.webhooks`, the agent config the harness delivers from.
import { PageLink } from "@/app/components/EmptyState";
import { DeleteConfirmDialog } from "@/app/components/DeleteConfirmDialog";
import { DitherAvatarSVG } from "@/app/components/DitherAvatar";
import { IconTooltip } from "@/app/components/IconTooltip";
import { SecretInput } from "@/app/components/SecretInput";
import { Section } from "@/app/components/Section";
import { Badge } from "@/app/components/ui/badge";
import { Button } from "@/app/components/ui/button";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { Input } from "@/app/components/ui/input";
import { Label } from "@/app/components/ui/label";
import { toErrorMessage } from "@/app/lib/errors";
import { NOT_BLANK } from "@/app/lib/notBlank";
import { cn } from "@/app/lib/utils";
import { applyWebhookEnabledToggle } from "@/app/lib/webhooksOptimistic";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import { useMutation, useQuery } from "convex/react";
import { Plus, Trash2 } from "lucide-react";
import { analytics } from "@/app/lib/analytics";
import { useId, useState } from "react";

interface Props {
  projectId: Id<"projects">;
  stageId: Id<"stages"> | null;
}

type AgentWebhooks = {
  agentConfigId: Id<"agentConfigs">;
  agentName: string;
  webhooks: Array<{
    index: number;
    enabled: boolean;
    url?: string;
    hasSecret: boolean;
    events: string[];
  }>;
};

type PendingWebhookDelete = {
  agentConfigId: Id<"agentConfigs">;
  index: number;
  url: string;
};

export function WebhooksPanel({
  projectId,
  stageId,
}: Props): React.JSX.Element {
  const { canWrite } = useOrgRole();
  const agents = useQuery(
    api.webhooks.listAgentWebhooks,
    stageId ? { projectId: projectId, stageId: stageId } : "skip",
  ) as AgentWebhooks[] | undefined;

  const setEnabled = useMutation(
    api.webhooks.setAgentWebhookEnabled,
  ).withOptimisticUpdate(applyWebhookEnabledToggle);
  const removeWebhook = useMutation(api.webhooks.removeAgentWebhook);
  const [toggleError, setToggleError] = useState<string | null>(null);

  const [addingFor, setAddingFor] = useState<Id<"agentConfigs"> | null>(null);

  const [deletingWebhook, setDeletingWebhook] =
    useState<PendingWebhookDelete | null>(null);
  const [isDeletingWebhook, setIsDeletingWebhook] = useState(false);

  async function handleToggleWebhook(
    agentConfigId: Id<"agentConfigs">,
    index: number,
    enabled: boolean,
  ): Promise<void> {
    setToggleError(null);
    try {
      await setEnabled({
        agentConfigId: agentConfigId,
        index: index,
        enabled: enabled,
      });
      void analytics.then((posthog): void => {
        posthog.capture("webhook_enabled_changed", { enabled: enabled });
      });
    } catch (error) {
      setToggleError(toErrorMessage(error));
    }
  }

  async function handleDeleteWebhook(): Promise<void> {
    if (!deletingWebhook) return;
    // The mutation takes an index and another session may have reordered the list since the
    // dialog opened: re-resolve it by URL, the only identity the list carries.
    const liveWebhooks = agents?.find(
      (agent) => agent.agentConfigId === deletingWebhook.agentConfigId,
    )?.webhooks;
    const target =
      liveWebhooks?.find(
        (webhook) =>
          webhook.index === deletingWebhook.index &&
          (webhook.url ?? "webhook") === deletingWebhook.url,
      ) ??
      liveWebhooks?.find(
        (webhook) => (webhook.url ?? "webhook") === deletingWebhook.url,
      );
    if (!target) {
      setToggleError(
        "This webhook changed in another session. Review the list and try again.",
      );
      setDeletingWebhook(null);

      return;
    }
    setIsDeletingWebhook(true);
    try {
      await removeWebhook({
        agentConfigId: deletingWebhook.agentConfigId,
        index: target.index,
      });
      setDeletingWebhook(null);
    } finally {
      setIsDeletingWebhook(false);
    }
  }

  if (!stageId) {
    return (
      <Section description="Outbound event webhooks delivered to your services.">
        <p className="text-sm text-muted-foreground">
          Select a stage to view its webhooks.
        </p>
      </Section>
    );
  }

  return (
    <>
      <Section description="Outbound event webhooks delivered to your services. Each agent can register several. Add one, toggle it active or inactive, or remove it. (Webhooks defined in code via the SDK resolve their URL/secret from environment variables.)">
        {agents === undefined && (
          <p className="text-sm text-muted-foreground">Loading…</p>
        )}
        {agents && agents.length === 0 && (
          <p className="text-sm text-muted-foreground">
            No agents in this stage yet. Add one on the{" "}
            <PageLink href={`/${projectId}`}>Architecture canvas</PageLink>.
          </p>
        )}

        {/* The pill flips optimistically and snaps back on rejection; this says why. */}
        {toggleError && (
          <p role="alert" className="text-sm text-destructive">
            {toggleError}
          </p>
        )}

        <div className="grid gap-6">
          {agents?.map((agent) => (
            <div key={agent.agentConfigId} className="grid gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-2">
                  <DitherAvatarSVG
                    seed={agent.agentName}
                    size={20}
                    className="shrink-0"
                  />
                  <span className="truncate text-sm font-medium text-foreground">
                    {agent.agentName}
                  </span>
                </span>
                {canWrite && (
                  <Button
                    variant="ghost"
                    size="sm"
                    tone="muted"
                    className="h-7 shrink-0 cursor-pointer text-xs"
                    onClick={() =>
                      setAddingFor(
                        addingFor === agent.agentConfigId
                          ? null
                          : agent.agentConfigId,
                      )
                    }
                  >
                    <Plus className="size-3.5" />
                    Add webhook
                  </Button>
                )}
              </div>

              {agent.webhooks.length === 0 &&
                addingFor !== agent.agentConfigId && (
                  <p className="text-xs text-muted-foreground">
                    No webhooks configured.
                  </p>
                )}

              {agent.webhooks.map((webhook) => {
                const key = `${agent.agentConfigId}:${webhook.index}`;

                return (
                  <div
                    key={key}
                    className="grid gap-1.5 border-t border-border/60 pt-2 first:border-t-0 first:pt-0"
                  >
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-sm text-foreground">
                        {webhook.url || "(no URL set)"}
                      </span>
                      <button
                        type="button"
                        disabled={!canWrite}
                        onClick={() =>
                          void handleToggleWebhook(
                            agent.agentConfigId,
                            webhook.index,
                            !webhook.enabled,
                          )
                        }
                        className={cn(
                          "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors",
                          canWrite ? "cursor-pointer" : "cursor-not-allowed",
                          webhook.enabled
                            ? "bg-success/15 text-success hover:bg-success/25"
                            : "bg-destructive/15 text-destructive hover:bg-destructive/25",
                        )}
                        title={
                          webhook.enabled
                            ? "Active, click to disable"
                            : "Inactive, click to enable"
                        }
                      >
                        <span
                          className={cn(
                            "size-1.5 rounded-full",
                            webhook.enabled ? "bg-success" : "bg-destructive",
                          )}
                        />
                        {webhook.enabled ? "Active" : "Inactive"}
                      </button>
                      {canWrite && (
                        <IconTooltip label="Remove webhook">
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            tone="muted-destructive"
                            className="shrink-0 cursor-pointer"
                            onClick={() =>
                              setDeletingWebhook({
                                agentConfigId: agent.agentConfigId,
                                index: webhook.index,
                                url: webhook.url ?? "webhook",
                              })
                            }
                          >
                            <Trash2 className="size-3.5" />
                          </Button>
                        </IconTooltip>
                      )}
                    </div>

                    {webhook.hasSecret && (
                      <code className="font-mono text-xs text-muted-foreground">
                        signing secret set
                      </code>
                    )}

                    <div className="flex flex-wrap gap-1">
                      {(webhook.events.length > 0
                        ? webhook.events
                        : ["all events"]
                      ).map((event) => (
                        <Badge
                          key={event}
                          variant="secondary"
                          className="text-xs"
                        >
                          {event}
                        </Badge>
                      ))}
                    </div>
                  </div>
                );
              })}

              {addingFor === agent.agentConfigId && (
                <AddWebhookForm
                  agentConfigId={agent.agentConfigId}
                  onDone={() => setAddingFor(null)}
                />
              )}
            </div>
          ))}
        </div>
      </Section>

      {deletingWebhook && (
        <DeleteConfirmDialog
          open={deletingWebhook !== null}
          onOpenChange={(open) => {
            if (!open) setDeletingWebhook(null);
          }}
          resourceName={deletingWebhook.url}
          resourceType="webhook"
          critical={false}
          onConfirm={handleDeleteWebhook}
          isDeleting={isDeletingWebhook}
        />
      )}
    </>
  );
}

function AddWebhookForm({
  agentConfigId,
  onDone,
}: {
  agentConfigId: Id<"agentConfigs">;
  onDone: () => void;
}): React.JSX.Element {
  const addWebhook = useMutation(api.webhooks.addAgentWebhook);
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [events, setEvents] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fieldId = useId();

  async function handleSave(): Promise<void> {
    if (!url.trim() || !secret.trim() || busy) return;
    setBusy(true);
    setError(null);
    const eventFilter = events
      .split(",")
      .map((event) => event.trim())
      .filter(Boolean);
    try {
      await addWebhook({
        agentConfigId: agentConfigId,
        url: url.trim(),
        secret: secret.trim(),
        events: eventFilter,
      });
      void analytics.then((posthog): void => {
        posthog.capture("webhook_added", {
          has_event_filter: eventFilter.length > 0,
        });
      });
      onDone();
    } catch (err) {
      setError(toErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="grid gap-2 border-t border-border/60 pt-2"
      onSubmit={(event) => {
        event.preventDefault();
        void handleSave();
      }}
    >
      <Label htmlFor={`${fieldId}-url`} variant="muted" className="text-xs">
        Webhook URL{" "}
        <span aria-hidden="true" className="text-destructive">
          *
        </span>
      </Label>
      <Input
        id={`${fieldId}-url`}
        type="url"
        required={true}
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        placeholder="https://your-service.example/hooks"
        className="text-sm"
        // oxlint-disable-next-line jsx-a11y/no-autofocus -- opened by the user's Add click
        autoFocus
      />
      <Label htmlFor={`${fieldId}-secret`} variant="muted" className="text-xs">
        Signing secret{" "}
        <span aria-hidden="true" className="text-destructive">
          *
        </span>
      </Label>
      <SecretInput
        id={`${fieldId}-secret`}
        noun="secret"
        required={true}
        pattern={NOT_BLANK}
        value={secret}
        onChange={(e) => setSecret(e.target.value)}
        placeholder="HMAC signing secret"
        className="text-sm"
      />
      <Label htmlFor={`${fieldId}-events`} variant="muted" className="text-xs">
        Events
      </Label>
      <Input
        id={`${fieldId}-events`}
        value={events}
        onChange={(e) => setEvents(e.target.value)}
        placeholder="Comma-separated, blank = all (e.g. agent.started, agent.finished)"
        className="text-sm"
      />
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="flex items-center gap-2">
        <Button
          type="submit"
          size="sm"
          className={busy ? "cursor-not-allowed" : "cursor-pointer"}
          disabled={busy}
        >
          {busy ? "Adding…" : "Add webhook"}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="cursor-pointer"
          onClick={onDone}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}
