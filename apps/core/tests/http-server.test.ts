import { afterEach, describe, expect, it, jest, spyOn } from "bun:test";
import type { CoreRequest, RequestContext } from "../src/shared/http.ts";
import { drainInFlight, waitUntil } from "../src/shared/in-flight.ts";
import {
  createRoute,
  routesToAccountManage,
  toCoreRequest,
  warnHalfClosedNetwork,
  type CoreRouteHandlers,
} from "../src/server.ts";

async function buildCoreRequest(
  input: {
    url?: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  },
  socketAddress?: string,
): Promise<CoreRequest> {
  const url = new URL(input.url ?? "http://127.0.0.1/");
  const request = new Request(url.toString(), {
    method: input.method ?? "GET",
    headers: input.headers,
    ...(input.body !== undefined ? { body: input.body } : {}),
  });

  return toCoreRequest(request, url, socketAddress, await request.text());
}

describe("toCoreRequest", () => {
  it("builds the CoreRequest shape", async () => {
    const request = await buildCoreRequest({
      url: "http://127.0.0.1/v1/webhooks/acct/telegram?limit=2&q=a%20b",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Custom-Header": "Value-Kept",
        "x-forwarded-for": "203.0.113.9, 10.0.0.1",
      },
      body: JSON.stringify({ hello: "world" }),
    });

    expect(request.path).toBe("/v1/webhooks/acct/telegram");
    expect(request.search).toBe("limit=2&q=a%20b");
    expect(request.query.get("limit")).toBe("2");
    expect(request.query.get("q")).toBe("a b");
    expect(request.method).toBe("POST");
    expect(request.clientIp).toBe("10.0.0.1");
    expect(request.headers["x-custom-header"]).toBe("Value-Kept");
    expect(request.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(request.body)).toEqual({ hello: "world" });
  });

  it("derives clientIp from the rightmost X-Forwarded-For entry (proxy-appended, unspoofable)", async () => {
    const request = await buildCoreRequest({
      method: "POST",
      headers: { "x-forwarded-for": "1.1.1.1, 2.2.2.2, 203.0.113.7" },
      body: "{}",
    });
    expect(request.clientIp).toBe("203.0.113.7");
  });

  it("falls back to the socket address without X-Forwarded-For", async () => {
    const request = await buildCoreRequest({}, "192.0.2.4");
    expect(request.clientIp).toBe("192.0.2.4");
  });
});

describe("routesToAccountManage", () => {
  it("routes signup, account delete, and sandbox lifecycle to account-manage", () => {
    expect(routesToAccountManage("POST", "/v1/accounts")).toBe(true);
    expect(routesToAccountManage("DELETE", "/v1/accounts/acct_1")).toBe(true);
    expect(routesToAccountManage("DELETE", "/v1/account")).toBe(true);
    expect(routesToAccountManage("POST", "/v1/sandboxes/sbx/exec")).toBe(true);
    expect(
      routesToAccountManage("POST", "/v1/sandboxes/sbx/machine/recheck"),
    ).toBe(true);
    expect(routesToAccountManage("POST", "/v1/sandboxes/sbx/terminate")).toBe(
      true,
    );
  });

  it("routes config-plane CRUD paths and invocations to the harness", () => {
    // Convex owns config-plane CRUD (gateway-forwarded); a core hit falls to the harness 404.
    const configPlanePaths = [
      "/v1/agents",
      "/v1/agents/my-agent",
      "/v1/agents/my-agent/async",
      "/v1/skills",
      "/v1/tools/tool-1",
      "/v1/workspaces/ws/files",
      "/v1/crons/abc/runs",
      "/v1/workspaces/ws",
      "/v1/policies/pol-1",
      "/v1/sandboxes/sbx",
      "/v1/internal/observability-log",
      // Scoped invocation falls through even when the project slug shadows a resource name.
      "/v1/projects/skills/stages/prod/agents/endpoint-1",
      "/v1/internal/observability-scope",
      "/",
      "/status",
    ];
    for (const path of configPlanePaths) {
      expect(routesToAccountManage("POST", path)).toBe(false);
    }
    expect(routesToAccountManage("GET", "/v1/accounts")).toBe(false);
    expect(routesToAccountManage("GET", "/v1/accounts/acct_1")).toBe(false);
    expect(routesToAccountManage("PATCH", "/v1/accounts/acct_1")).toBe(false);
    expect(
      routesToAccountManage("POST", "/v1/accounts/acct_1/rotate-secret"),
    ).toBe(false);
    expect(routesToAccountManage("GET", "/v1/account")).toBe(false);
    expect(routesToAccountManage("PATCH", "/v1/account")).toBe(false);
    expect(routesToAccountManage("POST", "/v1/account/rotate-secret")).toBe(
      false,
    );
  });
});

