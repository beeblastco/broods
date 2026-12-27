import {
  MAX_OBSERVABILITY_BACKFILL,
  isLogLevel,
  isObservabilityClientMessage,
  isRootSpanKind,
  type LogLevel,
  type ObservabilityHistoryRange,
  type ObservabilityClientMessage,
  type ObservabilityLogEntry,
  type SandboxLogData,
  type ObservabilityServerMessage,
  type ObservabilitySpanRow,
} from "../../../packages/broods/src/observability-contracts.ts";
import {
  readObservabilityStream,
  type ConsumerMessages,
  type JsMsg,
  type NatsConnection,
} from "../../core/src/shared/nats.ts";
import { historyPage } from "./history-page.ts";
import { openCursor, sealCursor } from "./observability-cursor.ts";
import { resolveSocketScope, type CredentialScope } from "./upstream.ts";
import {
  decoder,
  errorMessage,
  mapWithConcurrency,
  parseJson,
} from "./utils.ts";

export type ObservabilityScope = CredentialScope & { expiresAt: number };

export type ObservabilityGatewayData = {
  kind: "observability";
  compress: boolean;
  scope: ObservabilityScope;
  token: string;
  // Absent: the socket gets no resume cursor and every subscribe loads in full.
  cursorKey?: Buffer;
};

type LiveSubscription = { unsubscribe(): void; cursor?: number };
type LokiRange = {
  startNs: bigint;
  endNs?: bigint;
  limit: number;
  direction: "backward" | "forward";
  timeoutMs: number;
};
type LokiRow = { entry: ObservabilityLogEntry; ns: bigint };
type ObservabilityStream = "logs" | "traces";
type ObservabilitySocketState = {
  subs: Record<ObservabilityStream, LiveSubscription | null>;
  // Bumped on each teardown: a consumer still opening or a backfill still running for the old
  // subscription sees it and stops instead of relaying into the new one.
  runs: Record<ObservabilityStream, number>;
  logsMinLevel: LogLevel;
  logsSandboxId: string | null;
  // Chained, so a socket never runs two Loki or Tempo backfills for one stream.
  backfills: Record<ObservabilityStream, Promise<void>>;
  fetchingTrace: boolean;
  lifetime?: ReturnType<typeof setTimeout>;
};
type OtelValue = {
  stringValue?: string;
  intValue?: string | number;
  doubleValue?: number;
  boolValue?: boolean;
  arrayValue?: { values?: OtelValue[] };
};
type OtelAttribute = { key?: string; value?: OtelValue };
type TempoTraceEntry = {
  rows: Promise<ObservabilitySpanRow[]>;
  expiresAtMs: number;
};

const LOG_LEVEL_ORDER: Record<LogLevel, number> = {
  DEBUG: 0,
  INFO: 1,
  WARN: 2,
  ERROR: 3,
};
// Loki caps query ranges at 30d1h and Tempo search at 168h; wider is an HTTP 400.
const LOKI_BACKFILL_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
// Loki scans the whole range whatever the row limit (one CPU, no results cache), so start cheap
// and widen only on a short page. A timed-out step ends it: wider is never cheaper.
const LOKI_BACKFILL_STEPS: ReadonlyArray<{
  windowMs: number;
  timeoutMs: number;
}> = [
  { windowMs: 60 * 60 * 1000, timeoutMs: 5_000 },
  { windowMs: 24 * 60 * 60 * 1000, timeoutMs: 10_000 },
  { windowMs: LOKI_BACKFILL_WINDOW_MS, timeoutMs: 15_000 },
];
const LOKI_SANDBOX_BACKFILL_TIMEOUT_MS = 15_000;
const LOKI_POLL_TIMEOUT_MS = 5_000;
const TEMPO_BACKFILL_WINDOW_S = 7 * 24 * 60 * 60;
// `tempo.retention` in the infra repo's kubernetes/charts/releases/tempo.yaml.
const TEMPO_RETENTION_DAYS = 90;
// A search walks every block in the window; a trace by id is an index hit.
const TEMPO_SEARCH_TIMEOUT_MS = 15_000;
// What Tempo may take for one bounded page, search and lookups together.
const TEMPO_PAGE_BUDGET_MS = 12_000;
const TEMPO_TRACE_TIMEOUT_MS = 5_000;
// A still-growing trace is inside the NATS replay window, so a stale shared answer never shows.
const TEMPO_TRACE_SHARE_MS = 5 * 60 * 1000;
const TEMPO_TRACE_CACHE_MAX = 5_000;
// Sandbox lines reach Loki via CloudWatch, never NATS, and Loki's tail API caps at 10 clients,
// so poll. Guest timestamps trail arrival by minutes on a retry: re-read a lookback and dedupe.
const SANDBOX_LOG_POLL_MS = 2_000;
// Loki's own ceiling per query; more new lines than this between two polls are not tailed.
const SANDBOX_LOG_POLL_LIMIT = 5_000;
const SANDBOX_LOG_POLL_LOOKBACK_NS = 180n * 1_000_000_000n;
// Guest output is untrusted: kept off the deployment stream, where JSON would read as core's.
const SANDBOX_SERVICE_NAME = "broods-sandbox";
// sandbox_id is structured metadata, so its filter scans every chunk; a day covers any VM.
const SANDBOX_LOG_BACKFILL_WINDOW_NS = 24n * 60n * 60n * 1_000_000_000n;
// Stands in for a sandbox id where every sandbox of the stage is meant; no UUID equals it.
export const ALL_SANDBOXES = "*";
// What core stamps on job output; forwarded MicroVM guest lines carry another source.
const SANDBOX_JOB_SOURCE = "sandbox-job";
const NS_PER_MS = 1_000_000n;
const OBS_REPLAY_WINDOW_MS = 30 * 60 * 1000;
// Tempo mostly serialises trace-by-id lookups; past 6 in flight buys nothing.
const TEMPO_DETAIL_CONCURRENCY = 6;
// No single TraceQL search instead: Tempo 2.7 select() has no wildcard, rejects span:parentID.
const TEMPO_BACKFILL_CHUNK = 12;
const OBS_SHED_BUFFERED_BYTES = 512 * 1024;
const OBS_ANY_BUFFERED_BYTES = Number.MAX_SAFE_INTEGER;
const OBS_DRAIN_POLL_MS = 20;
const OBS_DRAIN_MAX_WAIT_MS = 5_000;
// NATS or the client can stall halfway through a replay. A row of the trace list waits this long
// for a slow client, because dropping one makes the client load everything again.
const OBS_LIST_MAX_WAIT_MS = 2 * 60 * 1000;
const OBS_REPLAY_HOLD_MS = 2_000;
// For each tab that opens. Reading the held rows takes a few times their size.
const OBS_REPLAY_HOLD_BYTES = 16 * 1024 * 1024;
// The rows sent ahead go out again with the replay, and everything else waits for them.
const OBS_AHEAD_MAX_BYTES = 1024 * 1024;
// nats.js queues a whole replay, so a slow logs reader waits only while its queue is small: the
// gateway pod has 512 MiB for every socket.
const OBS_MAX_QUEUED_LOGS = 10_000;
const OBS_MAX_QUEUED_LOG_BYTES = 32 * 1024 * 1024;
// Expiry is not fatal (the client reconnects with a fresh ticket); the CLI stops on 4401.
const OBS_EXPIRED_CLOSE = { code: 4419, reason: "Stage session expired" };
const OBS_REVOKED_CLOSE = {
  code: 4401,
  reason: "Unauthorized; the stage session was revoked",
};
// Rows are missing or the live feed ended: the client redials, and resumes if it had a full list.
const OBS_INCOMPLETE_CLOSE = { code: 1011, reason: "Traces incomplete" };
const OBS_REVALIDATE_MS = 60_000;
const obsState = new WeakMap<
  Bun.ServerWebSocket<ObservabilityGatewayData>,
  ObservabilitySocketState
