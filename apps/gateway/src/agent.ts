import { createHash } from "node:crypto";
import { resolveRunEvents } from "../../../packages/broods/src/run-input.ts";
import type {
  IngressStatus,
  WebSocketClientAttachMessage,
  WebSocketClientControlMessage,
  WebSocketClientExecuteMessage,
  WebSocketClientMessage,
  WebSocketServerMessage,
} from "../../../packages/broods/src/websocket-contracts.ts";
import {
  conversationLastSequence,
  conversationReplaySnapshot,
  readConversationStream,
  RESPONSE_STREAM_MAX_AGE_MS,
  retainedMessageSubject,
  streamResponseSubject,
  type NatsConnection,
  type NatsStreamEvent,
} from "../../core/src/shared/nats.ts";
import {
  decoder,
  errorMessage,
  errorText,
  type GatewayLimits,
  parseJson,
  USER_TOKEN_HEADER,
} from "./utils.ts";
import type { ApiError } from "../../../packages/convex/model/apiError.ts";
import { VIA_GATEWAY_HEADER } from "../../../packages/convex/model/serviceBridge.ts";

export type AgentTestGatewayData = {
  kind: "agent-test";
  compress: boolean;
  corePath: string;
  token: string;
  coreBaseUrl: string;
  accountId: string;
  userToken?: string;
  // Core's namespace for this user's conversation keys and event ids.
  conversationPrefix?: string;
  userTokenExpiresAt?: number;
};

type ExecuteMessage = WebSocketClientExecuteMessage;
type ActiveRun = {
  abort: AbortController;
  startTimeout: ReturnType<typeof setTimeout>;
  agentId: string;
  publicConversationKey: string;
  publicEventId: string;
  controls: number;
};
type IngressHttpResponse = {
  eventId?: string;
  runId?: string;
  agentId?: string;
  conversationKey?: string;
  status?: IngressStatus | "not_found";
  requestedMode?: "reject" | "followup" | "collect" | "steer";
  appliedMode?: "reject" | "followup" | "collect" | "steer";
  appliedToEventId?: string;
  statusUrl?: string;
  error?: string | ApiError;
};
type ConversationScope = Omit<
  Parameters<typeof conversationReplaySnapshot>[0],
  "connection"
>;
type ReplaySnapshot = Awaited<ReturnType<typeof conversationReplaySnapshot>>;
// nats is set only when the turn started at once; a queued turn streams on the requested key.
type CoreStartResponse = IngressHttpResponse & { nats?: ConversationScope };
type FollowedExecution = {
  backpressureBytes: number;
  connection: NatsConnection;
  scope: ConversationScope;
  eventId: string;
  eventKey: string;
  snapshot: ReplaySnapshot;
  // undefined = the subject's earliest retained frame, unnameable on a shared stream.
  startSequence: number | undefined;
  initialConsumedSequence: number;
  isReplay: (sequence: number) => boolean;
  statusRequestId: string;
  runId?: string;
  statusUrl?: string;
  seedStatus: IngressHttpResponse | null;
  terminalLabel: string;
};

const activeRuns = new WeakMap<
  Bun.ServerWebSocket<AgentTestGatewayData>,
  ActiveRun
>();
// A Record, so a status added to the contract fails the build until it is listed here.
const INGRESS_STATUSES: Record<IngressStatus, true> = {
  accepted: true,
  queued: true,
  applied: true,
  processing: true,
  awaiting_approval: true,
  awaiting_input: true,
  completed: true,
  failed: true,
  expired: true,
};
const TERMINAL_STATUSES = new Set<IngressStatus>([
  "completed",
  "failed",
  "expired",
]);
const CURSOR_PREFIX = "ws-responses";
// An agent id lands raw in a NATS subject: `.` shifts it, `*` or `>` widens it across agents.
const SUBJECT_TOKEN = /^[^\s.*>]+$/;
// Caps poll loops per socket: a queued collect or followup polls until its run ends.
const MAX_CONTROLS_IN_FLIGHT = 8;
const STATUS_POLL_INTERVAL_MS = 500;
const STATUS_POLL_MAX_INTERVAL_MS = 5_000;
// A control has no frames to reset its backoff, so it caps lower.
const CONTROL_POLL_MAX_INTERVAL_MS = 2_000;
const STATUS_QUIET_MS = 3_000;
const READER_WAIT_MS = 20;
const READER_STALL_MS = 30_000;
const NATS_TAIL_GRACE_POLLS = 4;
const NATS_TAIL_MAX_WAIT_MS = 10_000;

