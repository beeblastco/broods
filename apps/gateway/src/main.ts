import {
  connectNats,
  natsNames,
  type NatsConnection,
} from "../../core/src/shared/nats.ts";
import {
  MACHINE_MAX_FRAME_BYTES,
  MACHINE_WEBSOCKET_PATH,
  machineSocketUrl,
} from "../../core/src/shared/machine-socket.ts";
import { requireSecretsEnv } from "../../core/src/shared/env.ts";
import {
  TERMINAL_WEBSOCKET_PATH,
  type TerminalTicket,
} from "../../core/src/shared/terminal-ticket.ts";
import {
  readinessResponse,
  type Checks,
} from "../../core/src/shared/readiness.ts";
import {
  handleAgentMessage,
  cleanupAgentSocket,
  watchUserTokenLifetime,
  type AgentTestGatewayData,
} from "./agent.ts";
import {
  cleanupObservabilitySocket,
  handleObservabilityMessage,
  notifyObservabilityDrain,
  openObservabilitySocket,
  watchObservabilityLifetime,
  type ObservabilityGatewayData,
} from "./observability.ts";
import {
  cleanupTerminalSocket,
  natsSpentTickets,
  openTerminalTicketWithSecrets,
  openTerminalUpstream,
  relayTerminalInput,
  type MachineGatewayData,
  type RelayGatewayData,
  type SpentTickets,
  type TerminalGatewayData,
} from "./terminal.ts";
import {
  matchAgentWebSocketPath,
  matchObservabilityWebSocketPath,
} from "./routes.ts";
import { cursorKey } from "./observability-cursor.ts";
import { RateLimiter } from "./rate-limiter.ts";
import { gatewayReadiness, resolveSocketScope } from "./upstream.ts";
import {
  allowedOriginPatternsFromEnv,
  clientIp,
  gatewayLimitsFromEnv,
  isOriginAllowed,
  json,
  jsonError,
  normalizeBaseUrl,
  rateLimitHeaders,
  resolveRequestId,
  websocketToken,
  websocketUpgradeHeaders,
  websocketUserToken,
  withRequestId,
  type GatewayLimits,
} from "./utils.ts";

export type GatewayData =
  | AgentTestGatewayData
  | MachineGatewayData
  | ObservabilityGatewayData
  | TerminalGatewayData;

// Caps what a burst of public `/readyz` calls can fan out to core, NATS and Convex.
const READINESS_REUSE_MS = 5_000;

let natsConnectionPromise: Promise<NatsConnection> | null = null;

export interface GatewayConfig {
  allowedOrigins: string[];
  authFailureLimiter: RateLimiter;
  coreBaseUrl: string;
  limits: GatewayLimits;
  natsConnection: () => Promise<NatsConnection>;
  readiness: () => Promise<Checks>;
  spentTickets: SpentTickets;
  terminalTicketSecrets: string[];
}

export interface GatewayRuntime {
  closeSockets: (code: number, reason: string) => void;
  fetch: (
    request: Request,
    server: Bun.Server<GatewayData>,
  ) => Promise<Response | undefined>;
  websocket: Bun.WebSocketHandler<GatewayData>;
}

