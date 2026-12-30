"use client";

// Edits write straight to `config.hooks.webhooks`, the agent config the harness delivers from.
import {
  DataTable,
  DataTableBody,
  DataTableCell,
  DataTableCopyItem,
  DataTableHead,
  DataTableHeader,
  DataTableRow,
} from "@/app/components/DataTable";
import { DeleteConfirmDialog } from "@/app/components/DeleteConfirmDialog";
import { DitherAvatarSVG } from "@/app/components/DitherAvatar";
import { EmptyState, PageLink } from "@/app/components/EmptyState";
import { ExternalLink } from "@/app/components/ExternalLink";
import { IconTooltip } from "@/app/components/IconTooltip";
import { SearchInput } from "@/app/components/SearchInput";
import { SecretInput } from "@/app/components/SecretInput";
import { useShortcut } from "@/app/components/ShortcutProvider";
import { ListTitle } from "@/app/components/ListTitle";
import { Toolbar } from "@/app/components/Toolbar";
import { Badge } from "@/app/components/ui/badge";
import { Button } from "@/app/components/ui/button";
import {
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuSeparator,
} from "@/app/components/ui/context-menu";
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
import { useListState } from "@/app/hooks/useListState";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { analytics } from "@/app/lib/analytics";
import { toErrorMessage } from "@/app/lib/errors";
import { NOT_BLANK } from "@/app/lib/notBlank";
import type { SortKey } from "@/app/lib/tableState";
import { cn } from "@/app/lib/utils";
import { applyWebhookEnabledToggle } from "@/app/lib/webhooksOptimistic";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import { useMutation, useQuery } from "convex/react";
import { Pause, Play, Plus, Trash2 } from "lucide-react";
import { useId, useMemo, useState } from "react";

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

type WebhookRow = AgentWebhooks["webhooks"][number] & {
  agentConfigId: Id<"agentConfigs">;
  agentName: string;
};

type Column = "agent" | "url" | "status";

type PendingWebhookDelete = {
  agentConfigId: Id<"agentConfigs">;
  index: number;
  url: string;
};

const NO_FIELDS: readonly never[] = [];

const SORT_KEY: Record<Column, (webhook: WebhookRow) => SortKey> = {
  agent: (webhook) => webhook.agentName,
  url: (webhook) => webhook.url ?? null,
  status: (webhook) => (webhook.enabled ? 1 : 0),
};

interface Props {
  projectId: Id<"projects">;
  stageId: Id<"stages"> | null | undefined;
}