export function handleAgentMessage(
  socket: Bun.ServerWebSocket<AgentTestGatewayData>,
  rawMessage: string | Buffer,
  limits: GatewayLimits,
  getNatsConnection: () => Promise<NatsConnection>,
): void {
  const message = parseGatewayMessage(rawMessage);
  if (!message) {
    sendAgentTest(socket, {
      type: "error",
      error: "Invalid WebSocket message",
    });
    socket.close(1003, "invalid message");

    return;
  }

  if (message.type === "cancel") {
    stopActiveRun(socket);

    return;
  }

  if (message.type === "control") {
    const active = activeRuns.get(socket);
    if (!active) {
      sendAgentTest(socket, {
        type: "error",
        error: "No active run to control",
      });

      return;
    }
    if (active.controls >= MAX_CONTROLS_IN_FLIGHT) {
      sendAgentTest(socket, {
        type: "status",
        requestId: message.requestId,
        eventId: message.eventId,
        status: "failed",
        error: `Too many control inputs in flight on this WebSocket (max ${MAX_CONTROLS_IN_FLIGHT})`,
      });

      return;
    }
    void submitControl(socket, active, message);

    return;
  }

  if (activeRuns.has(socket)) {
    sendAgentTest(socket, {
      type: "error",
      error: "A run is already active on this WebSocket",
    });

    return;
  }

  if (message.type === "attach") {
    void attachCoreStream(socket, message, limits, getNatsConnection);

    return;
  }

  void runCoreStream(socket, message, limits, getNatsConnection);
}

export function buildCoreRunBody(
  message: ExecuteMessage,
): Record<string, unknown> {
  const eventId =
    typeof message.eventId === "string" && message.eventId.trim()
      ? message.eventId.trim()
      : `ws-${Date.now()}-${crypto.randomUUID()}`;
  const conversationKey =
    typeof message.sessionId === "string" && message.sessionId.trim()
      ? message.sessionId.trim()
      : eventId;

  return {
    agentId: message.agentId.trim(),
    eventId: eventId,
    conversationKey: conversationKey,
    connectionId: `ws-${crypto.randomUUID()}`,
    ...(message.answers
      ? { answers: message.answers }
      : { events: resolveRunEvents(message) }),
    ...(message.mode !== undefined ? { mode: message.mode } : {}),
    ...(message.idempotencyKey !== undefined
      ? { idempotencyKey: message.idempotencyKey }
      : {}),
    ...(message.system !== undefined ? { system: message.system } : {}),
    ...(message.model !== undefined ? { model: message.model } : {}),
    ...(message.tools !== undefined ? { tools: message.tools } : {}),
  };
}

export function parseGatewayMessage(
  rawMessage: string | Buffer,
): WebSocketClientMessage | null {
  const text =
    typeof rawMessage === "string" ? rawMessage : decoder.decode(rawMessage);
  const parsed = parseJson(text);
  if (!parsed || typeof parsed !== "object") return null;
  const type = (parsed as { type?: unknown }).type;
  if (type === "cancel") return { type: "cancel" };
  if (type === "control") return isControlMessage(parsed) ? parsed : null;
  if (type === "attach") return isAttachMessage(parsed) ? parsed : null;

  return isExecuteMessage(parsed) ? parsed : null;
}

const tokenLifetimes = new WeakMap<
  Bun.ServerWebSocket<AgentTestGatewayData>,
  ReturnType<typeof setTimeout>
>();
const USER_TOKEN_EXPIRED_CLOSE = {
  code: 4419,
  reason: "User token expired",
};

// Core checks the user token only at the upgrade; past expiry every core call answers 401.
export function watchUserTokenLifetime(
  socket: Bun.ServerWebSocket<AgentTestGatewayData>,
): void {
  const { userTokenExpiresAt } = socket.data;
  if (userTokenExpiresAt === undefined) return;
  tokenLifetimes.set(
    socket,
    setTimeout(
      (): void =>
        socket.close(
          USER_TOKEN_EXPIRED_CLOSE.code,
          USER_TOKEN_EXPIRED_CLOSE.reason,
        ),
      Math.max(userTokenExpiresAt - Date.now(), 0),
    ),
  );
}

export function cleanupAgentSocket(
  socket: Bun.ServerWebSocket<AgentTestGatewayData>,
): void {
  clearTimeout(tokenLifetimes.get(socket));
  stopActiveRun(socket);
}

// With `run`, only while it is still active: a run's cleanup must never abort a newer one.
export function stopActiveRun(
  socket: Bun.ServerWebSocket<AgentTestGatewayData>,
  run?: ActiveRun,
): void {
  const activeRun = activeRuns.get(socket);
  if (!activeRun || (run && activeRun !== run)) return;
  clearTimeout(activeRun.startTimeout);
  activeRun.abort.abort();
  activeRuns.delete(socket);
}

