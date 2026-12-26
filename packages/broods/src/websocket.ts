import { headerCredential } from "./credential.ts";
import { DEFAULT_CORE_BASE_URL, normalizeHttpServiceUrl } from "./client.ts";
import type { AgentReference } from "./client.ts";
import { BroodsApiError } from "./api-error.ts";
import { stripTrailingSlash } from "./config.ts";
import { USER_TOKEN_SUBPROTOCOL_PREFIX } from "../../convex/model/userToken.ts";
import { loadBroodsRuntimeConfig } from "./runtime-config.ts";
import {
  resolveRunEvents,
  type AgentRunEventInput,
  type AgentRunOverrides,
} from "./run-input.ts";
import type {
  AgentRunAnswerInput,
  WebSocketClientAttachMessage,
  WebSocketClientControlMessage,
  WebSocketOutputMessage,
  WebSocketServerMessage,
} from "./websocket-contracts.ts";

const DEFAULT_CONNECT_TIMEOUT_MS = 2000;
const WS_CONNECTING = 0;
const WS_OPEN = 1;

export type WebSocketRunInput = {
  agent?: AgentReference;
  agentId?: string;
  endpointId?: string;
  sessionId?: string;
  eventId?: string;
  projectSlug?: string;
  stageSlug?: string;
  signal?: AbortSignal;
  /** Defaults to "steer": join the live run at its next step boundary. */
  mode?: "reject" | "followup" | "collect" | "steer";
  idempotencyKey?: string;
  /** This socket's user token, over the client's `userToken`. */
  userToken?: string;
} & (AgentRunEventInput | AgentRunAnswerInput) &
  AgentRunOverrides;

export type WebSocketAttachInput = Omit<
  WebSocketClientAttachMessage,
  "type"
> & {
  endpointId?: string;
  agent?: AgentReference;
  projectSlug?: string;
  stageSlug?: string;
  signal?: AbortSignal;
  /** This socket's user token, over the client's `userToken`. */
  userToken?: string;
};

export interface WebSocketHandlers {
  /**
   * Every server message with output envelopes unwrapped: a stream part arrives as itself
   * (`message.type === "text-delta"`), never under `data`. `onOutput` gets the cursor.
   */
  onMessage?(message: WebSocketServerMessage): void;
  onOutput?(output: WebSocketOutputMessage): void;
  onMeta?(meta: Extract<WebSocketServerMessage, { type: "meta" }>): void;
  onDone?(): void;
  onError?(error: Error): void;
}

export interface WebSocketSubscription {
  readonly url: string;
  sendControl(message: Omit<WebSocketClientControlMessage, "type">): void;
  close(code?: number, reason?: string): void;
}

export interface BroodsWebSocketClientOptions {
  /** Base URL of the core service. Use `https://...`; the client converts it to `wss://...`. */
  baseUrl?: string;
  /** Hostname or URL of the core service, e.g. `gateway.broods.app`; `https://` is added. */
  host?: string;
  /** Runtime key sent as the WebSocket token. Defaults to BROODS_API_KEY (env or .env files). */
  apiKey?: string;
  /**
   * The signed-in user's token from `signUserToken`; an agent that requires one refuses the
   * runtime key without it. Tokens are short-lived: a long-lived client passes a fresh one
   * per run as the input's `userToken` instead.
   */
  userToken?: string;
  WebSocket?: WebSocketConstructorLike;
  connectTimeoutMs?: number;
}

export interface WebSocketConstructorLike {
  new (url: string, protocols?: string[]): WebSocketLike;
}

export interface WebSocketLike {
  readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export class BroodsWebSocketClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly userToken?: string;
  private readonly WebSocketImpl?: WebSocketConstructorLike;
  private readonly connectTimeoutMs: number;

