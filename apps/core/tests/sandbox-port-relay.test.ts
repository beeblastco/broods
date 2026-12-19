import { afterAll, describe, expect, it } from "bun:test";

import {
  openPortToken,
  PORT_TOKEN_HEADER,
  parseCurlResponse,
  relayPortRequest,
  sealPortToken,
  wakeInstance,
  type PortRelayRequest,
} from "../src/harness/sandbox/port-relay.ts";
import type {
  SandboxExecutor,
  SandboxRunRequest,
  SandboxRunResult,
} from "../src/harness/sandbox/types.ts";

process.env.STAGE_TICKET_SECRET ??= "port-relay-test-secret";

const seen: { headers: Headers; body: string; url: string }[] = [];
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: async (request): Promise<Response> => {
    seen.push({
      headers: request.headers,
      body: await request.text(),
      url: request.url,
    });

    return new Response(new Uint8Array([0, 255, 13, 10, 13, 10, 7]), {
      status: 201,
      headers: { "x-app": "yes", "set-cookie": "a=1" },
    });
  },
});

afterAll((): void => {
  void server.stop(true);
});

// Runs the relay's script in this host's bash, as a machine sandbox would.
const hostExecutor: SandboxExecutor = {
  run: async (request: SandboxRunRequest): Promise<SandboxRunResult> => {
    const child = Bun.spawn(["bash", "-c", request.code], {
      env: { ...process.env, ...request.env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    return {
      ok: exitCode === 0,
      runtime: "bash",
      exitCode: exitCode,
      stdout: stdout,
      stderr: stderr,
      durationMs: 0,
      timedOut: false,
      truncated: false,
      provider: "machine",
    };
  },
};

function relayRequest(overrides: Partial<PortRelayRequest>): PortRelayRequest {
  return {
    port: server.port ?? 0,
    target: "/path?q=1",
    method: "GET",
    headers: new Headers(),
    body: null,
    timeoutSeconds: 10,
    outputLimitBytes: 1024 * 1024,
    ...overrides,
  };
}

describe("port tokens", () => {
  it("open to their session, and refuse a tampered or expired one", () => {
    const now = Date.now();
    const token = sealPortToken("pt-one", now + 60_000);
    const [payload = "", signature = ""] = token.slice(4).split(".");
    const forged = `bpt_${Buffer.from(
      JSON.stringify({ sub: "pt-two", exp: now + 60_000 }),
    ).toString("base64url")}.${signature}`;

    expect(openPortToken(token, now)).toBe("pt-one");
    expect(openPortToken(`bpt_${payload}.${signature}x`, now)).toBeNull();
    expect(openPortToken(forged, now)).toBeNull();
    expect(openPortToken(token, now + 60_001)).toBeNull();
    expect(openPortToken("brt_whatever", now)).toBeNull();
  });
});

describe("relayPortRequest", () => {
  it("carries method, path, headers and body in and binary bytes out", async () => {
    const response = await relayPortRequest(
      hostExecutor,
      { reservationKey: "r" },
      relayRequest({
        method: "POST",
        headers: new Headers({
          "content-type": "text/plain",
          [PORT_TOKEN_HEADER]: "bpt_secret",
          "x-forwarded-for": "1.2.3.4",
          "x-mine": "kept",
        }),
        body: new TextEncoder().encode("it's a body"),
      }),
    );
    const last = seen.at(-1);

    expect(response.status).toBe(201);
    expect(response.headers.get("x-app")).toBe("yes");
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([
      0, 255, 13, 10, 13, 10, 7,
    ]);
    expect(last?.url).toEndWith("/path?q=1");
    expect(last?.body).toBe("it's a body");
    expect(last?.headers.get("x-mine")).toBe("kept");
    expect(last?.headers.get(PORT_TOKEN_HEADER)).toBeNull();
    expect(last?.headers.get("x-forwarded-for")).toBeNull();
  });

  it("answers 502 when nothing listens on the port", async () => {
    const response = await relayPortRequest(
      hostExecutor,
      { reservationKey: "r" },
      relayRequest({ port: 1 }),
    );

    expect(response.status).toBe(502);
  });

  it("skips an interim 100 head", () => {
    const response = parseCurlResponse(
      Buffer.from(
        "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 204 No Content\r\nX-A: b\r\n\r\n",
      ),
    );

    expect(response.status).toBe(204);
    expect(response.headers.get("x-a")).toBe("b");
  });
});

describe("wakeInstance", () => {
  it("resumes once for requests that arrive together, then marks the row running", async () => {
    const calls: string[] = [];
    let release = (): void => {};
    const executor: SandboxExecutor = {
      run: (request): Promise<SandboxRunResult> => hostExecutor.run(request),
      resume: async (): Promise<void> => {
        calls.push("resume");
        await new Promise<void>((resolve): void => {
          release = resolve;
        });
      },
    };
    const markRunning = async (): Promise<void> => {
      calls.push("running");
    };
    const ref = { reservationKey: "wake-me" };
    const both = Promise.all([
      wakeInstance(executor, ref, markRunning),
      wakeInstance(executor, ref, markRunning),
    ]);
    release();
    await both;

    expect(calls).toEqual(["resume", "running"]);
  });
});
