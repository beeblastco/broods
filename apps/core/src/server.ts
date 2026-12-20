import {
  errorResponse,
  type CoreRequest,
  type RequestContext,
} from "./shared/http.ts";
import {
  optionalEnv,
  positiveIntegerEnv,
  requireEnv,
  requireSecretsEnv,
} from "./shared/env.ts";
import { toErrorMessage } from "./shared/errors.ts";
import { drainInFlight, waitUntil } from "./shared/in-flight.ts";
import {
  resolveRequestId,
  withRequestId,
} from "@broods/convex/model/requestId";
import { logError, logInfo } from "./shared/log.ts";
import {
  flushObservabilityNats,
  getSharedNatsConn,
  natsNames,
} from "./shared/nats.ts";
import { emitPostHogLog, forceFlushOtel, initOtel } from "./shared/otel.ts";
import { adminQuery, internal } from "./shared/convex/client.ts";
import {
  checkAnswer,
  checkNats,
  readinessResponse,
  type Checks,
} from "./shared/readiness.ts";

const DEFAULT_REQUEST_BUDGET_MS = 10 * 60 * 1000;
// Bodies held across every in-flight request: past it a burst of large posts would OOM the pod.
const BUFFERED_BODY_BUDGET_BYTES = 128 * 1024 * 1024;
// Never refused for the budget: a few stalled uploads must not turn away every small request.
const SMALL_BODY_BYTES = 64 * 1024;
// A buffered body; only the streamed file routes take up to the server's larger cap.
const MAX_BUFFERED_BODY_BYTES = 10 * 1024 * 1024;
const BODY_READ_DEADLINE_MS = 60_000;
const BUSY_RETRY_HEADERS = { "Retry-After": "5" };
const INTERRUPT_BUDGET_MS = 3_000;
const INTERRUPTED_RUN_ERROR =
  "The run was interrupted by a core restart. Send the message again.";
const ACCOUNT_RESOURCE_PATTERNS: RegExp[] = [
  /^\/v1\/sandboxes\/[^/]+\/(?:suspend|resume|terminate|snapshot|refresh|exec|terminal|stop|start|fork|timeout|network)$/,
  /^\/v1\/sandboxes\/[^/]+\/machine\/recheck$/,
  /^\/v1\/mcp-service\/rpc$/,
];

let bufferedBodyBytes = 0;

type BufferedBody =
  | { text: string; bytes: number }
  | { refused: 408 | 413 | 503 };

// Injected, not imported: a static harness import drags the whole runtime into this file.
export interface CoreRouteHandlers {
  accountHandler: (request: CoreRequest) => Promise<Response>;
  handleByeolFilesRequest: (request: Request) => Promise<Response>;
  handleGitRequest: (request: Request) => Promise<Response>;
  handleWorkspaceExecRequest: (request: Request) => Promise<Response>;
  handleWorkspaceFilesRequest: (request: Request) => Promise<Response>;
  handleSandboxFilesRequest: (request: Request) => Promise<Response>;
  handleSandboxProcessRequest: (request: Request) => Promise<Response>;
  handleSandboxPortRequest: (request: Request) => Promise<Response>;
  handleMediaRequest: (request: CoreRequest) => Promise<Response>;
  handleMountTokensRequest: (request: Request) => Promise<Response>;
  harnessHandler: (
    request: CoreRequest,
    ctx: RequestContext,
  ) => Promise<Response>;
  readiness: () => Promise<Checks>;
  routesToByeolFiles: (pathname: string) => boolean;
  routesToGit: (pathname: string) => boolean;
  routesToWorkspaceExec: (pathname: string) => boolean;
  routesToWorkspaceFiles: (pathname: string) => boolean;
  routesToSandboxFiles: (pathname: string) => boolean;
  routesToSandboxProcesses: (pathname: string) => boolean;
  routesToSandboxPorts: (pathname: string) => boolean;
  routesToMedia: (method: string, pathname: string) => boolean;
  routesToMountTokens: (pathname: string) => boolean;
}

