"use client";

import { BarStrip } from "@/app/components/BarStrip";
import { CopyTextarea } from "@/app/components/CopyTextarea";
import {
  DataTable,
  DataTableBody,
  DataTableCell,
  DataTableCopyItem,
  DataTableHead,
  DataTableHeader,
  DataTableRow,
  DataTableSub,
} from "@/app/components/DataTable";
import { DeleteZone } from "@/app/components/DangerZone";
import { DeleteConfirmDialog } from "@/app/components/DeleteConfirmDialog";
import { DetailRows, type DetailRow } from "@/app/components/DetailSections";
import { DetailPanel, DetailSplit } from "@/app/components/DetailSplit";
import { EmptyState } from "@/app/components/EmptyState";
import { SearchInput } from "@/app/components/SearchInput";
import { StatusWord, type StatusTone } from "@/app/components/StatusDot";
import { FilterButton, Toolbar } from "@/app/components/Toolbar";
import { Button } from "@/app/components/ui/button";
import {
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuSeparator,
} from "@/app/components/ui/context-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/app/components/ui/tooltip";
import { actorName, Who } from "@/app/components/Who";
import { useListState } from "@/app/hooks/useListState";
import { useNow } from "@/app/hooks/useNow";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { useRouteIntent } from "@/app/hooks/useRouteIntent";
import { useSubmit } from "@/app/hooks/useSubmit";
import {
  describeSchedule,
  nextFireAt,
  untilLabel,
} from "@/app/lib/cronSchedule";
import {
  formatDate,
  formatDateTime,
  formatDuration,
} from "@/app/lib/formatTime";
import type { SortKey } from "@/app/lib/tableState";
import { parseAsId } from "@/app/lib/urlState";
import { api } from "@broods/convex/_generated/api";
import type { Doc, Id } from "@broods/convex/_generated/dataModel";
import type { OptimisticLocalStore } from "convex/browser";
import type { FunctionReturnType } from "convex/server";
import { useMutation, useQuery } from "convex/react";
import {
  ArrowRight,
  PanelRight,
  Pause,
  Pencil,
  Play,
  Plus,
  Trash2,
} from "lucide-react";
import { useQueryState } from "nuqs";
import { useSearchParams } from "next/navigation";
import { useMemo, useState } from "react";
import {
  dashboardHref,
  relativeTime,
  TraceLink,
} from "../../sandbox/components/sandboxFormat";
import { CronDialog, eventsToText } from "./CronDialog";

const QUERY_FIELDS = ["agent", "status", "timezone"] as const;

// Below this the detail panel would wrap the six columns.
const TABLE_MIN_WIDTH = 640;

const CRON_ID = parseAsId<"crons">();

const DEFAULT_TIMEZONE = "UTC";

type Cron = FunctionReturnType<typeof api.agent.crons.listForProject>[number];
type CronRun = FunctionReturnType<
  typeof api.agent.crons.listRunsForProject
>[number];
type RunStatus = NonNullable<Cron["lastStatus"]>;
type Field = (typeof QUERY_FIELDS)[number];
type Column = "name" | "agent" | "schedule" | "status" | "next" | "last";

interface CronRow {
  cron: Cron;
  agentName: string;
  zone: string;
  // Paused or not; null once a one-shot has fired.
  next: number | null;
}

const RUN_WORD: Record<RunStatus, string> = {
  started: "running",
  completed: "ok",
  failed: "failed",
};

const RUN_TONE: Record<RunStatus, StatusTone> = {
  started: "running",
  completed: "ok",
  failed: "error",
};

const RUN_BAR: Record<RunStatus, string> = {
  started: "bg-info/70",
  completed: "bg-success/70",
  failed: "bg-destructive/70",
};

const STATUS_WORDS: Record<string, (cron: Cron) => boolean> = {
  active: (cron) => cron.status === "active",
  paused: (cron) => cron.status === "paused",
  running: (cron) => cron.lastStatus === "started",
  ok: (cron) => cron.lastStatus === "completed",
  failed: (cron) => cron.lastStatus === "failed",
};

