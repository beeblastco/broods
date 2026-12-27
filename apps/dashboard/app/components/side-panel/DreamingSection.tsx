"use client";

import { PageLink } from "@/app/components/EmptyState";
import { ToggleRow } from "@/app/components/side-panel/ConfigControls";
import { Button } from "@/app/components/ui/button";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { toErrorMessage } from "@/app/lib/errors";
import { formatDateTime } from "@/app/lib/formatTime";
import {
  agentTokenValue,
  withField,
  type AgentName,
} from "@/app/lib/queryTokens";
import { cn } from "@/app/lib/utils";
import { api } from "@broods/convex/_generated/api";
import type { Doc, Id } from "@broods/convex/_generated/dataModel";
import { useAction, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { useState } from "react";

type Dream = NonNullable<FunctionReturnType<typeof api.agent.dreams.latest>>;

/** The dreaming switch and, once a night has run, the way to its traces and the way back. */
export function DreamingSection({
  agentConfig,
  enabled,
  hasWorkspace,
  locked,
  onToggle,
  projectId,
}: {
  agentConfig: Pick<Doc<"agentConfigs">, "_id" | "name">;
  enabled: boolean;
  hasWorkspace: boolean;
  locked: boolean;
  onToggle: (enabled: boolean) => void;
  projectId: Id<"projects">;
}): React.JSX.Element {
  const { canWrite } = useOrgRole();
  const dream = useQuery(api.agent.dreams.latest, {
    configId: agentConfig._id,
  });

  return (
    <div className="flex flex-col gap-2">
      <ToggleRow
        label="Dreaming"
        description={
          hasWorkspace || enabled
            ? "Learns from its chats every night"
            : "Needs a workspace with memory to learn into"
        }
        checked={enabled}
        locked={locked}
        disabled={!canWrite || (!hasWorkspace && !enabled)}
        onCheckedChange={onToggle}
      />
      {dream && (
        <LastDream
          key={dream.dreamId}
          canWrite={canWrite}
          configId={agentConfig._id}
          dream={dream}
          tracesHref={dreamTracesHref(projectId, {
            id: dream.agentId,
            name: agentConfig.name,
          })}
        />
      )}
    </div>
  );
}

function LastDream({
  canWrite,
  configId,
  dream,
  tracesHref,
}: {
  canWrite: boolean;
  configId: Id<"agentConfigs">;
  dream: Dream;
  tracesHref: string;
}): React.JSX.Element {
  const undo = useAction(api.agent.dreams.undo);
  const [undoing, setUndoing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function handleUndo(): void {
    setError(null);
    setUndoing(true);
    undo({ configId: configId, dreamId: dream.dreamId })
      .catch((err: unknown): void => setError(toErrorMessage(err)))
      .finally((): void => setUndoing(false));
  }

  return (
    <>
      <div className="flex items-start justify-between gap-3 text-sm">
        <p className="text-muted-foreground">{dreamSummary(dream)}</p>
        <span className="shrink-0">
          <PageLink href={tracesHref}>See more</PageLink>
        </span>
      </div>
      {dream.error && (
        <p className="text-sm break-words text-destructive">{dream.error}</p>
      )}
      {dream.canUndo && canWrite && (
        <Button
          size="sm"
          variant="outline"
          className={cn(
            "self-start",
            undoing ? "cursor-not-allowed" : "cursor-pointer",
          )}
          disabled={undoing}
          onClick={handleUndo}
        >
          {undoing ? "Undoing…" : "Undo last dream"}
        </Button>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </>
  );
}

function dreamSummary(dream: Dream): string {
  const when = formatDateTime(Date.parse(dream.startedAt));
  if (dream.status === "running") return `${when}: dreaming now`;
  if (dream.status === "failed") return `${when}: did not finish`;
  const chats = `${dream.chatsRead} ${dream.chatsRead === 1 ? "chat" : "chats"} read`;
  const { length } = dream.changes;

  return [
    `${when}: ${chats}`,
    length === 0
      ? "nothing to change"
      : `${length} ${length === 1 ? "change" : "changes"}`,
    ...(dream.undoneAt ? ["undone"] : []),
  ].join(", ");
}

// Tracing opens on the last hour; dreams run once a night and are kept for 30 days.
function dreamTracesHref(projectId: Id<"projects">, agent: AgentName): string {
  const search = new URLSearchParams({
    tab: "tracing",
    range: "30d",
    q: withField("channel:dream", "agent", agentTokenValue(agent, [agent])),
  });

  return `/${projectId}/dashboard?${search.toString()}`;
}