  constructor(options: BroodsWebSocketClientOptions = {}) {
    loadBroodsRuntimeConfig();
    this.baseUrl = normalizeWebSocketServiceUrl(
      options.baseUrl ||
        options.host ||
        process.env.BROODS_BASE_URL ||
        process.env.BROODS_HOST ||
        DEFAULT_CORE_BASE_URL,
    );
    this.apiKey = headerCredential(
      options.apiKey || process.env.BROODS_API_KEY || "",
    );
    if (!this.apiKey)
      throw new Error(
        "BroodsWebSocketClient requires apiKey or BROODS_API_KEY.",
      );
    this.userToken = options.userToken;
    this.WebSocketImpl = options.WebSocket;
    this.connectTimeoutMs =
      options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  }

  subscribe(
    input: WebSocketRunInput,
    handlers: WebSocketHandlers = {},
  ): WebSocketSubscription {
    const WebSocketImpl = this.resolveWebSocket();
    const url = this.buildUrl(input);
    const agentId = resolveAgentId(input);
    const accessError = webSocketAccessError(this.baseUrl);
    const socket = new WebSocketImpl(
      url,
      webSocketSubprotocols(this.apiKey, input.userToken ?? this.userToken),
    );
    let opened = false;
    let closed = false;
    const timeout = setTimeout((): void => {
      if (!opened) fail(accessError);
    }, this.connectTimeoutMs);

    const close = (code = 1000, reason = "client closed"): void => {
      if (closed) return;
      closed = true;
      clearTimeout(timeout);
      input.signal?.removeEventListener("abort", onAbort);
      if (
        socket.readyState === WS_OPEN ||
        socket.readyState === WS_CONNECTING
      ) {
        socket.close(code, reason);
      }
    };

    const fail = (error: Error): void => {
      if (closed) return;
      handlers.onError?.(error);
      close(1000, "websocket error");
    };

    const finish = (): void => {
      if (closed) return;
      handlers.onDone?.();
      close(1000, "done");
    };

    const onAbort = (): void => {
      if (socket.readyState === WS_OPEN) {
        socket.send(JSON.stringify({ type: "cancel" }));
      }
      fail(new Error("WebSocket run aborted."));
    };

    input.signal?.addEventListener("abort", onAbort, { once: true });

    socket.onopen = (): void => {
      opened = true;
      clearTimeout(timeout);
      if (input.signal?.aborted) {
        onAbort();

        return;
      }

      socket.send(
        JSON.stringify({
          type: "execute",
          agentId: agentId,
          ...(input.answers
            ? { answers: input.answers }
            : { events: resolveRunEvents(input) }),
          sessionId: input.sessionId,
          ...(input.eventId !== undefined ? { eventId: input.eventId } : {}),
          ...(input.mode !== undefined ? { mode: input.mode } : {}),
          ...(input.idempotencyKey !== undefined
            ? { idempotencyKey: input.idempotencyKey }
            : {}),
          ...(input.system !== undefined ? { system: input.system } : {}),
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.tools !== undefined ? { tools: input.tools } : {}),
        }),
      );
    };

    socket.onmessage = (event): void => {
      if (closed || typeof event.data !== "string") return;
      const payload = parseServerMessage(event.data);
      if (!payload) return;

      const effective = unwrapServerMessage(payload, handlers);
      // A handler may close this subscription; nothing is delivered after.
      if (closed) return;
      handlers.onMessage?.(effective);
      if (closed) return;

      switch (effective.type) {
        case "meta":
          handlers.onMeta?.(
            effective as Extract<WebSocketServerMessage, { type: "meta" }>,
          );
          break;
        case "done":
          finish();
          break;
        case "error":
          fail(wireError(effective));
          break;
      }
    };

    socket.onerror = (): void => {
      fail(accessError);
    };

    socket.onclose = (event): void => {
      clearTimeout(timeout);
      input.signal?.removeEventListener("abort", onAbort);
      if (closed || event.code === 1000) return;
      fail(new Error(event.reason || "WebSocket connection closed."));
    };

