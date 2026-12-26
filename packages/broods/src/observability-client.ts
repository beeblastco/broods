import { toWebSocketBaseUrl, webSocketSubprotocols } from "./websocket.ts";
import {
  SEALED_EMPTY_CHARS,
  SEALED_ERROR,
  SEALED_SUFFIX,
  type LogLevel,
  type ObservabilityHistoryRange,
  type ObservabilityClientMessage,
  type ObservabilityLogEntry,
  type ObservabilityServerMessage,
  type ObservabilitySpanRow,
  type TraceRevealResponse,
} from "./observability-contracts.ts";

export interface ObservabilityClientOptions {
  baseUrl: string;
  /** Called per connection, so a reconnect can carry a fresh stage ticket. */
  credential: () => Promise<string>;
  project: string;
  stage: string;
}

export interface ObservabilitySubscribeOptions {
  backfill?: number;
  liveOnly?: boolean;
  minLevel?: LogLevel;
  sandboxId?: string;
  /** Every sandbox in the stage, instead of one `sandboxId`. */
  allSandboxes?: boolean;
  signal?: AbortSignal;
  onReconnect?: (attempt: number, reason: string) => void;
  keepReconnecting?: boolean;
}

/** `agentId` is set when the gateway searched only that agent's traces. */
export interface BackfillResult<T> {
  rows: T[];
  nextTo?: number;
  error?: string;
  agentId?: string;
}

const WS_OPEN = 1;
const WS_CONNECTING = 0;
const RECONNECT_GIVE_UP_MS = 60_000;
const READY_TIMEOUT_MS = 15_000;
// Log history widens through queries with 5s, 10s and 15s budgets.
const HISTORY_TIMEOUT_MS = 45_000;

