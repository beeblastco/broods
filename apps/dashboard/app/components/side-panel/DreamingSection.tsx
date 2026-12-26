"use client";

import {
  ExpandBlock,
  ToggleRow,
} from "@/app/components/side-panel/ConfigControls";
import { Button } from "@/app/components/ui/button";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { toErrorMessage } from "@/app/lib/errors";
import { formatDateTime } from "@/app/lib/formatTime";
import { formatUsd } from "@/app/lib/modelCost";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import { useAction, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { useId, useState } from "react";

type Dream = NonNullable<FunctionReturnType<typeof api.agent.dreams.latest>>;
type ChangeKind = Dream["changes"][number]["kind"];

const CHANGE_LABELS: Record<ChangeKind, string> = {
  learned: "Learned",
  fixed: "Fixed",
  merged: "Merged",
  removed: "Removed",
};

/** The dreaming switch and, once a night has run, what it changed and the way back. */
export function DreamingSection({
  configId,
  enabled,
  hasWorkspace,
  locked,
  onToggle,
}: {
  configId: Id<"agentConfigs">;
  enabled: boolean;
  hasWorkspace: boolean;
  locked: boolean;
  onToggle: (enabled: boolean) => void;
}): React.JSX.Element {
  const { canWrite } = useOrgRole();
  const dream = useQuery(api.agent.dreams.latest, { configId: configId });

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
          configId={configId}
          dream={dream}
        />
      )}
    </div>
  );
}

function LastDream({
  canWrite,
  configId,
  dream,
}: {
  canWrite: boolean;
  configId: Id<"agentConfigs">;
  dream: Dream;
}): React.JSX.Element {
  const undo = useAction(api.agent.dreams.undo);
  const [open, setOpen] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listId = useId();

  function handleUndo(): void {
    setError(null);
    setUndoing(true);
    undo({ configId: configId, dreamId: dream.dreamId })
      .catch((err: unknown): void => setError(toErrorMessage(err)))
      .finally((): void => setUndoing(false));
  }

  return (
    <>
      <div className="flex items-start justify-between gap-3">
        <p className="text-sm text-muted-foreground">{dreamSummary(dream)}</p>
        {(dream.changes.length > 0 || dream.canUndo) && (
          <Button
            variant="link"
            size="xs"
            className="shrink-0 cursor-pointer"
            aria-expanded={open}
            aria-controls={listId}
            onClick={() => setOpen(!open)}
          >
            {open ? "Hide" : "See what changed"}
          </Button>
        )}
      </div>
      {dream.error && (
        <p className="text-sm break-words text-destructive">{dream.error}</p>
      )}
      {open && (
        <ExpandBlock>
          <ul id={listId} className="flex flex-col gap-1.5 text-sm">
            {dream.changes.map(({ kind, note }) => (
              <li key={`${kind}:${note}`} className="flex gap-2">
                <span className="w-16 shrink-0 font-medium">
                  {CHANGE_LABELS[kind]}
                </span>
                <span className="min-w-0 break-words">{note}</span>
              </li>
            ))}
          </ul>
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm text-muted-foreground">
              {dream.costUsd === undefined
                ? "On your model key"
                : `Cost ${formatUsd(dream.costUsd)}, on your model key`}
            </span>
            {dream.canUndo && canWrite && (
              <Button
                size="sm"
                variant="outline"
                className={undoing ? "cursor-not-allowed" : "cursor-pointer"}
                disabled={undoing}
                onClick={handleUndo}
              >
                {undoing ? "Undoing…" : "Undo last dream"}
              </Button>
            )}
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </ExpandBlock>
      )}
    </>
  );
}

function dreamSummary(dream: Dream): string {
  const when = formatDateTime(Date.parse(dream.startedAt));
  if (dream.status === "running") return `${when}: dreaming now`;
  if (dream.status === "failed") return `${when}: did not finish`;
  const chats = `${dream.chatsRead} ${dream.chatsRead === 1 ? "chat" : "chats"} read`;
  const counts = (Object.keys(CHANGE_LABELS) as ChangeKind[]).flatMap(
    (kind): string[] => {
      const count = dream.changes.filter((change) => change.kind === kind);

      return count.length > 0 ? [`${count.length} ${kind}`] : [];
    },
  );

  return [
    `${when}: ${chats}`,
    ...(counts.length > 0 ? counts : ["nothing to change"]),
    ...(dream.undoneAt ? ["undone"] : []),
  ].join(", ");
}