describe("waitUntil drain", () => {
  it("does not drain until tracked work settles, and swallows failures", async () => {
    let release!: () => void;
    let afterDone = false;
    waitUntil(
      new Promise<void>((resolve) => {
        release = resolve;
      }).then(() => {
        afterDone = true;
      }),
    );
    waitUntil(Promise.reject(new Error("boom")));

    let drained = false;
    const drain = drainInFlight().then((): void => {
      drained = true;
    });
    // Work settles on microtasks: one macrotask turn resolves any drain not waiting on `release`.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const early = { drained: drained, afterDone: afterDone };
    // Released first so a failed assert cannot leave the promise for later drains to wait on.
    release();
    await drain;
    expect(early).toEqual({ drained: false, afterDone: false });
    expect(afterDone).toBe(true);
  });
});

describe("warnHalfClosedNetwork", () => {
  const CONNECTOR = "MICROVM_FILE_SYSTEM_NETWORK_CONNECTOR_ARN";
  const ADDRESS = "FILE_SYSTEM_CLOSED_MOUNT_ADDRESS";
  const before = new Map(
    [CONNECTOR, ADDRESS].map((name) => [name, process.env[name]]),
  );

  afterEach((): void => {
    for (const [name, value] of before)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });

  it.each([
    [[CONNECTOR], [ADDRESS]],
    [[ADDRESS], [CONNECTOR]],
    [[], []],
    [[CONNECTOR, ADDRESS], []],
  ])("with %j set it names %j as missing", (set, missing): void => {
    for (const name of [CONNECTOR, ADDRESS]) delete process.env[name];
    for (const name of set) process.env[name] = "set";
    const written = spyOn(process.stdout, "write").mockImplementation(
      (): boolean => true,
    );
    try {
      warnHalfClosedNetwork();

      expect(
        written.mock.calls.map(
          ([line]) => (JSON.parse(String(line)) as { missing: string }).missing,
        ),
      ).toEqual(missing);
    } finally {
      written.mockRestore();
    }
  });
});