const SORT_KEY: Record<Column, (row: CronRow) => SortKey> = {
  name: (row) => row.cron.name,
  agent: (row) => row.agentName,
  schedule: (row) =>
    describeSchedule(row.cron.scheduleExpression, row.cron.timezone),
  status: (row) => (row.cron.status === "active" ? 0 : 1),
  next: (row) => row.next,
  last: (row) => row.cron.lastInvokedAt ?? null,
};

interface Props {
  projectId: Id<"projects">;
  crons: Cron[];
  agents: Array<Pick<Doc<"agents">, "_id" | "name">>;
  onCreate?: () => void;
}

export function CronsTable({
  projectId,
  crons,
  agents,
  onCreate,
}: Props): React.JSX.Element {
  const { canWrite } = useOrgRole();
  const update = useMutation(api.agent.cronsPublic.update).withOptimisticUpdate(
    applyCronStatusUpdate,
  );
  const remove = useMutation(api.agent.cronsPublic.remove);
  const {
    error: statusError,
    pending: switching,
    run: runStatus,
  } = useSubmit();
  const now = useNow();
  const [selectedId, setSelectedId] = useQueryState("sel", CRON_ID);
  const [editing, setEditing] = useState<Cron | null>(null);
  const [deleting, setDeleting] = useState<Cron | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  const rows = useMemo((): CronRow[] => {
    const names = new Map(agents.map((agent) => [agent._id, agent.name]));

    return crons.map((cron) => ({
      cron: cron,
      agentName: names.get(cron.agentId) ?? "(unknown)",
      zone: cron.timezone ?? DEFAULT_TIMEZONE,
      next: nextFireAt(cron, now),
    }));
  }, [crons, agents, now]);
  const list = useListState({
    rows: rows,
    fields: QUERY_FIELDS,
    initialSort: { column: "next", dir: "asc" },
    sortKey: SORT_KEY,
    matches: matchesField,
    text: searchText,
    remember: `scheduler:${projectId}`,
  });
  const selected = rows.find((row) => row.cron._id === selectedId) ?? null;
  const filters = {
    agent: list.filterFor("agent", [
      ...new Set(rows.map((row) => row.agentName.toLowerCase())),
    ]),
    status: list.filterFor("status", Object.keys(STATUS_WORDS)),
    timezone: list.filterFor("timezone", [
      ...new Set(rows.map((row) => row.zone.toLowerCase())),
    ]),
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <Toolbar>
        <SearchInput
          value={list.query}
          onChange={list.setQuery}
          fields={QUERY_FIELDS}
          placeholder="Search schedulers · agent: status: timezone:"
        />
        <FilterButton
          columns={[
            { label: "Agent", filter: filters.agent },
            { label: "Status", filter: filters.status },
            { label: "Timezone", filter: filters.timezone },
          ]}
        />
        {onCreate && (
          <Button size="sm" className="cursor-pointer" onClick={onCreate}>
            <Plus className="size-4" />
            New scheduler
          </Button>
        )}
      </Toolbar>
      {statusError && (
        <p role="alert" className="px-3 py-1.5 text-sm text-destructive">
          {statusError}
        </p>
      )}

      <DetailSplit
        flush
        tableMinWidth={TABLE_MIN_WIDTH}
        detail={
          selected && (
            <CronPanel
              projectId={projectId}
              row={selected}
              agents={agents}
              now={now}
              onClose={() => setSelectedId(null)}
            />
          )
        }
      >
        <DataTable>
          <DataTableHeader>
            <tr>
              <DataTableHead sort={list.sortFor("name")}>Name</DataTableHead>
              <DataTableHead sort={list.sortFor("agent")}>Agent</DataTableHead>
              <DataTableHead sort={list.sortFor("schedule")}>
                Schedule
              </DataTableHead>
              <DataTableHead sort={list.sortFor("status")}>
                Status
              </DataTableHead>
              <DataTableHead sort={list.sortFor("last")}>
                Last run
              </DataTableHead>
              <DataTableHead align="right" sort={list.sortFor("next")}>
                Next run
              </DataTableHead>
            </tr>
          </DataTableHeader>
          <DataTableBody>
            {list.shown.map(({ cron, agentName, next }) => {
              const isSelected = selectedId === cron._id;

              return (
                <DataTableRow
                  key={cron._id}
                  selected={isSelected}
                  onClick={() => setSelectedId(isSelected ? null : cron._id)}
                  menu={
                    <>
                      <ContextMenuGroup>
                        <ContextMenuItem
                          className="cursor-pointer"
                          onClick={() =>
                            setSelectedId(isSelected ? null : cron._id)
                          }
                        >
                          <PanelRight />
                          {isSelected ? "Close details" : "Open details"}
                        </ContextMenuItem>
                        {canWrite && (
                          <>
                            <ContextMenuItem
                              className="cursor-pointer"
                              onClick={() => setEditing(cron)}
                            >
                              <Pencil />
                              Edit
                            </ContextMenuItem>
                            <ContextMenuItem
                              className="cursor-pointer"
                              disabled={switching}
                              onClick={() =>
                                void runStatus(() =>
                                  update({
                                    cronId: cron._id,
                                    status:
                                      cron.status === "active"
                                        ? "paused"
                                        : "active",
                                  }),
                                )
                              }
                            >
                              {cron.status === "active" ? <Pause /> : <Play />}
                              {cron.status === "active" ? "Pause" : "Resume"}
                            </ContextMenuItem>
                          </>
                        )}
                        <DataTableCopyItem
                          value={cron.scheduleExpression}
                          label="Copy schedule"
                        />
                      </ContextMenuGroup>
                      {canWrite && (
                        <>
                          <ContextMenuSeparator />
                          <ContextMenuGroup>
                            <ContextMenuItem
                              variant="destructive"
                              className="cursor-pointer"
                              onClick={() => setDeleting(cron)}
                            >
                              <Trash2 />
                              Delete
                            </ContextMenuItem>
                          </ContextMenuGroup>
                        </>
                      )}
                    </>
                  }
                >
                  <DataTableCell className="max-w-64 font-medium">
                    <div className="truncate">{cron.name}</div>
                    {cron.description && (
                      <DataTableSub title={cron.description}>
                        {cron.description}
                      </DataTableSub>
                    )}
                  </DataTableCell>
                  <DataTableCell>
                    <Who
                      actor={{
                        kind: "agent",
                        name: agentName,
                        agentId: cron.agentId,
                      }}
                      projectId={projectId}
                    />
                  </DataTableCell>
                  <DataTableCell>
                    <span className="font-mono">{cron.scheduleExpression}</span>
                    <span className="ml-2.5 text-muted-foreground">
                      {describeSchedule(cron.scheduleExpression, cron.timezone)}
                    </span>
                  </DataTableCell>
                  <DataTableCell>
                    <StatusWord
                      tone={cron.status === "active" ? "ok" : "ended"}
                    >
                      {cron.status}
                    </StatusWord>
                  </DataTableCell>
                  <DataTableCell>
                    {cron.lastStatus ? (
                      <span className="inline-flex items-center gap-2">
                        <StatusWord tone={RUN_TONE[cron.lastStatus]}>
                          {RUN_WORD[cron.lastStatus]}
                        </StatusWord>
                        <span className="text-muted-foreground tabular-nums">
                          {relativeTime(cron.lastInvokedAt, now)}
                        </span>
                      </span>
                    ) : (
                      <span className="text-muted-foreground">never</span>
                    )}
                  </DataTableCell>
                  <DataTableCell align="right" muted className="tabular-nums">
                    <NextRun cron={cron} next={next} now={now} />
                  </DataTableCell>
                </DataTableRow>
              );
            })}
          </DataTableBody>
        </DataTable>
        {list.shown.length === 0 && (
          <EmptyState title="No schedulers match the current filters." />
        )}
      </DetailSplit>
      {editing && (
        <CronDialog
          mode="edit"
          cron={editing}
          agents={agents}
          onClose={() => setEditing(null)}
        />
      )}
      {deleting && (
        <DeleteConfirmDialog
          open
          onOpenChange={(open) => !open && setDeleting(null)}
          resourceName={deleting.name}
          resourceType="scheduler"
          critical={false}
          isDeleting={isDeleting}
          onConfirm={async (): Promise<void> => {
            setIsDeleting(true);
            try {
              await remove({ cronId: deleting._id });
              if (selectedId === deleting._id) void setSelectedId(null);
              setDeleting(null);
            } finally {
              setIsDeleting(false);
            }
          }}
        />
      )}
    </div>
  );
}