// Routes by path, never Host: Traefik does not pass the client's Host.
export function createRoute(
  handlers: CoreRouteHandlers,
  requestBudgetMs: number,
): (request: Request, socketAddress: string | undefined) => Promise<Response> {
  return async function (request, socketAddress): Promise<Response> {
    const url = new URL(request.url);
    if (
      (url.pathname === "/healthz" || url.pathname === "/readyz") &&
      request.method === "GET"
    ) {
      return withRequestId(
        url.pathname === "/healthz"
          ? Response.json({ status: "ok" })
          : readinessResponse(await handlers.readiness()),
        resolveRequestId(request.headers.get("x-request-id")),
      );
    }

    // Before the body is read as text: a file upload is bytes, streamed through.
    if (handlers.routesToByeolFiles(url.pathname)) {
      const response = await handlers
        .handleByeolFilesRequest(request)
        .catch((err: unknown): Response => {
          logError("Byeol file call failed", {
            path: url.pathname,
            error: toErrorMessage(err),
          });

          return errorResponse(502, "Byeol file call failed");
        });

      return withRequestId(
        response,
        resolveRequestId(request.headers.get("x-request-id")),
      );
    }
    // Before the body is read as text: a push and an LFS upload are bytes, streamed through.
    if (handlers.routesToGit(url.pathname)) {
      return withRequestId(
        await handlers.handleGitRequest(request),
        resolveRequestId(request.headers.get("x-request-id")),
      );
    }
    if (handlers.routesToSandboxFiles(url.pathname)) {
      return withRequestId(
        await handlers.handleSandboxFilesRequest(request),
        resolveRequestId(request.headers.get("x-request-id")),
      );
    }
    // Before the body is read: an attach is a stream the client's disconnect must end.
    if (handlers.routesToSandboxProcesses(url.pathname)) {
      return withRequestId(
        await handlers.handleSandboxProcessRequest(request),
        resolveRequestId(request.headers.get("x-request-id")),
      );
    }
    // Before the body is read as text: a port request carries the app's own bytes.
    if (handlers.routesToSandboxPorts(url.pathname)) {
      return withRequestId(
        await handlers.handleSandboxPortRequest(request),
        resolveRequestId(request.headers.get("x-request-id")),
      );
    }
    if (handlers.routesToMountTokens(url.pathname)) {
      return withRequestId(
        await handlers.handleMountTokensRequest(request),
        resolveRequestId(request.headers.get("x-request-id")),
      );
    }
    if (handlers.routesToWorkspaceExec(url.pathname)) {
      return withRequestId(
        await handlers.handleWorkspaceExecRequest(request),
        resolveRequestId(request.headers.get("x-request-id")),
      );
    }
    if (handlers.routesToWorkspaceFiles(url.pathname)) {
      return withRequestId(
        await handlers.handleWorkspaceFilesRequest(request),
        resolveRequestId(request.headers.get("x-request-id")),
      );
    }
    const requestId = resolveRequestId(request.headers.get("x-request-id"));
    const body = await readBody(request);
    if ("refused" in body) {
      return withRequestId(
        body.refused === 503
          ? errorResponse(503, "Core is busy", {}, BUSY_RETRY_HEADERS)
          : body.refused === 413
            ? errorResponse(413, "Request body is too large")
            : errorResponse(408, "Request body took too long", {
                code: "request_timeout",
              }),
        requestId,
      );
    }
    const coreRequest = toCoreRequest(request, url, socketAddress, body.text);
    const ctx: RequestContext = {
      requestId: requestId,
      deadlineMs: Date.now() + requestBudgetMs,
      waitUntil: waitUntil,
    };

    try {
      let response: Response;
      if (handlers.routesToMedia(request.method, url.pathname)) {
        response = await handlers.handleMediaRequest(coreRequest);
      } else if (routesToAccountManage(request.method, url.pathname)) {
        response = await handlers.accountHandler(coreRequest);
      } else {
        response = await handlers.harnessHandler(coreRequest, ctx);
      }

      return withRequestId(response, requestId);
    } catch (err) {
      logError("Core server handler failed", {
        path: url.pathname,
        requestId: requestId,
        error: err instanceof Error ? err.message : String(err),
      });

      return withRequestId(
        errorResponse(500, "Internal server error"),
        requestId,
      );
    } finally {
      bufferedBodyBytes -= body.bytes;
    }
  };
}

export function routesToAccountManage(
  method: string,
  pathname: string,
): boolean {
  const upperMethod = method.toUpperCase();
  if (pathname === "/v1/accounts") {
    return upperMethod === "POST";
  }
  if (/^\/v1\/accounts\/[^/]+$/.test(pathname)) {
    return upperMethod === "DELETE";
  }
  if (pathname === "/v1/account") {
    return upperMethod === "DELETE";
  }
  if (ACCOUNT_RESOURCE_PATTERNS.some((pattern) => pattern.test(pathname))) {
    return upperMethod === "POST";
  }
  if (/^\/v1\/sandboxes\/[^/]+\/services$/.test(pathname)) {
    return upperMethod === "GET";
  }

  return false;
}

