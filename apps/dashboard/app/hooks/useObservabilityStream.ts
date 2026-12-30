"use client";

import { useParams } from "next/navigation";
import { resolveCoreEndpoint } from "@/app/lib/coreEndpoint";
import { STREAM_COMMIT_MS } from "@/app/lib/perfReport";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  isRootSpanKind,
  isTraceId,
  MAX_OBSERVABILITY_RANGE_MS,
} from "../../../../packages/broods/src/observability-contracts";
import type {
  LogLevel,
  ObservabilityClientMessage,
  ObservabilityLogEntry,
  ObservabilityServerMessage,
  ObservabilitySpanRow,
  SandboxLogData,
  TaskWaitingOn,
} from "../../../../packages/broods/src/observability-contracts";

export { isRootSpanKind, isTraceId };
export type {
  LogLevel,
  ObservabilityLogEntry,
  ObservabilitySpanRow,
  SandboxLogData,
  TaskWaitingOn,
};

export type ObservabilityStreamStatus =
  | "idle"
  | "connecting"
  | "live"
  | "error";

export type ObservabilityHistoryStatus =
  | "none"
  | "loading"
  | "loaded"
  | "failed";

interface UseObservabilityStreamOptions {
  stream: "logs" | "traces";
  projectSlug: string | undefined;
  stageSlug: string | undefined;
  apiKey: string | undefined;
  backfill?: number;
  rangeMs?: number;
  window?: { from: number; to: number } | null;
  minLevel?: LogLevel;
  sandboxId?: string;
  /** Logs of every sandbox in the stage, instead of one `sandboxId`. */
  allSandboxes?: boolean;
  /** Trace history comes from this agent alone; live rows are still every agent's. */
  agentId?: string;
  /** Trace history comes from dreams alone; live rows are still every run's. */
  dreams?: boolean;
  /** What the viewer reads or has open, as trace ids or log `entryKey`s: new rows never push it
   * out, nor a task that waits. Left out, a full list drops both. */
  open?: RefObject<readonly string[]>;
  /** The caller hides rows from before this, so no older page is offered or asked for them. */
  shownFrom?: number;
}

interface UseObservabilityStreamResult<T> {
  entries: T[];
  status: ObservabilityStreamStatus;
  history: ObservabilityHistoryStatus;
  error: string | null;
  refresh: () => void;
  hasOlder: boolean;
  /** The full list dropped rows of the shown range, so it has no older page any more. */
  isCut: boolean;
  loadOlder: () => void;
  /** False when the socket is not live, so the caller records no request that never went out. */
  fetchTrace: (traceId: string) => boolean;
  /** This connection's last `fetchTrace`: `history` and `error` only speak for the list. */
  lookup: TraceLookup | null;
}

export interface TraceLookup {
  loading: boolean;
  error: string | null;
}

// Tempo's `tempo.retention` in the infra repo's tempo chart; older traces cannot be fetched.
export const TRACE_RETENTION_DAYS = 90;
const RECONNECT_DELAY_MS = 3_000;
const RECONNECT_MAX_DELAY_MS = 60_000;
// A flapping network redials at most this often, under the gateway's 20 failed logins a minute.
const ONLINE_REDIAL_GAP_MS = 15_000;
// The gateway revoked the stage session: redialling with it only counts auth failures.
const REVOKED_CLOSE_CODE = 4401;
const MAX_ENTRIES = 5_000;
// Longer than a list whose end is in view takes to ask for its next page.
const PAGE_GAP_MS = 1_000;
// The longest run at core's default limits is a 30 minute dream; the rest is for its slow start and
// a browser clock that runs ahead.
const RUNNING_HELD_MS = 45 * 60 * 1000;
const WAITING_STATUSES: ReadonlySet<ObservabilitySpanRow["status"]> = new Set([
  "waiting",
  "needs_input",
]);
// The gateway's own replay window: a cursor older than this may have aged out of the stream.
const RESUME_WINDOW_MS = 30 * 60 * 1000;
const NOTHING_CUT = -1;

export interface ResumeCursor {
  key: string;
  seq: string;
  at: number;
  historyLoaded: boolean;
  /** Every live row up to `seq` was listed: false once one was dropped as outside the range. */
  whole: boolean;
}

interface CachedStream {
  entries: (ObservabilityLogEntry | ObservabilitySpanRow)[];
  /** Never ahead of the rows cached with it. */
  cursor: ResumeCursor | null;
}