function NextRun({
  cron,
  next,
  now,
}: {
  cron: Cron;
  next: number | null;
  now: number;
}): React.JSX.Element {
  if (next === null) return <span>fired</span>;
  if (cron.status !== "active") {
    return <span title={formatDateTime(next)}>paused</span>;
  }

  return <span title={formatDateTime(next)}>{untilLabel(next, now)}</span>;
}

function CronPanel({
  projectId,
  row,
  agents,
  now,
  onClose,
}: {
  projectId: Id<"projects">;
  row: CronRow;
  agents: Props["agents"];
  now: number;
  onClose: () => void;
}): React.JSX.Element {
  const { canWrite } = useOrgRole();
  const update = useMutation(api.agent.cronsPublic.update).withOptimisticUpdate(
    applyCronStatusUpdate,
  );
  const remove = useMutation(api.agent.cronsPublic.remove);
  const { error, pending: switching, run } = useSubmit();
  const { cron, zone } = row;
  const runs = useQuery(api.agent.crons.listRunsForProject, {
    projectId: projectId,
    cronId: cron._id,
  });
  const [editing, setEditing] = useState(false);

  const newest = runs?.[0];
  const facts: DetailRow[] = [
    { key: "timezone", label: "Timezone", value: zone, words: true },
  ];
  if (cron.conversationKey) {
    facts.push({
      key: "conversation",
      label: "Conversation",
      value: cron.conversationKey,
    });
  }
  facts.push(
    {
      key: "creator",
      label: "Created by",
      value: cron.creator ? actorName(cron.creator) : "API",
      words: true,
    },
    {
      key: "created",
      label: "Created",
      value: formatDate(cron.createdAt),
      words: true,
    },
  );
  if (newest?.status === "failed" && newest.error) {
    facts.push({
      key: "error",
      label: "Last error",
      value: newest.error,
      words: true,
      tone: "error",
    });
  }

  return (
    <DetailPanel
      title={cron.name}
      actions={
        canWrite && (
          <>
            <Button
              variant="outline"
              size="xs"
              tone="muted"
              className="cursor-pointer"
              onClick={() => setEditing(true)}
            >
              Edit
            </Button>
            <Button
              variant="outline"
              size="xs"
              tone="muted"
              className="cursor-pointer"
              disabled={switching}
              onClick={() =>
                run(() =>
                  update({
                    cronId: cron._id,
                    status: cron.status === "active" ? "paused" : "active",
                  }),
                )
              }
            >
              {cron.status === "active" ? "Pause" : "Resume"}
            </Button>
          </>
        )
      }
      onClose={onClose}
    >
      <DetailRows rows={facts} />
      {error && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {error}
        </p>
      )}

      <h4 className="mt-5 mb-1.5 text-sm font-medium text-muted-foreground">
        Prompt
      </h4>
      <CopyTextarea value={eventsToText(cron.events)} label="prompt" />

      <h4 className="mt-5 mb-1.5 text-sm font-medium text-muted-foreground">
        Runs
      </h4>
      {runs === undefined ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : runs.length === 0 ? (
        <p className="text-sm text-muted-foreground">No runs yet.</p>
      ) : (
        <>
          <RunHistogram runs={runs} now={now} />
          <section
            aria-label="Runs"
            tabIndex={0}
            className="max-h-64 overflow-auto"
          >
            <RunsTable projectId={projectId} runs={runs} />
          </section>
        </>
      )}

      {canWrite && (
        <DeleteZone
          description="Delete the scheduler. Its past runs stay in Tracing."
          resourceName={cron.name}
          resourceType="scheduler"
          onDelete={() => remove({ cronId: cron._id })}
          onDeleted={onClose}
        />
      )}

      {editing && (
        <CronDialog
          mode="edit"
          cron={cron}
          agents={agents}
          onClose={() => setEditing(false)}
        />
      )}
    </DetailPanel>
  );
}