export function toCoreRequest(
  request: Request,
  url: URL,
  socketAddress: string | undefined,
  body: string,
): CoreRequest {
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });

  // Trust the rightmost forwarded address added by the ingress, not client input.
  const forwardedChain = headers["x-forwarded-for"];
  const clientIp = forwardedChain
    ? (forwardedChain
        .split(",")
        .map((entry) => entry.trim())
        .findLast(Boolean) ?? "")
    : (socketAddress ?? "");

  return {
    method: request.method,
    path: url.pathname,
    search: url.search.startsWith("?") ? url.search.slice(1) : url.search,
    query: url.searchParams,
    headers: headers,
    body: body,
    clientIp: clientIp,
  };
}

// Counts bytes as they arrive, so a declared length that never shows up holds nothing.
async function readBody(request: Request): Promise<BufferedBody> {
  if (!request.body) return { text: "", bytes: 0 };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let refused: 408 | 413 | 503 | undefined;
  const deadline = setTimeout((): void => {
    refused = 408;
    void reader.cancel();
  }, BODY_READ_DEADLINE_MS);
  try {
    while (refused === undefined) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      bufferedBodyBytes += value.byteLength;
      if (bytes > MAX_BUFFERED_BODY_BYTES) {
        refused = 413;
      } else if (
        bytes > SMALL_BODY_BYTES &&
        bufferedBodyBytes > BUFFERED_BODY_BUDGET_BYTES
      ) {
        refused = 503;
      } else {
        chunks.push(value);
      }
    }
  } catch (err) {
    bufferedBodyBytes -= bytes;
    throw err;
  } finally {
    clearTimeout(deadline);
  }
  if (refused === undefined) {
    return {
      text: new TextDecoder().decode(Buffer.concat(chunks)),
      bytes: bytes,
    };
  }
  bufferedBodyBytes -= bytes;
  void reader.cancel();

  return { refused: refused };
}