describe("createRoute", () => {
  const REQUEST_BUDGET_MS = 60_000;
  const SIGNED_IN = "Bearer known";

  function routeWith(overrides: Partial<CoreRouteHandlers> = {}): {
    route: ReturnType<typeof createRoute>;
    calls: string[];
    contexts: RequestContext[];
  } {
    const calls: string[] = [];
    const contexts: RequestContext[] = [];
    const route = createRoute(
      {
        accountHandler: async () => {
          calls.push("account");

          return new Response("account");
        },
        handleFileSystemFilesRequest: async (request) => {
          calls.push(`file-system ${await request.text()}`);

          return new Response("file-system");
        },
        handleMediaRequest: async () => {
          calls.push("media");

          return new Response("media");
        },
        handleMountTokensRequest: async () => {
          calls.push("mount-tokens");

          return new Response("mount-tokens");
        },
        handleWorkspaceFilesRequest: async (request) => {
          calls.push(`files ${await request.text()}`);

          return new Response("files");
        },
        harnessHandler: async (_request, ctx) => {
          calls.push("harness");
          contexts.push(ctx);

          return new Response("harness");
        },
        isSignedIn: async (request) =>
          request.headers.authorization === SIGNED_IN,
        readiness: async () => ({ convex: "ok" }),
        routesToFileSystemFiles: () => false,
        routesToMedia: () => false,
        routesToMountTokens: () => false,
        routesToWorkspaceFiles: () => false,
        ...overrides,
      },
      REQUEST_BUDGET_MS,
    );

    return { route: route, calls: calls, contexts: contexts };
  }

  it("answers the health check before any handler runs", async () => {
    const { route, calls } = routeWith();

    const response = await route(new Request("http://core/healthz"), undefined);

    expect(await response.json()).toEqual({ status: "ok" });
    expect(calls).toEqual([]);
  });

  it("answers readiness with 503 naming the check that is down", async () => {
    const { route, calls } = routeWith({
      readiness: async () => ({ nats: "down", convex: "ok" }),
    });

    const response = await route(new Request("http://core/readyz"), undefined);

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      checks: { nats: "down", convex: "ok" },
      status: "degraded",
    });
    expect(calls).toEqual([]);
  });

  it("hands a file server call its unread body", async () => {
    const { route, calls } = routeWith({ routesToFileSystemFiles: () => true });

    await route(
      new Request("http://core/v1/file-system/v1/disks/d/file?path=a", {
        method: "PUT",
        body: "bytes",
      }),
      undefined,
    );

    expect(calls).toEqual(["file-system bytes"]);
  });

  it("hands a workspace file call its unread body, and refuses a buffered body past 10 MiB", async () => {
    const { route, calls } = routeWith({
      routesToWorkspaceFiles: (path) => path.endsWith("/file"),
    });

    await route(
      new Request("http://core/v1/workspaces/w/file?path=a", {
        method: "PUT",
        body: "bytes",
      }),
      undefined,
    );
    const large = await route(
      new Request("http://core/v1/runs", {
        method: "POST",
        body: new Uint8Array(10 * 1024 * 1024 + 1),
      }),
      undefined,
    );

    expect(calls).toEqual(["files bytes"]);
    expect(large.status).toBe(413);
  });

  it("reads a mount-token body under the same cap as every buffered one", async () => {
    const bodies: string[] = [];
    const { route } = routeWith({
      routesToMountTokens: () => true,
      handleMountTokensRequest: async (_request, body): Promise<Response> => {
        bodies.push(body);

        return new Response("mount-tokens");
      },
    });
    const post = (body: Uint8Array | string): Promise<Response> =>
      route(
        new Request("http://core/v1/workspaces/w/mount-tokens", {
          method: "POST",
          body: body,
        }),
        undefined,
      );

    expect((await post("{}")).status).toBe(200);
    expect((await post(new Uint8Array(10 * 1024 * 1024 + 1))).status).toBe(413);
    expect(bodies).toEqual(["{}"]);
  });

  it("sends a media path to the media handler", async () => {
    const { route, calls } = routeWith({ routesToMedia: () => true });

    await route(new Request("http://core/v1/media/file"), undefined);

    expect(calls).toEqual(["media"]);
  });

  it("sends an account-manage verb to the account handler", async () => {
    const { route, calls } = routeWith();

    await route(
      new Request("http://core/v1/accounts", { method: "POST" }),
      undefined,
    );

    expect(calls).toEqual(["account"]);
  });

  it("sends everything else to the harness", async () => {
    const { route, calls } = routeWith();

    await route(
      new Request("http://core/v1/runs", { method: "POST" }),
      undefined,
    );

    expect(calls).toEqual(["harness"]);
  });

  it("gives the harness the request id and a deadline from the budget", async () => {
    const { route, contexts } = routeWith();
    const before = Date.now();

    await route(
      new Request("http://core/v1/runs", {
        method: "POST",
        headers: { "x-request-id": "req-1" },
      }),
      undefined,
    );

    expect(contexts[0]!.requestId).toBe("req-1");
    expect(contexts[0]!.deadlineMs).toBeGreaterThanOrEqual(
      before + REQUEST_BUDGET_MS,
    );
  });

  it("replaces an inbound request id that is not one we would issue", async () => {
    const { route } = routeWith();

    const response = await route(
      new Request("http://core/v1/runs", {
        method: "POST",
        headers: { "x-request-id": "not a valid id" },
      }),
      undefined,
    );

    expect(response.headers.get("x-request-id")).toBeTruthy();
    expect(response.headers.get("x-request-id")).not.toBe("not a valid id");
  });

  it("refuses a large body past the in-flight budget, admits a small one, and recovers", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { route, calls } = routeWith({
      harnessHandler: async (request) => {
        calls.push("harness");
        if (request.body.length > 64 * 1024) await gate;

        return new Response("harness");
      },
    });
    const post = (bytes: number): Promise<Response> =>
      route(
        new Request("http://127.0.0.1/v1/webhooks/acct/slack", {
          method: "POST",
          headers: { authorization: SIGNED_IN },
          body: "x".repeat(bytes),
        }),
        undefined,
      );
    // The server takes 10 MiB a request: nine of those and one more leave 16 KiB of budget.
    const mib = 1024 * 1024;
    const held = [
      ...Array.from({ length: 9 }, () => post(10 * mib)),
      post(6 * mib - 16 * 1024),
    ];
    while (calls.length < held.length) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const refused = await post(10 * mib);
    const small = await post(32 * 1024);
    const early = {
      refused: refused.status,
      small: small.status,
      calls: calls.length,
    };
    // Released first so a failed assert cannot leave the held posts pending.
    release();
    await Promise.all(held);

    expect(early).toEqual({ refused: 503, small: 200, calls: 11 });
    expect(refused.headers.get("retry-after")).toBe("5");
    expect((await post(10 * mib)).status).toBe(200);
  });

  it("keeps the signed-in callers' budget when stalled bodies come without a valid credential", async () => {
    const { route, calls } = routeWith();
    const mib = 1024 * 1024;
    const uploads: ReadableStreamDefaultController<Uint8Array>[] = [];
    const stalled = Array.from({ length: 32 }, (_, i) =>
      route(
        new Request("http://127.0.0.1/v1/runs", {
          method: "POST",
          headers: i % 2 ? { authorization: "Bearer made-up" } : {},
          body: new ReadableStream<Uint8Array>({
            start: function (controller): void {
              uploads.push(controller);
              controller.enqueue(new Uint8Array(4 * mib));
            },
          }),
        }),
        undefined,
      ),
    );
    await Bun.sleep(20);
    const post = (bytes: number, authorization?: string): Promise<Response> =>
      route(
        new Request("http://127.0.0.1/v1/runs", {
          method: "POST",
          headers: authorization ? { authorization: authorization } : {},
          body: "x".repeat(bytes),
        }),
        undefined,
      );
    const signedIn = await post(10 * mib, SIGNED_IN);
    const madeUp = await post(mib, "Bearer made-up");
    const webhook = await post(32 * 1024);
    // Closed first so a failed assert cannot leave the uploads pending.
    for (const upload of uploads)
      try {
        upload.close();
      } catch {
        // Refused, so core already cancelled it.
      }
    const answers = await Promise.all(stalled);

    expect([signedIn.status, madeUp.status, webhook.status]).toEqual([
      200, 503, 200,
    ]);
    expect(answers.filter(({ status }) => status === 503).length).toBe(24);
    expect(calls.length).toBe(10);
    expect((await post(10 * mib)).status).toBe(200);
  });

  it("answers a large body as one without a login when its credential cannot be checked", async () => {
    const { route } = routeWith({
      isSignedIn: async () => {
        throw new Error("convex is away");
      },
    });

    const response = await route(
      new Request("http://127.0.0.1/v1/runs", {
        method: "POST",
        headers: { authorization: SIGNED_IN },
        body: "x".repeat(1024 * 1024),
      }),
      undefined,
    );

    expect(response.status).toBe(200);
  });

  it("refuses a body that is still arriving at the read deadline", async () => {
    jest.useFakeTimers();
    try {
      const { route, calls } = routeWith();
      const response = route(
        new Request("http://127.0.0.1/v1/runs", {
          method: "POST",
          body: new ReadableStream<Uint8Array>({
            start: function (controller): void {
              controller.enqueue(new TextEncoder().encode("{"));
            },
          }),
        }),
        undefined,
      );
      await Promise.resolve();
      jest.advanceTimersByTime(60_000);

      expect((await response).status).toBe(408);
      expect(calls).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("refuses a large body whose credential is still being checked at the read deadline", async () => {
    jest.useFakeTimers();
    try {
      const checks: string[] = [];
      const { route, calls } = routeWith({
        isSignedIn: async (request) => {
          checks.push(request.path);

          return await new Promise<boolean>(() => {});
        },
      });
      // Together past the budget of callers without a login, which must not turn a 408 into a 503.
      const responses = Array.from({ length: 4 }, () =>
        route(
          new Request("http://127.0.0.1/v1/runs", {
            method: "POST",
            headers: { authorization: SIGNED_IN },
            body: new ReadableStream<Uint8Array>({
              start: function (controller): void {
                controller.enqueue(new Uint8Array(9 * 1024 * 1024));
              },
            }),
          }),
          undefined,
        ),
      );
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
      expect(checks).toEqual(Array(4).fill("/v1/runs"));
      jest.advanceTimersByTime(60_000);

      expect(
        (await Promise.all(responses)).map(({ status }) => status),
      ).toEqual([408, 408, 408, 408]);
      expect(calls).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("turns a handler failure into a stamped 500 envelope", async () => {
    const { route } = routeWith({
      harnessHandler: async () => {
        throw new Error("boom");
      },
    });

    const response = await route(
      new Request("http://core/v1/runs", {
        method: "POST",
        headers: { "x-request-id": "req-boom" },
      }),
      undefined,
    );

    expect(response.status).toBe(500);
    expect(response.headers.get("x-request-id")).toBe("req-boom");
    expect(await response.json()).toMatchObject({
      error: { message: "Internal server error", type: "api_error" },
    });
  });
});