export function WebhooksPanel({
  projectId,
  stageId,
}: Props): React.JSX.Element {
  const { canWrite } = useOrgRole();
  const agents = useQuery(
    api.webhooks.listAgentWebhooks,
    stageId ? { projectId: projectId, stageId: stageId } : "skip",
  ) as AgentWebhooks[] | undefined;
  const rows = useMemo(
    () =>
      (agents ?? []).flatMap((agent) =>
        agent.webhooks.map((webhook) => ({
          ...webhook,
          agentConfigId: agent.agentConfigId,
          agentName: agent.agentName,
        })),
      ),
    [agents],
  );
  const list = useListState({
    rows: rows,
    fields: NO_FIELDS,
    initialSort: { column: "agent", dir: "asc" },
    sortKey: SORT_KEY,
    text: webhookText,
  });

  const setEnabled = useMutation(
    api.webhooks.setAgentWebhookEnabled,
  ).withOptimisticUpdate(applyWebhookEnabledToggle);
  const removeWebhook = useMutation(api.webhooks.removeAgentWebhook);
  const [toggleError, setToggleError] = useState<string | null>(null);

  const [adding, setAdding] = useState(false);
  const canAdd = canWrite && (agents?.length ?? 0) > 0;

  const [deletingWebhook, setDeletingWebhook] =
    useState<PendingWebhookDelete | null>(null);
  const [isDeletingWebhook, setIsDeletingWebhook] = useState(false);

  useShortcut("table.create", () => canAdd && setAdding(true));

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

  if (agents === undefined && stageId !== null) {
    return <p className="text-sm text-muted-foreground">Loading…</p>;
  }

  return (
    <section className="flex flex-col">
      <ListTitle
        title="Webhooks"
        description={
          <ExternalLink href="https://docs.broods.app/guides/webhooks">
            Docs
          </ExternalLink>
        }
      />
      <div className="overflow-x-auto">
        <Toolbar>
          <SearchInput
            value={list.query}
            onChange={list.setQuery}
            fields={NO_FIELDS}
            placeholder="Search webhooks"
          />
          {canWrite && (
            <Button
              size="sm"
              className="cursor-pointer"
              disabled={!canAdd}
              title={canAdd ? undefined : "Add an agent to this stage first"}
              onClick={() => setAdding(true)}
            >
              <Plus className="size-4" />
              New webhook
            </Button>
          )}
        </Toolbar>
        <DataTable>
          <DataTableHeader>
            <tr>
              <DataTableHead sort={list.sortFor("agent")}>Agent</DataTableHead>
              <DataTableHead sort={list.sortFor("url")}>URL</DataTableHead>
              <DataTableHead>Events</DataTableHead>
              <DataTableHead>Signing secret</DataTableHead>
              <DataTableHead sort={list.sortFor("status")}>
                Status
              </DataTableHead>
              <DataTableHead align="right" />
            </tr>
          </DataTableHeader>
          <DataTableBody>
            {list.shown.map((webhook) => (
              <DataTableRow
                key={`${webhook.agentConfigId}:${webhook.index}`}
                menu={
                  canWrite || webhook.url ? (
                    <>
                      <ContextMenuGroup>
                        {canWrite && (
                          <ContextMenuItem
                            className="cursor-pointer"
                            onClick={() =>
                              void handleToggleWebhook(
                                webhook.agentConfigId,
                                webhook.index,
                                !webhook.enabled,
                              )
                            }
                          >
                            {webhook.enabled ? <Pause /> : <Play />}
                            {webhook.enabled ? "Disable" : "Enable"}
                          </ContextMenuItem>
                        )}
                        {webhook.url && (
                          <DataTableCopyItem
                            value={webhook.url}
                            label="Copy URL"
                          />
                        )}
                      </ContextMenuGroup>
                      {canWrite && (
                        <>
                          <ContextMenuSeparator />
                          <ContextMenuGroup>
                            <ContextMenuItem
                              variant="destructive"
                              className="cursor-pointer"
                              onClick={() =>
                                setDeletingWebhook({
                                  agentConfigId: webhook.agentConfigId,
                                  index: webhook.index,
                                  url: webhook.url ?? "webhook",
                                })
                              }
                            >
                              <Trash2 />
                              Remove
                            </ContextMenuItem>
                          </ContextMenuGroup>
                        </>
                      )}
                    </>
                  ) : undefined
                }
              >
                <DataTableCell className="font-medium">
                  <span className="inline-flex items-center gap-2">
                    <DitherAvatarSVG
                      seed={webhook.agentName}
                      size={16}
                      className="shrink-0"
                    />
                    {webhook.agentName}
                  </span>
                </DataTableCell>
                <DataTableCell title={webhook.url}>
                  <span className="block max-w-80 truncate">
                    {webhook.url || (
                      <span className="text-muted-foreground">
                        (no URL set)
                      </span>
                    )}
                  </span>
                </DataTableCell>
                <DataTableCell>
                  <span className="flex flex-wrap gap-1">
                    {(webhook.events.length > 0
                      ? webhook.events
                      : ["all events"]
                    ).map((event) => (
                      <Badge key={event} variant="secondary">
                        {event}
                      </Badge>
                    ))}
                  </span>
                </DataTableCell>
                <DataTableCell muted>
                  {webhook.hasSecret ? "set" : "—"}
                </DataTableCell>
                <DataTableCell>
                  <button
                    type="button"
                    disabled={!canWrite}
                    onClick={() =>
                      void handleToggleWebhook(
                        webhook.agentConfigId,
                        webhook.index,
                        !webhook.enabled,
                      )
                    }
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-sm font-medium transition-colors",
                      canWrite ? "cursor-pointer" : "cursor-not-allowed",
                      webhook.enabled
                        ? "bg-success/15 text-success hover:bg-success/25"
                        : "bg-muted-foreground/15 text-muted-foreground hover:bg-muted-foreground/25",
                    )}
                    title={
                      !canWrite
                        ? webhook.enabled
                          ? "Active"
                          : "Inactive"
                        : webhook.enabled
                          ? "Active, click to disable"
                          : "Inactive, click to enable"
                    }
                  >
                    <span
                      className={cn(
                        "size-1.5 rounded-full",
                        webhook.enabled ? "bg-success" : "bg-muted-foreground",
                      )}
                    />
                    {webhook.enabled ? "Active" : "Inactive"}
                  </button>
                </DataTableCell>
                <DataTableCell align="right">
                  {canWrite && (
                    <IconTooltip label="Remove webhook">
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        tone="muted-destructive"
                        className="cursor-pointer"
                        onClick={() =>
                          setDeletingWebhook({
                            agentConfigId: webhook.agentConfigId,
                            index: webhook.index,
                            url: webhook.url ?? "webhook",
                          })
                        }
                      >
                        <Trash2 />
                      </Button>
                    </IconTooltip>
                  )}
                </DataTableCell>
              </DataTableRow>
            ))}
          </DataTableBody>
        </DataTable>
        {!stageId ? (
          <EmptyState title="Select a stage to view its webhooks." />
        ) : agents && agents.length === 0 ? (
          <EmptyState
            title="No agents in this stage yet."
            detail={
              <>
                Add one on the{" "}
                <PageLink href={`/${projectId}`}>Architecture canvas</PageLink>.
              </>
            }
          />
        ) : (
          list.shown.length === 0 && (
            <EmptyState
              title={
                rows.length === 0
                  ? "No webhooks configured."
                  : "No webhooks match the search."
              }
              detail={
                rows.length === 0 && "Send an agent's events to a URL you run."
              }
            />
          )
        )}
      </div>
      {/* The pill flips optimistically and snaps back on rejection; this says why. */}
      {toggleError && (
        <p role="alert" className="text-sm text-destructive">
          {toggleError}
        </p>
      )}

      {adding && agents && agents.length > 0 && (
        <AddWebhookDialog agents={agents} onClose={() => setAdding(false)} />
      )}
      {deletingWebhook && (
        <DeleteConfirmDialog
          open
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
    </section>
  );
}