async function runCoreStream(
  socket: Bun.ServerWebSocket<AgentTestGatewayData>,
  message: ExecuteMessage,
  limits: GatewayLimits,
  getNatsConnection: () => Promise<NatsConnection>,
): Promise<void> {
  let body: Record<string, unknown>;
  try {
    body = buildCoreRunBody(message);
  } catch (error) {
    sendAgentTest(socket, { type: "error", error: errorMessage(error) });

    return;
  }
  const abort = new AbortController();
  let startTimedOut = false;
  const active: ActiveRun = {
    abort: abort,
    startTimeout: setTimeout((): void => {
      startTimedOut = true;
      abort.abort();
    }, limits.runStartTimeoutMs),
    agentId: String(body.agentId),
    publicConversationKey: userScoped(socket, String(body.conversationKey)),
    publicEventId: userScoped(socket, String(body.eventId)),
    controls: 0,
  };
  activeRuns.set(socket, active);
  sendAgentTest(socket, {
    type: "meta",
    sessionId: active.publicConversationKey,
    taskId: active.publicEventId,
  });

  try {
    const scope: ConversationScope = {
      accountId: socket.data.accountId,
      agentId: active.agentId,
      conversationKey: active.publicConversationKey,
    };
    const connection = await getNatsConnection();
    // Before the POST, so every frame of this run lands after it and no earlier turn replays.
    const snapshot = await conversationReplaySnapshot({
      connection: connection,
      ...scope,
    });
    const response = await fetch(
      `${socket.data.coreBaseUrl}${socket.data.corePath}`,
      {
        method: "POST",
        headers: coreHeaders(socket),
        body: JSON.stringify(body),
        signal: abort.signal,
      },
    );
    if (!response.ok) {
      clearTimeout(active.startTimeout);
      sendAgentTest(socket, {
        type: "error",
        status: response.status,
        ...(await responseErrorFrame(response)),
      });

      return;
    }
    if (!response.headers.get("content-type")?.includes("application/json")) {
      sendAgentTest(socket, {
        type: "error",
        error: "Core WebSocket start did not return JSON",
      });

      return;
    }
    const payload = (await response.json()) as CoreStartResponse;
    clearTimeout(active.startTimeout);
    if (!payload.eventId || !isIngressStatus(payload.status)) {
      sendAgentTest(socket, {
        type: "error",
        error: "Core did not return a WebSocket stream or ingress status",
      });

      return;
    }
    if (!payload.nats) {
      sendAgentTest(socket, {
        type: "ack",
        requestId: payload.eventId,
        eventId: payload.eventId,
        status: payload.status,
        ...(payload.statusUrl ? { statusUrl: payload.statusUrl } : {}),
      });
      if (TERMINAL_STATUSES.has(payload.status)) {
        sendTerminalFrame(socket, "Queued", payload.status);

        return;
      }
    }
    await followExecution(socket, abort.signal, {
      backpressureBytes: limits.backpressureBytes,
      connection: connection,
      scope: payload.nats ?? scope,
      eventId: payload.eventId,
      eventKey: cursorEventKey(payload.eventId),
      snapshot: snapshot,
      startSequence: snapshot.lastSequence + 1,
      initialConsumedSequence: snapshot.lastSequence,
      isReplay: (): boolean => false,
      statusRequestId: payload.eventId,
      ...(payload.runId ? { runId: payload.runId } : {}),
      ...(payload.statusUrl ? { statusUrl: payload.statusUrl } : {}),
      seedStatus: payload.nats ? payload : null,
      terminalLabel: payload.nats ? "Direct" : "Queued",
    });
  } catch (error) {
    if (!abort.signal.aborted)
      sendAgentTest(socket, { type: "error", error: errorMessage(error) });
    else if (startTimedOut)
      sendAgentTest(socket, { type: "error", error: "Run start timed out" });
  } finally {
    stopActiveRun(socket, active);
  }
}

