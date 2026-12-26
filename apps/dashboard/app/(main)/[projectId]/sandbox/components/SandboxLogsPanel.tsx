"use client";

import { DataTableRow } from "@/app/components/DataTable";
import { DetailRows, type DetailRow } from "@/app/components/DetailSections";
import { DetailPanel, DetailSplit } from "@/app/components/DetailSplit";
import { EmptyState } from "@/app/components/EmptyState";
import { LoadMore } from "@/app/components/LoadMore";
import { Button } from "@/app/components/ui/button";
import { useNow } from "@/app/hooks/useNow";
import {
  entryKey,
  historyEnd,
  isTraceId,
  useObservabilityStream,
  type ObservabilityLogEntry,
  type SandboxLogData,
} from "@/app/hooks/useObservabilityStream";
import { useObservabilityView } from "@/app/hooks/useObservabilityView";
import { useRouteIntent } from "@/app/hooks/useRouteIntent";
import { fadeBelow } from "@/app/lib/fadeBelow";
import { formatDateTimeMillis, formatTime } from "@/app/lib/formatTime";
import { navHref } from "@/app/lib/navigation";
import {
  agentIdsFor,
  effectiveWindow,
  parseQuery,
  rangeMs,
  type AgentName,
  type Query,
} from "@/app/lib/queryTokens";
import { LOG_VIEW } from "@/app/lib/urlState";
import { cn } from "@/app/lib/utils";
import { ArrowRight } from "lucide-react";
import { memo, useCallback, useDeferredValue, useMemo, useState } from "react";
import {
  emptyStreamMessage,
  ObservabilityToolbar,
} from "../../dashboard/components/ObservabilityToolbar";
import type { SandboxObservabilityScope } from "./SandboxLogTail";

const LINES_AROUND = 100;
const PAGE_SIZE = 100;
const QUERY_FIELDS = ["sandbox", "job", "agent"] as const;

type QueryField = (typeof QUERY_FIELDS)[number];

// Values arrive lowercased.
const QUERY_MATCHERS: Record<
  QueryField,
  (entry: ObservabilityLogEntry, value: string) => boolean
> = {
  agent: (entry, value) =>
    (entry.agentId ?? "").toLowerCase().startsWith(value),
  job: (entry, value) => {
    const { command = "", jobId = "" } = logData(entry);

    return (
      command.toLowerCase().includes(value) ||
      jobId.toLowerCase().startsWith(value)
    );
  },
  sandbox: (entry, value) =>
    (logData(entry).sandbox ?? "").toLowerCase().startsWith(value),
};

interface Props {
  agents: readonly AgentName[];
  projectId: string;
  scope: SandboxObservabilityScope;
  stageId: string | null;
}

