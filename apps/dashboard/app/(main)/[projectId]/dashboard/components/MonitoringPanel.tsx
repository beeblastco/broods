"use client";

import { CopyButton } from "@/app/components/CopyButton";
import { DataTableCopyItem, DataTableRow } from "@/app/components/DataTable";
import {
  DetailFields,
  DetailPayload,
  type DetailRow,
} from "@/app/components/DetailSections";
import { DetailPanel, DetailSplit } from "@/app/components/DetailSplit";
import { StatusDot, type StatusTone } from "@/app/components/StatusDot";
import { Button } from "@/app/components/ui/button";
import {
  ContextMenuGroup,
  ContextMenuItem,
} from "@/app/components/ui/context-menu";
import {
  entryKey,
  historyEnd,
  isTraceId,
  useObservabilityStream,
  type ObservabilityLogEntry,
} from "@/app/hooks/useObservabilityStream";
import { LoadMore } from "@/app/components/LoadMore";
import { useSteadyScroll, useVisibleRows } from "@/app/hooks/useLiveList";
import { useLatestRef } from "@/app/hooks/useLatestRef";
import { useNow } from "@/app/hooks/useNow";
import { useObservabilityView } from "@/app/hooks/useObservabilityView";
import { fadeBelow } from "@/app/lib/fadeBelow";
import { formatDateTimeMillis, formatTime } from "@/app/lib/formatTime";
import { tabHref } from "@/app/lib/navigation";
import {
  type AgentName,
  agentIdsFor,
  effectiveWindow,
  parseQuery,
  rangeMs,
  type Query,
} from "@/app/lib/queryTokens";
import { LOG_VIEW } from "@/app/lib/urlState";
import { ArrowRight, PanelRight } from "lucide-react";
import { useRouteIntent } from "@/app/hooks/useRouteIntent";
import { usePathname, useSearchParams } from "next/navigation";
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
  type VolumePoint,
} from "./ObservabilityToolbar";

// In the search placeholder's order.
const LOG_QUERY_FIELDS = [
  "level",
  "source",
  "agent",
  "trace",
  "event",
] as const;

const NO_AGENTS: readonly AgentName[] = [];

type LogQueryField = (typeof LOG_QUERY_FIELDS)[number];

// Values arrive lowercased.
const QUERY_MATCHERS: Record<
  LogQueryField,
  (entry: ObservabilityLogEntry, value: string) => boolean
> = {
  agent: (entry, value) =>
    (entry.agentId ?? "").toLowerCase().startsWith(value),
  event: (entry, value) => entry.eventType.toLowerCase().includes(value),
  level: (entry, value) => entry.level.toLowerCase() === value,
  source: (entry, value) =>
    sourceLabel(entry).toLowerCase().startsWith(value) ||
    (entry.service ?? "").toLowerCase().startsWith(value) ||
    (entry.endpointId ?? "").toLowerCase().startsWith(value),
  trace: (entry, value) =>
    (entry.traceId ?? "").toLowerCase().startsWith(value),
};

const SEVERITY: Record<
  ObservabilityLogEntry["level"],
  VolumePoint["severity"]
> = {
  ERROR: "error",
  WARN: "warn",
  INFO: "none",
  DEBUG: "none",
};

const LEVEL_TONE: Record<ObservabilityLogEntry["level"], StatusTone> = {
  ERROR: "error",
  WARN: "warn",
  INFO: "ended",
  DEBUG: "ended",
};

const PAGE_SIZE = 100;

interface Props {
  projectSlug: string | undefined;
  stageSlug: string | undefined;
  apiKey: string | undefined;
  agents?: readonly AgentName[];
  onAgentsWanted?: () => void;
}

interface IsolateUsage {
  toolName?: string;
  cpuMs?: number;
}