async function followExecution(
  socket: Bun.ServerWebSocket<AgentTestGatewayData>,
  signal: AbortSignal,
  execution: FollowedExecution,
): Promise<void> {
  // Half the limit Bun closes the socket at, so the other half is room for a frame of any kind.
  const maxBuffered = execution.backpressureBytes / 2;
  let messages = await readConversationStream({
    connection: execution.connection,
    ...execution.scope,
    startSequence: execution.startSequence,
  }).catch(() => null);
  let following = true;
  // The sequence of a frame that found no room, until it is sent. 0 when there is none.
  let owed = 0;
  let streamOpen = false;
  let lastConsumedSequence = execution.initialConsumedSequence;
  let sawDone = false;
  let sawError = false;
  let readerWaits = 0;
  let lastFrameAt = 0;
  let pollGapMs = STATUS_POLL_INTERVAL_MS;
  let nextPollAt = 0;
  let streamSettled = messages === null;
  const closeOnAbort = () => void messages?.close().catch(() => {});
  signal.addEventListener("abort", closeOnAbort, { once: true });
  // Sends until the client is behind, and answers the size of the frame that found no room.
  const relay = async (
    reader: NonNullable<typeof messages>,
  ): Promise<number | null> => {
    for await (const natsMessage of reader) {
      if (signal.aborted) break;
      const { seq, data } = natsMessage;
      // The stream dropped the frame between the check and the reader's start.
      if (owed && seq !== owed) {
        socket.terminate();
        break;
      }
      const event = decodeNatsStreamEvent(data);
      const wanted = event?.headers.eventId === execution.eventId;
      const buffered = socket.getBufferedAmount();
      if (wanted && buffered > 0 && buffered + data.length > maxBuffered) {
        owed = seq;

        return data.length;
      }
      owed = 0;
      lastConsumedSequence = Math.max(lastConsumedSequence, seq);
      if (!event || !wanted) continue;
      lastFrameAt = Date.now();
      pollGapMs = STATUS_POLL_INTERVAL_MS;
      nextPollAt = 0;
      if (typeof event.data.type === "string") {
        sendAgentTest(socket, {
          type: "output",
          eventId: execution.eventId,
          cursor: formatCursor(
            execution.snapshot.generation,
            seq,
            execution.eventKey,
          ),
          replay: execution.isReplay(seq),
          data: event.data as WebSocketServerMessage,
        });
      }
      if (event.data.type === "done") {
        sawDone = true;
        break;
      }
      if (event.data.type === "error") {
        sawError = true;
      }
    }

    return null;
  };
  // A NATS reader queues without a limit, so none stays open while the client is behind.
  const stream = (async (): Promise<void> => {
    while (messages) {
      const unsentBytes = await relay(messages);
      if (unsentBytes === null || !following) return;
      // A closed reader keeps its queue, so let go of it before the wait.
      messages = null;
      await waitForReader(
        socket,
        signal,
        unsentBytes,
        maxBuffered / 2,
        (): void => {
          readerWaits += 1;
        },
      );
      if (signal.aborted) return;
      // Before the reader opens, because an open reader queues while nobody reads it.
      if (await retainedMessageSubject(execution.connection, owed)) {
        messages = await readConversationStream({
          connection: execution.connection,
          ...execution.scope,
          startSequence: owed,
        }).catch(() => null);
      }
      if (signal.aborted || !following) {
        await messages?.close();

        return;
      }
      // The frame aged out or NATS did not answer: cut the client off, never skip output silently.
      if (!messages) socket.terminate();
    }
  })()
    .catch(() => {})
    .finally((): void => {
      streamSettled = true;
    });

  const seed = execution.seedStatus;
  let terminal =
    seed && isIngressStatus(seed.status) && TERMINAL_STATUSES.has(seed.status)
      ? seed
      : null;
  let previous = seed ? statusFingerprint(seed) : "";
  try {
    for (;;) {
      if (signal.aborted || sawDone || terminal) break;
      await Bun.sleep(STATUS_POLL_INTERVAL_MS);
      if (signal.aborted || sawDone) break;
      if (Date.now() - lastFrameAt < STATUS_QUIET_MS) continue;
      if (Date.now() < nextPollAt) continue;
      pollGapMs = Math.min(pollGapMs * 2, STATUS_POLL_MAX_INTERVAL_MS);
      nextPollAt = Date.now() + pollGapMs;
      const status = await fetchStatus(
        socket,
        execution.runId,
        signal,
        execution.statusUrl,
      ).catch(() => null);
      if (!status?.status) continue;
      const fingerprint = statusFingerprint(status);
      if (fingerprint !== previous) {
        previous = fingerprint;
        await waitForReader(socket, signal, 0, maxBuffered);
        if (signal.aborted || sawDone) break;
        sendAgentTest(socket, {
          type: "status",
          requestId: execution.statusRequestId,
          eventId: execution.eventId,
          status: isIngressStatus(status.status) ? status.status : "expired",
          ...(status.appliedMode ? { appliedMode: status.appliedMode } : {}),
          ...(status.appliedToEventId
            ? { appliedToEventId: status.appliedToEventId }
            : {}),
          ...(execution.statusUrl ? { statusUrl: execution.statusUrl } : {}),
          ...(errorText(status.error)
            ? { error: errorText(status.error) }
            : {}),
        });
      }
      if (
        status.status === "not_found" ||
        (isIngressStatus(status.status) && TERMINAL_STATUSES.has(status.status))
      ) {
        terminal = status;
      }
    }
    if (terminal && !sawDone) {
      let waited: number;
      // Again while the relay waits on a slow reader: its replay may outlast one tail wait.
      do {
        waited = readerWaits;
        await waitForNatsTail({
          connection: execution.connection,
          ...execution.scope,
          initialBoundary: Math.max(execution.snapshot.lastSequence, owed),
          lastConsumedSequence: () => lastConsumedSequence,
          sawDone: () => sawDone,
          signal: signal,
          streamSettled: () => streamSettled,
        });
      } while (readerWaits > waited);
      streamOpen = !streamSettled;
    }
  } finally {
    following = false;
    signal.removeEventListener("abort", closeOnAbort);
    await messages?.close().catch(() => {});
    await stream;
  }
  if (signal.aborted || sawDone || !terminal) return;
  // Output is missing: cut the client off, so it reconnects for the rest.
  if (
    owed ||
    (streamOpen && lastConsumedSequence < execution.snapshot.lastSequence)
  )
    return socket.terminate();
  if (sawError) return;
  await waitForReader(socket, signal, 0, maxBuffered);
  if (signal.aborted) return;

  sendTerminalFrame(
    socket,
    execution.terminalLabel,
    isIngressStatus(terminal.status) ? terminal.status : "expired",
    errorText(terminal.error),
  );
}