/** What background jobs printed, across every sandbox of the stage. */
export function SandboxLogsPanel({
  agents,
  projectId,
  scope,
  stageId,
}: Props): React.JSX.Element {
  const { navigate } = useRouteIntent();
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const {
    query: search,
    setQuery: setSearch,
    range,
    setRange,
    window: timeWindow,
    setWindow: setTimeWindow,
  } = useObservabilityView(LOG_VIEW);
  const now = useNow();
  const deferredSearch = useDeferredValue(search);
  const query = useMemo(
    () => agentIdsFor(parseQuery(deferredSearch, QUERY_FIELDS), agents),
    [deferredSearch, agents],
  );
  const {
    entries,
    status,
    history,
    error,
    refresh,
    hasOlder,
    loadOlder,
    newCount,
    showNew,
  } = useObservabilityStream({
    stream: "logs",
    projectSlug: scope.projectSlug,
    stageSlug: scope.stageSlug,
    apiKey: scope.apiKey,
    backfill: PAGE_SIZE,
    rangeMs: rangeMs(range),
    window: timeWindow,
    minLevel: "DEBUG",
    allSandboxes: true,
  });
  const bounds = useMemo(
    () => effectiveWindow(timeWindow, range, now),
    [timeWindow, range, now],
  );
  const ordered = useMemo(() => entries.toSorted(newestFirst), [entries]);
  const filtered = useMemo(
    () =>
      ordered.filter(
        (entry) =>
          entry.ts >= bounds.from &&
          entry.ts <= bounds.to &&
          matchesQuery(entry, query),
      ),
    [ordered, query, bounds],
  );
  const points = useMemo(
    () => entries.map((entry) => ({ ts: entry.ts, severity: "none" as const })),
    [entries],
  );
  const selected = useMemo(
    () => filtered.find((entry) => entryKey(entry) === selectedKey) ?? null,
    [filtered, selectedKey],
  );

  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const viewSignature = `${search}|${range}|${timeWindow?.from}|${timeWindow?.to}`;
  const [prevViewSignature, setPrevViewSignature] = useState(viewSignature);
  if (viewSignature !== prevViewSignature) {
    setPrevViewSignature(viewSignature);
    setVisibleCount(PAGE_SIZE);
  }
  const visible = filtered.slice(0, visibleCount);
  const remaining = filtered.length - visible.length;
  const loadMore = useCallback((): void => {
    if (remaining > 0) setVisibleCount((count) => count + PAGE_SIZE);
    else loadOlder();
  }, [remaining, loadOlder]);
  const end = historyEnd({
    status: status,
    history: history,
    hasOlder: hasOlder,
    remaining: remaining,
  });

  if (!scope.apiKey) {
    return (
      <EmptyState
        title="No access to this stage's logs"
        detail="Ask an organization admin for access to this stage."
      />
    );
  }

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      data-stream-state={status}
      data-history-state={history}
    >
      <ObservabilityToolbar
        search={search}
        onSearchChange={setSearch}
        searchPlaceholder="Search sandbox logs · sandbox: job: agent:"
        searchFields={QUERY_FIELDS}
        agents={agents}
        range={range}
        onRangeChange={setRange}
        window={timeWindow}
        onWindowChange={setTimeWindow}
        points={points}
        marker={selected?.ts}
        now={now}
        onRefresh={refresh}
        refreshDisabled={status === "idle"}
        refreshTitle={error ?? "Refresh logs"}
        isError={status === "error"}
      />
      {newCount > 0 && (
        <Button
          variant="ghost"
          size="sm"
          className="cursor-pointer"
          onClick={showNew}
        >
          Show {newCount} new lines
        </Button>
      )}
      {error && history === "failed" && entries.length > 0 && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <DetailSplit
        flush
        detail={
          selected && (
            <JobDetail
              key={entryKey(selected)}
              selected={selected}
              entries={ordered}
              onClose={() => setSelectedKey(null)}
              onViewTrace={(traceId) =>
                navigate(
                  `${navHref(projectId, "/dashboard", stageId)}${stageId ? "&" : "?"}tab=tracing&trace=${traceId}`,
                )
              }
            />
          )
        }
      >
        <table className="w-full table-fixed text-sm">
          <colgroup>
            <col className="w-24" />
            <col className="hidden w-36 md:table-column" />
            <col className="w-36" />
            <col />
          </colgroup>
          <thead
            ref={fadeBelow}
            className="sticky top-0 z-10 border-b border-border bg-card/95"
          >
            <tr className="text-left text-muted-foreground">
              <th className="px-3 py-2 font-medium">Time</th>
              <th className="hidden px-3 py-2 font-medium md:table-cell">
                Sandbox
              </th>
              <th className="px-3 py-2 font-medium">Job</th>
              <th className="px-3 py-2 font-medium">Output</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((entry) => {
              const key = entryKey(entry);

              return (
                <LineRow
                  key={key}
                  entry={entry}
                  isSelected={key === selectedKey}
                  onSelect={setSelectedKey}
                />
              );
            })}
            {filtered.length === 0 && (
              <tr>
                <td
                  colSpan={4}
                  className="h-32 text-center text-sm text-muted-foreground"
                >
                  {entries.length > 0 && end.shownHistory !== "loading"
                    ? "No loaded lines match the current filters."
                    : end.shownHistory === "loaded"
                      ? "No background job printed anything in the selected range."
                      : emptyStreamMessage(end.shownHistory, error, "logs")}
                </td>
              </tr>
            )}
          </tbody>
        </table>
        <LoadMore
          more={end.more}
          canLoad={end.canLoad}
          failed={end.failed}
          loading={end.loading}
          label={filtered.length === 0 ? "" : "Loading older logs…"}
          onLoad={loadMore}
        />
      </DetailSplit>
    </div>
  );
}

// Newest first; one job's lines of the same millisecond keep the order they were printed in.
export function newestFirst(
  a: ObservabilityLogEntry,
  b: ObservabilityLogEntry,
): number {
  return b.ts - a.ts || (logData(b).line ?? 0) - (logData(a).line ?? 0);
}