// Upgrade security order: origin allowlist, auth-failure limit, capacity, then token and scope.
export function createGateway(config: GatewayConfig): GatewayRuntime {
  const sockets = new Set<Bun.ServerWebSocket<GatewayData>>();
  let pendingUpgrades = 0;
  let lastReadiness: { at: number; checks: Promise<Checks> } | undefined;

  function readiness(): Promise<Checks> {
    if (!lastReadiness || Date.now() - lastReadiness.at > READINESS_REUSE_MS) {
      lastReadiness = { at: Date.now(), checks: config.readiness() };
    }

    return lastReadiness.checks;
  }

  async function route(
    request: Request,
    server: Bun.Server<GatewayData>,
  ): Promise<Response | undefined> {
    // Traefik strips trailing slashes before it forwards.
    const pathname = new URL(request.url).pathname;

    if (
      (pathname === "/" || pathname === "/healthz") &&
      request.method === "GET"
    ) {
      return json({ status: "ok" });
    }
    if (pathname === "/readyz" && request.method === "GET") {
      return readinessResponse(await readiness());
    }

    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      if (
        !isOriginAllowed(request.headers.get("origin"), config.allowedOrigins)
      ) {
        return jsonError(403, "Origin is not allowed");
      }
      // Node's built-in WebSocket reads Bun's deflated frames as empty text.
      // Browsers always send an Origin and SDK clients do not, so only browsers get them.
      const compress = request.headers.has("origin");
      const ip = clientIp(request, server.requestIP(request)?.address);
      if (config.authFailureLimiter.blocked(ip)) {
        return jsonError(
          429,
          "Too many failed authentication attempts",
          {},
          rateLimitHeaders(
            config.authFailureLimiter.limit,
            config.authFailureLimiter.retryAfterSeconds(ip),
          ),
        );
      }
      // Pending upgrades count too, or a burst would all pass before any of them opened.
      if (sockets.size + pendingUpgrades >= config.limits.maxConnections) {
        return jsonError(503, "Gateway is at capacity");
      }

      pendingUpgrades += 1;
      try {
        let data: GatewayData | undefined;
        const observabilityPath = matchObservabilityWebSocketPath(pathname);
        const agentWebSocketPath = matchAgentWebSocketPath(pathname);
        if (pathname === TERMINAL_WEBSOCKET_PATH) {
          const token = websocketToken(request);
          const opened = openTerminalTicketWithSecrets(
            token,
            config.terminalTicketSecrets,
          );
          let ticket: TerminalTicket | null = null;
          if (opened) {
            try {
              ticket = (await config.spentTickets.spend(token)) ? opened : null;
            } catch (error: unknown) {
              console.error("terminal ticket spend failed:", error);

              return jsonError(502, "Could not verify the terminal ticket");
            }
          }
          // A bad ticket still upgrades so open can close it with a reason; a 401 is a mute 1006.
          if (!ticket) config.authFailureLimiter.allow(ip);
          data = { kind: "terminal", ticket: ticket };
        } else if (pathname === MACHINE_WEBSOCKET_PATH) {
          // Core checks the daemon's bearer and refuses with a close code.
          const token = websocketToken(request);
          if (!token) return jsonError(401, "Missing WebSocket token");

          data = {
            kind: "machine",
            authFailureLimiter: config.authFailureLimiter,
            ip: ip,
            ticket: {
              url: machineSocketUrl(config.coreBaseUrl),
              authorization: `Bearer ${token}`,
            },
          };
        } else if (observabilityPath || agentWebSocketPath) {
          const token = websocketToken(request);
          if (!token) return jsonError(401, "Missing WebSocket token");
          const userToken = agentWebSocketPath
            ? websocketUserToken(request)
            : undefined;

          // Per-socket scope: a runtime key opens the agent socket, never the observability one.
          const resolved = await resolveSocketScope(
            observabilityPath ? "observability" : "agent",
            token,
            config.coreBaseUrl,
            fetch,
            userToken,
          );
          if (resolved.kind === "unavailable")
            return jsonError(502, "Could not verify the WebSocket token");
          if (resolved.kind === "invalid") {
            config.authFailureLimiter.allow(ip);

            return jsonError(401, "Invalid WebSocket token");
          }
          const { scope } = resolved;
          if (observabilityPath) {
            // The socket closes at expiresAt; a core that names none gets no open-ended socket.
            const { expiresAt } = scope;
            if (expiresAt === undefined || !Number.isFinite(expiresAt))
              return jsonError(502, "Could not verify the WebSocket token");
            if (
              scope.projectSlug !== decodeURIComponent(observabilityPath[1]) ||
              scope.stageSlug !== decodeURIComponent(observabilityPath[2])
            ) {
              return jsonError(
                403,
                "WebSocket scope does not match the requested project/stage",
                { code: "scope_mismatch" },
              );
            }
            data = {
              kind: "observability",
              compress: compress,
              scope: { ...scope, expiresAt: expiresAt },
              token: token,
              ...(config.terminalTicketSecrets[0]
                ? {
                    cursorKey: cursorKey(
                      config.terminalTicketSecrets[0],
                      scope,
                    ),
                  }
                : {}),
            };
          } else if (agentWebSocketPath) {
            // Attach never posts through core's run path, so the endpoint check must happen here.
            if (
              !scope.endpointIds.includes(agentWebSocketPath.endpointId) ||
              (agentWebSocketPath.projectSlug !== undefined &&
                scope.projectSlug !== agentWebSocketPath.projectSlug) ||
              (agentWebSocketPath.stageSlug !== undefined &&
                scope.stageSlug !== agentWebSocketPath.stageSlug)
            ) {
              return jsonError(
                403,
                "WebSocket scope does not match the requested endpoint",
                { code: "scope_mismatch" },
              );
            }
            data = {
              kind: "agent-test",
              compress: compress,
              corePath: pathname.slice(0, -"/ws".length),
              token: token,
              coreBaseUrl: config.coreBaseUrl,
              accountId: scope.accountId,
              ...(userToken ? { userToken: userToken } : {}),
              ...(scope.userTokenExpiresAt !== undefined
                ? { userTokenExpiresAt: scope.userTokenExpiresAt }
                : {}),
              ...(scope.conversationPrefix
                ? { conversationPrefix: scope.conversationPrefix }
                : {}),
            };
          }
        }
        if (data) {
          const upgraded = server.upgrade(request, {
            headers: websocketUpgradeHeaders(request),
            data: data,
          });

          if (upgraded) return undefined;
          // Unopened, so the client may retry it; a failed release leaves it spent, the safe side.
          if (data.kind === "terminal" && data.ticket) {
            await config.spentTickets
              .release(websocketToken(request))
              .catch((error: unknown): void => {
                console.error("terminal ticket release failed:", error);
              });
          }

          return jsonError(400, "WebSocket upgrade failed");
        }
      } finally {
        pendingUpgrades -= 1;
      }
    }

    return jsonError(404, "Not found");
  }

  async function handleRequest(
    request: Request,
    server: Bun.Server<GatewayData>,
  ): Promise<Response | undefined> {
    const requestId = resolveRequestId(request.headers.get("x-request-id"));
    try {
      const response = await route(request, server);

      return response && withRequestId(response, requestId);
    } catch (error) {
      if (error instanceof URIError)
        return withRequestId(jsonError(400, "Malformed URL path"), requestId);
      console.error("gateway request failed:", {
        requestId: requestId,
        error: error,
      });

      return withRequestId(jsonError(500, "Internal gateway error"), requestId);
    }
  }

  const websocket: Bun.WebSocketHandler<GatewayData> = {
    // Bun has one frame cap per server: sized for the machine socket, others checked in message.
    maxPayloadLength: Math.max(
      config.limits.maxPayloadBytes,
      MACHINE_MAX_FRAME_BYTES,
    ),
    // One shared compressor, reset per message: no memory per socket. A browser's agent and
    // observability sends opt in; every other send stays raw.
    perMessageDeflate: true,
    backpressureLimit: config.limits.backpressureBytes,
    closeOnBackpressureLimit: true,
    idleTimeout: config.limits.idleTimeoutSeconds,
    open: function (socket): void {
      sockets.add(socket);
      if (socket.data.kind === "observability") {
        const observability =
          socket as Bun.ServerWebSocket<ObservabilityGatewayData>;
        openObservabilitySocket(observability);
        watchObservabilityLifetime(observability, config.coreBaseUrl);
      }
      if (socket.data.kind === "terminal" || socket.data.kind === "machine")
        openTerminalUpstream(socket as Bun.ServerWebSocket<RelayGatewayData>);
      if (socket.data.kind === "agent-test")
        watchUserTokenLifetime(
          socket as Bun.ServerWebSocket<AgentTestGatewayData>,
        );
    },
    message: async function (socket, rawMessage): Promise<void> {
      if (
        socket.data.kind !== "machine" &&
        Buffer.byteLength(rawMessage) > config.limits.maxPayloadBytes
      ) {
        socket.close(1009, "message too big");

        return;
      }
      if (socket.data.kind === "terminal" || socket.data.kind === "machine") {
        relayTerminalInput(
          socket as Bun.ServerWebSocket<RelayGatewayData>,
          rawMessage,
        );

        return;
      }

      if (socket.data.kind === "observability") {
        await handleObservabilityMessage(
          socket as Bun.ServerWebSocket<ObservabilityGatewayData>,
          rawMessage,
          config.natsConnection,
        );

        return;
      }

      handleAgentMessage(
        socket as Bun.ServerWebSocket<AgentTestGatewayData>,
        rawMessage,
        config.limits,
        config.natsConnection,
      );
    },
    drain: function (socket): void {
      if (socket.data.kind === "observability") {
        notifyObservabilityDrain(
          socket as Bun.ServerWebSocket<ObservabilityGatewayData>,
        );
      }
    },
    close: function (socket): void {
      sockets.delete(socket);
      if (socket.data.kind === "terminal" || socket.data.kind === "machine") {
        cleanupTerminalSocket(socket as Bun.ServerWebSocket<RelayGatewayData>);

        return;
      }
      if (socket.data.kind === "observability") {
        cleanupObservabilitySocket(
          socket as Bun.ServerWebSocket<ObservabilityGatewayData>,
        );

        return;
      }

      cleanupAgentSocket(socket as Bun.ServerWebSocket<AgentTestGatewayData>);
    },
  };

  return {
    closeSockets: function (code: number, reason: string): void {
      for (const socket of sockets) socket.close(code, reason);
    },
    fetch: handleRequest,
    websocket: websocket,
  };
}