>();
const obsDrainWaiters = new WeakMap<
  Bun.ServerWebSocket<ObservabilityGatewayData>,
  Set<() => void>
>();
const tempoTraces = new Map<string, TempoTraceEntry>();

export function notifyObservabilityDrain(
  socket: Bun.ServerWebSocket<ObservabilityGatewayData>,
): void {
  const waiters = obsDrainWaiters.get(socket);
  if (!waiters || waiters.size === 0) return;
  obsDrainWaiters.delete(socket);
  for (const wake of waiters) wake();
}

export async function handleObservabilityMessage(
  socket: Bun.ServerWebSocket<ObservabilityGatewayData>,
  rawMessage: string | Buffer,
  getNatsConnection: () => Promise<NatsConnection>,
): Promise<void> {
  if (closeIfExpired(socket)) return;
  const text =
    typeof rawMessage === "string" ? rawMessage : decoder.decode(rawMessage);
  const parsed = parseJson(text);

  if (!isObservabilityClientMessage(parsed)) {
    sendObs(socket, { type: "error", error: "Invalid observability message" });

    return;
  }

  const msg = parsed as ObservabilityClientMessage;
  if (msg.type === "unsubscribe") {
    cleanupObservabilityStream(socket, msg.stream);

    return;
  }
  if (msg.type === "fetchTrace") {
    const state = obsState.get(socket);
    if (!state) return;
    if (state.fetchingTrace) {
      sendObs(socket, {
        type: "backfill",
        stream: "traces",
        entries: [],
        error: "A trace lookup is already running",
      });

      return;
    }
    state.fetchingTrace = true;
    try {
      await sendTrace(socket, socket.data.scope, msg.traceId);
    } finally {
      state.fetchingTrace = false;
    }

    return;
  }

  const sandboxId = msg.allSandboxes ? ALL_SANDBOXES : msg.sandboxId;
  const state = obsState.get(socket);
  if (msg.historyOnly && msg.range && msg.backfill && state?.subs[msg.stream]) {
    const stream = msg.stream;
    const run = state.runs[stream];
    state.backfills[stream] = state.backfills[stream].then(
      async (): Promise<void> => {
        if (state.runs[stream] !== run) return;
        await sendBackfill(
          socket,
          socket.data.scope,
          stream,
          msg.backfill!,
          msg.minLevel ?? "INFO",
          run,
          msg.agentId,
          msg.range,
          sandboxId,
          msg.dreams,
        );
      },
    );

    return;
  }

  await handleObservabilitySubscribe(
    socket,
    socket.data.scope,
    msg.stream,
    msg.backfill,
    msg.liveOnly === true,
    msg.minLevel ?? "INFO",
    getNatsConnection,
    sandboxId,
    msg.historyOnly === true,
    msg.agentId,
    msg.afterSeq === undefined || !socket.data.cursorKey
      ? undefined
      : openCursor(socket.data.cursorKey, msg.afterSeq),
    msg.range,
    msg.dreams,
  );
}

export async function relayNatsMessages(
  socket: Bun.ServerWebSocket<ObservabilityGatewayData>,
  sub: {
    [Symbol.asyncIterator](): AsyncIterator<{ data: Uint8Array; seq?: number }>;
    getPending?(): number;
  },
  stream: "logs" | "traces",
  state: Pick<ObservabilitySocketState, "logsMinLevel">,
  list?: TraceList,
): Promise<void> {
  const run = obsState.get(socket)?.runs[stream];
  const isReplaced = (): boolean => obsState.get(socket)?.runs[stream] !== run;
  // A cursor past a shed row would resume after it, so none goes out once one is shed.
  let whole = true;
  let rows = 0;
  let bytes = 0;
  // Live traces never count as full: a shed span is a task that never ends in the list.
  const isQueueFull = (): boolean => {
    if (stream === "traces") return false;
    const queued = sub.getPending?.() ?? 0;

    // The queue has no byte count: take the average row so far for the rest.
    return (
      queued > OBS_MAX_QUEUED_LOGS ||
      (queued * bytes) / rows > OBS_MAX_QUEUED_LOG_BYTES
    );
  };
  try {
    for await (const msg of sub) {
      rows += 1;
      bytes += msg.data.length;
      try {
        const parsed = parseJson(decoder.decode(msg.data));
        if (!parsed || typeof parsed !== "object") continue;

        if (
          stream === "logs" &&
          !meetsMinLevel(parsed as ObservabilityLogEntry, state.logsMinLevel)
        )
          continue;

        const sent = await sendWithRoom(
          socket,
          {
            ...(stream === "logs"
              ? { type: "log", entry: parsed as ObservabilityLogEntry }
              : { type: "span", entry: parsed as ObservabilitySpanRow }),
            ...(whole ? sealedSeq(socket, msg.seq) : {}),
          },
          (): number =>
            isQueueFull() ? OBS_ANY_BUFFERED_BYTES : OBS_SHED_BUFFERED_BYTES,
          isReplaced,
          list?.open ? OBS_LIST_MAX_WAIT_MS : OBS_DRAIN_MAX_WAIT_MS,
        );
        if (isReplaced()) return;
        whole &&= sent;
        if (!sent && list?.open) return closeIncompleteTraces(socket);
      } catch {
        continue;
      }
    }
  } catch {
    return;
  }
}

export function openObservabilitySocket(
  socket: Bun.ServerWebSocket<ObservabilityGatewayData>,
): void {
  obsState.set(socket, {
    subs: { logs: null, traces: null },
    runs: { logs: 0, traces: 0 },
    logsMinLevel: "INFO",
    logsSandboxId: null,
    backfills: { logs: Promise.resolve(), traces: Promise.resolve() },
    fetchingTrace: false,
  });
}