export function MonitoringPanel({
  projectSlug,
  stageSlug,
  apiKey,
  agents = NO_AGENTS,
  onAgentsWanted,
}: Props): React.JSX.Element {
  const { navigate } = useRouteIntent();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  // A key: indices drift as logs stream in, and a refresh swaps the objects.
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  // A key carries no stage, so a stage switch closes the line.
  const [prevStageSlug, setPrevStageSlug] = useState(stageSlug);
  if (stageSlug !== prevStageSlug) {
    setPrevStageSlug(stageSlug);
    setSelectedKey(null);
  }
  const {
    query: filter,
    setQuery: setFilter,
    range,
    setRange,
    window: timeWindow,
    setWindow: setTimeWindow,
  } = useObservabilityView(LOG_VIEW);
  const steady = useSteadyScroll(selectedKey);
  const openRef = useRef<readonly string[]>([]);
  const now = useNow();

  const search = searchParams.toString();
  const viewTrace = useCallback(
    (traceId: string): void =>
      navigate(tabHref(pathname, "tracing", search, { trace: traceId })),
    [navigate, pathname, search],
  );

  // The stream's level follows each keystroke; the filter over the lines trails it.
  const wantsDebug = useMemo(
    () =>
      parseQuery(filter, LOG_QUERY_FIELDS).fields.some(
        ({ field, value }) => field === "level" && value === "debug",
      ),
    [filter],
  );
  const deferredFilter = useDeferredValue(filter);
  const query = useMemo(
    () => agentIdsFor(parseQuery(deferredFilter, LOG_QUERY_FIELDS), agents),
    [deferredFilter, agents],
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
    projectSlug: projectSlug,
    stageSlug: stageSlug,
    apiKey: apiKey,
    backfill: 50,
    rangeMs: rangeMs(range),
    window: timeWindow,
    minLevel: wantsDebug ? "DEBUG" : "INFO",
    open: openRef,
    shownFrom: bounds.from,
  });

  // AGENT, not <agent>: a pasted <agent> is a shell redirect.
  const firstRunCommand = `broods run AGENT "hello"${stageSlug ? ` --stage ${stageSlug}` : ""}`;

  const filtered = useMemo(
    () =>
      entries.filter(
        (entry) =>
          entry.ts >= bounds.from &&
          entry.ts < bounds.to &&
          matchesLogQuery(entry, query),
      ),
    [entries, query, bounds],
  );
  const selected = useMemo(
    () => filtered.find((entry) => entryKey(entry) === selectedKey) ?? null,
    [filtered, selectedKey],
  );
  const selectedSummary = useMemo(
    () => (selected ? parseLogMessage(selected.message).summary : null),
    [selected],
  );
  const points = useMemo<VolumePoint[]>(
    () =>
      entries.map((entry) => ({
        ts: entry.ts,
        severity: SEVERITY[entry.level],
      })),
    [entries],
  );

  const { visible, remaining, showMore } = useVisibleRows({
    rows: filtered,
    keyOf: entryKey,
    pageSize: PAGE_SIZE,
    view: `${stageSlug}|${deferredFilter}|${range}|${timeWindow?.from}|${timeWindow?.to}`,
    steady: steady,
  });
  // While someone reads or filters, a full list keeps the drawn lines too.
  const keepsDrawn = steady.reading || deferredFilter !== "";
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
  const selectedTraceId =
    selected && isTraceId(selected.traceId) ? selected.traceId : null;

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      data-stream-state={status}
      data-history-state={history}
    >
      <ObservabilityToolbar
        search={filter}
        onSearchChange={setFilter}
        searchPlaceholder="Search logs · level: source: agent: trace: event:"
        searchFields={LOG_QUERY_FIELDS}
        agents={agents}
        onAgentsWanted={onAgentsWanted}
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
            <DetailPanel
              key={entryKey(selected)}
              title={selectedSummary}
              meta={
                <div className="flex flex-wrap items-center gap-2.5 text-sm text-muted-foreground">
                  <span>{sourceLabel(selected)}</span>
                  <StatusDot
                    tone={LEVEL_TONE[selected.level]}
                    label={selected.level.toLowerCase()}
                  />
                  <span className="font-mono">
                    {formatDateTimeMillis(selected.ts, true)}
                  </span>
                  {selectedTraceId && (
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => viewTrace(selectedTraceId)}
                    >
                      View trace
                      <ArrowRight />
                    </Button>
                  )}
                </div>
              }
              onClose={() => setSelectedKey(null)}
            >
              <LogDetails entry={selected} />
            </DetailPanel>
          )
        }
      >
        <table className="w-full table-fixed border-separate border-spacing-0 text-sm">
          <colgroup>
            <col className="w-24 md:w-46" />
            <col className="w-19" />
            <col className="hidden w-36 md:table-column" />
            <col />
          </colgroup>
          <thead
            ref={fadeBelow}
            className="sticky top-0 z-10 bg-card/95 [&_th]:border-b [&_th]:border-border"
          >
            <tr className="text-left text-muted-foreground">
              <th className="h-9 px-3 font-medium">Time</th>
              <th className="h-9 px-3 font-medium">Level</th>
              <th className="hidden h-9 px-3 font-medium md:table-cell">
                Service
              </th>
              <th className="h-9 px-3 font-medium">Message</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((entry) => {
              const key = entryKey(entry);

              return (
                <LogRow
                  key={key}
                  entry={entry}
                  isSelected={key === selectedKey}
                  onSelect={setSelectedKey}
                  onViewTrace={viewTrace}
                />
              );
            })}
            {filtered.length === 0 && (
              <tr>
                <td
                  colSpan={4}
                  className="h-32 text-center text-sm text-muted-foreground"
                >
                  {entries.length === 0 || end.shownHistory === "loading"
                    ? emptyStreamMessage(end.shownHistory, error, "logs")
                    : "No loaded logs match the current filters."}
                  {entries.length === 0 &&
                    history === "loaded" &&
                    !hasOlder && (
                      <div className="mt-2 flex items-center justify-center gap-1">
                        <code className="font-mono text-foreground">
                          {firstRunCommand}
                        </code>
                        <CopyButton value={firstRunCommand} label="command" />
                        <span>Replace AGENT with your agent&apos;s name.</span>
                      </div>
                    )}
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

function detailRows(entry: ObservabilityLogEntry): DetailRow[] {
  const rows: DetailRow[] = [];
  if (isTraceId(entry.traceId)) {
    rows.push({ key: "traceId", label: "Trace ID", value: entry.traceId });
  }
  if (entry.endpointId) {
    rows.push({
      key: "endpointId",
      label: "Endpoint",
      value: entry.endpointId,
    });
  }
  if (entry.agentId) {
    rows.push({ key: "agentId", label: "Agent", value: entry.agentId });
  }
  if (entry.service) {
    rows.push({ key: "service", label: "Service", value: entry.service });
  }
  rows.push({
    key: "eventType",
    label: "Event type",
    value: entry.eventType,
    words: true,
  });

  return rows;
}

function isolateUsage(data: unknown): IsolateUsage | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return undefined;
  }
  const toolName =
    "toolName" in data && typeof data.toolName === "string"
      ? data.toolName
      : undefined;
  const cpuMs =
    "cpuMs" in data &&
    typeof data.cpuMs === "number" &&
    Number.isFinite(data.cpuMs)
      ? data.cpuMs
      : undefined;

  return toolName !== undefined || cpuMs !== undefined
    ? { toolName: toolName, cpuMs: cpuMs }
    : undefined;
}