export function gatewayConfigFromEnv(): GatewayConfig {
  const coreBaseUrl = normalizeBaseUrl(process.env.BROODS_CORE_URL ?? "");
  const natsConfigured = Boolean(process.env.NATS_URL?.trim());

  return {
    allowedOrigins: allowedOriginPatternsFromEnv(),
    authFailureLimiter: new RateLimiter(
      Number(process.env.GATEWAY_AUTH_FAILURES_PER_MINUTE ?? "") || 20,
      60_000,
    ),
    coreBaseUrl: coreBaseUrl,
    limits: gatewayLimitsFromEnv(),
    natsConnection: getNatsConnection,
    readiness: (): Promise<Checks> =>
      gatewayReadiness(
        coreBaseUrl,
        natsConfigured ? getNatsConnection() : null,
      ),
    spentTickets: natsSpentTickets(getNatsConnection),
    terminalTicketSecrets: requireSecretsEnv("TERMINAL_TICKET_SECRET"),
  };
}

if (import.meta.main) {
  // A pod missing its environment fails the rollout instead of the first attach.
  if (process.env.NATS_URL?.trim()) natsNames();
  const config = gatewayConfigFromEnv();
  const gateway = createGateway(config);
  const server = Bun.serve<GatewayData>({
    port: Number(process.env.PORT ?? "3000"),
    hostname: process.env.BIND_HOST ?? process.env.HOSTNAME ?? "0.0.0.0",
    idleTimeout: config.limits.idleTimeoutSeconds,
    fetch: gateway.fetch,
    websocket: gateway.websocket,
  });

  // SIGTERM or a stray throw closes sockets with 1012 so clients reconnect to another pod.
  let stopping = false;
  const shutdown = (exitCode: number): void => {
    if (stopping) return;
    stopping = true;
    // Exit is chained before the close, so a throw from it cannot strand us.
    void server.stop().finally((): never => process.exit(exitCode));
    gateway.closeSockets(1012, "gateway restarting");
  };
  process.once("SIGTERM", (): void => shutdown(0));
  for (const event of ["unhandledRejection", "uncaughtException"] as const) {
    process.on(event, (error: unknown): void => {
      console.error(`gateway ${event}:`, error);
      shutdown(1);
    });
  }

  process.stdout.write(
    `gateway listening on ${server.hostname}:${server.port}\n`,
  );
}

function getNatsConnection(): Promise<NatsConnection> {
  if (!natsConnectionPromise) {
    const natsUrl = process.env.NATS_URL?.trim();
    if (!natsUrl) throw new Error("Gateway requires NATS_URL");

    const pending = connectNats({
      servers: natsUrl,
      token: process.env.NATS_TOKEN?.trim() || undefined,
      maxReconnectAttempts: -1,
    })
      .then((connection) => {
        void connection.closed().then(() => {
          if (natsConnectionPromise === pending) natsConnectionPromise = null;
        });

        return connection;
      })
      .catch((error) => {
        if (natsConnectionPromise === pending) natsConnectionPromise = null;
        throw error;
      });
    natsConnectionPromise = pending;
  }

  return natsConnectionPromise;
}