async function submitControl(
  socket: Bun.ServerWebSocket<AgentTestGatewayData>,
  active: ActiveRun,
  message: WebSocketClientControlMessage,
): Promise<void> {
  active.controls += 1;
  try {
    const response = await fetch(
      `${socket.data.coreBaseUrl}${socket.data.corePath}`,
      {
        method: "POST",
        headers: coreHeaders(socket),
        body: JSON.stringify({
          agentId: active.agentId,
          eventId: message.eventId,
          conversationKey: active.publicConversationKey,
          connectionId: `ws-${crypto.randomUUID()}`,
          events: resolveRunEvents(message),
          mode: message.mode,
          idempotencyKey: message.idempotencyKey ?? message.eventId,
        }),
        signal: active.abort.signal,
      },
    );
    const payload = await responseJson(response);
    if (
      response.status !== 202 ||
      !payload.eventId ||
      !isIngressStatus(payload.status)
    ) {
      sendAgentTest(socket, {
        type: "status",
        requestId: message.requestId,
        eventId: message.eventId,
        status: payload.status ?? "not_found",
        error:
          errorText(payload.error) ??
          `Control input was rejected with HTTP ${response.status}`,
      });

      return;
    }
    sendAgentTest(socket, {
      type: "ack",
      requestId: message.requestId,
      eventId: payload.eventId,
      status: payload.status,
      ...(payload.statusUrl ? { statusUrl: payload.statusUrl } : {}),
    });
    await pollControlStatus(
      socket,
      active,
      message.requestId,
      payload.eventId,
      payload.runId,
      payload.statusUrl,
    );
  } catch (error) {
    if (!active.abort.signal.aborted) {
      sendAgentTest(socket, {
        type: "status",
        requestId: message.requestId,
        eventId: message.eventId,
        status: "not_found",
        error: errorMessage(error),
      });
    }
  } finally {
    active.controls -= 1;
  }
}

async function pollControlStatus(
  socket: Bun.ServerWebSocket<AgentTestGatewayData>,
  active: ActiveRun,
  requestId: string,
  eventId: string,
  runId?: string,
  statusUrl?: string,
): Promise<void> {
  let previous = "";
  let pollGapMs = STATUS_POLL_INTERVAL_MS;
  let nextPollAt = 0;
  while (!active.abort.signal.aborted) {
    await Bun.sleep(STATUS_POLL_INTERVAL_MS);
    if (Date.now() < nextPollAt) continue;
    pollGapMs = Math.min(pollGapMs * 2, CONTROL_POLL_MAX_INTERVAL_MS);
    nextPollAt = Date.now() + pollGapMs;
    const payload = await fetchStatus(
      socket,
      runId,
      active.abort.signal,
      statusUrl,
    ).catch(() => null);
    if (!payload?.status) continue;
    const statusError = errorText(payload.error);
    const fingerprint = statusFingerprint(payload);
    if (fingerprint !== previous) {
      previous = fingerprint;
      sendAgentTest(socket, {
        type: "status",
        requestId: requestId,
        eventId: eventId,
        status: payload.status,
        ...(payload.requestedMode
          ? { requestedMode: payload.requestedMode }
          : {}),
        ...(payload.appliedMode ? { appliedMode: payload.appliedMode } : {}),
        ...(payload.appliedToEventId
          ? { appliedToEventId: payload.appliedToEventId }
          : {}),
        ...(statusUrl ? { statusUrl: statusUrl } : {}),
        ...(statusError ? { error: statusError } : {}),
      });
    }
    // applied = folded into its target run, whose own stream reports the outcome.
    if (
      payload.status === "not_found" ||
      payload.status === "applied" ||
      (isIngressStatus(payload.status) && TERMINAL_STATUSES.has(payload.status))
    )
      return;
  }
}