if (import.meta.main) {
  const SHUTDOWN_DEADLINE_MS = positiveIntegerEnv(
    "SHUTDOWN_DEADLINE_MS",
    25_000,
  );
  const {
    handler: accountHandler,
    handleSandboxFilesRequest,
    handleSandboxPortRequest,
    handleSandboxProcessRequest,
    routesToSandboxFiles,
    routesToSandboxPorts,
    routesToSandboxProcesses,
  } = await import("./accounts/handler.ts");
  const { handleMediaRequest, routesToMedia } = await import("./media.ts");
  const { handleByeolFilesRequest, routesToByeolFiles } =
    await import("./byeol-files.ts");
  const { handleWorkspaceFilesRequest, routesToWorkspaceFiles } =
    await import("./workspace-files.ts");
  const { handleWorkspaceExecRequest, routesToWorkspaceExec } =
    await import("./workspace-exec.ts");
  const { handleMountTokensRequest, routesToMountTokens } =
    await import("./workspace-mount-tokens.ts");
  const { handleGitRequest, routesToGit } = await import("./git/api.ts");
  const { handler: harnessHandler } = await import("./harness/handler.ts");
  const { flushUsage } = await import("./harness/plan-limits.ts");
  const { flushTaskUsage } = await import("./shared/convex/usage.ts");
  const { drainInProcessWorkers } = await import("./harness/worker-queue.ts");
  const { interruptLiveOwners } = await import("./harness/ingress.ts");
  const { shutdownIdleCompactions } =
    await import("./harness/idle-compaction.ts");
  const { startIngressRecovery, stopIngressRecovery } =
    await import("./harness/ingress-recovery.ts");
  const { prewarmIsolatePool, shutdownIsolatePool } =
    await import("./harness/isolate/executor.ts");
  const { startGitWebhookSweeper, stopGitWebhookSweeper } =
    await import("./git/webhooks.ts");
  const { startSandboxSweeper, stopSandboxSweeper } =
    await import("./shared/sandbox-sweeper.ts");
  const { startSnapshotBuildWatcher, stopSnapshotBuildWatcher } =
    await import("./shared/sandbox-snapshot-builds.ts");
  const { isMachineUpgrade, machineWebSocketHandler, upgradeMachineSocket } =
    await import("./harness/sandbox/machine-executor.ts");
  const { startLegacyImport } = await import("./shared/legacy-import.ts");

  requireEnv("SERVICE_AUTH_SECRET");
  requireEnv("STAGE_TICKET_SECRET");
  requireSecretsEnv("MEDIA_TICKET_SECRET");
  requireSecretsEnv("TERMINAL_TICKET_SECRET");
  if (process.env.NATS_URL?.trim()) natsNames();

  initOtel();
  void prewarmIsolatePool().catch(() => undefined);
  startSandboxSweeper();
  startGitWebhookSweeper();
  startSnapshotBuildWatcher();
  startIngressRecovery();
  startLegacyImport();

  const route = createRoute(
    {
      accountHandler: accountHandler,
      handleByeolFilesRequest: handleByeolFilesRequest,
      handleGitRequest: handleGitRequest,
      handleMediaRequest: handleMediaRequest,
      handleMountTokensRequest: handleMountTokensRequest,
      handleSandboxFilesRequest: handleSandboxFilesRequest,
      handleSandboxPortRequest: handleSandboxPortRequest,
      handleSandboxProcessRequest: handleSandboxProcessRequest,
      handleWorkspaceExecRequest: handleWorkspaceExecRequest,
      handleWorkspaceFilesRequest: handleWorkspaceFilesRequest,
      harnessHandler: harnessHandler,
      readiness: coreReadiness,
      routesToByeolFiles: routesToByeolFiles,
      routesToGit: routesToGit,
      routesToMedia: routesToMedia,
      routesToMountTokens: routesToMountTokens,
      routesToSandboxFiles: routesToSandboxFiles,
      routesToSandboxPorts: routesToSandboxPorts,
      routesToSandboxProcesses: routesToSandboxProcesses,
      routesToWorkspaceExec: routesToWorkspaceExec,
      routesToWorkspaceFiles: routesToWorkspaceFiles,
    },
    positiveIntegerEnv("REQUEST_TIMEOUT_BUDGET_MS", DEFAULT_REQUEST_BUDGET_MS),
  );

  const server = Bun.serve({
    port: positiveIntegerEnv("PORT", 3000),
    hostname: optionalEnv("HOSTNAME") ?? "0.0.0.0",
    idleTimeout: 255,
    // Byeol's cap for the streamed file routes; buffered routes stop at MAX_BUFFERED_BODY_BYTES.
    maxRequestBodySize: 64 * 1024 * 1024 + 1024,
    fetch: (request, bunServer) =>
      isMachineUpgrade(request)
        ? upgradeMachineSocket(request, bunServer)
        : route(request, bunServer.requestIP(request)?.address),
    websocket: machineWebSocketHandler,
  });

  logInfo("Core server listening", { port: server.port });
  emitPostHogLog("Core server started", {
    lifecycle: "started",
  });

  let shuttingDown = false;
  const shutdown = async (signal: string, exitCode = 0): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logInfo("Core server shutting down", { signal: signal });
    emitPostHogLog("Core server shutdown started", {
      lifecycle: "shutdown_started",
    });
    stopIngressRecovery();
    stopGitWebhookSweeper();
    shutdownIdleCompactions();
    let drained = false;
    const deadline = new Promise<void>((resolve) =>
      setTimeout(resolve, SHUTDOWN_DEADLINE_MS),
    );
    const graceful = (async () => {
      await server.stop();
      // An admission in flight can start a worker; a finished worker leaves a usage write.
      // Usage waiting for its 5 s timer is sent now, so a drain does not wait the timer out.
      await Promise.all([flushUsage(), flushTaskUsage()]);
      await drainInFlight();
      await drainInProcessWorkers();
      await Promise.all([flushUsage(), flushTaskUsage()]);
      await drainInFlight();
      drained = true;
      shutdownIsolatePool();
      stopSandboxSweeper();
      stopSnapshotBuildWatcher();
    })().catch((err) => {
      logError("Graceful shutdown failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    await Promise.race([graceful, deadline]);
    if (!drained) {
      // Runs outlast the deadline, so fail them and hand their leases back: conversations
      // unlock now, not after the lease TTL, and the next pod's sweep starts their queues.
      const interrupted = await Promise.race([
        interruptLiveOwners(INTERRUPTED_RUN_ERROR),
        new Promise<number>((resolve): void => {
          setTimeout((): void => resolve(-1), INTERRUPT_BUDGET_MS);
        }),
      ]);
      logInfo("Core server interrupted runs past the drain deadline", {
        interrupted: interrupted,
      });
    }
    await Promise.allSettled([forceFlushOtel(), flushObservabilityNats()]);
    process.exit(exitCode);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  // A stray throw would leave every live conversation locked until its lease runs out.
  for (const event of ["unhandledRejection", "uncaughtException"] as const) {
    process.on(event, (error: unknown): void => {
      logError("Core server crashed", {
        event: event,
        error: toErrorMessage(error),
      });
      void shutdown(event, 1);
    });
  }
}

// NATS is optional for core, so a deployment without it reports Convex alone.
// Convex runs a fresh query through core's own deploy key, so a bad key reads as down.
async function coreReadiness(): Promise<Checks> {
  const nats = getSharedNatsConn();
  const [natsState, convex] = await Promise.all([
    nats ? checkNats(nats) : undefined,
    checkAnswer((): Promise<null> =>
      adminQuery(internal.runtimeLookups.readinessPing, { nonce: Date.now() }),
    ),
  ]);

  return { ...(natsState && { nats: natsState }), convex: convex };
}