const STREAM_CACHE = new Map<string, CachedStream>();
// One round through Logs, Tracing, Usage and a sandbox's Logs.
const STREAM_CACHE_MAX_KEYS = 4;

/** How a history list ends: loaded rows show without the socket, an older page needs it live. A
 * list that cut rows ends in a `note`: a tab nobody looks at would load them again and again. */
export function historyEnd({
  status,
  history,
  hasOlder,
  isCut,
  remaining,
}: {
  status: ObservabilityStreamStatus;
  history: ObservabilityHistoryStatus;
  hasOlder: boolean;
  isCut: boolean;
  remaining: number;
}): {
  more: boolean;
  canLoad: boolean;
  failed: boolean;
  loading: boolean;
  note: string | undefined;
  shownHistory: ObservabilityHistoryStatus;
} {
  const live = status === "live";
  const walking = live && hasOlder && history === "loaded";

  return {
    more: remaining > 0 || hasOlder || isCut,
    canLoad: remaining > 0 || walking,
    failed: live && hasOlder && history === "failed" && remaining === 0,
    loading: history === "loading",
    note:
      isCut && remaining === 0
        ? "Choose a time range to see older rows"
        : undefined,
    shownHistory: walking ? "loading" : history,
  };
}

export function useObservabilityStream(
  options: UseObservabilityStreamOptions & { stream: "logs" },
): UseObservabilityStreamResult<ObservabilityLogEntry>;
export function useObservabilityStream(
  options: UseObservabilityStreamOptions & { stream: "traces" },
): UseObservabilityStreamResult<ObservabilitySpanRow>;
export function useObservabilityStream(
  options: UseObservabilityStreamOptions,
): UseObservabilityStreamResult<ObservabilityLogEntry | ObservabilitySpanRow> {
  const {
    stream,
    projectSlug,
    stageSlug,
    apiKey,
    backfill = 0,
    minLevel,
    sandboxId,
    allSandboxes,
    agentId,
    dreams = false,
    rangeMs,
    open,
    shownFrom = 0,
    window: timeWindow,
  } = options;

  // The project id, not its slug (unique per org), and no credential: a renewed ticket
  // reconnects the same stream and keeps its entries.
  const { projectId } = useParams<{ projectId: string }>();
  const streamScopeKey = `${stream}|${projectId}|${stageSlug ?? ""}|${allSandboxes ? "*" : (sandboxId ?? "")}|${minLevel ?? ""}|${agentId ?? ""}|${dreams}`;
  const connKey = `${streamScopeKey}|${rangeMs ?? ""}|${timeWindow?.from ?? ""}|${timeWindow?.to ?? ""}`;

  const [entries, setEntries] = useState<
    (ObservabilityLogEntry | ObservabilitySpanRow)[]
  >(() => STREAM_CACHE.get(connKey)?.entries ?? []);
  const [status, setStatus] = useState<ObservabilityStreamStatus>("idle");
  const [history, setHistory] = useState<ObservabilityHistoryStatus>("none");
  const [error, setError] = useState<string | null>(null);
  const [lookup, setLookup] = useState<TraceLookup | null>(null);
  const [nextTo, setNextTo] = useState<number | undefined>();
  // The time of the newest row the full list cut.
  const [cutAt, setCutAt] = useState(NOTHING_CUT);
  const isCut = cutAt >= shownFrom;
  // Set with the rows it covers, so one commit caches both.
  const [heldCursor, setHeldCursor] = useState<ResumeCursor | null>(
    () => STREAM_CACHE.get(connKey)?.cursor ?? null,
  );
  const entriesRef = useRef(entries);
  // `cutAt` before its render: an older page asked for in between would leave a gap.
  const cutAtRef = useRef(NOTHING_CUT);
  // Older pages start here: a row dropped from before it comes back with them.
  const nextToRef = useRef<number | undefined>(undefined);
  // Room for history on top of `MAX_ENTRIES`: older pages and lookups add to it. A reload caps it
  // at what the range holds and makes sure its newest page fits, or each one would add to it.
  const loadedRef = useRef(0);
  const historyBusyRef = useRef(false);
  const pagedAtRef = useRef(0);
  const historyRangeRef = useRef<{ from: number; to: number } | undefined>(
    undefined,
  );

  const pendingRangeRef = useRef<{ from: number; to: number } | undefined>(
    undefined,
  );
  const historyErrorRef = useRef<string | undefined>(undefined);

  const [previousConnection, setPreviousConnection] = useState({
    key: connKey,
    scope: streamScopeKey,
    shared: 0,
  });
  if (connKey !== previousConnection.key) {
    const cached = STREAM_CACHE.get(connKey);
    const kept = cached?.entries ?? [];
    // What the new range also shows stays on screen, unless a full list would leave it no room.
    const inRange =
      previousConnection.scope === streamScopeKey && !isCut
        ? rowsOfTasksIn(entries, {
            from: shownFrom,
            to: timeWindow?.to ?? Number.POSITIVE_INFINITY,
          })
        : [];
    const shared = inRange.length <= MAX_ENTRIES ? inRange : [];
    setPreviousConnection({
      key: connKey,
      scope: streamScopeKey,
      shared: shared.length,
    });
    setEntries(mergeBackfill(kept, shared));
    setHeldCursor(cached?.cursor ?? null);
    setNextTo(undefined);
    setCutAt(NOTHING_CUT);
    setError(null);
  }

  const liveRef = useRef<(ObservabilityLogEntry | ObservabilitySpanRow)[]>([]);
  const commitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scopeRef = useRef(connKey);
  const { shared: sharedRows } = previousConnection;
  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- commit timer, cut before paint
  useLayoutEffect(() => {
    scopeRef.current = connKey;
    const cached = STREAM_CACHE.get(connKey);
    entriesRef.current = cached?.entries ?? [];
    loadedRef.current = Math.min(loadedRef.current, sharedRows);
    cutAtRef.current = NOTHING_CUT;
    nextToRef.current = undefined;
    cursorRef.current = cached?.cursor ? { ...cached.cursor } : null;

    return () => {
      if (commitTimerRef.current !== null) clearTimeout(commitTimerRef.current);
      commitTimerRef.current = null;
      liveRef.current = [];
    };
  }, [connKey, sharedRows]);
  // In the commit itself: a frame that lands before a passive effect ran would be put back out.
  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- the ref socket frames build on
  useLayoutEffect(() => {
    entriesRef.current = entries;
  }, [connKey, entries]);

  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- module-level STREAM_CACHE
  useEffect(() => {
    cacheStream(connKey, { entries: entries, cursor: heldCursor });
  }, [connKey, entries, heldCursor]);

  const socketRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const attemptRef = useRef(0);
  // The next connect leaves the last error on the page until the gateway answers.
  const isQuietRef = useRef(false);
  const onlineRedialAtRef = useRef(0);
  const destroyedRef = useRef(false);
  const connectRef = useRef<() => void>(() => {});
  const cursorRef = useRef<ResumeCursor | null>(null);
  // A trace lookup answers with a backfill frame too; it says nothing about the list.
  const traceFetchRef = useRef(false);

  const coreEndpoint = resolveCoreEndpoint();
  const wsBaseUrl = coreEndpoint.ok ? coreEndpoint.websocketBaseUrl : "";
  const coreErrorMessage = coreEndpoint.ok ? "" : coreEndpoint.message;

  const clearReconnect = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const closeSocket = useCallback(() => {
    const s = socketRef.current;
    if (!s) return;
    socketRef.current = null;
    if (s.readyState === WebSocket.OPEN) {
      s.close(1000, "cleanup");
    } else if (s.readyState === WebSocket.CONNECTING) {
      // Closing mid-handshake logs a browser error and counts as a failed connection.
      s.onopen = () => s.close(1000, "superseded");
      s.onmessage = null;
      s.onerror = null;
      s.onclose = null;
    }
  }, []);

  const heldInRange = useCallback((): number => {
    const from = historyRangeRef.current?.from ?? 0;

    return entriesRef.current.filter((entry) => entryTime(entry) >= from)
      .length;
  }, []);

  const flushLive = useCallback(() => {
    if (commitTimerRef.current !== null) clearTimeout(commitTimerRef.current);
    commitTimerRef.current = null;
    const range = historyRangeRef.current;
    const isInRange = (
      entry: ObservabilityLogEntry | ObservabilitySpanRow,
    ): boolean =>
      !range ||
      (entryTime(entry) >= range.from &&
        (!Number.isFinite(timeWindow?.to) || entryTime(entry) < range.to));
    // Without live rows this only trims, up to 20 times in the second after a page.
    const known = new Set(
      liveRef.current.length > 0 ? entriesRef.current.map(runKey) : [],
    );
    for (const entry of liveRef.current) {
      if ("spanId" in entry && isRootSpanKind(entry.kind) && isInRange(entry))
        known.add(entry.traceId);
    }
    const batch = liveRef.current.filter(
      (entry) =>
        ("spanId" in entry && known.has(entry.traceId)) || isInRange(entry),
    );
    const cursor = cursorRef.current;
    if (cursor && batch.length < liveRef.current.length) cursor.whole = false;
    liveRef.current = [];
    const listed = mergeLive(entriesRef.current, batch);
    const limit = MAX_ENTRIES + loadedRef.current;
    // A page on its way says where the one after it starts, and a list whose end is in view asks
    // for that one at once: nothing is cut before they are in.
    const isPaging = Date.now() - pagedAtRef.current < PAGE_GAP_MS;
    const isPageDue = historyBusyRef.current && !traceFetchRef.current;
    const kept =
      isPageDue || isPaging ? listed : keepNewest(listed, limit, open?.current);
    if (isPaging && listed.length > limit)
      commitTimerRef.current = setTimeout(flushLive, STREAM_COMMIT_MS);
    if (batch.length === 0 && kept.length === listed.length) return;
    if (kept.length < listed.length && range) {
      const left = new Set(kept);
      // A run comes back by the start of its root, however late its steps are.
      const newest = listed.find(
        (entry) =>
          !left.has(entry) &&
          (!("spanId" in entry) || isRootSpanKind(entry.kind)) &&
          isInRange(entry) &&
          entryTime(entry) >= (nextToRef.current ?? 0),
      );
      if (newest) {
        cutAtRef.current = Math.max(cutAtRef.current, entryTime(newest));
        setCutAt(cutAtRef.current);
      }
    }
    // Live frames and pages before the next render must see these rows as listed.
    entriesRef.current = kept;
    setEntries(kept);
    setHeldCursor(cursor && { ...cursor, historyLoaded: false });
  }, [timeWindow, open]);

  const connect = useCallback(() => {
    const isQuiet = isQuietRef.current;
    isQuietRef.current = false;
    if (destroyedRef.current) return;
    if (coreErrorMessage) {
      setStatus("error");
      setError(coreErrorMessage);

      return;
    }
    if (!projectSlug || !stageSlug || !apiKey) return;

    closeSocket();
    clearReconnect();
    const resumeSeq = resumeSeqFor(
      cursorRef.current,
      connKey,
      minLevel,
      Date.now(),
    );
    const keepsHistory =
      resumeSeq !== undefined && cursorRef.current?.historyLoaded === true;
    const clearFailure = (): void => {
      if (!keepsHistory) setHistory(backfill > 0 ? "loading" : "none");
      // An older page on its way is lost with its socket: the end of the list asks for it again.
      else
        setHistory((current) => (current === "loading" ? "loaded" : current));
      setError(null);
      setLookup(null);
    };
    if (!isQuiet) {
      setStatus("connecting");
      clearFailure();
    }
    historyBusyRef.current = !keepsHistory && backfill > 0;
    const to = Number.isFinite(timeWindow?.to) ? timeWindow!.to : Date.now();
    if (!keepsHistory)
      historyRangeRef.current =
        rangeMs === undefined
          ? undefined
          : {
              from: Math.max(
                timeWindow?.from ?? to - rangeMs,
                to - MAX_OBSERVABILITY_RANGE_MS,
                0,
              ),
              to: to,
            };
    pendingRangeRef.current = keepsHistory
      ? undefined
      : historyRangeRef.current;
    historyErrorRef.current = undefined;
    if (!keepsHistory) {
      loadedRef.current = Math.min(loadedRef.current, heldInRange());
      setNextTo(undefined);
      nextToRef.current = undefined;
      cutAtRef.current = NOTHING_CUT;
      setCutAt(NOTHING_CUT);
    }

    const wsUrl =
      `${wsBaseUrl}/v1/projects/${encodeURIComponent(projectSlug)}` +
      `/stages/${encodeURIComponent(stageSlug)}/observability/ws`;

    // Credential in the subprotocol list, never the URL (see useAgentChat).
    const socket = new WebSocket(wsUrl, [
      "broods.v1",
      `broods.token.${apiKey}`,
    ]);
    socketRef.current = socket;
    traceFetchRef.current = false;

    socket.onopen = () => {
      if (destroyedRef.current || socketRef.current !== socket) {
        socket.close(1000, "superseded");

        return;
      }

      const subscribeMsg: ObservabilityClientMessage = {
        type: "subscribe",
        stream: stream,
        ...(historyRangeRef.current ? { range: historyRangeRef.current } : {}),
        ...(resumeSeq !== undefined ? { afterSeq: resumeSeq } : {}),
        ...(!keepsHistory && backfill > 0 ? { backfill: backfill } : {}),
        ...(minLevel ? { minLevel: minLevel } : {}),
        ...(sandboxId ? { sandboxId: sandboxId } : {}),
        ...(allSandboxes ? { allSandboxes: true } : {}),
        ...(agentId ? { agentId: agentId } : {}),
        ...(dreams ? { dreams: true } : {}),
      };
      socket.send(JSON.stringify(subscribeMsg));
    };

    const redial = (delay: number | null, isQuietRedial: boolean): void => {
      clearReconnect();
      if (delay === null) return;
      attemptRef.current += 1;
      const schedule = (wait: number): void => {
        reconnectTimerRef.current = setTimeout(() => {
          if (isQuietRedial && traceFetchRef.current) {
            // Finish the run lookup on this open socket before replacing it.
            schedule(RECONNECT_DELAY_MS);

            return;
          }
          isQuietRef.current = isQuietRedial;
          connectRef.current();
        }, wait);
      };
      schedule(delay);
    };

    let newestPageRows = 0;
    socket.onmessage = (event) => {
      if (
        destroyedRef.current ||
        socketRef.current !== socket ||
        scopeRef.current !== connKey
      ) {
        return;
      }
      if (typeof event.data !== "string") return;

      let msg: ObservabilityServerMessage;
      try {
        msg = JSON.parse(event.data) as ObservabilityServerMessage;
      } catch {
        return;
      }

      if (msg.type === "ready") {
        attemptRef.current = 0;
        if (isQuiet) clearFailure();
        setStatus("live");
        cursorRef.current =
          msg.seq === undefined
            ? null
            : {
                key: connKey,
                seq: msg.seq,
                at: Date.now(),
                historyLoaded: keepsHistory,
                whole:
                  resumeSeq === undefined || cursorRef.current?.whole === true,
              };

        return;
      }

      if (msg.type === "backfill") {
        const expected = pendingRangeRef.current;
        const isNewestPage =
          !traceFetchRef.current && expected === historyRangeRef.current;
        if (!traceFetchRef.current && expected) {
          if (
            (!msg.error || msg.entries.length > 0) &&
            (msg.range?.from !== expected.from || msg.range?.to !== expected.to)
          )
            historyErrorRef.current =
              "This gateway did not confirm the requested history range. Update the gateway before reading pages.";
          if (historyErrorRef.current) {
            nextToRef.current = undefined;
            setNextTo(undefined);
            setHistory("failed");
            setError(historyErrorRef.current);
            historyBusyRef.current = Boolean(msg.more);
            if (cursorRef.current) cursorRef.current.historyLoaded = false;

            return;
          }
        }
        if (traceFetchRef.current) {
          traceFetchRef.current = false;
          historyBusyRef.current = false;
          setLookup({ loading: false, error: msg.error ?? null });
        } else {
          if (!msg.more) {
            setHistory(msg.error ? "failed" : "loaded");
            historyBusyRef.current = false;
            pagedAtRef.current = Date.now();
            // Retry asks for a page that failed again: the newest one starts at the range's end.
            nextToRef.current = msg.error ? expected?.to : msg.nextTo;
            setNextTo(nextToRef.current);
            if (cursorRef.current) cursorRef.current.historyLoaded = !msg.error;
          }
          if (msg.error) setError(msg.error);
        }
        flushLive();
        const before = entriesRef.current.length;
        entriesRef.current = mergeBackfill(entriesRef.current, msg.entries);
        if (isNewestPage) {
          newestPageRows += msg.entries.length;
          loadedRef.current = Math.max(loadedRef.current, newestPageRows);
        } else loadedRef.current += entriesRef.current.length - before;
        setEntries(entriesRef.current);
        if (!msg.more)
          commitTimerRef.current ??= setTimeout(flushLive, STREAM_COMMIT_MS);

        return;
      }

      if (msg.type === "log" || msg.type === "span") {
        // A hidden tab throttles timers, so a full queue folds now instead of growing.
        liveRef.current.push(msg.entry);
        if (msg.seq !== undefined && cursorRef.current) {
          cursorRef.current.seq = msg.seq;
          cursorRef.current.at = Date.now();
        }
        if (liveRef.current.length >= MAX_ENTRIES) flushLive();
        else commitTimerRef.current ??= setTimeout(flushLive, STREAM_COMMIT_MS);

        return;
      }

      if (msg.type === "error") {
        historyBusyRef.current = false;
        setStatus("error");
        setError(msg.error);
        setHistory((current) => (current === "loading" ? "failed" : current));
        setLookup((current) => failedLookup(current, msg.error));
        // Without a live feed this socket still finds a run by id, so it stays until the redial.
        redial(reconnectDelay(undefined, attemptRef.current), true);
      }
    };

    socket.onerror = () => {
      if (destroyedRef.current || socketRef.current !== socket) return;
      setStatus("error");
      setError("WebSocket transport error.");
      setHistory((current) => (current === "loading" ? "failed" : current));
    };

    socket.onclose = (event) => {
      if (destroyedRef.current || socketRef.current !== socket) return;
      socketRef.current = null;

      if (event.code === 1000) {
        clearReconnect();
        setStatus("idle");

        return;
      }

      setStatus("error");
      setError(
        (current) =>
          (current ?? event.reason) || `WebSocket closed (${event.code}).`,
      );
      setHistory((current) => (current === "loading" ? "failed" : current));
      setLookup((current) => failedLookup(current, "The connection dropped."));
      redial(reconnectDelay(event.code, attemptRef.current), false);
    };
  }, [
    wsBaseUrl,
    coreErrorMessage,
    projectSlug,
    stageSlug,
    apiKey,
    stream,
    backfill,
    minLevel,
    sandboxId,
    allSandboxes,
    agentId,
    dreams,
    rangeMs,
    timeWindow,
    connKey,
    closeSocket,
    clearReconnect,
    heldInRange,
    flushLive,
  ]);

  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- the observability WebSocket
  useLayoutEffect(() => {
    connectRef.current = connect;
    destroyedRef.current = false;
    attemptRef.current = 0;
    // oxlint-disable-next-line react/set-state-in-effect -- connect marks the socket connecting
    if (projectSlug && stageSlug && apiKey) connect();

    // Only a pending redial moves up: a live, connecting or revoked socket has none.
    const redialOnline = (): void => {
      const now = Date.now();
      if (
        reconnectTimerRef.current === null ||
        now - onlineRedialAtRef.current < ONLINE_REDIAL_GAP_MS
      )
        return;
      onlineRedialAtRef.current = now;
      attemptRef.current = 0;
      connect();
    };
    window.addEventListener("online", redialOnline);

    return () => {
      window.removeEventListener("online", redialOnline);
      destroyedRef.current = true;
      clearReconnect();
      closeSocket();
    };
  }, [projectSlug, stageSlug, apiKey, connect, clearReconnect, closeSocket]);

  const refresh = useCallback(() => {
    cursorRef.current = null;
    if (projectSlug && stageSlug && apiKey) connect();
  }, [projectSlug, stageSlug, apiKey, connect]);

  const fetchTrace = useCallback((traceId: string): boolean => {
    const socket = socketRef.current;
    if (
      !socket ||
      socket.readyState !== WebSocket.OPEN ||
      historyBusyRef.current
    )
      return false;
    historyBusyRef.current = true;
    const message: ObservabilityClientMessage = {
      type: "fetchTrace",
      traceId: traceId,
    };
    setLookup({ loading: true, error: null });
    traceFetchRef.current = true;
    socket.send(JSON.stringify(message));

    return true;
  }, []);

  const loadOlder = useCallback((): void => {
    const range = historyRangeRef.current;
    const socket = socketRef.current;
    if (
      nextTo === undefined ||
      cutAtRef.current >= shownFrom ||
      !range ||
      !socket ||
      socket.readyState !== WebSocket.OPEN ||
      historyBusyRef.current
    )
      return;
    historyBusyRef.current = true;
    // The end of the list is in use, so all of its range is: none makes way for the ones that come.
    loadedRef.current = Math.max(
      loadedRef.current,
      heldInRange() - MAX_ENTRIES,
    );
    setHistory("loading");
    setError(null);
    const message: ObservabilityClientMessage = {
      type: "subscribe",
      stream: stream,
      backfill: backfill,
      historyOnly: true,
      range: { from: Math.max(range.from, shownFrom), to: nextTo },
      ...(minLevel ? { minLevel: minLevel } : {}),
      ...(allSandboxes ? { allSandboxes: true } : {}),
      ...(agentId ? { agentId: agentId } : {}),
      ...(dreams ? { dreams: true } : {}),
    };
    pendingRangeRef.current = message.range;
    historyErrorRef.current = undefined;
    socket.send(JSON.stringify(message));
  }, [
    nextTo,
    stream,
    backfill,
    minLevel,
    allSandboxes,
    agentId,
    dreams,
    shownFrom,
    heldInRange,
  ]);

  return {
    entries: entries,
    status: projectSlug && stageSlug && apiKey ? status : "idle",
    history: history,
    error: error,
    refresh: refresh,
    hasOlder: nextTo !== undefined && nextTo > shownFrom && !isCut,
    isCut: isCut,
    loadOlder: loadOlder,
    fetchTrace: fetchTrace,
    lookup: lookup,
  };
}

