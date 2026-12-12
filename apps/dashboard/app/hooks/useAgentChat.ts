"use client";

import {
  agentEndpointPath,
  resolveCoreEndpoint,
  type CoreEndpoint,
} from "@/app/lib/coreEndpoint";
import type { DockAnswer, DockTracePart } from "@/app/lib/dockTrace";
import { STREAM_COMMIT_MS } from "@/app/lib/perfReport";
import { startTransition, useCallback, useEffect, useState } from "react";
import {
  readSseStream,
  type AgentStreamPart,
} from "../../../../packages/broods/src/stream";
import type {
  PendingQuestion,
  QuestionAnswer,
  WebSocketOutputMessage,
  WebSocketStreamMessage,
} from "../../../../packages/broods/src/websocket-contracts";

const WEBSOCKET_CONNECT_TIMEOUT_MS = 2000;
const EMPTY_CHAT: ChatSnapshot = {
  error: null,
  messages: [],
  pendingQuestions: [],
  status: "ready",
};

// One chat per agent for the browser session: closing the panel keeps it, and its turn runs on.
const CHATS = new Map<string, ChatEntry>();
// Tool outputs can hold screenshots, so only the most recent idle chats stay in memory.
const MAX_CHATS = 20;

type ChatStatus = "ready" | "streaming" | "error";

export interface ChatMessage {
  /** When the answer text began after its last step, or the turn ended: the trace folds. */
  answeredAt?: number;
  id: string;
  role: "assistant" | "user";
  startedAt?: number;
  /** This turn's task id: Tracing's `task:` search finds its run by it. */
  taskId?: string;
  text: string;
  /** Reasoning and tool steps, in stream order. */
  trace: readonly DockTracePart[];
}

interface ChatSnapshot {
  error: Error | null;
  messages: readonly ChatMessage[];
  pendingQuestions: PendingQuestion[];
  status: ChatStatus;
}

interface ChatEntry {
  controller: AbortController | null;
  // `urgent` false: a stream update, rendered as a transition so React yields between blocks.
  listeners: Set<(urgent: boolean) => void>;
  sessionId?: string;
  snapshot: ChatSnapshot;
}

interface ChatTarget {
  agentId: string;
  apiKey: string;
  endpointId: string;
  projectSlug?: string;
  stageSlug?: string;
}

export interface AgentChat extends ChatSnapshot {
  answerQuestions: (answers: QuestionAnswer[]) => Promise<void>;
  resetChat: () => void;
  sendMessage: (text: string) => Promise<void>;
}

type WsServerMessage =
  | { type: "meta"; sessionId: string; taskId: string }
  | Extract<WebSocketStreamMessage, { type: "question-request" }>
  | { type: "done" }
  | { type: "error"; error: string; status?: number };

type WebSocketStreamResult = {
  stream: ReadableStream<Uint8Array>;
};

type HttpStreamResult = {
  stream: ReadableStream<Uint8Array>;
  sessionId?: string;
  taskId: string;
};

export function useAgentChat(target: ChatTarget): AgentChat {
  const entry = chatEntry(`${target.endpointId}/${target.agentId}`);
  const [view, setView] = useState({ entry: entry, snapshot: entry.snapshot });
  if (view.entry !== entry) {
    setView({ entry: entry, snapshot: entry.snapshot });
  }
  const snapshot = view.entry === entry ? view.snapshot : entry.snapshot;

  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- subscribes to the chat store
  useEffect(() => {
    const sync = (): void =>
      setView((prev) =>
        prev.entry === entry && prev.snapshot === entry.snapshot
          ? prev
          : { entry: entry, snapshot: entry.snapshot },
      );
    const listener = (urgent: boolean): void => {
      if (urgent) sync();
      else startTransition(sync);
    };
    entry.listeners.add(listener);
    sync();

    return () => {
      entry.listeners.delete(listener);
    };
  }, [entry]);

  const { agentId, apiKey, endpointId, projectSlug, stageSlug } = target;
  const send = useCallback(
    (userText: string, answers?: QuestionAnswer[]): Promise<void> =>
      runTurn(
        entry,
        {
          agentId: agentId,
          apiKey: apiKey,
          endpointId: endpointId,
          projectSlug: projectSlug,
          stageSlug: stageSlug,
        },
        userText,
        answers,
      ),
    [entry, agentId, apiKey, endpointId, projectSlug, stageSlug],
  );

  const sendMessage = useCallback(
    async (text: string): Promise<void> => {
      const trimmed = text.trim();
      if (!trimmed) return;
      await send(trimmed);
    },
    [send],
  );

  const answerQuestions = useCallback(
    async (answers: QuestionAnswer[]): Promise<void> => {
      if (answers.length === 0) return;
      await send(
        answerTranscript(entry.snapshot.pendingQuestions, answers),
        answers,
      );
    },
    [entry, send],
  );

  const resetChat = useCallback((): void => {
    entry.controller?.abort();
    entry.sessionId = undefined;
    patchChat(entry, () => EMPTY_CHAT);
  }, [entry]);

  return {
    ...snapshot,
    answerQuestions: answerQuestions,
    resetChat: resetChat,
    sendMessage: sendMessage,
  };
}