function matchesLogQuery(
  entry: ObservabilityLogEntry,
  query: Query<LogQueryField>,
): boolean {
  if (
    !query.fields.every(({ field, value }) =>
      QUERY_MATCHERS[field](entry, value),
    )
  ) {
    return false;
  }
  if (!query.text) return true;

  return (
    entry.message.toLowerCase().includes(query.text) ||
    (entry.endpointId ?? "").toLowerCase().includes(query.text) ||
    (entry.service ?? "").toLowerCase().includes(query.text) ||
    entry.eventType.toLowerCase().includes(query.text)
  );
}

// `json` is the parsed value, so only the selected line pays for pretty-printing it.
function parseLogMessage(raw: string): {
  summary: string;
  json?: unknown;
  eventType?: string;
} {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      const summary =
        (typeof parsed?.message === "string" && parsed.message) ||
        (typeof parsed?.error === "string" && parsed.error) ||
        (typeof parsed?.eventType === "string" && parsed.eventType) ||
        trimmed.slice(0, 200);
      const eventType =
        typeof parsed?.eventType === "string" ? parsed.eventType : undefined;

      return { summary: summary, json: parsed, eventType: eventType };
    } catch {}
  }

  return { summary: trimmed.slice(0, 200) };
}

function shortFunctionName(name: string): string {
  return name.replace(/-ap-[a-z]+-\d+-\d{6,}$/i, "").replace(/^broods-/, "");
}

