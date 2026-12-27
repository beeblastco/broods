"use client";

import { dashboardHref } from "@/app/(main)/[projectId]/sandbox/components/sandboxFormat";
import { ToggleRow } from "@/app/components/side-panel/ConfigControls";
import { Button } from "@/app/components/ui/button";
import { useNow } from "@/app/hooks/useNow";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { useRouteIntent } from "@/app/hooks/useRouteIntent";
import { dreamNights, type Dream } from "@/app/lib/dreamNights";
import { toErrorMessage } from "@/app/lib/errors";
import { formatDate } from "@/app/lib/formatTime";
import {
  agentTokenValue,
  withField,
  type AgentName,
} from "@/app/lib/queryTokens";
import { cn } from "@/app/lib/utils";
import { api } from "@broods/convex/_generated/api";
import type { Doc, Id } from "@broods/convex/_generated/dataModel";
import { useAction, useQuery } from "convex/react";
import { ArrowRight } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useId, useState } from "react";

const DREAM_FILL = "bg-span-dream/70 dark:bg-span-dream";
// A dream may change more memories than a column has room for; a full one reads as "a lot".
const MAX_BLOCKS = 6;

/** The dreaming switch and, once a night has run, two weeks of dreams to pick from. */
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
  const now = useNow();
  const dreams = useQuery(api.agent.dreams.recent, {
    configId: agentConfig._id,
  });
  const nights = dreamNights(dreams ?? [], now);
  const hasDream = nights.some(({ dream }) => dream !== undefined);

  return (
    <div className="flex flex-col gap-2">
      <ToggleRow
        label="Dreaming"
        description={
          !hasWorkspace && !enabled
            ? "Needs a workspace with memory to learn into"
            : hasDream
              ? undefined
              : "Learns from its chats every night"
        }
        checked={enabled}
        locked={locked}
        disabled={!canWrite || (!hasWorkspace && !enabled)}
        onCheckedChange={onToggle}
      />
      {hasDream && (
        <DreamStrip
          agentConfig={agentConfig}
          canWrite={canWrite}
          nights={nights}
          projectId={projectId}
        />
      )}
    </div>
  );
}

function DreamStrip({
  agentConfig,
  canWrite,
  nights,
  projectId,
}: {
  agentConfig: Pick<Doc<"agentConfigs">, "_id" | "name">;
  canWrite: boolean;
  nights: ReturnType<typeof dreamNights>;
  projectId: Id<"projects">;
}): React.JSX.Element | null {
  const name = useId();
  const [pickedId, setPickedId] = useState<string | null>(null);
  const dreams = nights.flatMap(({ dream }) => dream ?? []);
  const picked =
    dreams.find(({ dreamId }) => dreamId === pickedId) ?? dreams.at(-1);
  if (!picked) return null;

  return (
    <>
      <DreamHeadline dream={picked} />
      <div
        role="radiogroup"
        aria-label="Dreams of the last two weeks"
        className="mb-5 flex h-18"
      >
        {nights.map(({ day, dream }) =>
          dream ? (
            <label
              key={day}
              className="relative flex flex-1 cursor-pointer flex-col items-center justify-end rounded-md pb-1 transition-colors hover:bg-accent/50 has-checked:bg-accent has-focus-visible:ring-2 has-focus-visible:ring-ring"
            >
              <input
                type="radio"
                name={name}
                checked={dream === picked}
                onChange={() => setPickedId(dream.dreamId)}
                aria-label={`${formatDate(day)}: ${dreamTitle(dream)}`}
                className="peer sr-only"
              />
              <DreamBlocks dream={dream} />
              <span className="absolute top-full hidden pt-1 text-xs whitespace-nowrap peer-checked:block">
                {formatDate(day)}
              </span>
            </label>
          ) : (
            <span
              key={day}
              className="flex flex-1 items-end justify-center pb-1"
            >
              <span className="size-1 rounded-full bg-muted-foreground/50" />
            </span>
          ),
        )}
      </div>
      <DreamActions
        key={picked.dreamId}
        agentConfig={agentConfig}
        canWrite={canWrite}
        dream={picked}
        projectId={projectId}
      />
    </>
  );
}