/** Folds core's SSE body (AI SDK stream parts) into the reply, reporting each visible change. */
export async function readAgentAnswer(
  body: ReadableStream<Uint8Array>,
  onAnswer: (answer: DockAnswer) => void,
): Promise<DockAnswer> {
  const { answerStep } = await loadTrace();
  let answer: DockAnswer = { text: "", trace: [] };
  for await (const data of readSseStream(body)) {
    const part = JSON.parse(data) as AgentStreamPart;
    if (part.type === "error") {
      throw new Error(
        typeof part.error === "string" ? part.error : "The agent run failed.",
      );
    }
    if (part.type === "structured-output") continue;
    const next = answerStep(answer, part, Date.now());
    if (next.text === answer.text && next.trace === answer.trace) continue;
    answer = next;
    if (answer.text.trim() || answer.trace.length > 0) onAnswer(answer);
  }

  return answer;
}

/** Starts loading the stream fold on intent to send, so its chunk is not parsed mid-stream. */
export function warmAgentChat(): void {
  void loadTrace();
}

// With `answers`, `userText` is only their transcript line.
async function runTurn(
  entry: ChatEntry,
  target: ChatTarget,
  userText: string,
  answers?: QuestionAnswer[],
): Promise<void> {
  entry.controller?.abort();
  const controller = new AbortController();
  entry.controller = controller;
  const replyId = crypto.randomUUID();
  const startedAt = Date.now();
  patchChat(entry, (chat) => ({
    error: null,
    messages: [
      ...chat.messages,
      { id: crypto.randomUUID(), role: "user", text: userText, trace: [] },
    ],
    pendingQuestions: [],
    status: "streaming",
  }));

  // A model streams far more parts than a reader can see: hold the latest answer and commit it
  // once per window. The stream's end commits at once.
  let answer: DockAnswer | null = null;
  let answeredAt: number | undefined;
  let changed = false;
  // An answer resumes the asking turn's task under an id the trace never shows, so it links there.
  let taskId: string | undefined = answers
    ? entry.snapshot.messages.findLast((m) => m.role === "assistant")?.taskId
    : undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const commit = (urgent: boolean): void => {
    timer = undefined;
    // An aborted turn's transcript now belongs to a reset or a newer turn.
    if (!answer || !changed || controller.signal.aborted) return;
    changed = false;
    const reply: ChatMessage = {
      answeredAt: answeredAt,
      id: replyId,
      role: "assistant",
      startedAt: startedAt,
      taskId: taskId,
      text: answer.text,
      trace: answer.trace,
    };
    patchChat(
      entry,
      (chat) => ({ messages: withReply(chat.messages, reply) }),
      urgent,
    );
  };

  const core = resolveCoreEndpoint();
  try {
    if (!core.ok) throw new Error(core.message);
    const body = await openAgentStream(
      entry,
      target,
      core,
      userText,
      answers,
      controller.signal,
      (id) => {
        if (!answers) taskId = id;
      },
    );
    try {
      await readAgentAnswer(body, (next) => {
        // Text after a new step means the agent went back to work: the answer starts again.
        answeredAt =
          next.text.trim() && next.trace.length === answer?.trace.length
            ? (answeredAt ?? Date.now())
            : undefined;
        answer = next;
        changed = true;
        timer ??= setTimeout(() => commit(false), STREAM_COMMIT_MS);
      });
    } finally {
      clearTimeout(timer);
      if (answeredAt === undefined) {
        answeredAt = Date.now();
        changed = true;
      }
      commit(true);
    }
    // An aborted turn's status now belongs to a reset or a newer turn.
    if (!controller.signal.aborted)
      patchChat(entry, () => ({ status: "ready" }));
  } catch (err) {
    if (controller.signal.aborted) return;
    const message =
      err instanceof TypeError && err.message === "Failed to fetch" && core.ok
        ? `Cannot reach the agent service at ${core.httpBaseUrl}. Is it running?`
        : err instanceof Error
          ? err.message
          : String(err);
    patchChat(entry, () => ({ error: new Error(message), status: "error" }));
  }
}