export function entryKey(
  entry: ObservabilityLogEntry | ObservabilitySpanRow,
): string {
  if ("spanId" in entry) {
    return `span:${entry.traceId}:${entry.spanId}`;
  }

  return entry.logId
    ? `log:${entry.logId}`
    : `log:${entry.ts}:${entry.eventType}:${entry.message}`;
}

export function mergeBackfill<
  T extends ObservabilityLogEntry | ObservabilitySpanRow,
>(prev: T[], incoming: T[]): T[] {
  if (incoming.length === 0) return prev;
  const merged = new Map(prev.map((entry) => [entryKey(entry), entry]));
  for (const entry of incoming) {
    const key = entryKey(entry);
    const existing = merged.get(key);
    merged.set(key, existing ? preferEntry(existing, entry) : entry);
  }
  const combined = [...merged.values()].sort(
    (a, b) => entryTime(b) - entryTime(a),
  );

  return combined;
}

/** The newest `limit` rows, whatever is `open`, still going or waiting, and the rest of
 * each task kept: its first row names it. */
export function keepNewest<
  T extends ObservabilityLogEntry | ObservabilitySpanRow,
>(listed: T[], limit: number, open?: readonly string[]): T[] {
  if (listed.length <= limit) return listed;
  const taskOf = tasksByRun(listed);
  const kept = new Set(open?.map(taskOf));
  const answered = new Set<string>();
  const heldFrom = Date.now() - RUNNING_HELD_MS;
  listed.forEach((entry, index) => {
    const task = taskOf(runKey(entry));
    if (index < limit) kept.add(task);
    if (!("spanId" in entry)) return;
    if (entry.status === "running" && entry.startTimeMs > heldFrom)
      kept.add(task);
    if (!isRootSpanKind(entry.kind)) return;
    // A run that asked keeps its status after the answer, which is a newer run of the same task,
    // or of the same conversation for a subagent: each of its runs is a task of its own.
    const chat = entry.conversationKey ?? entry.traceId;
    const asked = entry.kind === "subtask" ? chat : task;
    if (open && WAITING_STATUSES.has(entry.status) && !answered.has(asked))
      kept.add(task);
    answered.add(asked);
    answered.add(chat);
  });

  return listed.filter(
    (entry, index) => index < limit || kept.has(taskOf(runKey(entry))),
  );
}

