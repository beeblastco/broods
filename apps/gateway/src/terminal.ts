import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { pipeline } from "node:stream";
import { NatsError as NatsTcpError } from "nats";
import {
  Empty,
  NatsError,
  StorageType,
  type KV,
  type NatsConnection,
} from "nats.ws";
import {
  openTerminalTicket,
  TERMINAL_TICKET_TTL_MS,
  type TerminalTicket,
} from "../../core/src/shared/terminal-ticket.ts";
import {
  MACHINE_CLOSE,
  MACHINE_MAX_FRAME_BYTES,
} from "../../core/src/shared/machine-socket.ts";
import { publicHostAddress } from "../../core/src/shared/http.ts";
import { natsNames } from "../../core/src/shared/nats.ts";
import type { RateLimiter } from "./rate-limiter.ts";
import { VIA_GATEWAY_HEADER } from "../../../packages/convex/model/serviceBridge.ts";

export const MAX_PENDING_TERMINAL_BYTES = 64 * 1024;
// Two of the largest machine frames, so one still in flight never trips it.
const MAX_UPSTREAM_BUFFERED_BYTES = 2 * MACHINE_MAX_FRAME_BYTES;
const KV_KEY_EXISTS = 10071;
const PINNED_PROXY_UNUSED_MS = 30_000;

export type TerminalGatewayData = {
  kind: "terminal";
  ticket: TerminalTicket | null;
};

export type MachineGatewayData = {
  kind: "machine";
  authFailureLimiter: RateLimiter;
  ip: string;
  ticket: Pick<
    TerminalTicket,
    "url" | "authorization" | "authorizationHeader" | "customHost"
  >;
};

export type RelayGatewayData = MachineGatewayData | TerminalGatewayData;

export interface SpentTickets {
  spend(token: string): Promise<boolean>;
  release(token: string): Promise<void>;
}

// A refused HTTP upgrade reaches the browser as a bare 1006, so the rejection rides the socket.
export const TERMINAL_TICKET_REJECTED = {
  code: 4401,
  reason: "Invalid, expired or already used terminal ticket",
} as const;

type TerminalSocketState = {
  upstream: WebSocket | null;
  pending: (string | Uint8Array<ArrayBuffer>)[];
  pendingBytes: number;
};

const terminalState = new WeakMap<
  Bun.ServerWebSocket<RelayGatewayData>,
  TerminalSocketState
>();

export function openTerminalTicketWithSecrets(
  token: string,
  secrets: string[],
): TerminalTicket | null {
  if (!token.trim()) return null;

  for (const secret of secrets) {
    const ticket = openTerminalTicket(token, secret);
    if (ticket) return ticket;
  }

  return null;
}

// Shared by replicas and kept across restarts, so a ticket copied from a log opens one shell.
export function natsSpentTickets(
  connection: () => Promise<NatsConnection>,
): SpentTickets {
  let cachedConn: NatsConnection | null = null;
  let cachedBucketName: string | null = null;
  let cachedKv: Promise<KV> | null = null;

  async function bucket(): Promise<KV> {
    const conn = await connection();
    const bucketName = natsNames().spentTicketBucket;
    if (cachedKv && cachedConn === conn && cachedBucketName === bucketName) {
      return cachedKv;
    }
    const opening = conn.jetstream().views.kv(bucketName, {
      history: 1,
      storage: StorageType.File,
      ttl: TERMINAL_TICKET_TTL_MS,
    });
    cachedConn = conn;
    cachedBucketName = bucketName;
    cachedKv = opening;
    opening.catch(() => {
      if (cachedKv === opening) cachedKv = null;
    });

    return opening;
  }

  return {
    spend: async function (token: string): Promise<boolean> {
      try {
        await (await bucket()).create(spentTicketKey(token), Empty);

        return true;
      } catch (error: unknown) {
        // `connectNats` dials `nats://` with the TCP client, whose errors are their own class.
        if (
          (error instanceof NatsError || error instanceof NatsTcpError) &&
          error.api_error?.err_code === KV_KEY_EXISTS
        ) {
          return false;
        }
        throw error;
      }
    },
    release: async function (token: string): Promise<void> {
      await (await bucket()).delete(spentTicketKey(token));
    },
  };
}

export function isSessionInitFrame(frame: string): boolean {
  if (!frame.startsWith("{")) return false;

  // Not utils.ts `parseJson`: core's machine relay test compiles this file under core's tsconfig.
  try {
    const parsed: unknown = JSON.parse(frame);

    return (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as { type?: unknown }).type === "session_init"
    );
  } catch {
    return false;
  }
}

export function openTerminalUpstream(
  socket: Bun.ServerWebSocket<RelayGatewayData>,
): void {
  const ticket = socket.data.ticket;
  if (!ticket) {
    socket.close(
      TERMINAL_TICKET_REJECTED.code,
      TERMINAL_TICKET_REJECTED.reason,
    );

    return;
  }
  const state: TerminalSocketState = {
    upstream: null,
    pending: [],
    pendingBytes: 0,
  };
  terminalState.set(socket, state);
  if (!ticket.customHost) {
    connectUpstream(socket, state, ticket);

    return;
  }
  pinnedProxy(new URL(ticket.url)).then(
    (proxy): void => {
      if (terminalState.get(socket) === state)
        connectUpstream(socket, state, ticket, proxy);
    },
    (): void => socket.close(1011, "failed to reach the sandbox terminal"),
  );
}