async function attachCoreStream(
  socket: Bun.ServerWebSocket<AgentTestGatewayData>,
  message: WebSocketClientAttachMessage,
  limits: GatewayLimits,
  getNatsConnection: () => Promise<NatsConnection>,
): Promise<void> {
  const abort = new AbortController();
  // From the timer: the NATS reads below cannot be aborted, and may never settle.
  const startTimeout = setTimeout((): void => {
    sendAgentTest(socket, { type: "error", error: "Attach timed out" });
    stopActiveRun(socket, active);
  }, limits.runStartTimeoutMs);
  const active: ActiveRun = {
    abort: abort,
    startTimeout: startTimeout,
    agentId: message.agentId,
    publicConversationKey: userScoped(socket, message.conversationKey),
    publicEventId: userScoped(socket, message.eventId),
    controls: 0,
  };
  activeRuns.set(socket, active);
  const statusUrl = `/v1/runs/${encodeURIComponent(message.runId)}`;
  try {
    const status = await fetchStatus(socket, message.runId, abort.signal);
    if (!status.status || status.status === "not_found") {
      sendAgentTest(socket, {
        type: "replay_unavailable",
        requestId: message.requestId,
        eventId: message.eventId,
        status: "not_found",
        statusUrl: statusUrl,
      });

      return;
    }
    // Core's ids, not the client's claim, name what is replayed, so the attach reads only a run
    // this credential may read; a core that omits them fails closed.
    if (
      status.agentId !== message.agentId ||
      status.conversationKey !== active.publicConversationKey ||
      status.eventId !== active.publicEventId
    ) {
      sendAgentTest(socket, {
        type: "replay_unavailable",
        requestId: message.requestId,
        eventId: message.eventId,
        status: status.status,
        statusUrl: statusUrl,
      });

      return;
    }
    const connection = await getNatsConnection();
    if (abort.signal.aborted) return;
    const scope = {
      accountId: socket.data.accountId,
      agentId: message.agentId,
      conversationKey: active.publicConversationKey,
    };
    const snapshot = await conversationReplaySnapshot({
      connection: connection,
      ...scope,
    });
    if (abort.signal.aborted) return;
    const cursor = message.afterCursor
      ? parseCursor(message.afterCursor)
      : null;
    const eventKey = cursorEventKey(active.publicEventId);
    const unavailable = () =>
      sendAgentTest(socket, {
        type: "replay_unavailable",
        requestId: message.requestId,
        eventId: message.eventId,
        status: status.status,
        statusUrl: statusUrl,
      });
    if (
      (message.afterCursor && !cursor) ||
      (cursor && cursor.generation !== snapshot.generation) ||
      (cursor && cursor.eventKey !== eventKey)
    ) {
      unavailable();

      return;
    }
    if (cursor) {
      // Resumable only while its own message is retained on this subject (head eviction keeps
      // all after it intact); a sequence past the subject's last is fabricated.
      const lastSequence = await conversationLastSequence({
        connection: connection,
        ...scope,
      });
      if (lastSequence === null || cursor.sequence > lastSequence) {
        unavailable();

        return;
      }
      const subjectAtCursor = await retainedMessageSubject(
        connection,
        cursor.sequence,
      );
      if (
        subjectAtCursor !==
        streamResponseSubject(
          scope.accountId,
          scope.agentId,
          scope.conversationKey,
        )
      ) {
        unavailable();

        return;
      }
    }
    if (abort.signal.aborted) return;
    // A fresh attach starts at the earliest retained frame, whose sequence is not known yet.
    const replayFrom = cursor ? cursor.sequence + 1 : null;
    sendAgentTest(socket, {
      type: "attached",
      requestId: message.requestId,
      eventId: message.eventId,
      status: status.status,
      ...(snapshot.bufferedCount > 0
        ? {
            ...(replayFrom === null
              ? {}
              : {
                  replayFromCursor: formatCursor(
                    snapshot.generation,
                    replayFrom,
                    eventKey,
                  ),
                }),
            replayThroughCursor: formatCursor(
              snapshot.generation,
              snapshot.lastSequence,
              eventKey,
            ),
          }
        : {}),
      statusUrl: statusUrl,
    });
    clearTimeout(startTimeout);
    await followAttachedExecution(
      socket,
      active,
      message,
      statusUrl,
      status,
      connection,
      snapshot,
      replayFrom,
      eventKey,
      limits.backpressureBytes,
    );
  } catch (error) {
    if (!abort.signal.aborted)
      sendAgentTest(socket, { type: "error", error: errorMessage(error) });
  } finally {
    stopActiveRun(socket, active);
  }
}

async function followAttachedExecution(
  socket: Bun.ServerWebSocket<AgentTestGatewayData>,
  active: ActiveRun,
  message: WebSocketClientAttachMessage,
  statusUrl: string,
  initialStatus: IngressHttpResponse,
  connection: NatsConnection,
  snapshot: ReplaySnapshot,
  replayFrom: number | null,
  eventKey: string,
  backpressureBytes: number,
): Promise<void> {
  const buffered = snapshot.bufferedCount > 0;
  let startSequence: number | undefined = snapshot.lastSequence + 1;
  let initialConsumedSequence = snapshot.lastSequence;
  if (buffered && replayFrom !== null) {
    startSequence = Math.max(1, replayFrom);
    initialConsumedSequence = startSequence - 1;
  } else if (buffered) {
    startSequence = undefined;
    initialConsumedSequence = 0;
  }

  await followExecution(socket, active.abort.signal, {
    backpressureBytes: backpressureBytes,
    connection: connection,
    scope: {
      accountId: socket.data.accountId,
      agentId: message.agentId,
      conversationKey: active.publicConversationKey,
    },
    eventId: active.publicEventId,
    eventKey: eventKey,
    snapshot: snapshot,
    startSequence: startSequence,
    initialConsumedSequence: initialConsumedSequence,
    isReplay: (sequence) => buffered && sequence <= snapshot.lastSequence,
    statusRequestId: message.requestId,
    runId: message.runId,
    statusUrl: statusUrl,
    seedStatus: initialStatus,
    terminalLabel: "Attached",
  });
}