/** The run that started this subagent. */
export function parentTraceOf(span: ObservabilitySpanRow): string | undefined {
  const parentTraceId = span.attributes?.["parent.trace_id"];

  return span.kind === "subtask" && typeof parentTraceId === "string"
    ? parentTraceId || undefined
    : undefined;
}

// Same list as applying the batch one entry at a time in arrival order.
export function mergeLive<
  T extends ObservabilityLogEntry | ObservabilitySpanRow,
>(prev: T[], batch: T[]): T[] {
  if (batch.length === 0) return prev;
  const listed = [...prev];
  const slots = new Map(prev.map((entry, index) => [entryKey(entry), index]));
  const fresh = new Map<string, T>();
  for (const entry of batch) {
    const key = entryKey(entry);
    const slot = slots.get(key);
    if (slot !== undefined) {
      listed[slot] = preferEntry(listed[slot], entry);
      continue;
    }
    const queued = fresh.get(key);
    fresh.set(key, queued ? preferEntry(queued, entry) : entry);
  }

  return [...fresh.values()]
    .reverse()
    .concat(listed)
    .sort((a, b) => entryTime(b) - entryTime(a));
}

/** Doubles from 3 s to a minute; null when the close means a new credential is needed. */
export function reconnectDelay(
  code: number | undefined,
  attempt: number,
): number | null {
  if (code === REVOKED_CLOSE_CODE) return null;

  return Math.min(RECONNECT_DELAY_MS * 2 ** attempt, RECONNECT_MAX_DELAY_MS);
}