function JobDetail({
  selected,
  entries,
  onClose,
  onViewTrace,
}: {
  selected: ObservabilityLogEntry;
  entries: readonly ObservabilityLogEntry[];
  onClose: () => void;
  onViewTrace: (traceId: string) => void;
}): React.JSX.Element {
  const { command, jobId, provider, sandbox } = logData(selected);
  const lines = useMemo(
    () =>
      jobId === undefined
        ? [selected]
        : entries
            .filter((entry) => logData(entry).jobId === jobId)
            .toReversed(),
    [entries, jobId, selected],
  );
  const exitCode = lines
    .map((entry) => logData(entry).exitCode)
    .find((code) => code !== undefined);
  const at = lines.findIndex((entry) => entryKey(entry) === entryKey(selected));
  const around = lines.slice(
    Math.max(0, at - LINES_AROUND),
    at + LINES_AROUND + 1,
  );
  const traceId = isTraceId(selected.traceId) ? selected.traceId : null;

  return (
    <DetailPanel
      title={command ?? sandbox ?? "Sandbox"}
      meta={
        <div className="mt-0.5 flex flex-wrap items-center gap-2.5 text-sm text-muted-foreground">
          <span className="font-mono">
            {formatDateTimeMillis(selected.ts, true)}
          </span>
          {traceId && (
            <Button
              variant="outline"
              size="xs"
              className="cursor-pointer"
              onClick={() => onViewTrace(traceId)}
            >
              View trace
              <ArrowRight />
            </Button>
          )}
        </div>
      }
      onClose={onClose}
    >
      <div className="grid min-w-0 gap-3">
        <DetailRows
          rows={jobRows({
            command: command,
            exitCode: exitCode,
            jobId: jobId,
            provider: provider,
            sandbox: sandbox,
          })}
        />
        <div className="overflow-auto rounded-lg border border-border bg-terminal-background p-3 font-mono text-mono text-terminal-foreground scheme-dark">
          {around.map((entry) => (
            <div
              key={entryKey(entry)}
              className={cn(
                "flex gap-3 whitespace-pre-wrap wrap-anywhere render-lazy",
                entry === selected && "font-semibold",
              )}
            >
              <span className="shrink-0 text-terminal-subtle tabular-nums">
                {formatTime(entry.ts)}
              </span>
              <span>{entry.message}</span>
            </div>
          ))}
        </div>
      </div>
    </DetailPanel>
  );
}

function jobRows({
  command,
  exitCode,
  jobId,
  provider,
  sandbox,
}: SandboxLogData): DetailRow[] {
  const rows: Array<DetailRow | false> = [
    sandbox !== undefined && {
      key: "sandbox",
      label: "Sandbox",
      value: provider ? `${sandbox} (${provider})` : sandbox,
      words: true,
    },
    jobId !== undefined && { key: "job", label: "Job", value: jobId },
    command !== undefined && {
      key: "command",
      label: "Command",
      value: command,
    },
    exitCode !== undefined && {
      key: "result",
      label: "Result",
      value: `exit ${exitCode}`,
      ...(exitCode === 0 ? {} : { tone: "error" as const }),
    },
  ];

  return rows.filter((row) => row !== false);
}

// The stream keeps an entry's object across flushes, so memo skips unchanged rows.
const LineRow = memo(function LineRow({
  entry,
  isSelected,
  onSelect,
}: {
  entry: ObservabilityLogEntry;
  isSelected: boolean;
  onSelect: (key: string) => void;
}): React.JSX.Element {
  const { command, sandbox } = logData(entry);

  return (
    <DataTableRow
      selected={isSelected}
      onClick={() => onSelect(entryKey(entry))}
      className="align-baseline"
    >
      <td className="px-3 py-1.5 font-mono whitespace-nowrap tabular-nums text-muted-foreground">
        {formatTime(entry.ts)}
      </td>
      <td className="hidden truncate px-3 py-1.5 md:table-cell">
        {sandbox ?? "—"}
      </td>
      <td
        className="truncate px-3 py-1.5 text-muted-foreground"
        title={command}
      >
        {command ?? "—"}
      </td>
      <td className="truncate px-3 py-1.5 font-mono text-foreground/90">
        {entry.message}
      </td>
    </DataTableRow>
  );
});

function logData(entry: ObservabilityLogEntry): SandboxLogData {
  return (entry.data ?? {}) as SandboxLogData;
}

function matchesQuery(
  entry: ObservabilityLogEntry,
  query: Query<QueryField>,
): boolean {
  return (
    query.fields.every(({ field, value }) =>
      QUERY_MATCHERS[field](entry, value),
    ) &&
    (!query.text || entry.message.toLowerCase().includes(query.text))
  );
}