// The WebSocket first; core answers `answers` over HTTP with JSON, not a stream to follow.
async function openAgentStream(
  entry: ChatEntry,
  target: ChatTarget,
  core: Extract<CoreEndpoint, { ok: true }>,
  userText: string,
  answers: QuestionAnswer[] | undefined,
  signal: AbortSignal,
  onTask: (taskId: string) => void,
): Promise<ReadableStream<Uint8Array>> {
  if (typeof window !== "undefined" && "WebSocket" in window) {
    try {
      const result = await startWebSocketSseStream({
        ...target,
        websocketBaseUrl: core.websocketBaseUrl,
        message: userText,
        answers: answers,
        sessionId: entry.sessionId,
        signal: signal,
        onMeta: ({ sessionId, taskId }) => {
          entry.sessionId = sessionId;
          onTask(taskId);
        },
        onQuestions: (questions) => {
          patchChat(entry, () => ({ pendingQuestions: questions }));
        },
      });

      return result.stream;
    } catch (error) {
      if ((error as Error).name === "AbortError") throw error;
    }
  }
  if (answers) {
    throw new Error("Answering a question needs the WebSocket stream.");
  }
  const result = await startHttpSseStream({
    ...target,
    baseUrl: core.httpBaseUrl,
    message: userText,
    sessionId: entry.sessionId,
    signal: signal,
  });
  if (result.sessionId) entry.sessionId = result.sessionId;
  onTask(result.taskId);

  return result.stream;
}

function answerTranscript(
  pending: PendingQuestion[],
  answers: QuestionAnswer[],
): string {
  const headers = new Map(
    pending.flatMap((prompt) =>
      prompt.questions.map((question) => [question.id, question.header]),
    ),
  );

  return answers
    .flatMap((answer) =>
      Object.entries(answer.answers).map(
        ([questionId, labels]) =>
          `${headers.get(questionId) ?? questionId}: ${labels.join(", ")}`,
      ),
    )
    .join("\n");
}

async function startHttpSseStream(options: {
  endpointId: string;
  agentId: string;
  apiKey: string;
  baseUrl: string;
  projectSlug?: string;
  stageSlug?: string;
  message: string;
  sessionId?: string;
  signal: AbortSignal;
}): Promise<HttpStreamResult> {
  const {
    endpointId,
    agentId,
    apiKey,
    baseUrl,
    projectSlug,
    stageSlug,
    message,
    sessionId,
    signal,
  } = options;

  const endpointUrl = `${baseUrl.replace(/\/+$/, "")}${agentEndpointPath({
    endpointId: endpointId,
    projectSlug: projectSlug,
    stageSlug: stageSlug,
  })}`;
  const conversationKey = sessionId || `chat-${crypto.randomUUID()}`;
  const eventId = `evt-${crypto.randomUUID()}`;

  const response = await fetch(endpointUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      agentId: agentId,
      eventId: eventId,
      conversationKey: conversationKey,
      events: [
        {
          role: "user",
          content: [{ type: "text", text: message }],
        },
      ],
      stream: true,
    }),
    signal: signal,
  });

  if (!response.ok) {
    const responseBody = (await response.json().catch(() => ({}))) as {
      error?: { message?: string };
    };
    throw new Error(
      responseBody.error?.message ??
        `HTTP stream request failed with status ${response.status}.`,
    );
  }

  if (!response.body) {
    throw new Error("Response body is empty");
  }

  return {
    stream: response.body,
    sessionId: conversationKey,
    taskId: eventId,
  };
}