/** The cursor a connect resumes after, or undefined when it needs the whole replay again. */
export function resumeSeqFor(
  cursor: ResumeCursor | null,
  key: string,
  minLevel: LogLevel | undefined,
  now: number,
): string | undefined {
  // DEBUG lines never ride the live relay, so only a backfill brings the new ones.
  return cursor?.key === key &&
    (cursor.historyLoaded || cursor.whole) &&
    minLevel !== "DEBUG" &&
    now - cursor.at < RESUME_WINDOW_MS
    ? cursor.seq
    : undefined;
}

/** The task a run belongs to: a resume shares it with the run that asked. */
export function taskKey(root: ObservabilitySpanRow): string {
  const taskId =
    root.attributes?.["task.root_id"] ?? root.attributes?.["task.id"];

  return typeof taskId === "string" && taskId ? taskId : root.traceId;
}

function cacheStream(key: string, cached: CachedStream): void {
  STREAM_CACHE.delete(key);
  STREAM_CACHE.set(key, cached);
  while (STREAM_CACHE.size > STREAM_CACHE_MAX_KEYS) {
    const oldest = STREAM_CACHE.keys().next().value;
    if (oldest === undefined) break;
    STREAM_CACHE.delete(oldest);
  }
}

function failedLookup(
  lookup: TraceLookup | null,
  error: string,
): TraceLookup | null {
  return lookup?.loading ? { loading: false, error: error } : lookup;
}