// Re-asks core every minute so a suspended account loses its tail before the ticket expires.
// An outage keeps the socket: only a refusal closes it.
export function watchObservabilityLifetime(
  socket: Bun.ServerWebSocket<ObservabilityGatewayData>,
  coreBaseUrl: string,
): void {
  const state = obsState.get(socket);
  if (!state) return;
  state.lifetime = setTimeout(
    async (): Promise<void> => {
      if (closeIfExpired(socket)) return;
      const resolved = await resolveSocketScope(
        "observability",
        socket.data.token,
        coreBaseUrl,
      );
      if (!obsState.has(socket) || closeIfExpired(socket)) return;
      if (resolved.kind === "invalid") {
        socket.close(OBS_REVOKED_CLOSE.code, OBS_REVOKED_CLOSE.reason);

        return;
      }
      watchObservabilityLifetime(socket, coreBaseUrl);
    },
    Math.min(socket.data.scope.expiresAt - Date.now(), OBS_REVALIDATE_MS),
  );
}

export function cleanupObservabilitySocket(
  socket: Bun.ServerWebSocket<ObservabilityGatewayData>,
): void {
  clearTimeout(obsState.get(socket)?.lifetime);
  cleanupObservabilityStream(socket, "logs");
  cleanupObservabilityStream(socket, "traces");
  notifyObservabilityDrain(socket);
  obsState.delete(socket);
}

// Loki drops levels below minLevel, so an errors-only page reaches past a run of DEBUG.
// sandboxId is safe to interpolate: the wire contract checks its UUID shape.
export function lokiBackfillQuery(
  scope: ObservabilityScope,
  minLevel: LogLevel,
  sandboxId?: string,
): string {
  const tenant = `account_id=${quoteLabel(scope.accountId)},project=${quoteLabel(scope.projectSlug)},stage=${quoteLabel(scope.stageSlug)}`;
  const service = quoteLabel(SANDBOX_SERVICE_NAME);
  const isOne = sandboxId !== undefined && sandboxId !== ALL_SANDBOXES;
  const selector = isOne
    ? `{${tenant}}`
    : `{${tenant},service_name${sandboxId ? "=" : "!="}${service}}`;
  const filters = isOne
    ? [`sandbox_id=${quoteLabel(sandboxId)}`]
    : sandboxId
      ? [`source="${SANDBOX_JOB_SOURCE}"`]
      : [];
  const below = Object.entries(LOG_LEVEL_ORDER)
    .filter(([, order]) => order < LOG_LEVEL_ORDER[minLevel])
    .map(([level]) => level);
  if (below.length > 0) filters.push(`level!~"(?i)(${below.join("|")})"`);

  return [selector, ...filters].join(" | ");
}

export function lokiLogEntry(
  metadata: Record<string, string>,
  line: string,
  fallbackTs: number,
  fallbackAccountId: string,
): ObservabilityLogEntry {
  const parsed = parseJson(line);
  const record =
    parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : {};
  // Loki labels are lowercase (`detected_level=debug`); core's own JSON line is uppercase.
  const rawLevel =
    record.level ??
    metadata.level ??
    metadata.severity_text ??
    metadata.detected_level;
  const normalizedLevel =
    typeof rawLevel === "string" ? rawLevel.toUpperCase() : undefined;
  const level = isLogLevel(normalizedLevel) ? normalizedLevel : "INFO";
  const parsedTime =
    typeof record.ts === "number"
      ? record.ts
      : typeof record.time === "string"
        ? Date.parse(record.time)
        : Number.NaN;

  const logId = optionalString(record.logId, metadata.logId, metadata.log_id);

  return {
    ...(logId ? { logId: logId } : {}),
    ts: Number.isFinite(parsedTime) ? parsedTime : fallbackTs,
    level: level,
    // Matches core's live fallback, so a replayed row dedupes against its live copy.
    eventType: stringValue(
      record.eventType,
      metadata.eventType,
      level.toLowerCase(),
    ),
    message: stringValue(record.message, metadata.message, line),
    traceId: optionalString(
      record.traceId,
      metadata.traceId,
      metadata.trace_id,
    ),
    accountId:
      optionalString(
        record.accountId,
        metadata.accountId,
        metadata.account_id,
      ) ?? fallbackAccountId,
    endpointId: optionalString(
      record.endpointId,
      metadata.endpointId,
      metadata.endpoint_id,
    ),
    agentId: optionalString(
      record.agentId,
      metadata.agentId,
      metadata.agent_id,
    ),
    conversationKey: optionalString(
      record.conversationKey,
      metadata.conversationKey,
      metadata.conversation_key,
    ),
    service: optionalString(
      record.service,
      metadata.service,
      metadata.service_name,
    ),
    data: Object.keys(record).length > 0 ? record : metadata,
  };
}

// The line is a guest's, so nothing is parsed out of it; the metadata is written by core.
export function sandboxLogEntry(
  metadata: Record<string, string>,
  line: string,
  ts: number,
  accountId: string,
): ObservabilityLogEntry {
  const data: SandboxLogData = {
    sandbox: metadata.sandbox_name,
    provider: metadata.provider,
    jobId: metadata.job_id,
    command: metadata.job_command,
    ...(metadata.exit_code ? { exitCode: Number(metadata.exit_code) } : {}),
    ...(metadata.line ? { line: Number(metadata.line) } : {}),
  };

  return {
    ts: ts,
    level: "INFO",
    eventType: "sandbox",
    message: line,
    accountId: accountId,
    ...(metadata.log_id ? { logId: metadata.log_id } : {}),
    ...(metadata.trace_id ? { traceId: metadata.trace_id } : {}),
    ...(metadata.agent_id ? { agentId: metadata.agent_id } : {}),
    data: data,
  };
}

