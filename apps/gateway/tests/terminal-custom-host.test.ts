import * as net from "node:net";
import { dns } from "bun";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import { resetPublicHostsForTests } from "../../core/src/shared/http.ts";
import { TLS_CERT, TLS_KEY } from "../../core/tests/helpers/tls.ts";
import {
  openTerminalUpstream,
  relayTerminalInput,
  type TerminalGatewayData,
} from "../src/terminal.ts";

const HOST = "public.test";
const PUBLIC_ADDRESS = "93.184.216.34";
const RealWebSocket = globalThis.WebSocket;
const realConnect = net.connect;
const dialed: string[] = [];
let upstreamPort = 0;

// Stands in for the public internet: the checked address lands on the loopback server.
await mock.module("node:net", () => ({
  ...net,
  connect: (
    port: number,
    address: string,
    onConnect: () => void,
  ): net.Socket => {
    dialed.push(`${address}:${port}`);

    return realConnect(upstreamPort, "127.0.0.1", onConnect);
  },
}));

// The other gateway test files share this process.
afterAll(async (): Promise<void> => {
  await mock.module("node:net", () => ({ ...net, connect: realConnect }));
});

afterEach((): void => {
  globalThis.WebSocket = RealWebSocket;
  dialed.length = 0;
  resetPublicHostsForTests();
});

test("dials the checked address of an account's own host and verifies its name", async () => {
  const seen: Array<string | null> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { key: TLS_KEY, cert: TLS_CERT },
    fetch: (request, bunServer): Response | undefined => {
      seen.push(
        request.headers.get("host"),
        request.headers.get("authorization"),
      );

      return bunServer.upgrade(request)
        ? undefined
        : new Response("no", { status: 400 });
    },
    websocket: {
      message: (ws, message): void => {
        ws.send(`echo ${message.toString()}`);
      },
    },
  });
  upstreamPort = server.port!;
  trustCa(TLS_CERT);
  const lookup = stubLookup(PUBLIC_ADDRESS);
  const frames = Promise.withResolvers<string>();
  const socket = terminalSocket(`wss://${HOST}/pty`, {
    send: (frame): void => frames.resolve(String(frame)),
  });
  try {
    openTerminalUpstream(socket);
    relayTerminalInput(socket, "ls");

    expect(await frames.promise).toBe("echo ls");
  } finally {
    lookup.mockRestore();
    void server.stop(true);
  }

  expect(dialed).toEqual([`${PUBLIC_ADDRESS}:443`]);
  expect(seen).toEqual([HOST, "Bearer one-time"]);
});

test("refuses an account's own host that resolves to a private address", async () => {
  const lookup = stubLookup("10.0.0.5");
  const closed = Promise.withResolvers<number>();
  let sockets = 0;
  globalThis.WebSocket = class {
    constructor() {
      sockets += 1;
      closed.resolve(0);
    }
  } as unknown as typeof WebSocket;
  try {
    openTerminalUpstream(
      terminalSocket(`wss://${HOST}/pty`, {
        close: (code): void => closed.resolve(code),
      }),
    );

    expect(await closed.promise).toBe(1011);
  } finally {
    lookup.mockRestore();
  }

  expect(sockets).toBe(0);
});

function stubLookup(address: string): { mockRestore(): void } {
  return spyOn(dns, "lookup").mockResolvedValue([
    { address: address, family: 4, ttl: 30 },
  ]);
}

function terminalSocket(
  url: string,
  handlers: {
    close?: (code: number) => void;
    send?: (frame: unknown) => void;
  },
): Bun.ServerWebSocket<TerminalGatewayData> {
  return {
    readyState: RealWebSocket.OPEN,
    data: {
      kind: "terminal",
      ticket: {
        url: url,
        authorization: "Bearer one-time",
        customHost: true,
        accountId: "acct_1",
        expiresAt: Date.now() + 60_000,
      },
    },
    send: handlers.send ?? ((): void => {}),
    close: handlers.close ?? ((): void => {}),
  } as unknown as Bun.ServerWebSocket<TerminalGatewayData>;
}

function trustCa(ca: string): void {
  globalThis.WebSocket = class extends RealWebSocket {
    constructor(url: string, options?: object) {
      super(url, { ...options, tls: { ca: ca } } as unknown as string[]);
    }
  } as unknown as typeof WebSocket;
}