function RunHistogram({
  runs,
  now,
}: {
  runs: CronRun[];
  now: number;
}): React.JSX.Element {
  // A run still going sets no scale: one stuck in `started` would flatten every finished bar.
  const timed = runs
    .toReversed()
    .map((run) => ({ run: run, ms: durationMs(run, now) }));
  const max = Math.max(
    1,
    ...timed.flatMap((bar) =>
      bar.run.completedAt === undefined ? [] : [bar.ms],
    ),
  );
  const oldest = formatDate(runs[runs.length - 1].startedAt);
  const newest = formatDate(runs[0].startedAt);

  return (
    <BarStrip
      bars={timed.map(({ run, ms }) => ({
        key: run._id,
        height: ms / max,
        tone: RUN_BAR[run.status],
        title: `${formatDateTime(run.startedAt)} · ${RUN_WORD[run.status]} · ${durationLabel(run)}`,
      }))}
      label={runs.length === 1 ? newest : `${oldest} → ${newest}`}
    />
  );
}

function RunsTable({
  projectId,
  runs,
}: {
  projectId: Id<"projects">;
  runs: CronRun[];
}): React.JSX.Element {
  const { navigate } = useRouteIntent();
  const searchParams = useSearchParams();
  const stage = searchParams.get("stage");

  return (
    <DataTable>
      <DataTableHeader>
        <tr>
          <DataTableHead>Started</DataTableHead>
          <DataTableHead>Status</DataTableHead>
          <DataTableHead align="right">Duration</DataTableHead>
          <DataTableHead align="right" />
        </tr>
      </DataTableHeader>
      <DataTableBody>
        {runs.map((run) => {
          const traceHref = dashboardHref(projectId, stage, {
            tab: "tracing",
            q: `conv:${run.conversationKey}`,
          });

          return (
            <DataTableRow
              key={run._id}
              menu={
                <ContextMenuGroup>
                  <ContextMenuItem
                    className="cursor-pointer"
                    onClick={() => navigate(traceHref)}
                  >
                    <ArrowRight />
                    View trace
                  </ContextMenuItem>
                </ContextMenuGroup>
              }
            >
              <DataTableCell className="font-mono tabular-nums" muted>
                {formatDateTime(run.startedAt)}
              </DataTableCell>
              <DataTableCell>
                {run.error ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          aria-label={`${RUN_WORD[run.status]}: ${run.error}`}
                          className="cursor-help"
                        />
                      }
                    >
                      <StatusWord tone={RUN_TONE[run.status]}>
                        {RUN_WORD[run.status]}
                      </StatusWord>
                    </TooltipTrigger>
                    <TooltipContent className="max-w-64">
                      {run.error}
                    </TooltipContent>
                  </Tooltip>
                ) : (
                  <StatusWord tone={RUN_TONE[run.status]}>
                    {RUN_WORD[run.status]}
                  </StatusWord>
                )}
              </DataTableCell>
              <DataTableCell align="right" muted className="tabular-nums">
                {durationLabel(run)}
              </DataTableCell>
              <DataTableCell align="right">
                <TraceLink href={traceHref}>Trace</TraceLink>
              </DataTableCell>
            </DataTableRow>
          );
        })}
      </DataTableBody>
    </DataTable>
  );
}