/** Every row of each task with a row in the range. */
function rowsOfTasksIn(
  listed: (ObservabilityLogEntry | ObservabilitySpanRow)[],
  range: { from: number; to: number },
): (ObservabilityLogEntry | ObservabilitySpanRow)[] {
  const taskOf = tasksByRun(listed);
  const tasks = new Set(
    listed
      .filter(
        (entry) =>
          entryTime(entry) >= range.from && entryTime(entry) < range.to,
      )
      .map((entry) => taskOf(runKey(entry))),
  );

  return listed.filter((entry) => tasks.has(taskOf(runKey(entry))));
}

/** Finds the task a run is listed under, as `groupSpans` groups them. */
function tasksByRun(
  listed: readonly (ObservabilityLogEntry | ObservabilitySpanRow)[],
): (run: string) => string {
  const tasks = new Map<string, string>();
  const parents = new Map<string, string>();
  for (const entry of listed) {
    if (!("spanId" in entry) || !isRootSpanKind(entry.kind)) continue;
    const parent = parentTraceOf(entry);
    if (parent) parents.set(entry.traceId, parent);
    else tasks.set(entry.traceId, taskKey(entry));
  }

  return (run) => {
    const path = new Set<string>();
    let top = run;
    while (!tasks.has(top) && !path.has(top)) {
      path.add(top);
      top = parents.get(top) ?? top;
    }

    return tasks.get(top) ?? top;
  };
}