async function startWebSocketSseStream(options: {
  endpointId: string;
  agentId: string;
  apiKey: string;
  websocketBaseUrl: string;
  projectSlug?: string;
  stageSlug?: string;
  message: string;
  answers?: QuestionAnswer[];
  sessionId?: string;
  signal: AbortSignal;
  onMeta: (meta: { sessionId: string; taskId: string }) => void;
  onQuestions: (questions: PendingQuestion[]) => void;
}): Promise<WebSocketStreamResult> {
  const {
    endpointId,
    agentId,
    apiKey,
    websocketBaseUrl,
    projectSlug,
    stageSlug,
    message,
    answers,
    sessionId,
    signal,
    onMeta,
    onQuestions,
  } = options;

  const wsUrl = `${websocketBaseUrl}${agentEndpointPath({
    endpointId: endpointId,
    projectSlug: projectSlug,
    stageSlug: stageSlug,
  })}/ws`;

  // The token rides the subprotocol list, never the URL, to stay out of access logs; the
  // gateway selects `broods.v1` to complete the handshake.
  const socket = new WebSocket(wsUrl, ["broods.v1", `broods.token.${apiKey}`]);
  const encoder = new TextEncoder();

  let streamController: ReadableStreamDefaultController<Uint8Array> | null =
    null;
  let opened = false;
  let settled = false;

  const stream = new ReadableStream<Uint8Array>({
    start: function (controller) {
      streamController = controller;
    },
    // A browser WebSocket ignores close() once it is closing or closed.
    cancel: function () {
      socket.close(1000, "cancelled");
    },
  });

  return await new Promise<WebSocketStreamResult>((resolve, reject) => {
    const fail = (error: Error): void => {
      if (!settled) {
        settled = true;
        reject(error);
      } else if (streamController) {
        streamController.error(error);
        streamController = null;
      }

      socket.close(1000, "error");
    };

    const finishStream = (): void => {
      if (streamController) {
        streamController.close();
        streamController = null;
      }
      socket.close(1000, "done");
    };

    const onAbort = (): void => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "cancel" }));
      }
      socket.close(1000, "aborted");
      if (streamController) {
        streamController.error(new DOMException("Aborted", "AbortError"));
        streamController = null;
      }
    };

    signal.addEventListener("abort", onAbort, { once: true });

    const timeoutId = window.setTimeout(() => {
      if (!opened) {
        fail(new Error("WebSocket connection timeout."));
      }
    }, WEBSOCKET_CONNECT_TIMEOUT_MS);

    socket.onopen = () => {
      opened = true;
      window.clearTimeout(timeoutId);

      if (signal.aborted) {
        onAbort();

        return;
      }

      socket.send(
        JSON.stringify({
          type: "execute",
          ...(answers ? { answers: answers } : { input: message }),
          agentId: agentId,
          sessionId: sessionId,
        }),
      );

      if (!settled) {
        settled = true;
        resolve({
          stream: stream,
        });
      }
    };

    socket.onmessage = (event) => {
      if (typeof event.data !== "string") {
        return;
      }

      let payload: WsServerMessage;
      try {
        // The gateway wraps every stream frame in a durable output envelope.
        const frame = JSON.parse(event.data) as
          | WsServerMessage
          | WebSocketOutputMessage;
        payload =
          frame.type === "output" ? (frame.data as WsServerMessage) : frame;
      } catch {
        return;
      }

      if (payload.type === "meta") {
        onMeta({
          sessionId: payload.sessionId,
          taskId: payload.taskId,
        });

        return;
      }

      if (payload.type === "question-request") {
        onQuestions(payload.questions);

        return;
      }

      if (payload.type === "done") {
        finishStream();

        return;
      }

      if (payload.type === "error") {
        fail(new Error(payload.error || "WebSocket stream error."));

        return;
      }

      // Anything else is an AI SDK stream part, re-framed as the HTTP body's SSE; the fold
      // downstream skips what it does not draw, such as the gateway's ack and status frames.
      streamController?.enqueue(
        encoder.encode(`data: ${JSON.stringify(payload)}\n\n`),
      );
    };

    socket.onerror = () => {
      fail(new Error("WebSocket transport error."));
    };

    socket.onclose = (event) => {
      signal.removeEventListener("abort", onAbort);
      window.clearTimeout(timeoutId);

      if (!opened) {
        fail(new Error(event.reason || "WebSocket closed before opening."));

        return;
      }

      if (streamController) {
        if (event.code === 1000 || signal.aborted) {
          streamController.close();
        } else {
          streamController.error(
            new Error(event.reason || "WebSocket connection closed."),
          );
        }
        streamController = null;
      }
    };
  });
}

function chatEntry(key: string): ChatEntry {
  const held = CHATS.get(key);
  if (held) return held;
  const entry: ChatEntry = {
    controller: null,
    listeners: new Set(),
    snapshot: EMPTY_CHAT,
  };
  for (const [oldKey, old] of CHATS) {
    if (CHATS.size < MAX_CHATS) break;
    if (old.listeners.size === 0 && old.snapshot.status !== "streaming") {
      CHATS.delete(oldKey);
    }
  }
  CHATS.set(key, entry);

  return entry;
}

// Lazy: the trace helpers bring zod, so they load on intent to send, not with the tab.
function loadTrace(): Promise<typeof import("@/app/lib/dockTrace")> {
  return import("@/app/lib/dockTrace");
}

function patchChat(
  entry: ChatEntry,
  patch: (chat: ChatSnapshot) => Partial<ChatSnapshot>,
  urgent = true,
): void {
  entry.snapshot = { ...entry.snapshot, ...patch(entry.snapshot) };
  for (const listener of entry.listeners) listener(urgent);
}

function withReply(
  messages: readonly ChatMessage[],
  reply: ChatMessage,
): readonly ChatMessage[] {
  return messages.at(-1)?.id === reply.id
    ? [...messages.slice(0, -1), reply]
    : [...messages, reply];
}