function AddWebhookDialog({
  agents,
  onClose,
}: {
  agents: AgentWebhooks[];
  onClose: () => void;
}): React.JSX.Element {
  const addWebhook = useMutation(api.webhooks.addAgentWebhook);
  const [agentConfigId, setAgentConfigId] = useState(agents[0].agentConfigId);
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
      onClose();
    } catch (err) {
      setError(toErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>New webhook</DialogTitle>
          <DialogDescription>
            Signed with the secret, sent on each matching event.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3 py-2"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSave();
          }}
        >
          <div className="grid gap-1">
            <Label
              htmlFor={`${fieldId}-agent`}
              variant="muted"
              className="text-sm"
            >
              Agent
            </Label>
            <Select
              items={agents.map((agent) => ({
                label: agent.agentName,
                value: agent.agentConfigId,
              }))}
              value={agentConfigId}
              onValueChange={(value) => {
                const picked = agents.find(
                  (agent) => agent.agentConfigId === value,
                );
                if (picked) setAgentConfigId(picked.agentConfigId);
              }}
            >
              <SelectTrigger
                id={`${fieldId}-agent`}
                className="w-full cursor-pointer"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {agents.map((agent) => (
                  <SelectItem
                    key={agent.agentConfigId}
                    value={agent.agentConfigId}
                    className="cursor-pointer"
                  >
                    {agent.agentName}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1">
            <Label
              htmlFor={`${fieldId}-url`}
              variant="muted"
              className="text-sm"
            >
              Webhook URL
            </Label>
            <Input
              id={`${fieldId}-url`}
              type="url"
              required={true}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://your-service.example/hooks"
            />
          </div>
          <div className="grid gap-1">
            <Label
              htmlFor={`${fieldId}-secret`}
              variant="muted"
              className="text-sm"
            >
              Signing secret
            </Label>
            <SecretInput
              id={`${fieldId}-secret`}
              noun="secret"
              required={true}
              pattern={NOT_BLANK}
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder="HMAC signing secret"
            />
          </div>
          <div className="grid gap-1">
            <Label
              htmlFor={`${fieldId}-events`}
              variant="muted"
              className="text-sm"
            >
              Events
            </Label>
            <Input
              id={`${fieldId}-events`}
              value={events}
              onChange={(e) => setEvents(e.target.value)}
              placeholder="Comma-separated, blank = all (e.g. agent.started, agent.finished)"
            />
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="cursor-pointer"
              onClick={onClose}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              className={busy ? "cursor-not-allowed" : "cursor-pointer"}
              disabled={busy}
            >
              {busy ? "Adding…" : "Add webhook"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function webhookText(webhook: WebhookRow): string {
  return `${webhook.agentName} ${webhook.url ?? ""} ${webhook.events.join(" ")}`;
}
