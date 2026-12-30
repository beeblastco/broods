"use client";

import { DataTableCopyItem, DataTableRow } from "@/app/components/DataTable";
import { DetailRows, type DetailRow } from "@/app/components/DetailSections";
import { DetailPanel, DetailSplit } from "@/app/components/DetailSplit";
import { EmptyState } from "@/app/components/EmptyState";
import { LoadMore } from "@/app/components/LoadMore";
import { Button } from "@/app/components/ui/button";
import {
  ContextMenuGroup,
  ContextMenuItem,
} from "@/app/components/ui/context-menu";
import { useSteadyScroll, useVisibleRows } from "@/app/hooks/useLiveList";
import { useLatestRef } from "@/app/hooks/useLatestRef";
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
import { navHref, tabHref } from "@/app/lib/navigation";
import {
  agentIdsFor,
  effectiveWindow,
  parseQuery,
  rangeMs,
  type AgentName,
  type Query,
} from "@/app/lib/queryTokens";
import { LOG_VIEW } from "@/app/lib/urlState";
import { ArrowRight, PanelRight } from "lucide-react";
import {
  memo,
  useCallback,
  useDeferredValue,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  emptyStreamMessage,
  ObservabilityToolbar,
} from "../../dashboard/components/ObservabilityToolbar";
import {
  TerminalLines,
  type SandboxObservabilityScope,
} from "./SandboxLogTail";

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
  const steady = useSteadyScroll(selectedKey);
  const openRef = useRef<readonly string[]>([]);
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
  const bounds = useMemo(
    () => effectiveWindow(timeWindow, range, now),
    [timeWindow, range, now],
  );
  const {
    entries,
    status,
    history,
    error,
    refresh,
    hasOlder,
    isCut,
    loadOlder,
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
    open: openRef,
    shownFrom: bounds.from,
  });
  const ordered = useMemo(() => entries.toSorted(newestFirst), [entries]);
  const filtered = useMemo(
    () =>
      ordered.filter(
        (entry) =>
          entry.ts >= bounds.from &&
          entry.ts < bounds.to &&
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

  const { visible, remaining, showMore } = useVisibleRows({
    rows: filtered,
    keyOf: entryKey,
    pageSize: PAGE_SIZE,
    view: `${scope.stageSlug}|${deferredSearch}|${range}|${timeWindow?.from}|${timeWindow?.to}`,
    steady: steady,
  });
  // While someone reads or filters, a full list keeps the drawn lines too.
  const keepsDrawn = steady.reading || deferredSearch !== "";
  const openKeys = useMemo(
    () => [
      ...(selectedKey ? [selectedKey] : []),
      ...(keepsDrawn ? visible.map(entryKey) : []),
    ],
    [selectedKey, keepsDrawn, visible],
  );
  useLatestRef(openRef, openKeys);
  const loadMore = useCallback((): void => {
    if (remaining > 0) showMore();
    else loadOlder();
  }, [remaining, loadOlder, showMore]);
  const end = historyEnd({
    status: status,
    history: history,
    hasOlder: hasOlder,
    isCut: isCut,
    remaining: remaining,
  });

  const onViewTrace = useCallback(
    (traceId: string) =>
      navigate(
        tabHref(
          navHref(projectId, "/dashboard", null),
          "tracing",
          stageId ? `stage=${stageId}` : "",
          { trace: traceId },
        ),
      ),
    [navigate, projectId, stageId],
  );

  if (!scope.apiKey) {
    return (
      <EmptyState
        title="Can't open this stage's logs"
        detail="Trying again every 30 seconds. If this stays, ask an organization admin for access."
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
      {error && history === "failed" && entries.length > 0 && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <DetailSplit
        flush
        scroller={steady.scroller}
        detail={
          selected && (
            <JobDetail
              key={entryKey(selected)}
              selected={selected}
              entries={ordered}
              onClose={() => setSelectedKey(null)}
              onViewTrace={onViewTrace}
            />
          )
        }
      >
        <table className="w-full table-fixed border-separate border-spacing-0 text-sm">
          <colgroup>
            <col className="w-24" />
            <col className="hidden w-36 md:table-column" />
            <col className="w-36" />
            <col />
          </colgroup>
          <thead
            ref={fadeBelow}
            className="sticky top-0 z-10 bg-card/95 [&_th]:border-b [&_th]:border-border"
          >
            <tr className="text-left text-muted-foreground">
              <th className="h-9 px-3 font-medium">Time</th>
              <th className="hidden h-9 px-3 font-medium md:table-cell">
                Sandbox
              </th>
              <th className="h-9 px-3 font-medium">Job</th>
              <th className="h-9 px-3 font-medium">Output</th>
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
                  onViewTrace={onViewTrace}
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
          note={end.note}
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
        <div className="flex flex-wrap items-center gap-2.5 text-sm text-muted-foreground">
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
        <TerminalLines entries={around} selected={selected} />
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
  onViewTrace,
}: {
  entry: ObservabilityLogEntry;
  isSelected: boolean;
  onSelect: (key: string | null) => void;
  onViewTrace: (traceId: string) => void;
}): React.JSX.Element {
  const { command, sandbox } = logData(entry);
  const key = entryKey(entry);
  const traceId = isTraceId(entry.traceId) ? entry.traceId : null;

  return (
    <DataTableRow
      data-row-key={key}
      selected={isSelected}
      onClick={() => onSelect(key)}
      className="align-baseline"
      menu={
        <ContextMenuGroup>
          <ContextMenuItem
            className="cursor-pointer"
            onClick={() => onSelect(isSelected ? null : key)}
          >
            <PanelRight />
            {isSelected ? "Close details" : "Open details"}
          </ContextMenuItem>
          {traceId && (
            <ContextMenuItem
              className="cursor-pointer"
              onClick={() => onViewTrace(traceId)}
            >
              <ArrowRight />
              View trace
            </ContextMenuItem>
          )}
          <DataTableCopyItem value={entry.message} label="Copy output" />
        </ContextMenuGroup>
      }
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