async function waitForNatsTail(options: {
  connection: NatsConnection;
  accountId: string;
  agentId: string;
  conversationKey: string;
  initialBoundary: number;
  lastConsumedSequence: () => number;
  sawDone: () => boolean;
  signal: AbortSignal;
  streamSettled: () => boolean;
}): Promise<void> {
  let boundary = options.initialBoundary;
  let stablePolls = 0;
  const deadline = Date.now() + NATS_TAIL_MAX_WAIT_MS;
  while (
    !options.signal.aborted &&
    !options.sawDone() &&
    !options.streamSettled() &&
    stablePolls < NATS_TAIL_GRACE_POLLS &&
    Date.now() < deadline
  ) {
    if (options.lastConsumedSequence() < boundary) {
      await Bun.sleep(STATUS_POLL_INTERVAL_MS);
      continue;
    }
    await Bun.sleep(STATUS_POLL_INTERVAL_MS);
    if (
      options.signal.aborted ||
      options.sawDone() ||
      options.streamSettled()
    ) {
      break;
    }
    const latest = await conversationReplaySnapshot(options).catch(() => null);
    if (latest && latest.lastSequence > boundary) {
      boundary = latest.lastSequence;
      stablePolls = 0;
      continue;
    }
    stablePolls += 1;
  }
}

