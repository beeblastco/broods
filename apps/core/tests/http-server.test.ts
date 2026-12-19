import { describe, expect, it, jest } from "bun:test";
import type { CoreRequest, RequestContext } from "../src/shared/http.ts";
import { drainInFlight, waitUntil } from "../src/shared/in-flight.ts";
import {
  createRoute,
  routesToAccountManage,
  toCoreRequest,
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
    expect(routesToAccountManage("GET", "/v1/sandboxes/sbx/services")).toBe(
      true,
    );
    expect(routesToAccountManage("POST", "/v1/sandboxes/sbx/services")).toBe(
      false,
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

describe("createRoute", () => {
  const REQUEST_BUDGET_MS = 60_000;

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
        handleByeolFilesRequest: async (request) => {
          calls.push(`byeol ${await request.text()}`);

          return new Response("byeol");
        },
        handleGitRequest: async () => {
          calls.push("git");

          return new Response("git");
        },
        handleMediaRequest: async () => {
          calls.push("media");

          return new Response("media");
        },
        handleSandboxFilesRequest: async (request) => {
          calls.push(`sandbox files ${await request.text()}`);

          return new Response("sandbox files");
        },
        handleSandboxProcessRequest: async (request) => {
          calls.push(`sandbox process ${request.method}`);

          return new Response("sandbox process");
        },
        handleSandboxPortRequest: async () => new Response("sandbox port"),
        handleMountTokensRequest: async () => {
          calls.push("mount-tokens");

          return new Response("mount-tokens");
        },
        handleWorkspaceExecRequest: async () => {
          calls.push("exec");

          return new Response("exec");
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
        readiness: async () => ({ convex: "ok" }),
        routesToByeolFiles: () => false,
        routesToGit: () => false,
        routesToMedia: () => false,
        routesToSandboxFiles: () => false,
        routesToSandboxProcesses: () => false,
        routesToSandboxPorts: () => false,
        routesToMountTokens: () => false,
        routesToWorkspaceExec: () => false,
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

  it("hands a Byeol file call its unread body", async () => {
    const { route, calls } = routeWith({ routesToByeolFiles: () => true });

    await route(
      new Request("http://core/v1/byeol/v1/disks/d/file?path=a", {
        method: "PUT",
        body: "bytes",
      }),
      undefined,
    );

    expect(calls).toEqual(["byeol bytes"]);
  });

  it("hands a sandbox file call its unread body", async () => {
    const { route, calls } = routeWith({
      routesToSandboxFiles: (path) => path.endsWith("/files"),
    });

    await route(
      new Request("http://core/v1/sandboxes/s/files?path=/a", {
        method: "PUT",
        body: "bytes",
      }),
      undefined,
    );

    expect(calls).toEqual(["sandbox files bytes"]);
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
          body: "x".repeat(bytes),
        }),
        undefined,
      );
    // The server takes 10 MiB a request: twelve of those and one more leave 16 KiB of budget.
    const mib = 1024 * 1024;
    const held = [
      ...Array.from({ length: 12 }, () => post(10 * mib)),
      post(8 * mib - 16 * 1024),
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

    expect(early).toEqual({ refused: 503, small: 200, calls: 14 });
    expect(refused.headers.get("retry-after")).toBe("5");
    expect((await post(10 * mib)).status).toBe(200);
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