function sourceLabel(entry: ObservabilityLogEntry): string {
  if (entry.service) return shortFunctionName(entry.service);
  if (entry.endpointId) return shortFunctionName(entry.endpointId);

  return entry.agentId ?? "—";
}

function LogDetails({
  entry,
}: {
  entry: ObservabilityLogEntry;
}): React.JSX.Element {
  const pretty = useMemo(() => {
    const { json } = parseLogMessage(entry.message);

    return json === undefined
      ? entry.message.trim()
      : JSON.stringify(json, null, 2);
  }, [entry.message]);
  const rows = detailRows(entry);

  return (
    <div className="min-w-0 divide-y divide-border/40 rounded-md bg-card/30">
      <DetailPayload
        label="Message"
        summary={`${pretty.length.toLocaleString()} chars`}
        value={pretty}
      />
      <DetailFields
        label="Details"
        rows={rows}
        summary={`${rows.length} fields`}
      />
    </div>
  );
}

// The stream keeps an entry's object across flushes, so memo skips unchanged rows.
const LogRow = memo(function LogRow({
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
  const parsed = useMemo(() => parseLogMessage(entry.message), [entry.message]);
  const eventType = parsed.eventType ?? entry.eventType;
  const meter =
    parsed.summary === "isolate.usage" ? isolateUsage(entry.data) : undefined;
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
          <DataTableCopyItem value={entry.message} label="Copy message" />
        </ContextMenuGroup>
      }
    >
      <td className="px-3 py-1.5 font-mono whitespace-nowrap tabular-nums text-muted-foreground">
        <span className="md:hidden">{formatTime(entry.ts)}</span>
        <span className="hidden md:inline">
          {formatDateTimeMillis(entry.ts)}
        </span>
      </td>
      <td className="px-3 py-1.5 whitespace-nowrap">
        <span className="inline-flex items-center gap-1.5">
          <StatusDot tone={LEVEL_TONE[entry.level]} />
          {entry.level.toLowerCase()}
        </span>
      </td>
      <td
        className="hidden truncate px-3 py-1.5 whitespace-nowrap text-muted-foreground md:table-cell"
        title={entry.endpointId}
      >
        {sourceLabel(entry)}
      </td>
      <td className="px-3 py-1.5 max-w-0 truncate text-foreground/90">
        {parsed.summary}
        {meter?.toolName !== undefined && <span> · {meter.toolName}</span>}
        {meter?.cpuMs !== undefined && (
          <span className="text-muted-foreground">
            {" "}
            · {meter.cpuMs.toFixed(2)} ms CPU
          </span>
        )}
        {eventType &&
          eventType.toLowerCase() !== entry.level.toLowerCase() &&
          eventType !== parsed.summary && (
            <span className="ml-1.5 text-muted-foreground">{eventType}</span>
          )}
      </td>
    </DataTableRow>
  );
});