function applyCronStatusUpdate(
  localStore: OptimisticLocalStore,
  args: { cronId: string; status?: "active" | "paused" },
): void {
  const status = args.status;
  if (!status) return;
  for (const { args: queryArgs, value } of localStore.getAllQueries(
    api.agent.crons.listForProject,
  )) {
    if (!value) continue;
    let touched = false;
    const next = value.map((cron) => {
      if (cron._id !== args.cronId) return cron;
      touched = true;

      return { ...cron, status: status };
    });
    if (!touched) continue;
    localStore.setQuery(api.agent.crons.listForProject, queryArgs, next);
  }
}

function durationMs(run: CronRun, now: number): number {
  return Math.max(0, (run.completedAt ?? now) - run.startedAt);
}

function durationLabel(run: CronRun): string {
  if (run.completedAt === undefined) return "—";

  return formatDuration(durationMs(run, run.completedAt));
}

function matchesField(row: CronRow, field: Field, value: string): boolean {
  if (field === "agent") return row.agentName.toLowerCase().startsWith(value);
  if (field === "timezone") return row.zone.toLowerCase() === value;

  return STATUS_WORDS[value]?.(row.cron) ?? false;
}

function searchText(row: CronRow): string {
  return `${row.cron.name} ${row.cron.description ?? ""} ${row.cron.scheduleExpression}`;
}