// Stage slugs are tenant-named: a quote or backslash must not end the LogQL or Tempo matcher.
export function quoteLabel(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function normalizeOtelId(value: unknown, byteLength: number): string {
  if (typeof value !== "string" || value.length === 0) return "";
  if (value.length === byteLength * 2 && /^[0-9a-f]+$/.test(value))
    return value;

  try {
    const bytes = Buffer.from(
      value.replace(/-/g, "+").replace(/_/g, "/"),
      "base64",
    );
    if (bytes.length === byteLength) return bytes.toString("hex");
  } catch {
    return value;
  }

  return value;
}

export function tempoTraceRowsFromResponse(
  payload: unknown,
  fallbackTraceId = "",
): ObservabilitySpanRow[] {
  const batches =
    (
      payload as {
        batches?: Array<{
          resource?: { attributes?: OtelAttribute[] };
          scopeSpans?: Array<{ spans?: Array<Record<string, unknown>> }>;
          instrumentationLibrarySpans?: Array<{
            spans?: Array<Record<string, unknown>>;
          }>;
        }>;
      }
    )?.batches ?? [];
  const rows: ObservabilitySpanRow[] = [];

  for (const batch of batches) {
    const resourceAttributes = otelAttributes(batch.resource?.attributes);
    const groups = batch.scopeSpans ?? batch.instrumentationLibrarySpans ?? [];

    for (const group of groups) {
      for (const raw of group.spans ?? []) {
        const attributes = {
          ...resourceAttributes,
          ...otelAttributes(raw.attributes as OtelAttribute[] | undefined),
        };
        const traceId = normalizeOtelId(raw.traceId, 16) || fallbackTraceId;
        const spanId = normalizeOtelId(raw.spanId, 8);
        const parentSpanId = normalizeOtelId(raw.parentSpanId, 8);
        if (!traceId || !spanId) continue;

        const startTimeMs = Math.floor(
          Number(raw.startTimeUnixNano ?? 0) / 1_000_000,
        );
        const endTimeMs = Math.floor(
          Number(raw.endTimeUnixNano ?? raw.startTimeUnixNano ?? 0) / 1_000_000,
        );
        const name = typeof raw.name === "string" ? raw.name : "agent.task";
        const status = raw.status as
          | { code?: unknown; message?: unknown }
          | undefined;
        const isError =
          status?.code === 2 || status?.code === "STATUS_CODE_ERROR";
        // OTel knows only ok and error; a root that closed waiting keeps that in task.state.
        const taskState = attributes["task.state"];
        const openState =
          taskState === "waiting" || taskState === "needs_input"
            ? taskState
            : undefined;

        rows.push({
          traceId: traceId,
          spanId: spanId,
          ...(parentSpanId ? { parentSpanId: parentSpanId } : {}),
          name: name,
          kind: spanKind(name),
          startTimeMs: startTimeMs,
          endTimeMs: endTimeMs,
          durationMs: Math.max(0, endTimeMs - startTimeMs),
          status: isError ? "error" : (openState ?? "ok"),
          ...(typeof attributes.endpoint_id === "string"
            ? { endpointId: attributes.endpoint_id }
            : {}),
          ...(typeof attributes.agent_id === "string"
            ? { agentId: attributes.agent_id }
            : {}),
          ...(typeof attributes.conversation_key === "string"
            ? { conversationKey: attributes.conversation_key }
            : {}),
          attributes: attributes,
          ...(isError && typeof status?.message === "string"
            ? { error: status.message }
            : {}),
        });
      }
    }
  }

  return rows;
}

export function resetTempoTraceCacheForTests(): void {
  tempoTraces.clear();
}

async function handleObservabilitySubscribe(
  socket: Bun.ServerWebSocket<ObservabilityGatewayData>,
  scope: ObservabilityScope,
  stream: "logs" | "traces",
  backfill: number | undefined,
  liveOnly: boolean,
  minLevel: LogLevel,
  getNatsConnection: () => Promise<NatsConnection>,
  sandboxId?: string,
  historyOnly = false,
  agentId?: string,
  afterSeq?: number,
  range?: ObservabilityHistoryRange,
  dreams?: boolean,
): Promise<void> {
  const state = obsState.get(socket);
  if (!state) return;

  // The same sandbox tail again: its poll runs already, a backfill would rescan a day of Loki.
  if (
    sandboxId &&
    state.subs.logs &&
    state.logsSandboxId === sandboxId &&
    state.logsMinLevel === minLevel
  ) {
    sendObs(socket, { type: "ready" });

    return;
  }

  cleanupObservabilityStream(socket, stream);
  // Read before opening the consumer yields, so a subscribe landing meanwhile supersedes this.
  const run = state.runs[stream];
  if (stream === "logs") {
    state.logsMinLevel = minLevel;
    state.logsSandboxId = historyOnly && range ? null : (sandboxId ?? null);
  }

  const wantsHistory =
    (!sandboxId || range !== undefined) &&
    backfill !== undefined &&
    backfill > 0;
  // The replay goes by publish time and has few rows of a window that ended before it, those of
  // tasks that published again later. So the history of such a window does not wait for it.
  const list: TraceList | undefined =
    stream === "traces" &&
    wantsHistory &&
    !historyOnly &&
    !sandboxId &&
    (!range || range.to >= Date.now() - OBS_REPLAY_WINDOW_MS)
      ? new TraceList()
      : undefined;
  // A sandbox tail owns its backfill: one seen set across history and polls dedupes overlap.
  const live =
    historyOnly && (!sandboxId || range)
      ? { unsubscribe: (): void => {} }
      : sandboxId
        ? startSandboxLogPoll(
            socket,
            scope,
            sandboxId,
            minLevel,
            range ? 0 : (backfill ?? 0),
          )
        : await startLiveSubscription(
            socket,
            scope,
            stream,
            state,
            run,
            liveOnly,
            getNatsConnection,
            afterSeq,
            list,
          );
  if (state.runs[stream] !== run) {
    live?.unsubscribe();

    return;
  }
  if (!live) {
    sendObs(socket, {
      type: "error",
      error: "Live observability transport is unavailable.",
    });

    return;
  }
  state.subs[stream] = live;

  sendObs(socket, {
    type: "ready",
    ...(agentId ? { agentId: agentId } : {}),
    ...sealedSeq(socket, live.cursor),
  });
  if (wantsHistory)
    state.backfills[stream] = state.backfills[stream].then(
      (): Promise<void> | undefined =>
        state.runs[stream] === run
          ? sendBackfill(
              socket,
              scope,
              stream,
              backfill,
              minLevel,
              run,
              agentId,
              range,
              sandboxId,
              dreams,
              list,
            )
          : undefined,
    );
}

// Ends with one closer (no `more`), failure included, or the tab waits forever. A trace list that
// stays incomplete closes the socket instead. Once the stream's generation passes `run`, nothing
// goes out, not even the closer.
async function sendBackfill(
  socket: Bun.ServerWebSocket<ObservabilityGatewayData>,
  scope: ObservabilityScope,
  stream: ObservabilityStream,
  limit: number,
  minLevel: LogLevel,
  run: number,
  agentId: string | undefined,
  range?: ObservabilityHistoryRange,
  sandboxId?: string,
  dreams?: boolean,
  list?: TraceList,
): Promise<void> {
  const state = obsState.get(socket);
  if (!state) return;
  const isReplaced = (): boolean => state.runs[stream] !== run;

  let closer: ObservabilityServerMessage;
  try {
    if (stream === "logs") {
      const lokiUrl = process.env.LOKI_URL?.trim();
      if (!lokiUrl) throw new Error("Log history is not configured (LOKI_URL)");
      const query = lokiBackfillQuery(scope, minLevel, sandboxId);
      const pageFrom = range
        ? Math.max(range.from, range.to - 3_600_000)
        : undefined;
      const rows = range
        ? await fetchLokiLogs(
            lokiUrl,
            scope,
            query,
            {
              startNs: BigInt(pageFrom!) * NS_PER_MS,
              endNs: BigInt(range.to) * NS_PER_MS - 1n,
              limit: limit + 1,
              direction: "backward",
              timeoutMs: 10_000,
            },
            sandboxId !== undefined,
          )
        : await fetchLokiBackfill(lokiUrl, scope, query, limit);
      if (isReplaced()) return;
      const page = range
        ? historyPage(rows, limit, (row): number => Number(row.ns / NS_PER_MS))
        : { rows: rows };
      const nextTo =
        page.nextTo ?? (range && pageFrom! > range.from ? pageFrom : undefined);
      closer = {
        type: "backfill",
        stream: "logs",
        ...(range ? { range: range } : {}),
        ...(nextTo !== undefined ? { nextTo: nextTo } : {}),
        entries: page.rows
          .toReversed()
          .map((row) => row.entry)
          .filter((entry) => meetsMinLevel(entry, minLevel)),
      };
    } else {
      const tempoUrl = process.env.TEMPO_URL?.trim();
      if (!tempoUrl)
        throw new Error("Trace history is not configured (TEMPO_URL)");
      let failures = 0;
      let nextTo: number | undefined;
      for await (const chunk of fetchTempoBackfill(
        tempoUrl,
        scope,
        limit,
        agentId,
        range,
        dreams,
      )) {
        // Here too, as a chunk without rows never gets to the checks below.
        if (isReplaced()) return;
        failures += chunk.failures;
        nextTo = chunk.nextTo ?? nextTo;
        const traces = new Map<string, ObservabilitySpanRow[]>();
        for (const row of chunk.rows) {
          const rows = traces.get(row.traceId);
          if (rows) rows.push(row);
          else traces.set(row.traceId, [row]);
        }
        // One trace per message, each after a wait: a send past the backpressure limit closes it.
        for (const rows of traces.values()) {
          // A proxy hands on what it buffered in order: a trace sent now delays a running task.
          if (list)
            await Promise.race([list.announced.promise, list.replayed.promise]);
          const idleUntil = Date.now() + OBS_DRAIN_MAX_WAIT_MS;
          const sent = await sendWithRoom(
            socket,
            {
              type: "backfill",
              stream: "traces",
              ...(range ? { range: range } : {}),
              entries: rows,
              more: true,
            },
            // For an idle link first, so live rows go between two traces.
            (): number =>
              Date.now() < idleUntil ? 0 : OBS_SHED_BUFFERED_BYTES,
            isReplaced,
            OBS_LIST_MAX_WAIT_MS,
          );
          if (isReplaced()) return;
          if (!sent) return closeIncompleteTraces(socket);
        }
      }
      closer = {
        type: "backfill",
        stream: "traces",
        ...(range ? { range: range } : {}),
        entries: [],
        ...(nextTo !== undefined ? { nextTo: nextTo } : {}),
        ...(failures > 0
          ? {
              error: `${failures} trace${failures === 1 ? "" : "s"} could not be loaded from Tempo`,
            }
          : {}),
      };
    }
  } catch (error) {
    console.error(`observability ${stream} backfill failed:`, error);
    closer = {
      type: "backfill",
      stream: stream,
      entries: [],
      error: errorMessage(error),
    };
  }
  // A client takes a trace it has not seen by the closer as missing.
  await list?.replayed.promise;
  // A later good closer does not clear an error, so a superseded run must not send one.
  const sent = await sendWithRoom(
    socket,
    closer,
    (): number =>
      stream === "traces" ? OBS_SHED_BUFFERED_BYTES : OBS_ANY_BUFFERED_BYTES,
    isReplaced,
    OBS_LIST_MAX_WAIT_MS,
  );
  if (isReplaced()) return;
  if (!sent && stream === "traces") closeIncompleteTraces(socket);
  if (list) list.open = false;
}

async function sendTrace(
  socket: Bun.ServerWebSocket<ObservabilityGatewayData>,
  scope: ObservabilityScope,
  traceId: string,
): Promise<void> {
  try {
    const tempoUrl = process.env.TEMPO_URL?.trim();
    if (!tempoUrl)
      throw new Error("Trace history is not configured (TEMPO_URL)");
    const rows = (await fetchTempoTrace(tempoUrl, traceId)).filter((row) =>
      rowInScope(row, scope),
    );
    if (rows.length === 0) {
      throw new Error(
        `Trace not found in this stage. Traces are kept ${TEMPO_RETENTION_DAYS} days`,
      );
    }
    sendObs(socket, { type: "backfill", stream: "traces", entries: rows });
  } catch (error) {
    console.error("observability trace fetch failed:", error);
    sendObs(socket, {
      type: "backfill",
      stream: "traces",
      entries: [],
      error: errorMessage(error),
    });
  }
}

async function fetchLokiBackfill(
  lokiUrl: string,
  scope: ObservabilityScope,
  query: string,
  limit: number,
): Promise<LokiRow[]> {
  let rows: LokiRow[] = [];
  for (const step of LOKI_BACKFILL_STEPS) {
    rows = await fetchLokiLogs(lokiUrl, scope, query, {
      startNs: nowNs() - BigInt(step.windowMs) * NS_PER_MS,
      limit: limit,
      direction: "backward",
      timeoutMs: step.timeoutMs,
    });
    if (rows.length >= limit) break;
  }

  return rows;
}

async function fetchLokiLogs(
  lokiUrl: string,
  scope: ObservabilityScope,
  query: string,
  range: LokiRange,
  sandbox = false,
): Promise<LokiRow[]> {
  const url = new URL(`${lokiUrl}/loki/api/v1/query_range`);
  url.searchParams.set("query", query);
  url.searchParams.set("limit", String(range.limit));
  url.searchParams.set("direction", range.direction);
  url.searchParams.set("start", String(range.startNs));
  url.searchParams.set("end", String(range.endNs ?? nowNs()));

  const response = await fetch(url.toString(), {
    signal: AbortSignal.timeout(range.timeoutMs),
  }).catch((error: unknown) => {
    if (error instanceof DOMException && error.name === "TimeoutError")
      throw new Error(`Loki query timed out after ${range.timeoutMs}ms`);

    throw error;
  });
  if (!response.ok)
    throw new Error(`Loki query failed with HTTP ${response.status}`);

  const body = (await response.json()) as {
    data?: {
      result?: Array<{
        stream: Record<string, string>;
        values: Array<[string, string]>;
      }>;
    };
  };
  const rows: LokiRow[] = [];

  for (const stream of body?.data?.result ?? []) {
    for (const [nsStr, line] of stream.values) {
      const ns = BigInt(nsStr);
      const ts = Number(ns / NS_PER_MS);
      rows.push({
        ns: ns,
        entry: sandbox
          ? sandboxLogEntry(stream.stream, line, ts, scope.accountId)
          : lokiLogEntry(stream.stream, line, ts, scope.accountId),
      });
    }
  }

  return rows;
}

// `failures` feeds the closer's error, so a failed history never reads as an empty stage.
export async function* fetchTempoBackfill(
  tempoUrl: string,
  scope: ObservabilityScope,
  limit: number,
  agentId?: string,
  range?: ObservabilityHistoryRange,
  dreams?: boolean,
): AsyncGenerator<{
  rows: ObservabilitySpanRow[];
  failures: number;
  nextTo?: number;
}> {
  const url = new URL(`${tempoUrl}/api/search`);
  const end = Math.ceil((range?.to ?? Date.now()) / 1_000);
  const start = range
    ? Math.floor(range.from / 1_000)
    : end - TEMPO_BACKFILL_WINDOW_S;
  url.searchParams.set(
    "tags",
    `account_id=${quoteLabel(scope.accountId)} project=${quoteLabel(scope.projectSlug)} stage=${quoteLabel(scope.stageSlug)}` +
      (agentId ? ` agent_id=${quoteLabel(agentId)}` : "") +
      (dreams ? ' task.kind="dream"' : ""),
  );
  url.searchParams.set("start", String(start));
  url.searchParams.set("end", String(end));

  let askedAt = Date.now();
  const searchBudget = AbortSignal.timeout(
    range ? TEMPO_PAGE_BUDGET_MS : TEMPO_SEARCH_TIMEOUT_MS,
  );
  // Starts an hour before range.to (an hour range is one page) or before now without a range.
  let pageStart = Math.max(
    start,
    (range ? Math.floor(range.to / 1_000) : end) - 3600,
  );
  let searchLimit = range ? limit + 1 : MAX_OBSERVABILITY_BACKFILL + 1;
  let tooMany: number | undefined;
  let tooFew = end;
  let newestComplete: typeof summaries | undefined;
  let summaries: Array<{ traceID: string; startTimeUnixNano?: string }> = [];
  while (true) {
    url.searchParams.set("start", String(pageStart));
    url.searchParams.set("limit", String(searchLimit));
    let body: { traces?: typeof summaries };
    try {
      const response = await fetch(url.toString(), { signal: searchBudget });
      if (!response.ok)
        throw new Error(`Tempo search failed with HTTP ${response.status}`);
      body = (await response.json()) as typeof body;
    } catch (error) {
      if (!searchBudget.aborted || !newestComplete?.length) throw error;
      summaries = newestComplete;
      break;
    }
    summaries = body.traces ?? [];
    const truncated = summaries.length >= searchLimit;
    // Tempo includes traces that started earlier but overlap the requested window.
    const matching = summaries.filter((row): boolean => {
      const startedAt = Number(
        BigInt(row.startTimeUnixNano ?? "0") / NS_PER_MS,
      );

      return (
        startedAt >= Math.max(range?.from ?? 0, pageStart * 1000) &&
        startedAt < (range?.to ?? Infinity)
      );
    });
    if (!range) {
      if (truncated) tooMany = pageStart;
      else if (matching.length >= limit || pageStart === start) {
        summaries = matching;
        break;
      } else {
        tooFew = pageStart;
        newestComplete = matching;
        // Widen from the last hour to a day, then the whole window, until the page fills.
        if (tooMany === undefined) {
          pageStart = Math.max(start, end - (end - pageStart) * 24);
          continue;
        }
      }
    } else {
      if (!truncated && matching.length <= limit) {
        summaries = matching;
        break;
      }
      if (
        truncated &&
        matching.length < summaries.length &&
        matching.length <= limit
      ) {
        if (searchLimit >= MAX_OBSERVABILITY_BACKFILL + 1)
          throw new Error(
            "Too many overlapping traces. Narrow the query by agent.",
          );
        searchLimit = Math.min(searchLimit * 2, MAX_OBSERVABILITY_BACKFILL + 1);
        continue;
      }
      tooMany = pageStart;
      searchLimit = limit + 1;
    }
    // Tempo 2.7 returns arbitrary matches at its limit, not the newest: bisect until they fit.
    if (tooFew - tooMany <= 1) {
      // A page a few traces short beats an error; only the ranged path pages on.
      if (newestComplete?.length) {
        summaries = newestComplete;
        break;
      }
      throw new Error(
        "Too many traces in one second. Narrow the query or increase the page size.",
      );
    }
    pageStart = Math.floor((tooMany + tooFew) / 2);
  }
  const page = {
    rows: summaries
      .toSorted((a, b): number =>
        BigInt(b.startTimeUnixNano ?? "0") > BigInt(a.startTimeUnixNano ?? "0")
          ? 1
          : -1,
      )
      .slice(0, limit),
    nextTo:
      range && pageStart * 1000 > range.from ? pageStart * 1000 : undefined,
  };
  if (page.rows.length === 0 && page.nextTo !== undefined)
    yield { rows: [], failures: 0, nextTo: page.nextTo };
  let tempoMs = Date.now() - askedAt;
  for (let at = 0; at < page.rows.length; at += TEMPO_BACKFILL_CHUNK) {
    if (range && tempoMs >= TEMPO_PAGE_BUDGET_MS)
      throw new DOMException("The operation timed out.", "TimeoutError");
    askedAt = Date.now();
    const results = await mapWithConcurrency(
      page.rows.slice(at, at + TEMPO_BACKFILL_CHUNK),
      TEMPO_DETAIL_CONCURRENCY,
      (traceSummary) => fetchTempoTrace(tempoUrl, traceSummary.traceID),
    );
    // Before the yield, which lasts as long as the client needs to take the rows.
    tempoMs += Date.now() - askedAt;
    yield {
      rows: results
        .flatMap((result) =>
          result.status === "fulfilled" ? result.value : [],
        )
        .filter((row) => rowInScope(row, scope)),
      failures: results.filter((result) => result.status === "rejected").length,
      ...(page.nextTo !== undefined ? { nextTo: page.nextTo } : {}),
    };
  }
}

// Unscoped rows: every caller filters them with rowInScope.
function fetchTempoTrace(
  tempoUrl: string,
  traceId: string,
): Promise<ObservabilitySpanRow[]> {
  const nowMs = Date.now();
  // Entries are only appended and share one lifetime, so expired ones lead.
  for (const [cachedId, entry] of tempoTraces) {
    if (entry.expiresAtMs > nowMs) break;
    tempoTraces.delete(cachedId);
  }
  const cached = tempoTraces.get(traceId);
  if (cached) return cached.rows;

  const rows = requestTempoTrace(tempoUrl, traceId);
  tempoTraces.set(traceId, {
    rows: rows,
    expiresAtMs: nowMs + TEMPO_TRACE_SHARE_MS,
  });
  if (tempoTraces.size > TEMPO_TRACE_CACHE_MAX) {
    const oldest = tempoTraces.keys().next().value;
    if (oldest !== undefined) tempoTraces.delete(oldest);
  }
  const forget = (): void => {
    if (tempoTraces.get(traceId)?.rows === rows) tempoTraces.delete(traceId);
  };
  // The root is stored last: a trace without one is still being written.
  rows.then((found): void => {
    if (!found.some((row): boolean => isRootSpanKind(row.kind))) forget();
  }, forget);

  return rows;
}

async function requestTempoTrace(
  tempoUrl: string,
  traceId: string,
): Promise<ObservabilitySpanRow[]> {
  const response = await fetch(
    `${tempoUrl}/api/traces/${encodeURIComponent(traceId)}`,
    { signal: AbortSignal.timeout(TEMPO_TRACE_TIMEOUT_MS) },
  );
  if (response.status === 404) return [];
  if (!response.ok)
    throw new Error(`Tempo trace query failed with HTTP ${response.status}`);

  return tempoTraceRowsFromResponse(await response.json(), traceId);
}

async function startLiveSubscription(
  socket: Bun.ServerWebSocket<ObservabilityGatewayData>,
  scope: ObservabilityScope,
  stream: ObservabilityStream,
  state: ObservabilitySocketState,
  run: number,
  liveOnly: boolean,
  getNatsConnection: () => Promise<NatsConnection>,
  afterSeq?: number,
  list?: TraceList,
): Promise<LiveSubscription | null> {
  try {
    const connection = await getNatsConnection();
    const { messages, cursor, pending } = await readObservabilityStream({
      connection: connection,
      stream: stream,
      accountId: scope.accountId,
      project: scope.projectSlug,
      stage: scope.stageSlug,
      startTime: new Date(
        liveOnly ? Date.now() : Date.now() - OBS_REPLAY_WINDOW_MS,
      ).toISOString(),
      afterSequence: afterSeq,
    });
    const isCurrent = (): boolean => state.runs[stream] === run;
    if (!isCurrent()) {
      messages.stop();

      return null;
    }
    if (pending === 0) list?.replayed.resolve();
    void relayNatsMessages(
      socket,
      list && pending > 0
        ? countReplay(socket, messages, list, pending, isCurrent)
        : messages,
      stream,
      state,
      list,
    ).then((): void => {
      if (stream === "traces" && isCurrent()) closeIncompleteTraces(socket);
    });

    return {
      unsubscribe: (): void => {
        messages.stop();
        list?.replayed.resolve();
      },
      cursor: cursor,
    };
  } catch {
    return null;
  }
}

// One traces subscribe with history, whose client gets the live replay and the history as one list.
class TraceList {
  /** Until the closing message went: a row lost before it closes the socket. */
  open = true;
  /** The tasks still running went out ahead. */
  readonly announced = Promise.withResolvers<void>();
  readonly replayed = Promise.withResolvers<void>();
}

// Passes the rows on and says when the replay is over. One that stalls closes the socket.
async function* countReplay(
  socket: Bun.ServerWebSocket<ObservabilityGatewayData>,
  messages: ConsumerMessages,
  list: TraceList,
  pending: number,
  isCurrent: () => boolean,
): AsyncGenerator<Pick<JsMsg, "data"> & Partial<JsMsg>> {
  const stall = setTimeout((): void => {
    if (isCurrent()) closeIncompleteTraces(socket);
  }, OBS_LIST_MAX_WAIT_MS);
  // Counted, because on a busy stage new rows keep the stream's own `pending` above zero.
  let left = pending;
  try {
    for await (const message of runningTasksFirst(messages, list, pending)) {
      yield message;
      if (left === 0) continue;
      stall.refresh();
      if (!message.info) continue;
      left = message.info.pending > 0 ? left - 1 : 0;
      if (left > 0) continue;
      clearTimeout(stall);
      list.replayed.resolve();
    }
  } finally {
    clearTimeout(stall);
  }
}

// Holds the replay back until it is read, and sends its tasks still in progress ahead of it, the
// newest first: a proxy buffers megabytes, and what goes in first comes out first. They carry no
// cursor and no info, because the replay sends them again.
async function* runningTasksFirst(
  messages: ConsumerMessages,
  list: TraceList,
  pending: number,
): AsyncGenerator<Pick<JsMsg, "data"> & Partial<JsMsg>> {
  const source = messages[Symbol.asyncIterator]();
  const holdUntil = Date.now() + OBS_REPLAY_HOLD_MS;
  const timeUp = Promise.withResolvers<void>();
  const timer = setTimeout(timeUp.resolve, OBS_REPLAY_HOLD_MS);
  const held: JsMsg[] = [];
  let heldBytes = 0;
  const running = new Map<string, { data: Uint8Array; startedAt: number }>();
  let next = source.next();
  // The clock too, because rows that are already queued never give the timer a turn.
  while (
    held.length < pending &&
    held.at(-1)?.info.pending !== 0 &&
    heldBytes < OBS_REPLAY_HOLD_BYTES &&
    Date.now() < holdUntil
  ) {
    const read = await Promise.race([next, timeUp.promise]);
    if (!read || read.done) break;
    const { data } = read.value;
    held.push(read.value);
    heldBytes += data.length;
    next = source.next();
    const row = parseJson(decoder.decode(data)) as ObservabilitySpanRow | null;
    if (!row || !isRootSpanKind(row.kind)) continue;
    if (row.status === "running")
      running.set(row.spanId, { data: data, startedAt: row.startTimeMs });
    else running.delete(row.spanId);
  }
  // An open promise keeps every row that was raced against it in memory.
  clearTimeout(timer);
  timeUp.resolve();
  // Awaited only after the held rows: a feed that fails before then would end the process.
  next.catch((): void => {});
  let ahead = 0;
  // A task that started long ago and reports sandbox CPU has the newest row, not the newest start.
  const newestFirst = [...running.values()].sort(
    (a, b) => b.startedAt - a.startedAt,
  );
  for (const { data } of newestFirst) {
    if (ahead >= OBS_AHEAD_MAX_BYTES) break;
    ahead += data.length;
    yield { data: data };
  }
  running.clear();
  list.announced.resolve();
  // Popped, so that a slow client does not keep the rows it already has in memory.
  held.reverse();
  while (held.length > 0) yield held.pop()!;
  for (let read = await next; !read.done; read = await source.next())
    yield read.value;
}

function closeIncompleteTraces(
  socket: Bun.ServerWebSocket<ObservabilityGatewayData>,
): void {
  socket.close(OBS_INCOMPLETE_CLOSE.code, OBS_INCOMPLETE_CLOSE.reason);
}

// The poll arms only after the backfill settles, so the two never race on `seen`.
function startSandboxLogPoll(
  socket: Bun.ServerWebSocket<ObservabilityGatewayData>,
  scope: ObservabilityScope,
  sandboxId: string,
  minLevel: LogLevel,
  backfill: number,
): LiveSubscription | null {
  const lokiUrl = process.env.LOKI_URL?.trim();
  if (!lokiUrl) return null;

  const query = lokiBackfillQuery(scope, minLevel, sandboxId);
  const seen = new Map<string, bigint>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  let inFlight = false;

  const unseen = (rows: LokiRow[]): ObservabilityLogEntry[] =>
    rows
      .reverse()
      // Loki orders each stream alone, and every sandbox is its own stream.
      .sort((a, b) => Number(a.ns - b.ns))
      .filter((row) => {
        const key = row.entry.logId ?? `${row.ns}:${row.entry.message}`;
        if (seen.has(key)) return false;
        seen.set(key, row.ns);

        return meetsMinLevel(row.entry, minLevel);
      })
      .map((row) => row.entry);

  const poll = async (): Promise<void> => {
    if (inFlight || socket.readyState !== WebSocket.OPEN) return;
    inFlight = true;
    try {
      const floorNs = nowNs() - SANDBOX_LOG_POLL_LOOKBACK_NS;
      const rows = await fetchLokiLogs(
        lokiUrl,
        scope,
        query,
        {
          startNs: floorNs,
          limit: SANDBOX_LOG_POLL_LIMIT,
          direction: "backward",
          timeoutMs: LOKI_POLL_TIMEOUT_MS,
        },
        true,
      );
      if (stopped) return;
      for (const [key, ns] of seen) if (ns < floorNs) seen.delete(key);
      for (const entry of unseen(rows))
        sendObs(socket, { type: "log", entry: entry });
    } catch (error) {
      console.error("observability sandbox log poll failed:", error);
    } finally {
      inFlight = false;
    }
  };

  const start = async (): Promise<void> => {
    if (backfill > 0) {
      try {
        const rows = await fetchLokiLogs(
          lokiUrl,
          scope,
          query,
          {
            startNs: nowNs() - SANDBOX_LOG_BACKFILL_WINDOW_NS,
            limit: backfill,
            direction: "backward",
            timeoutMs: LOKI_SANDBOX_BACKFILL_TIMEOUT_MS,
          },
          true,
        );
        if (stopped) return;
        sendObs(socket, {
          type: "backfill",
          stream: "logs",
          entries: unseen(rows),
        });
      } catch (error) {
        console.error("observability sandbox backfill failed:", error);
        if (stopped) return;
        sendObs(socket, {
          type: "backfill",
          stream: "logs",
          entries: [],
          error: errorMessage(error),
        });
      }
    }
    if (!stopped) timer = setInterval(() => void poll(), SANDBOX_LOG_POLL_MS);
  };

  void start();

  return {
    unsubscribe: (): void => {
      stopped = true;
      clearInterval(timer);
    },
  };
}

function cleanupObservabilityStream(
  socket: Bun.ServerWebSocket<ObservabilityGatewayData>,
  stream: "logs" | "traces",
): void {
  const state = obsState.get(socket);
  if (!state) return;

  state.subs[stream]?.unsubscribe();
  state.subs[stream] = null;
  state.runs[stream] += 1;
  if (stream === "logs") state.logsSandboxId = null;
}

// Sends as soon as there is room, in one step, so no other sender takes that room in between.
// Bounded so a dead tab cannot pin the relay loop; past the deadline sendObs sheds.
async function sendWithRoom(
  socket: Bun.ServerWebSocket<ObservabilityGatewayData>,
  payload: ObservabilityServerMessage,
  maxBufferedBytes: () => number,
  isReplaced: () => boolean,
  maxWaitMs: number,
): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (
    socket.getBufferedAmount() > maxBufferedBytes() &&
    !isReplaced() &&
    Date.now() < deadline &&
    socket.readyState === WebSocket.OPEN
  ) {
    await new Promise<void>((resolve) => {
      let waiters = obsDrainWaiters.get(socket);
      if (!waiters) {
        waiters = new Set();
        obsDrainWaiters.set(socket, waiters);
      }
      const wake = (): void => {
        clearTimeout(timer);
        waiters?.delete(wake);
        resolve();
      };
      waiters.add(wake);
      const timer = setTimeout(
        wake,
        Math.min(OBS_DRAIN_POLL_MS, Math.max(1, deadline - Date.now())),
      );
    });
  }

  return !isReplaced() && sendObs(socket, payload);
}