function connectUpstream(
  socket: Bun.ServerWebSocket<RelayGatewayData>,
  state: TerminalSocketState,
  ticket: MachineGatewayData["ticket"],
  proxy?: string,
): void {
  let upstream: WebSocket;
  try {
    upstream = new WebSocket(ticket.url, {
      headers: {
        [ticket.authorizationHeader ?? "authorization"]: ticket.authorization,
        ...(socket.data.kind === "machine"
          ? { [VIA_GATEWAY_HEADER]: "1" }
          : {}),
      },
      ...(proxy ? { proxy: proxy } : {}),
    } as unknown as string[]);
  } catch {
    socket.close(1011, "failed to reach the sandbox terminal");

    return;
  }

  upstream.binaryType = "arraybuffer";
  state.upstream = upstream;

  upstream.onopen = (): void => {
    for (const chunk of state.pending) upstream.send(chunk);
    state.pending = [];
    state.pendingBytes = 0;
  };

  let firstFrame = true;
  upstream.onmessage = (event): void => {
    const isFirstFrame = firstFrame;
    firstFrame = false;
    if (socket.readyState !== WebSocket.OPEN) return;
    if (isFirstFrame) {
      if (typeof event.data === "string" && isSessionInitFrame(event.data))
        return;
    }

    try {
      if (typeof event.data === "string") {
        socket.send(event.data);
      } else {
        socket.send(new Uint8Array(event.data as ArrayBuffer));
      }
    } catch {
      return;
    }
  };

  upstream.onclose = (event): void => {
    // Core judges the daemon's bearer after the upgrade: a 4401 before any frame is a failed login.
    if (
      socket.data.kind === "machine" &&
      firstFrame &&
      event.code === MACHINE_CLOSE.unauthorized.code
    ) {
      socket.data.authFailureLimiter.allow(socket.data.ip);
    }
    if (socket.readyState !== WebSocket.OPEN) return;
    if (
      socket.data.kind !== "machine" &&
      (event.code === 1000 || event.code === 1005)
    ) {
      socket.close(1000, "terminal session ended");

      return;
    }
    socket.close(relayCloseCode(event.code), event.reason);
  };

  upstream.onerror = (): void => {
    // A close follows, and a daemon picks reconnect from its code: leave machine sockets to it.
    if (socket.readyState !== WebSocket.OPEN || socket.data.kind === "machine")
      return;
    socket.close(1011, "sandbox terminal transport error");
  };
}

export function relayTerminalInput(
  socket: Bun.ServerWebSocket<RelayGatewayData>,
  rawMessage: string | Buffer,
): void {
  const state = terminalState.get(socket);
  if (!state) return;

  const chunk =
    typeof rawMessage === "string"
      ? rawMessage
      : (new Uint8Array(rawMessage) as Uint8Array<ArrayBuffer>);
  if (state.upstream && state.upstream.readyState === WebSocket.OPEN) {
    if (state.upstream.bufferedAmount > MAX_UPSTREAM_BUFFERED_BYTES) {
      socket.close(1009, "terminal upstream is not draining");

      return;
    }
    state.upstream.send(chunk);

    return;
  }

  state.pendingBytes +=
    typeof chunk === "string" ? chunk.length : chunk.byteLength;
  if (state.pendingBytes > MAX_PENDING_TERMINAL_BYTES) {
    socket.close(1009, "terminal input buffer exceeded");

    return;
  }

  state.pending.push(chunk);
}

export function cleanupTerminalSocket(
  socket: Bun.ServerWebSocket<RelayGatewayData>,
): void {
  const state = terminalState.get(socket);
  if (!state) return;

  terminalState.delete(socket);
  if (state.upstream && state.upstream.readyState !== WebSocket.CLOSED) {
    try {
      state.upstream.close(1000, "client disconnected");
    } catch {
      return;
    }
  }
}

// Bun's WebSocket cannot be told which address to dial, only which proxy: this one-use loopback
// hop dials the checked address, and TLS still verifies the name end to end.
async function pinnedProxy(url: URL): Promise<string> {
  const { address } = await publicHostAddress(url.hostname);
  const hop = createServer();
  hop.once("connect", (_request, client, head): void => {
    hop.close();
    const upstream = connect(Number(url.port || 443), address, (): void => {
      client.write("HTTP/1.1 200 OK\r\n\r\n");
    });
    upstream.write(head);
    pipeline(client, upstream, client, (): void => {});
  });
  hop.listen(0, "127.0.0.1").unref();
  await once(hop, "listening");
  // A browser that left before the dial never uses the hop.
  setTimeout((): void => void hop.close(), PINNED_PROXY_UNUSED_MS).unref();

  return `http://127.0.0.1:${(hop.address() as AddressInfo).port}`;
}

// A close frame can only carry 1000 or 4000-4999; the daemon retries on 1011.
function relayCloseCode(code: number): number {
  return code === 1000 || (code >= 4000 && code <= 4999) ? code : 1011;
}

// A sealed ticket holds characters a KV key cannot, and the bucket must not hold the ticket.
function spentTicketKey(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