/** The run a span belongs to; a log line stands alone. */
function runKey(entry: ObservabilityLogEntry | ObservabilitySpanRow): string {
  return "spanId" in entry ? entry.traceId : entryKey(entry);
}

function entryTime(
  entry: ObservabilityLogEntry | ObservabilitySpanRow,
): number {
  return "spanId" in entry ? entry.startTimeMs : entry.ts;
}

// A span re-arrives as it ends and from Tempo, which truncates attributes: keep the better copy.
function preferEntry<T extends ObservabilityLogEntry | ObservabilitySpanRow>(
  existing: T,
  incoming: T,
): T {
  if (!("spanId" in existing) || !("spanId" in incoming)) return incoming;
  const a = existing as ObservabilitySpanRow;
  const b = incoming as ObservabilitySpanRow;
  const rank = (status: ObservabilitySpanRow["status"]): number =>
    status === "running" ? 0 : 1;
  if (rank(b.status) !== rank(a.status)) {
    return rank(b.status) > rank(a.status) ? incoming : existing;
  }
  const size = (span: ObservabilitySpanRow): number =>
    Object.values(span.attributes ?? {}).reduce<number>(
      (total, value) => total + (typeof value === "string" ? value.length : 1),
      0,
    );

  return size(b) >= size(a) ? incoming : existing;
}