function DreamActions({
  agentConfig,
  canWrite,
  dream,
  projectId,
}: {
  agentConfig: Pick<Doc<"agentConfigs">, "_id" | "name">;
  canWrite: boolean;
  dream: Dream;
  projectId: Id<"projects">;
}): React.JSX.Element {
  const undo = useAction(api.agent.dreams.undo);
  const [undoing, setUndoing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function handleUndo(): void {
    setError(null);
    setUndoing(true);
    undo({ configId: agentConfig._id, dreamId: dream.dreamId })
      .catch((err: unknown): void => setError(toErrorMessage(err)))
      .finally((): void => setUndoing(false));
  }

  return (
    <>
      <div className="flex items-center justify-between">
        {dream.traceId && (
          <OpenTrace
            agent={{ id: dream.agentId, name: agentConfig.name }}
            projectId={projectId}
            traceId={dream.traceId}
          />
        )}
        {dream.undoneAt && (
          <span className="text-sm text-muted-foreground">Undone</span>
        )}
        {dream.canUndo && canWrite && (
          <Button
            size="sm"
            variant="ghost"
            tone="muted"
            className={undoing ? "cursor-not-allowed" : "cursor-pointer"}
            disabled={undoing}
            onClick={handleUndo}
          >
            {undoing ? "Undoing…" : "Undo"}
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </>
  );
}

function DreamBlocks({ dream }: { dream: Dream }): React.JSX.Element {
  if (dream.status === "failed")
    return <span className="h-2 w-3.5 rounded-xs bg-destructive/70" />;
  if (dream.changes.length === 0)
    return (
      <span
        className={cn(
          "h-0.75 w-3.5 rounded-full",
          dream.status === "running" ? "bg-muted-foreground" : DREAM_FILL,
        )}
      />
    );

  const changes = new Set(
    dream.changes.map(({ note, title }) => `${title}: ${note}`),
  );

  return (
    <span className="flex flex-col gap-0.5">
      {[...changes].slice(0, MAX_BLOCKS).map((change) => (
        <span
          key={change}
          title={change}
          className={cn(
            "h-2 w-3.5 rounded-xs",
            dream.undoneAt ? "border border-span-dream/70" : DREAM_FILL,
          )}
        />
      ))}
    </span>
  );
}

// Two lines tall for every night, so the strip below stays put while nights are picked.
function DreamHeadline({ dream }: { dream: Dream }): React.JSX.Element {
  const title = dreamTitle(dream);
  const memories = dream.changes.map((change) => change.title).join(", ");

  return (
    <div className="min-h-11 contain-inline-size">
      <p className="truncate text-base font-semibold" title={title}>
        {title}
      </p>
      {dream.error ? (
        <p className="text-sm break-words text-destructive">{dream.error}</p>
      ) : (
        <p
          className={cn(
            "truncate text-sm text-muted-foreground",
            dream.undoneAt && "line-through",
          )}
          title={memories}
        >
          {memories}
        </p>
      )}
    </div>
  );
}

// The normal Tracing tab on this agent, with the dream open among its other runs.
function OpenTrace({
  agent,
  projectId,
  traceId,
}: {
  agent: AgentName;
  projectId: Id<"projects">;
  traceId: string;
}): React.JSX.Element {
  const { handlers } = useRouteIntent();
  const href = dashboardHref(projectId, useSearchParams().get("stage"), {
    tab: "tracing",
    range: "30d",
    q: withField("", "agent", agentTokenValue(agent, [agent])),
    trace: traceId,
  });

  return (
    <Button
      size="sm"
      variant="outline"
      className="cursor-pointer"
      nativeButton={false}
      render={<a href={href} {...handlers(href)} />}
    >
      Open trace
      <ArrowRight />
    </Button>
  );
}

function dreamTitle(dream: Dream): string {
  if (dream.status === "running") return "Dreaming now";
  if (dream.subject) return dream.subject;

  return dream.status === "failed" ? "Did not finish" : "Nothing new";
}