    return {
      url: url,
      sendControl: function (message): void {
        if (socket.readyState !== WS_OPEN)
          throw new Error("WebSocket is not open");
        socket.send(JSON.stringify({ type: "control", ...message }));
      },
      close: close,
    };
  }

  /** Attach to a previously started event and replay from an exclusive cursor. */
  attach(
    input: WebSocketAttachInput,
    handlers: WebSocketHandlers = {},
  ): WebSocketSubscription {
    const WebSocketImpl = this.resolveWebSocket();
    const url = this.buildUrl(input);
    const socket = new WebSocketImpl(
      url,
      webSocketSubprotocols(this.apiKey, input.userToken ?? this.userToken),
    );
    let closed = false;
    const close = (code = 1000, reason = "client closed"): void => {
      if (closed) return;
      closed = true;
      input.signal?.removeEventListener("abort", onAbort);
      if (socket.readyState === WS_OPEN || socket.readyState === WS_CONNECTING)
        socket.close(code, reason);
    };
    // Aborting detaches this view only; the durable run keeps going.
    const onAbort = (): void => {
      close(1000, "aborted");
      handlers.onError?.(new Error("WebSocket attach aborted."));
    };
    if (input.signal?.aborted) onAbort();
    else input.signal?.addEventListener("abort", onAbort, { once: true });
    socket.onopen = (): void => {
      if (closed) return;
      socket.send(
        JSON.stringify({
          type: "attach",
          ...input,
          signal: undefined,
          agent: undefined,
          userToken: undefined,
        }),
      );
    };
    socket.onmessage = (event): void => {
      if (closed || typeof event.data !== "string") return;
      const payload = parseServerMessage(event.data);
      if (!payload) return;
      const effective = unwrapServerMessage(payload, handlers);
      // A handler may abort or close this view; nothing is delivered after.
      if (closed) return;
      handlers.onMessage?.(effective);
      if (closed) return;
      if (effective.type === "done") {
        close(1000, "done");
        handlers.onDone?.();
      }
      if (effective.type === "replay_unavailable") {
        const unavailable = effective as Extract<
          WebSocketServerMessage,
          { type: "replay_unavailable" }
        >;
        close(1000, "replay unavailable");
        handlers.onError?.(
          new Error(
            `Cannot replay ${unavailable.eventId}: the run is ${unavailable.status}.` +
              (unavailable.statusUrl
                ? ` Read it from ${unavailable.statusUrl}.`
                : ""),
          ),
        );
      }
      if (effective.type === "error") {
        close(1000, "websocket error");
        handlers.onError?.(wireError(effective));
      }
    };
    // The abnormal close that follows a socket error is reported once, here.
    socket.onerror = (): void => {
      if (closed) return;
      close(1000, "websocket error");
      handlers.onError?.(webSocketAccessError(this.baseUrl));
    };
    socket.onclose = (event): void => {
      input.signal?.removeEventListener("abort", onAbort);
      if (!closed && event.code !== 1000)
        handlers.onError?.(
          new Error(event.reason || "WebSocket connection closed."),
        );
    };

    return {
      url: url,
      sendControl: function (message): void {
        if (socket.readyState !== WS_OPEN)
          throw new Error("WebSocket is not open");
        socket.send(JSON.stringify({ type: "control", ...message }));
      },
      close: close,
    };
  }

  async *stream(
    input: WebSocketRunInput,
  ): AsyncGenerator<WebSocketServerMessage> {
    const queue: WebSocketServerMessage[] = [];
    let done = false;
    let error: Error | null = null;
    let wake: (() => void) | null = null;

    const wakeReader = (): void => {
      wake?.();
      wake = null;
    };

    const subscription = this.subscribe(input, {
      onMessage: function (message): void {
        queue.push(message);
        wakeReader();
      },
      onDone: function (): void {
        done = true;
        wakeReader();
      },
      onError: function (nextError): void {
        error = nextError;
        wakeReader();
      },
    });

    try {
      while (true) {
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        if (error) throw error;
        if (done) return;
        await new Promise<void>((resolve): void => {
          wake = resolve;
        });
      }
    } finally {
      subscription.close();
    }
  }

  buildUrl(
    input: Pick<
      WebSocketRunInput,
      "agent" | "endpointId" | "projectSlug" | "stageSlug"
    >,
  ): string {
    const endpointId = resolveEndpointId(input);
    const projectSlug = input.projectSlug ?? input.agent?.projectSlug;
    const stageSlug = input.stageSlug ?? input.agent?.stageSlug;
    const scopePrefix =
      projectSlug && stageSlug
        ? `/projects/${encodeURIComponent(projectSlug)}` +
          `/stages/${encodeURIComponent(stageSlug)}`
        : "";
    const wsBaseUrl = toWebSocketBaseUrl(this.baseUrl);

    return `${wsBaseUrl}/v1${scopePrefix}/agents/${encodeURIComponent(endpointId)}/ws`;
  }

  private resolveWebSocket(): WebSocketConstructorLike {
    const WebSocketImpl =
      this.WebSocketImpl ??
      (globalThis as { WebSocket?: WebSocketConstructorLike }).WebSocket;
    if (!WebSocketImpl) {
      throw new Error(
        "WebSocket is not available. Pass a WebSocket implementation in BroodsWebSocketClient options.",
      );
    }

    return WebSocketImpl;
  }
}