// statusUrl is core's public door: keep only its path so polling stays in-cluster.
async function fetchStatus(
  socket: Bun.ServerWebSocket<AgentTestGatewayData>,
  runId: string | undefined,
  signal: AbortSignal,
  statusUrl?: string,
): Promise<IngressHttpResponse> {
  const path = runId
    ? `/v1/runs/${encodeURIComponent(runId)}`
    : statusUrl?.match(/\/v1\/runs\/[^/?#]+/)?.[0];
  if (!path) return {};

  return responseJson(
    await fetch(`${socket.data.coreBaseUrl}${path}`, {
      headers: coreHeaders(socket),
      signal: signal,
    }),
  );
}

function coreHeaders(
  socket: Bun.ServerWebSocket<AgentTestGatewayData>,
): Record<string, string> {
  return {
    Accept: "application/json",
    Authorization: `Bearer ${socket.data.token}`,
    "Content-Type": "application/json",
    [VIA_GATEWAY_HEADER]: "1",
    ...(socket.data.userToken
      ? { [USER_TOKEN_HEADER]: socket.data.userToken }
      : {}),
  };
}

// Core applies the same rule, so a bare or already-namespaced key names one NATS subject.
function userScoped(
  socket: Bun.ServerWebSocket<AgentTestGatewayData>,
  value: string,
): string {
  const prefix = socket.data.conversationPrefix;

  return prefix && !value.startsWith(prefix) ? `${prefix}${value}` : value;
}

// Same fields as core's SSE refusal frame, so a WebSocket client can branch on `code` too.
async function responseErrorFrame(
  response: Response,
): Promise<{ error: string; code?: string; errorType?: string }> {
  const body = await response.text();
  try {
    const { error } = JSON.parse(body) as { error?: string | ApiError };
    if (typeof error !== "object") return { error: error ?? body };

    return { error: error.message, code: error.code, errorType: error.type };
  } catch {
    return { error: body };
  }
}

async function responseJson(response: Response): Promise<IngressHttpResponse> {
  // An unknown run's 404 envelope carries no `status`; the code is the signal.
  if (response.status === 404) return { status: "not_found" };
  const payload = await response.json().catch(() => ({}));

  return payload && typeof payload === "object"
    ? (payload as IngressHttpResponse)
    : {};
}

function decodeNatsStreamEvent(data: Uint8Array): NatsStreamEvent | null {
  const parsed = parseJson(decoder.decode(data));

  return parsed &&
    typeof parsed === "object" &&
    (parsed as { type?: unknown }).type === "stream"
    ? (parsed as NatsStreamEvent)
    : null;
}

function sendAgentTest(
  socket: Bun.ServerWebSocket<AgentTestGatewayData>,
  payload: WebSocketServerMessage,
): void {
  socket.send(JSON.stringify(payload), socket.data.compress);
}

// Until the socket is empty or has room for `bytes`. A client is cut off when it takes nothing for
// READER_STALL_MS, or needs longer than the stream keeps the frame it waits for.
async function waitForReader(
  socket: Bun.ServerWebSocket<AgentTestGatewayData>,
  signal: AbortSignal,
  bytes: number,
  maxBuffered: number,
  onWait?: () => void,
): Promise<void> {
  let buffered = socket.getBufferedAmount();
  const startedAt = Date.now();
  let drainedAt = startedAt;
  while (!signal.aborted && buffered > 0 && buffered + bytes > maxBuffered) {
    const now = Date.now();
    if (
      now - drainedAt > READER_STALL_MS ||
      now - startedAt > RESPONSE_STREAM_MAX_AGE_MS
    ) {
      socket.terminate();

      return;
    }
    onWait?.();
    await Bun.sleep(READER_WAIT_MS);
    const left = socket.getBufferedAmount();
    if (left < buffered) drainedAt = Date.now();
    buffered = left;
  }
}

function sendTerminalFrame(
  socket: Bun.ServerWebSocket<AgentTestGatewayData>,
  label: string,
  status: IngressStatus,
  error?: string,
): void {
  if (status !== "completed") {
    sendAgentTest(socket, {
      type: "error",
      error: error ?? `${label} run ended with status ${status}`,
    });

    return;
  }

  sendAgentTest(socket, { type: "done" });
}

function statusFingerprint(status: IngressHttpResponse): string {
  return JSON.stringify([
    status.status,
    status.appliedMode,
    status.appliedToEventId,
    errorText(status.error),
  ]);
}

function cursorEventKey(eventId: string): string {
  return createHash("sha256").update(eventId).digest("base64url").slice(0, 16);
}

function formatCursor(
  generation: string,
  sequence: number,
  eventKey: string,
): string {
  return `${CURSOR_PREFIX}:${generation}:${sequence}:${eventKey}`;
}

function parseCursor(value: string): {
  generation: string;
  sequence: number;
  eventKey: string;
} | null {
  const match = /^ws-responses:([^:]+):(\d+):([^:]+)$/.exec(value);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  const sequence = Number(match[2]);
  if (!Number.isSafeInteger(sequence) || sequence < 0) return null;

  return {
    generation: match[1],
    sequence: sequence,
    eventKey: match[3],
  };
}

// Core checks each answer's shape and refuses a bad one with a 400.
function hasAnswerInput(value: object): boolean {
  const record = value as { answers?: unknown };

  return Array.isArray(record.answers) && record.answers.length > 0;
}

function hasEventInput(value: object): boolean {
  const record = value as { input?: unknown; events?: unknown };

  return (
    typeof record.input === "string" ||
    (Array.isArray(record.events) && record.events.length > 0)
  );
}

function isAttachMessage(value: object): value is WebSocketClientAttachMessage {
  const record = value as {
    type?: unknown;
    requestId?: unknown;
    agentId?: unknown;
    conversationKey?: unknown;
    eventId?: unknown;
    runId?: unknown;
    afterCursor?: unknown;
  };

  return (
    record.type === "attach" &&
    typeof record.requestId === "string" &&
    record.requestId.length > 0 &&
    typeof record.agentId === "string" &&
    SUBJECT_TOKEN.test(record.agentId) &&
    typeof record.conversationKey === "string" &&
    record.conversationKey.length > 0 &&
    typeof record.eventId === "string" &&
    record.eventId.length > 0 &&
    typeof record.runId === "string" &&
    record.runId.length > 0 &&
    (record.afterCursor === undefined || typeof record.afterCursor === "string")
  );
}

function isControlMessage(
  value: object,
): value is WebSocketClientControlMessage {
  const record = value as {
    type?: unknown;
    requestId?: unknown;
    eventId?: unknown;
    mode?: unknown;
  };

  return (
    record.type === "control" &&
    typeof record.requestId === "string" &&
    record.requestId.length > 0 &&
    typeof record.eventId === "string" &&
    record.eventId.length > 0 &&
    (record.mode === undefined || isIngressMode(record.mode)) &&
    hasEventInput(value)
  );
}

function isExecuteMessage(
  value: object,
): value is WebSocketClientExecuteMessage {
  const record = value as { type?: unknown; agentId?: unknown; mode?: unknown };

  return (
    record.type === "execute" &&
    typeof record.agentId === "string" &&
    SUBJECT_TOKEN.test(record.agentId.trim()) &&
    (record.mode === undefined || isIngressMode(record.mode)) &&
    (hasEventInput(value) || hasAnswerInput(value))
  );
}

function isIngressMode(
  value: unknown,
): value is "reject" | "followup" | "collect" | "steer" {
  return (
    value === "reject" ||
    value === "followup" ||
    value === "collect" ||
    value === "steer"
  );
}

function isIngressStatus(value: unknown): value is IngressStatus {
  return typeof value === "string" && Object.hasOwn(INGRESS_STATUSES, value);
}