function sealedSeq(
  socket: Bun.ServerWebSocket<ObservabilityGatewayData>,
  sequence: number | undefined,
): { seq?: string } {
  return sequence === undefined || !socket.data.cursorKey
    ? {}
    : { seq: sealCursor(socket.data.cursorKey, sequence) };
}

function sendObs(
  socket: Bun.ServerWebSocket<ObservabilityGatewayData>,
  payload: ObservabilityServerMessage,
): boolean {
  if (socket.readyState !== WebSocket.OPEN || closeIfExpired(socket))
    return false;
  if (
    (payload.type === "log" || payload.type === "span") &&
    socket.getBufferedAmount() > OBS_SHED_BUFFERED_BYTES
  ) {
    return false;
  }

  try {
    return socket.send(JSON.stringify(payload), socket.data.compress) !== 0;
  } catch {
    return false;
  }
}

// Timers run late under load, so every send checks the deadline itself.
function closeIfExpired(
  socket: Bun.ServerWebSocket<ObservabilityGatewayData>,
): boolean {
  if (Date.now() < socket.data.scope.expiresAt) return false;
  socket.close(OBS_EXPIRED_CLOSE.code, OBS_EXPIRED_CLOSE.reason);

  return true;
}

function nowNs(): bigint {
  return BigInt(Date.now()) * NS_PER_MS;
}