export function toWebSocketBaseUrl(url: string): string {
  const parsed = new URL(normalizeWebSocketServiceUrl(url));
  if (parsed.protocol === "https:") parsed.protocol = "wss:";
  if (parsed.protocol === "http:") parsed.protocol = "ws:";

  return stripTrailingSlash(parsed.toString());
}

// Credentials ride in `Sec-WebSocket-Protocol`, never the URL, so they stay out of proxy and
// access logs. The gateway answers `broods.v1`, which completes the subprotocol handshake.
export function webSocketSubprotocols(
  apiKey: string,
  userToken?: string,
): string[] {
  const token = headerCredential(userToken);

  return [
    "broods.v1",
    `broods.token.${apiKey}`,
    ...(token ? [`${USER_TOKEN_SUBPROTOCOL_PREFIX}${token}`] : []),
  ];
}

export { BroodsWebSocketClient as WebSocketClient };
export { BroodsWebSocketClient as WebsocketClient };

function formatWireError(error: unknown): string {
  if (typeof error === "string") return error;
  if (
    error &&
    typeof error === "object" &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }

  return error === undefined
    ? "WebSocket stream error."
    : JSON.stringify(error);
}

// The gateway adds core's HTTP status, and its code, when core refused the run before it started.
function wireError(frame: {
  type: string;
  error?: unknown;
  status?: unknown;
}): Error {
  return typeof frame.status === "number"
    ? new BroodsApiError(
        `Run failed: ${frame.status}`,
        frame.status,
        JSON.stringify(frame),
      )
    : new Error(formatWireError(frame.error));
}

function normalizeWebSocketServiceUrl(value: string): string {
  const trimmed = value.trim();
  if (/^wss?:\/\//.test(trimmed)) return stripTrailingSlash(trimmed);

  return normalizeHttpServiceUrl(trimmed);
}

function parseServerMessage(data: string): WebSocketServerMessage | null {
  try {
    const value = JSON.parse(data) as WebSocketServerMessage;

    return typeof value === "object" &&
      value !== null &&
      typeof value.type === "string"
      ? value
      : null;
  } catch {
    return null;
  }
}

function resolveAgentId(
  input: Pick<WebSocketRunInput, "agent" | "agentId" | "endpointId">,
): string {
  const agentId = input.agentId ?? input.agent?.id ?? input.endpointId;
  if (!agentId) {
    throw new Error("WebSocket run requires agent, agentId, or endpointId.");
  }

  return agentId;
}

function resolveEndpointId(
  input: Pick<WebSocketRunInput, "agent" | "endpointId">,
): string {
  const endpointId =
    input.endpointId ?? input.agent?.endpointId ?? input.agent?.id;
  if (!endpointId) {
    throw new Error("WebSocket run requires agent or endpointId.");
  }

  return endpointId;
}

function unwrapServerMessage(
  payload: WebSocketServerMessage,
  handlers: WebSocketHandlers,
): WebSocketServerMessage {
  if (payload.type !== "output") return payload;
  const output = payload as WebSocketOutputMessage;
  handlers.onOutput?.(output);

  return output.data as WebSocketServerMessage;
}

function webSocketAccessError(baseUrl: string): Error {
  return new Error(`Cannot access the WebSocket service at ${baseUrl}.`);
}