export function reconnectDelay(
  ms: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  return new Promise<void>((resolve): void => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      (): void => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

export function resolveWebSocket(): new (
  url: string,
  protocols?: string[],
) => WebSocket {
  const impl = (
    globalThis as {
      WebSocket?: new (url: string, protocols?: string[]) => WebSocket;
    }
  ).WebSocket;
  if (!impl) throw new Error("WebSocket is not available in this environment.");

  return impl;
}

export class StageSessionRefusedError extends Error {}

/** The caller may not see sensitive trace content in this stage. The message says whom to ask. */
export class TraceRevealRefusedError extends Error {}

export async function* subscribeObservabilityLogs(
  options: ObservabilityClientOptions,
  subscribeOptions: ObservabilitySubscribeOptions = {},
): AsyncGenerator<ObservabilityLogEntry> {
  const seen = new Set<string>();
  let retryMs = 500;
  let attempt = 0;
  let downSince = Date.now();
  while (!subscribeOptions.signal?.aborted) {
    let live = false;
    let reason = "the log stream closed";
    try {
      for await (const entry of subscribeObservabilityLogsOnce(
        options,
        subscribeOptions,
        (): void => {
          live = true;
        },
      )) {
        const key =
          entry.logId ?? `${entry.ts}|${entry.eventType}|${entry.message}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (seen.size > 5_000) seen.delete(seen.values().next().value!);
        yield entry;
      }
    } catch (error) {
      if (subscribeOptions.signal?.aborted) return;
      reason = error instanceof Error ? error.message : String(error);
      if (
        error instanceof StageSessionRefusedError ||
        /unauthorized|invalid websocket token|scope does not match/i.test(
          reason,
        )
      )
        throw error;
    }
    if (subscribeOptions.signal?.aborted) return;
    if (live) {
      retryMs = 500;
      attempt = 0;
      downSince = Date.now();
    }
    if (
      !subscribeOptions.keepReconnecting &&
      Date.now() - downSince >= RECONNECT_GIVE_UP_MS
    ) {
      throw new Error(
        `Gave up reconnecting to the live logs after ${RECONNECT_GIVE_UP_MS / 1000} s. Last error: ${reason}`,
      );
    }
    attempt += 1;
    subscribeOptions.onReconnect?.(attempt, reason);
    await reconnectDelay(retryMs, subscribeOptions.signal);
    retryMs = Math.min(retryMs * 2, 5_000);
  }
}

async function* subscribeObservabilityLogsOnce(
  options: ObservabilityClientOptions,
  subscribeOptions: ObservabilitySubscribeOptions,
  onLive: () => void,
): AsyncGenerator<ObservabilityLogEntry> {
  const {
    backfill = 0,
    minLevel,
    sandboxId,
    allSandboxes,
    signal,
  } = subscribeOptions;
  const liveOnly = subscribeOptions.liveOnly ?? backfill <= 0;

  if (signal?.aborted) return;

  const entries: ObservabilityLogEntry[] = [];
  let socketError: Error | null = null;
  let done = false;
  let wake: (() => void) | null = null;

  const notify = (): void => {
    wake?.();
    wake = null;
  };

  const { socket, url } = openObservabilitySocket(
    options,
    await options.credential(),
  );

  // An open socket that never answers would hang beyond the reconnect loop's reach.
  const readyTimer = setTimeout((): void => {
    socketError = new Error(
      `The observability gateway did not answer within ${READY_TIMEOUT_MS / 1000} s.`,
    );
    done = true;
    notify();
  }, READY_TIMEOUT_MS);

  const cleanup = (): void => {
    clearTimeout(readyTimer);
    if (socket.readyState === WS_OPEN || socket.readyState === WS_CONNECTING) {
      socket.close(1000, "client closed");
    }
    signal?.removeEventListener("abort", onAbort);
  };

  const onAbort = (): void => {
    done = true;
    notify();
    cleanup();
  };

  signal?.addEventListener("abort", onAbort, { once: true });

  socket.onopen = (): void => {
    if (signal?.aborted) {
      cleanup();

      return;
    }
    const msg: ObservabilityClientMessage = {
      type: "subscribe",
      stream: "logs",
      ...(backfill > 0 ? { backfill: backfill } : {}),
      ...(liveOnly ? { liveOnly: true } : {}),
      ...(minLevel !== undefined ? { minLevel: minLevel } : {}),
      ...(sandboxId !== undefined ? { sandboxId: sandboxId } : {}),
      ...(allSandboxes ? { allSandboxes: true } : {}),
    };
    socket.send(JSON.stringify(msg));
  };

  socket.onmessage = (event: MessageEvent): void => {
    const msg = parseServerMessage(event.data);
    if (!msg) return;
    clearTimeout(readyTimer);
    if (msg.type !== "error") onLive();

    switch (msg.type) {
      case "backfill":
        if (msg.stream === "logs") {
          for (const entry of msg.entries as ObservabilityLogEntry[]) {
            entries.push(entry);
          }
          notify();
        }
        break;
      case "log":
        entries.push(msg.entry);
        notify();
        break;
      case "error":
        socketError = new Error(`Observability gateway error: ${msg.error}`);
        done = true;
        notify();
        break;
      case "ready":
        break;
      default:
        break;
    }
  };

  socket.onerror = (): void => {
    socketError = new Error(
      `Cannot connect to the observability gateway at ${url}.`,
    );
    done = true;
    notify();
  };

  socket.onclose = (event: CloseEvent): void => {
    if (!done) {
      if (event.code !== 1000) socketError = closedError(event);
      done = true;
      notify();
    }
  };

  try {
    while (true) {
      if (entries.length > 0) {
        yield entries.shift()!;
        continue;
      }
      if (socketError) throw socketError;
      if (done) return;
      await new Promise<void>((resolve): void => {
        wake = resolve;
      });
    }
  } finally {
    cleanup();
  }
}

export async function fetchObservabilityTrace(
  options: ObservabilityClientOptions,
  traceId: string,
): Promise<ObservabilitySpanRow[]> {
  const { error, rows } = await requestBackfill<ObservabilitySpanRow>(
    options,
    { type: "fetchTrace", traceId: traceId },
    "traces",
  );
  if (error) throw new Error(error);

  return rows;
}

/**
 * Opens each step's sealed fields in place through core, which checks "See sensitive trace
 * content" and writes one audit row per step. A field that no longer opens keeps its hash and
 * counts in `unreadable`.
 */
export async function revealObservabilityTrace(
  options: Pick<ObservabilityClientOptions, "baseUrl" | "credential">,
  traceId: string,
  spans: readonly ObservabilitySpanRow[],
  // Only these fields are opened (and audited); `error` is the span's error. Default: every one.
  fields?: readonly string[],
): Promise<{
  spans: ObservabilitySpanRow[];
  revealed: number;
  unreadable: number;
}> {
  const token = await options.credential();
  let revealed = 0;
  let unreadable = 0;
  const opened: ObservabilitySpanRow[] = [];
  for (const span of spans) {
    const sealed = Object.fromEntries(
      Object.entries(sealedFields(span)).filter(
        ([key]): boolean => fields === undefined || fields.includes(key),
      ),
    );
    if (Object.keys(sealed).length === 0) {
      opened.push(withoutSealedFields(span));
      continue;
    }
    const response = await fetch(
      `${options.baseUrl.replace(/\/+$/, "")}/v1/traces/${traceId}/reveal`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ spanId: span.spanId, sealed: sealed }),
      },
    );
    if (response.status === 403) {
      const body = (await response.json().catch((): object => ({}))) as {
        error?: { message?: string };
      };
      throw new TraceRevealRefusedError(
        body.error?.message ?? "You can't see sensitive trace content here.",
      );
    }
    if (!response.ok)
      throw new Error(`Trace reveal failed with HTTP ${response.status}`);
    const answer = (await response.json()) as TraceRevealResponse;
    revealed += 1;
    unreadable += Object.values(answer.revealed).filter(
      (text): boolean => text === null,
    ).length;
    const plain = withoutSealedFields(span);
    const { [SEALED_ERROR]: error, ...texts } = answer.revealed;
    opened.push({
      ...plain,
      ...(typeof error === "string" ? { error: error } : {}),
      attributes: {
        ...plain.attributes,
        ...Object.fromEntries(
          Object.entries(texts).flatMap(([key, text]): [string, string][] =>
            text === null ? [] : [[key, text]],
          ),
        ),
      },
    });
  }

  return { spans: opened, revealed: revealed, unreadable: unreadable };
}

/** The span without its `.sealed` fields, which only core can read. An empty one shows as empty. */
export function withoutSealedFields(
  span: ObservabilitySpanRow,
): ObservabilitySpanRow {
  if (!span.attributes) return span;

  return {
    ...span,
    attributes: Object.fromEntries(
      Object.entries(span.attributes)
        .filter(([key]): boolean => !key.endsWith(SEALED_SUFFIX))
        .map(([key, value]): [string, unknown] => [
          key,
          isSealedEmpty(span.attributes?.[`${key}${SEALED_SUFFIX}`])
            ? ""
            : value,
        ]),
    ),
  };
}

/** One page of history with no live tail: what a tool or a one-shot command wants. */
export async function fetchObservabilityLogPage(
  options: ObservabilityClientOptions,
  request: {
    limit: number;
    sandboxId?: string;
    allSandboxes?: boolean;
    minLevel?: LogLevel;
    range: ObservabilityHistoryRange;
  },
): Promise<BackfillResult<ObservabilityLogEntry>> {
  if (request.limit <= 0) return { rows: [] };

  return await requestBackfill<ObservabilityLogEntry>(
    options,
    {
      type: "subscribe",
      stream: "logs",
      backfill: request.limit,
      historyOnly: true,
      range: request.range,
      ...(request.sandboxId ? { sandboxId: request.sandboxId } : {}),
      ...(request.allSandboxes ? { allSandboxes: true } : {}),
      ...(request.minLevel ? { minLevel: request.minLevel } : {}),
    },
    "logs",
  );
}

export async function fetchObservabilityLogs(
  options: ObservabilityClientOptions,
  request: {
    limit: number;
    minLevel?: LogLevel;
    sandboxId?: string;
    allSandboxes?: boolean;
    range?: ObservabilityHistoryRange;
  },
): Promise<ObservabilityLogEntry[]> {
  // The gateway answers a zero backfill with `ready` alone, so no closing frame would come.
  if (request.limit <= 0) return [];
  const { error, rows } = await requestBackfill<ObservabilityLogEntry>(
    options,
    {
      type: "subscribe",
      stream: "logs",
      backfill: request.limit,
      historyOnly: true,
      ...(request.range ? { range: request.range } : {}),
      ...(request.minLevel ? { minLevel: request.minLevel } : {}),
      ...(request.sandboxId ? { sandboxId: request.sandboxId } : {}),
      ...(request.allSandboxes ? { allSandboxes: true } : {}),
    },
    "logs",
  );
  if (error) throw new Error(error);

  return rows;
}

/** The latest traces' spans with no live tail, and why any of them could not be read. */
export async function fetchObservabilitySpans(
  options: ObservabilityClientOptions,
  limit: number,
  agentId?: string,
  range?: ObservabilityHistoryRange,
): Promise<BackfillResult<ObservabilitySpanRow>> {
  return await requestBackfill<ObservabilitySpanRow>(
    options,
    {
      type: "subscribe",
      stream: "traces",
      backfill: limit,
      historyOnly: true,
      ...(agentId ? { agentId: agentId } : {}),
      ...(range ? { range: range } : {}),
    },
    "traces",
  );
}

async function requestBackfill<T>(
  options: ObservabilityClientOptions,
  message: ObservabilityClientMessage,
  stream: "logs" | "traces",
): Promise<BackfillResult<T>> {
  const { socket, url } = openObservabilitySocket(
    options,
    await options.credential(),
  );

  return new Promise<BackfillResult<T>>((resolve, reject): void => {
    let settled = false;
    const rows: T[] = [];
    let agentId: string | undefined;
    const settle = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (socket.readyState === WS_OPEN || socket.readyState === WS_CONNECTING)
        socket.close(1000, "client closed");
      outcome();
    };
    const fail = (error: Error): void => settle((): void => reject(error));
    let timeoutMs = READY_TIMEOUT_MS;
    const silent = (): void => {
      fail(
        new Error(
          `The observability gateway did not answer within ${timeoutMs / 1000} s.`,
        ),
      );
    };
    // Each piece restarts it: a long backfill that keeps arriving is not a silent gateway.
    let timer = setTimeout(silent, READY_TIMEOUT_MS);

    socket.onopen = (): void => socket.send(JSON.stringify(message));
    socket.onmessage = (event: MessageEvent): void => {
      const msg = parseServerMessage(event.data);
      if (msg?.type === "error") {
        fail(new Error(`Observability gateway error: ${msg.error}`));
      } else if (msg?.type === "ready") {
        agentId = msg.agentId;
        timeoutMs = HISTORY_TIMEOUT_MS;
        clearTimeout(timer);
        timer = setTimeout(silent, timeoutMs);
      } else if (msg?.type === "backfill" && msg.stream === stream) {
        rows.push(...(msg.entries as T[]));
        clearTimeout(timer);
        timeoutMs = HISTORY_TIMEOUT_MS;
        timer = setTimeout(silent, timeoutMs);
        const expectedRange =
          message.type === "subscribe" ? message.range : undefined;
        const error =
          msg.error ??
          (expectedRange &&
          !msg.more &&
          (msg.range?.from !== expectedRange.from ||
            msg.range?.to !== expectedRange.to)
            ? "This gateway does not support bounded history. Update the gateway before reading pages."
            : undefined);
        if (!msg.more)
          settle((): void =>
            resolve({
              rows: rows,
              ...(!error && msg.nextTo !== undefined
                ? { nextTo: msg.nextTo }
                : {}),
              ...(error ? { error: error } : {}),
              ...(agentId ? { agentId: agentId } : {}),
            }),
          );
      }
    };
    socket.onerror = (): void => {
      fail(new Error(`Cannot connect to the observability gateway at ${url}.`));
    };
    socket.onclose = (event: CloseEvent): void => fail(closedError(event));
  });
}

// Synchronous, so the caller attaches its handlers before any event can fire.
function openObservabilitySocket(
  options: ObservabilityClientOptions,
  credential: string,
): { socket: WebSocket; url: string } {
  const url = buildObservabilityUrl(
    options.baseUrl,
    options.project,
    options.stage,
  );
  const WebSocketImpl = resolveWebSocket();

  return {
    socket: new WebSocketImpl(url, webSocketSubprotocols(credential)),
    url: url,
  };
}

function closedError(event: CloseEvent): Error {
  return new Error(
    event.reason
      ? `Observability WebSocket closed: ${event.reason}`
      : `Observability WebSocket closed with code ${event.code}.`,
  );
}

function buildObservabilityUrl(
  baseUrl: string,
  project: string,
  stage: string,
): string {
  const wsBase = toWebSocketBaseUrl(baseUrl);

  return (
    `${wsBase}/v1/projects/${encodeURIComponent(project)}` +
    `/stages/${encodeURIComponent(stage)}/observability/ws`
  );
}

function parseServerMessage(data: unknown): ObservabilityServerMessage | null {
  if (typeof data !== "string") return null;
  try {
    const value = JSON.parse(data) as ObservabilityServerMessage;

    return typeof value === "object" &&
      value !== null &&
      typeof (value as { type?: unknown }).type === "string"
      ? value
      : null;
  } catch {
    return null;
  }
}

function isSealedEmpty(sealed: unknown): boolean {
  return typeof sealed === "string" && sealed.length === SEALED_EMPTY_CHARS;
}

// The fields core has something to open for: a reveal of an empty one would only cost an audit row.
function sealedFields(span: ObservabilitySpanRow): Record<string, string> {
  return Object.fromEntries(
    Object.entries(span.attributes ?? {}).flatMap(
      ([key, value]): [string, string][] =>
        key.endsWith(SEALED_SUFFIX) &&
        typeof value === "string" &&
        !isSealedEmpty(value)
          ? [[key.slice(0, -SEALED_SUFFIX.length), value]]
          : [],
    ),
  );
}
