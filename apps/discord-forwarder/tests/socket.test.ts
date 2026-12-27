import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import type { ForwarderConfig } from "../src/config.ts";
import { GatewayOpcode, type GatewayPayload } from "../src/discord.ts";
import { IdentifyBudget } from "../src/identify-budget.ts";
import { GatewaySocket } from "../src/socket.ts";

const CONFIG: ForwarderConfig = {
  backoffCeilingMs: 300_000,
  identifyLimit: 500,
  planes: [],
  port: 3000,
};

const HEARTBEAT_INTERVAL_MS = 40_000;
// The jittered first beat, the beat that finds it unacked, then the first backoff (<= 1s).
const UNTIL_REDIAL_MS = HEARTBEAT_INTERVAL_MS * 2 + 1_000;

const RESUME_URL = "wss://gateway-us-east1-b.discord.gg";

const realWebSocket = globalThis.WebSocket;

class FakeWebSocket extends EventTarget {
  static readonly OPEN = 1;
  static opened: FakeWebSocket[] = [];

  readonly sent: GatewayPayload[] = [];
  readonly url: string;
  closeCode: number | null = null;
  readyState = FakeWebSocket.OPEN;

  constructor(url: string) {
    super();
    this.url = url;
    FakeWebSocket.opened.push(this);
  }

  close(code?: number): void {
    this.closeCode = code ?? 1000;
  }

  receive(payload: GatewayPayload): void {
    this.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(payload) }),
    );
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as GatewayPayload);
  }
}

beforeEach((): void => {
  FakeWebSocket.opened = [];
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  jest.useFakeTimers();
  jest.spyOn(Math, "random").mockReturnValue(0.5);
});

afterEach((): void => {
  jest.restoreAllMocks();
  jest.useRealTimers();
  globalThis.WebSocket = realWebSocket;
});