function meetsMinLevel(
  entry: ObservabilityLogEntry,
  minLevel: LogLevel,
): boolean {
  if (!isLogLevel(entry.level)) return false;

  return LOG_LEVEL_ORDER[entry.level] >= LOG_LEVEL_ORDER[minLevel];
}

// Tempo's trace detail is not tenant-scoped: a matched trace can carry other scopes' spans.
function rowInScope(
  row: ObservabilitySpanRow,
  scope: ObservabilityScope,
): boolean {
  return (
    row.attributes?.account_id === scope.accountId &&
    row.attributes?.project === scope.projectSlug &&
    row.attributes?.stage === scope.stageSlug
  );
}

function optionalString(...values: unknown[]): string | undefined {
  return values.find(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
}

function stringValue(...values: unknown[]): string {
  return optionalString(...values) ?? "";
}

function otelAttributes(
  attributes: OtelAttribute[] | undefined,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const attribute of attributes ?? []) {
    if (attribute.key) result[attribute.key] = otelValue(attribute.value);
  }

  return result;
}

function otelValue(value: OtelValue | undefined): unknown {
  if (!value) return undefined;
  if (value.stringValue !== undefined) return value.stringValue;
  if (value.intValue !== undefined) return Number(value.intValue);
  if (value.doubleValue !== undefined) return value.doubleValue;
  if (value.boolValue !== undefined) return value.boolValue;
  if (value.arrayValue) return (value.arrayValue.values ?? []).map(otelValue);

  return undefined;
}

function spanKind(name: string): ObservabilitySpanRow["kind"] {
  if (name === "model.step") return "model.step";
  if (name === "tool.call") return "tool.call";
  if (name.startsWith("phase.")) return "phase";
  if (name === "agent.subtask") return "subtask";
  if (name === "agent.cron") return "cron";

  return "task";
}