describe("gateway socket", (): void => {
  it("re-dials after an unacknowledged heartbeat without a close event", (): void => {
    const { gateway, first } = readySocket();

    jest.advanceTimersByTime(UNTIL_REDIAL_MS);

    expect(first.closeCode).toBe(4000);
    expect(FakeWebSocket.opened).toHaveLength(2);
    expect(FakeWebSocket.opened[1]!.url).toStartWith(
      "wss://gateway-us-east1-b.discord.gg",
    );
    gateway.stop();
  });

  it("ignores the late close event of a socket it already abandoned", (): void => {
    const { gateway, first } = readySocket();
    jest.advanceTimersByTime(UNTIL_REDIAL_MS);

    first.dispatchEvent(new CloseEvent("close", { code: 4000 }));

    expect(gateway.state).toBe("connecting");
    expect(FakeWebSocket.opened).toHaveLength(2);
    gateway.stop();
  });

  it("jitters the first heartbeat inside one interval", (): void => {
    jest.spyOn(Math, "random").mockReturnValue(0.25);
    const { gateway, first } = readySocket();
    const beats = (): number =>
      first.sent.filter(
        (payload): boolean => payload.op === GatewayOpcode.Heartbeat,
      ).length;

    jest.advanceTimersByTime(HEARTBEAT_INTERVAL_MS * 0.25 - 1);
    expect(beats()).toBe(0);
    jest.advanceTimersByTime(1);
    expect(beats()).toBe(1);
    gateway.stop();
  });

  it("resumes after a resumable INVALID_SESSION, waiting at least a second", (): void => {
    const { gateway, first } = readySocket();

    first.receive({ op: GatewayOpcode.InvalidSession, d: true });
    jest.advanceTimersByTime(999);
    expect(FakeWebSocket.opened).toHaveLength(1);
    jest.advanceTimersByTime(4_001);

    const second = FakeWebSocket.opened[1]!;
    expect(second.url).toStartWith("wss://gateway-us-east1-b.discord.gg");
    second.receive({ op: GatewayOpcode.Hello, d: { heartbeat_interval: 1 } });
    expect(second.sent[0]!.op).toBe(GatewayOpcode.Resume);
    gateway.stop();
  });

  it("identifies afresh after a non-resumable INVALID_SESSION", (): void => {
    const { gateway, first } = readySocket();

    first.receive({ op: GatewayOpcode.InvalidSession, d: false });
    jest.advanceTimersByTime(5_000);

    const second = FakeWebSocket.opened[1]!;
    expect(second.url).toStartWith("wss://gateway.discord.gg");
    second.receive({ op: GatewayOpcode.Hello, d: { heartbeat_interval: 1 } });
    expect(second.sent[0]!.op).toBe(GatewayOpcode.Identify);
    gateway.stop();
  });

  it("keeps the socket when Discord asks for a beat just before our own", (): void => {
    const { gateway, first } = readySocket();
    jest.advanceTimersByTime(HEARTBEAT_INTERVAL_MS * 0.5 - 10);

    first.receive({ op: GatewayOpcode.Heartbeat });
    jest.advanceTimersByTime(10);

    expect(first.closeCode).toBeNull();
    gateway.stop();
  });

  it("keeps backing off while sockets close soon after READY", (): void => {
    const { gateway } = readySocket();

    for (let second = 0; second < 600; second += 1) {
      const socket = FakeWebSocket.opened.at(-1)!;
      if (gateway.state === "connecting") sendReady(socket);
      if (gateway.state === "ready") close(socket, 4009);
      jest.advanceTimersByTime(1_000);
    }

    expect(FakeWebSocket.opened.length).toBeLessThanOrEqual(11);
    gateway.stop();
  });

  it("starts the backoff over after a connection that lasted", (): void => {
    const { gateway, first } = readySocket();
    close(first, 4009);
    jest.advanceTimersByTime(1_000);
    const second = FakeWebSocket.opened[1]!;
    sendReady(second);

    for (let beat = 0; beat < 10; beat += 1) {
      second.receive({ op: GatewayOpcode.HeartbeatAck });
      jest.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
    }
    close(second, 1006);
    jest.advanceTimersByTime(1_000);

    expect(FakeWebSocket.opened).toHaveLength(3);
    gateway.stop();
  });

  it("keeps the session when one dial fails after many short connections", (): void => {
    const { gateway, first } = readySocket();
    close(first, 1006);
    for (let drop = 0; drop < 9; drop += 1) {
      const socket = nextDial();
      socket.receive({ op: GatewayOpcode.Dispatch, t: "RESUMED" });
      close(socket, 1006);
    }

    close(nextDial(), 1006);

    expect(nextDial().url).toStartWith(RESUME_URL);
    gateway.stop();
  });

  it("resumes through a short outage, then leaves a dead resume host once", (): void => {
    const { gateway, first } = readySocket();
    const start = Date.now();
    close(first, 1006);
    const dials: { at: number; url: string }[] = [];
    while (Date.now() - start < 600_000) {
      const socket = nextDial();
      dials.push({ at: Date.now() - start, url: socket.url });
      close(socket, 1006);
    }

    const left = dials.findIndex(
      (dial): boolean => !dial.url.startsWith(RESUME_URL),
    );
    expect(dials[left - 1]!.at).toBeGreaterThan(45_000);
    expect(dials[left]!.at).toBeLessThan(65_000);
    // The main gateway is down too: one prompt dial, then the backoff goes on growing.
    expect(dials[left + 1]!.at - dials[left]!.at).toBeGreaterThan(60_000);
    gateway.stop();
  });
});

function close(socket: FakeWebSocket, code: number): void {
  socket.dispatchEvent(new CloseEvent("close", { code: code }));
}

function nextDial(): FakeWebSocket {
  const dials = FakeWebSocket.opened.length;
  while (FakeWebSocket.opened.length === dials) jest.advanceTimersByTime(1_000);

  return FakeWebSocket.opened.at(-1)!;
}

function readySocket(): { gateway: GatewaySocket; first: FakeWebSocket } {
  const gateway = new GatewaySocket({
    botToken: "token-a",
    budget: new IdentifyBudget(CONFIG.identifyLimit),
    config: CONFIG,
    onMessageCreate: (): void => {},
  });
  gateway.start();
  const first = FakeWebSocket.opened[0]!;
  sendReady(first);

  return { gateway: gateway, first: first };
}

function sendReady(socket: FakeWebSocket): void {
  socket.receive({
    op: GatewayOpcode.Hello,
    d: { heartbeat_interval: HEARTBEAT_INTERVAL_MS },
  });
  socket.receive({
    op: GatewayOpcode.Dispatch,
    s: 1,
    t: "READY",
    d: {
      resume_gateway_url: RESUME_URL,
      session_id: "session-1",
      user: { id: "bot-1", username: "bot" },
    },
  });
}
