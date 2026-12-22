import { ClientError } from "@broods/convex/model/clientError";
import {
  authorize,
  rolePrincipal,
  type ApiResource,
  type RolePrincipal,
} from "@broods/convex/model/apiAuthorization";
import { MACHINE_KEY_PREFIX } from "@broods/convex/model/accountSecrets";
import { extractBearerToken, resolveBearerAuth } from "../../shared/auth.ts";
import type { McpRecord } from "../../shared/domain/mcp.ts";
import { toErrorMessage } from "../../shared/errors.ts";
import { waitUntil } from "../../shared/in-flight.ts";
import { logInfo, logWarn } from "../../shared/log.ts";
import {
  MACHINE_CLOSE,
  MACHINE_MAX_FRAME_BYTES,
  MACHINE_WEBSOCKET_PATH,
  occupiedReason,
  parseDaemonFrame,
  type ComputerInput,
  type MachineComputerFrame,
  type MachineComputerResultFrame,
  type MachineExecFrame,
  type MachineHelloFrame,
  type MachineMcpCallFrame,
  type MachineMcpListFrame,
  type MachineMcpResultFrame,
  type MachineMcpToolsFrame,
  type MachineReadyFrame,
  type MachineResultFrame,
} from "../../shared/machine-socket.ts";
import { getStorage, type MachineConnectionRef } from "../../shared/storage.ts";
import { byeolMount, revokeSandboxTokens } from "./byeol-mount.ts";
import { mountAttribution } from "./s3-mount.ts";
import type {
  SandboxExecutor,
  SandboxExecutorConfig,
  SandboxRunRequest,
  SandboxRunResult,
} from "./types.ts";
import { configString, mergeSandboxEnv, truncateText } from "./utils.ts";

const COMPUTER_REPLY_MS = 30_000;
const HEARTBEAT_MS = 60_000;
const LEGACY_COMPUTER_ACTIONS: readonly string[] = [
  "cursor_position",
  "double_click",
  "hold_key",
  "key",
  "left_click",
  "left_click_drag",
  "left_mouse_down",
  "left_mouse_up",
  "middle_click",
  "mouse_move",
  "right_click",
  "screenshot",
  "scroll",
  "triple_click",
  "type",
  "wait",
  "zoom",
];
const MACHINE_PROOF_WINDOW_MS = 60_000;
// A daemon back within this keeps its mounts; past it, or once refused, their tokens are revoked.
const MOUNT_SESSION_GRACE_MS = 60_000;
// Codex's per-tool default; a local server slower than that is hung.
const MCP_REPLY_MS = 60_000;
// The mount script waits up to 15 s for the disk.
const MOUNT_TIMEOUT_SECONDS = 30;
const REPLY_GRACE_MS = 5_000;
const UNAUTHORIZED_GRACE_MS = 5_000;
// Live daemon sockets exist only here; Convex just mirrors them for the dashboard.
const connections = new Map<string, MachineConnection>();
// By registry key, and past the socket: the mounts on the computer outlive a dropped connection.
const mountSessions = new Map<string, MountSession>();
// Proofs already spent, by expiry: one captured in transit opens nothing.
const usedProofs = new Map<string, number>();
let heartbeat: ReturnType<typeof setInterval> | undefined;

type MachineReply =
  | MachineComputerResultFrame
  | MachineMcpResultFrame
  | MachineMcpToolsFrame
  | MachineResultFrame;

type MachineRequest =
  | MachineComputerFrame
  | MachineExecFrame
  | MachineMcpCallFrame
  | MachineMcpListFrame;

interface MachineConnection {
  computer: boolean;
  computerActions: ReadonlySet<string>;
  computerUnavailable?: string;
  display?: { width: number; height: number };
  hostname?: string;
  instance?: string;
  mcp: ReadonlySet<string>;
  mounts: MountSession;
  name: string;
  pending: Map<string, PendingReply>;
  ref: MachineConnectionRef;
  socket: Bun.ServerWebSocket<MachineSocketData>;
  stageId?: string;
}

export interface MachineSocketData {
  accountId?: string;
  authorization?: string;
  claimed?: boolean;
  /** Counts credential checks, so a slow older one never overwrites a newer answer. */
  checks?: number;
  closed?: boolean;
  expiresAt?: number;
  expiry?: ReturnType<typeof setTimeout>;
  key?: string;
  /** Set for a `bmac_` proof: the one record it may claim and the agents it serves. */
  machine?: { sandboxConfigId: string; allowedAgents: ReadonlySet<string> };
  role?: RolePrincipal;
  claim?: ApiResource;
  stage?: { projectId: string; stageId: string };
  /** A member's stage ticket: an account-level record would serve every other stage too. */
  stageOnly?: true;
}

// One daemon's mount tokens: the `sub` they all name and the workspaces it mounted with them.
interface MountSession {
  sub: string;
  instance?: string;
  namespaces: Set<string>;
  expiry?: ReturnType<typeof setTimeout>;
}

interface PendingReply {
  reject: (error: Error) => void;
  resolve: (reply: MachineReply) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class MachineSandboxExecutor implements SandboxExecutor {
  readonly #config: SandboxExecutorConfig;

  constructor(config: SandboxExecutorConfig) {
    this.#config = config;
  }

  async run(request: SandboxRunRequest): Promise<SandboxRunResult> {
    const connection = connectedMachine(this.#config);
    // Before the token exists, so a session that ends meanwhile revokes this one too.
    if (request.namespace) connection.mounts.namespaces.add(request.namespace);
    const mount = request.namespace
      ? await byeolMount(
          this.#config.storage,
          request.namespace,
          (disk): string => `"$HOME/.broods/workspaces/${disk}"`,
          mountAttribution(this.#config, request),
          connection.mounts.sub,
        )
      : undefined;
    // Its own exec: a token in the command's env stays readable in /proc after `unset`.
    if (mount) {
      const mounted = await sendFrame(
        connection,
        {
          type: "exec",
          id: crypto.randomUUID(),
          code: mount.script,
          env: mount.env,
          timeoutSeconds: MOUNT_TIMEOUT_SECONDS,
          outputLimitBytes: request.outputLimitBytes,
        },
        MOUNT_TIMEOUT_SECONDS * 1000 + REPLY_GRACE_MS,
      );
      if (mounted.type !== "result" || mounted.exitCode !== 0)
        throw new Error(
          `machine workspace mount failed\n${mounted.type === "result" ? mounted.stderr : mounted.type}`,
        );
    }
    const frame: MachineExecFrame = {
      type: "exec",
      id: crypto.randomUUID(),
      code: mount
        ? `cd ${mount.path} || exit 1\n${request.code}`
        : request.code,
      cwd: configString(this.#config.options?.cwd),
      env: mergeSandboxEnv(this.#config.envVars, {
        principal: request.principal,
      }),
      timeoutSeconds: request.timeoutSeconds,
      outputLimitBytes: request.outputLimitBytes,
    };
    const reply = await sendFrame(
      connection,
      frame,
      frame.timeoutSeconds * 1000 + REPLY_GRACE_MS,
    );
    if (reply.type !== "result") {
      throw new Error(`machine sandbox answered an exec with ${reply.type}`);
    }
    const stdout = truncateText(reply.stdout, request.outputLimitBytes);
    const stderr = truncateText(reply.stderr, request.outputLimitBytes);

    return {
      ok: reply.exitCode === 0,
      runtime: "bash",
      exitCode: reply.exitCode,
      stdout: stdout.value,
      stderr: stderr.value,
      durationMs: reply.durationMs,
      timedOut: reply.timedOut,
      truncated: reply.truncated || stdout.truncated || stderr.truncated,
      provider: "machine",
    };
  }
}

export function isMachineUpgrade(request: Request): boolean {
  return (
    request.method === "GET" &&
    request.headers.get("upgrade")?.toLowerCase() === "websocket" &&
    new URL(request.url).pathname === MACHINE_WEBSOCKET_PATH
  );
}

export const machineWebSocketHandler: Bun.WebSocketHandler<MachineSocketData> =
  {
    maxPayloadLength: MACHINE_MAX_FRAME_BYTES,
    open: function (socket): void {
      if (socket.data.accountId) {
        armExpiry(socket);

        return;
      }
      // Closing here races the relay's first frame and reaches the daemon as 1006, so a refused
      // bearer is closed on its first frame, or at this deadline when it sends none.
      socket.data.expiry = setTimeout(
        (): void =>
          socket.close(
            MACHINE_CLOSE.unauthorized.code,
            MACHINE_CLOSE.unauthorized.reason,
          ),
        UNAUTHORIZED_GRACE_MS,
      );
    },
    message: function (socket, raw): void {
      const accountId = socket.data.accountId;
      if (!accountId) {
        socket.close(
          MACHINE_CLOSE.unauthorized.code,
          MACHINE_CLOSE.unauthorized.reason,
        );

        return;
      }
      const frame = parseDaemonFrame(raw);
      // A second hello during the async claim would register this socket twice.
      if (!frame || (frame.type === "hello" && socket.data.claimed)) {
        socket.close(
          MACHINE_CLOSE.badFrame.code,
          MACHINE_CLOSE.badFrame.reason,
        );

        return;
      }
      if (frame.type === "credential") {
        void refreshCredential(socket, frame.token);

        return;
      }
      if (frame.type !== "hello") {
        if (socket.data.key) settleReply(socket.data.key, frame);

        return;
      }
      socket.data.claimed = true;
      claimSandbox(socket, accountId, frame).catch((error: unknown): void => {
        logWarn("Machine sandbox claim failed", {
          accountId: accountId,
          sandbox: frame.sandbox,
          error: toErrorMessage(error),
        });
        socket.close(1011, "sandbox lookup failed");
      });
    },
    close: function (socket, code): void {
      socket.data.closed = true;
      clearTimeout(socket.data.expiry);
      const key = socket.data.key;
      const connection = key ? connections.get(key) : undefined;
      // A replaced socket must not tear down its successor's registration.
      if (!key || !connection || connection.socket !== socket) return;
      connections.delete(key);
      const refused =
        code === MACHINE_CLOSE.unauthorized.code ||
        code === MACHINE_CLOSE.unknownSandbox.code;
      if (refused) endMountSession(key);
      else
        connection.mounts.expiry = setTimeout(
          (): void => endMountSession(key),
          MOUNT_SESSION_GRACE_MS,
        );
      mirrorConnection(() =>
        getStorage().machineConnections.disconnected(connection.ref),
      );
      if (connections.size === 0) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
      rejectPending(
        connection,
        `machine sandbox "${connection.name}" disconnected while the command was running`,
      );
      logInfo("Machine sandbox disconnected", {
        accountId: socket.data.accountId,
        sandbox: connection.name,
      });
    },
  };

export async function runMachineComputerAction(
  config: SandboxExecutorConfig,
  input: ComputerInput,
): Promise<MachineComputerResultFrame> {
  const connection = connectedMachine(config);
  if (!connection.computer) {
    throw new ClientError(computerOffMessage(connection), "conflict");
  }
  const missing = requiredComputerActions(input).find(
    (action): boolean => !connection.computerActions.has(action),
  );
  if (missing) {
    throw new ClientError(
      `the broods CLI on machine sandbox "${connection.name}" is too old for ${missing}. On that computer, update it with \`npm install -g broods\`, then restart it: \`broods machine start\`, or stop it in its terminal and rerun \`broods machine ${connection.name} --computer\`.`,
      "conflict",
    );
  }
  const frame: MachineComputerFrame = {
    ...input,
    type: "computer",
    id: crypto.randomUUID(),
  };
  const stepDuration = (input.actions ?? []).reduce(
    (total, step): number => total + (step.duration ?? 0),
    0,
  );
  const reply = await sendFrame(
    connection,
    frame,
    COMPUTER_REPLY_MS + ((input.duration ?? 0) + stepDuration) * 1000,
  );
  if (reply.type !== "computer-result") {
    throw new Error(
      `machine sandbox answered a computer action with ${reply.type}`,
    );
  }

  return reply;
}

export async function runMachineMcpCall(
  record: McpRecord,
  tool: string,
  args: Record<string, unknown>,
  agentId: string | undefined,
): Promise<Record<string, unknown>> {
  const reply = await sendFrame(
    machineServingMcp(record, agentId),
    {
      type: "mcp-call",
      id: crypto.randomUUID(),
      server: record.name,
      tool: tool,
      args: args,
    },
    MCP_REPLY_MS,
  );
  if (reply.type !== "mcp-result") {
    throw new Error(`machine sandbox answered an MCP call with ${reply.type}`);
  }
  if (!reply.result) {
    throw new Error(reply.error ?? "machine sandbox returned no MCP result");
  }

  return reply.result;
}

export async function runMachineMcpList(
  record: McpRecord,
  agentId: string | undefined,
): Promise<Record<string, unknown>[]> {
  const reply = await sendFrame(
    machineServingMcp(record, agentId),
    { type: "mcp-list", id: crypto.randomUUID(), server: record.name },
    MCP_REPLY_MS,
  );
  if (reply.type !== "mcp-tools") {
    throw new Error(
      `machine sandbox answered an MCP listing with ${reply.type}`,
    );
  }
  if (!reply.tools) {
    throw new Error(reply.error ?? "machine sandbox returned no MCP listing");
  }

  return reply.tools;
}

// Upgrades even a bearer with no account, so the daemon reads a 4401 close, not a bare 1006.
export async function upgradeMachineSocket(
  request: Request,
  server: Bun.Server<MachineSocketData>,
): Promise<Response | undefined> {
  const authorization = request.headers.get("authorization") ?? "";
  const machine = await resolveMachineKey(authorization, true);
  // The general resolver never sees a machine proof, so no other route accepts one.
  const auth = machine
    ? null
    : await resolveBearerAuth({ authorization: authorization });
  // A claim gets every exec's env secrets: the frontend runtime key and a ticket without
  // sandboxWrite are refused, and each heartbeat re-resolves the bearer to drop a revoked one.
  let data: MachineSocketData = {};
  if (machine) {
    data = {
      accountId: machine.accountId,
      authorization: authorization,
      machine: machine,
    };
  } else if (auth?.kind === "account") {
    data = { accountId: auth.account.accountId, authorization: authorization };
  } else if (auth?.kind === "role") {
    const { projectId, stageId } = auth.role;
    data = {
      accountId: auth.account.accountId,
      authorization: authorization,
      role: auth.role,
      ...(projectId && stageId
        ? { stage: { projectId: projectId, stageId: stageId } }
        : {}),
    };
  } else if (
    auth?.kind === "deployment" &&
    auth.stageTicket?.sandboxWrite === true
  ) {
    data = {
      accountId: auth.account.accountId,
      authorization: authorization,
      expiresAt: auth.stageTicket.expiresAt,
      stage: {
        projectId: auth.stageTicket.projectId,
        stageId: auth.stageTicket.stageId,
      },
      ...(auth.stageTicket.admin ? {} : { stageOnly: true as const }),
    };
  }

  return server.upgrade(request, { data: data })
    ? undefined
    : Response.json({ error: "WebSocket upgrade failed" }, { status: 400 });
}

function armExpiry(socket: Bun.ServerWebSocket<MachineSocketData>): void {
  const expiresAt = socket.data.expiresAt;
  if (expiresAt === undefined) return;
  clearTimeout(socket.data.expiry);
  socket.data.expiry = setTimeout(
    (): void =>
      socket.close(MACHINE_CLOSE.expired.code, MACHINE_CLOSE.expired.reason),
    expiresAt - Date.now(),
  );
}

async function claimSandbox(
  socket: Bun.ServerWebSocket<MachineSocketData>,
  accountId: string,
  hello: MachineHelloFrame,
): Promise<void> {
  const stage = socket.data.stage;
  const pinned = socket.data.machine?.sandboxConfigId;
  const named = (
    pinned
      ? [await getStorage().sandboxConfigs.getById(accountId, pinned)]
      : await getStorage().sandboxConfigs.list(accountId)
  ).flatMap((entry) =>
    entry?.name === hello.sandbox && entry.config.provider === "machine"
      ? [entry]
      : [],
  );
  // A ticket claims its own stage's record or, for an owner or admin, an account-level one.
  const record = stage
    ? (named.find(
        (entry) =>
          entry.projectId === stage.projectId &&
          entry.stageId === stage.stageId,
      ) ??
      (socket.data.stageOnly
        ? undefined
        : named.find(
            (entry) =>
              entry.projectId === undefined && entry.stageId === undefined,
          )))
    : named[0];
  // A registered computer's record is its own: a login cannot stand in for it and skip its list.
  const registered =
    record !== undefined &&
    pinned === undefined &&
    (await getStorage().machineKeys.registered(record.sandboxId));
  // Read again: a revoke or a new list since the upgrade found no connection to recheck.
  const current = pinned
    ? await resolveMachineKey(socket.data.authorization ?? "", false)
    : undefined;
  // Closed during the lookups: registering it now would leave a dead holder refusing the next one.
  if (socket.data.closed) return;
  // Checked here, not at upgrade: the sandbox name only arrives in the hello.
  const claim: ApiResource | undefined = record && {
    type: "sandboxes",
    id: record.sandboxId,
    projectId: record.projectId,
    stageId: record.stageId,
  };
  const denied =
    claim !== undefined &&
    socket.data.role !== undefined &&
    !authorize(rolePrincipal(socket.data.role), "sandboxes:write", claim).allow;
  if (denied) {
    logWarn("Machine sandbox claim refused", {
      accountId: accountId,
      sandbox: hello.sandbox,
      roleId: socket.data.role?.roleId,
      host: hello.hostname,
    });
  }
  if (!record || denied) {
    socket.close(
      MACHINE_CLOSE.unknownSandbox.code,
      MACHINE_CLOSE.unknownSandbox.reason,
    );

    return;
  }
  if (registered || current?.sandboxConfigId !== pinned) {
    const refusal = registered
      ? MACHINE_CLOSE.registered
      : MACHINE_CLOSE.unauthorized;
    socket.close(refusal.code, refusal.reason);

    return;
  }
  if (current) socket.data.machine = current;
  const key = registryKey(accountId, record.sandboxId);
  const previous = connections.get(key);
  // Only the same daemon instance reclaims silently; any other needs --force, which a machine
  // key never gets: a stolen one must not evict the real computer.
  const sameInstance = Boolean(
    hello.instance && hello.instance === previous?.instance,
  );
  if (
    previous &&
    (hello.force !== true || socket.data.machine !== undefined) &&
    !sameInstance
  ) {
    logWarn("Machine sandbox claim refused", {
      accountId: accountId,
      sandbox: record.name,
      holder: previous.hostname,
      host: hello.hostname,
    });
    socket.close(
      MACHINE_CLOSE.occupied.code,
      occupiedReason(previous.hostname),
    );

    return;
  }
  if (previous) {
    rejectPending(previous, MACHINE_CLOSE.replaced.reason);
    previous.socket.close(
      MACHINE_CLOSE.replaced.code,
      MACHINE_CLOSE.replaced.reason,
    );
  }
  socket.data.key = key;
  socket.data.claim = claim;
  const ref: MachineConnectionRef = {
    accountId: accountId,
    connectionId: crypto.randomUUID(),
    sandboxConfigId: record.sandboxId,
  };
  connections.set(key, {
    computer: hello.computer === true,
    // A CLI that lists no actions predates open_application and newer actions.
    computerActions: new Set<string>(
      hello.computerActions ?? LEGACY_COMPUTER_ACTIONS,
    ),
    ...(hello.computerUnavailable
      ? { computerUnavailable: hello.computerUnavailable }
      : {}),
    ...(hello.display ? { display: hello.display } : {}),
    ...(hello.hostname ? { hostname: hello.hostname } : {}),
    ...(hello.instance ? { instance: hello.instance } : {}),
    mcp: new Set(hello.mcp),
    mounts: mountSession(key, hello.instance),
    name: record.name,
    pending: new Map(),
    ref: ref,
    socket: socket,
    ...(record.stageId ? { stageId: record.stageId } : {}),
  });
  sendReady(socket, record.sandboxId);
  // Covers a change that landed during the lookups above.
  void revalidate(socket);
  const replaced = previous !== undefined && !sameInstance;
  void getStorage().auditLedger.append({
    accountId: accountId,
    action: replaced ? "machine.replaced" : "machine.connected",
    resource: { kind: "sandbox", id: record.sandboxId, name: record.name },
    summary: replaced
      ? `Machine ${record.name} was taken over by ${hello.hostname ?? "another computer"}`
      : `Machine ${record.name} connected from ${hello.hostname ?? "a computer"}`,
    details: {
      hostname: hello.hostname,
      previousHostname: previous?.hostname,
      credential: socket.data.machine
        ? "machineKey"
        : socket.data.role
          ? "role"
          : socket.data.expiresAt === undefined
            ? "accountKey"
            : "stageTicket",
    },
  });
  mirrorConnection(() =>
    getStorage().machineConnections.connected({
      ...ref,
      computer: hello.computer === true,
      hostname: hello.hostname,
      mcp: hello.mcp ?? [],
      platform: hello.platform,
      specs: hello.specs,
    }),
  );
  heartbeat ??= setInterval(sendHeartbeats, HEARTBEAT_MS);
  logInfo("Machine sandbox connected", {
    accountId: accountId,
    sandbox: record.name,
    computer: hello.computer === true,
    mcp: hello.mcp,
    host: hello.hostname,
    platform: hello.platform,
  });
}

/** Judges the credential of the daemon on this record now, not at its next heartbeat. */
export async function recheckMachine(
  accountId: string,
  sandboxConfigId: string,
): Promise<void> {
  const connection = connections.get(registryKey(accountId, sandboxConfigId));
  if (connection) await revalidate(connection.socket);
}

export function isMachineConnected(config: SandboxExecutorConfig): boolean {
  const plane = config.controlPlane;

  return Boolean(
    plane?.sandboxConfigId &&
    connections.has(registryKey(plane.accountId, plane.sandboxConfigId)),
  );
}

export function machineDisplay(
  config: SandboxExecutorConfig,
): { width: number; height: number } | undefined {
  const plane = config.controlPlane;

  return plane?.sandboxConfigId
    ? connections.get(registryKey(plane.accountId, plane.sandboxConfigId))
        ?.display
    : undefined;
}

export function machineSupportsAction(
  config: SandboxExecutorConfig,
  action: string,
): boolean {
  const plane = config.controlPlane;

  return Boolean(
    plane?.sandboxConfigId &&
    connections
      .get(registryKey(plane.accountId, plane.sandboxConfigId))
      ?.computerActions.has(action),
  );
}

function computerOffMessage(connection: MachineConnection): string {
  if (connection.computerUnavailable) {
    return `computer use is unavailable on machine sandbox "${connection.name}": ${connection.computerUnavailable}`;
  }
  if (connection.socket.data.machine) {
    return `computer use is off on machine sandbox "${connection.name}". On that computer, turn on "Screen control" in the Broods menu.`;
  }

  return `computer use is off on machine sandbox "${connection.name}". On that computer, stop it and rerun \`broods machine ${connection.name} --computer\`.`;
}

function requiredComputerActions(input: ComputerInput): string[] {
  return [
    input.action,
    ...(input.actions?.map((step): string => step.action) ?? []),
  ];
}

function connectedMachine(config: SandboxExecutorConfig): MachineConnection {
  const plane = config.controlPlane;
  if (!plane?.sandboxConfigId) {
    throw new Error("machine sandbox needs a sandbox config record");
  }
  const connection = connections.get(
    registryKey(plane.accountId, plane.sandboxConfigId),
  );
  if (!connection) {
    throw new ClientError(
      `machine sandbox "${plane.name}" is not connected. Run \`broods machine ${plane.name}\` on that computer.`,
      "conflict",
    );
  }
  assertAgentAllowed(connection, plane.agentId);

  return connection;
}

// A registered computer serves only the agents on its list, which starts empty.
function assertAgentAllowed(
  connection: MachineConnection,
  agentId: string | undefined,
): void {
  const allowed = connection.socket.data.machine?.allowedAgents;
  if (!allowed || (agentId !== undefined && allowed.has(agentId))) return;
  throw new ClientError(
    `machine sandbox "${connection.name}" does not allow this agent. Add agent ${agentId ?? "(none)"} to its allow list.`,
    "forbidden",
  );
}

function machineServingMcp(
  record: McpRecord,
  agentId: string | undefined,
): MachineConnection {
  const sandbox = record.sandbox ?? "";
  const named = [...connections.values()].filter(
    (entry) =>
      entry.socket.data.accountId === record.accountId &&
      entry.name === sandbox,
  );
  // The row's own stage first, then the account-level record: never another stage's computer.
  const connection =
    named.find((entry) => entry.stageId === record.stageId) ??
    named.find((entry) => entry.stageId === undefined);
  if (!connection) {
    throw new ClientError(
      `machine sandbox "${sandbox}" is not connected. Run \`broods machine ${sandbox} --mcp <file>\` on that computer.`,
      "conflict",
    );
  }
  assertAgentAllowed(connection, agentId);
  if (!connection.mcp.has(record.name)) {
    throw new ClientError(
      `machine sandbox "${sandbox}" does not serve MCP server "${record.name}". Add it under mcpServers in its --mcp file.`,
      "conflict",
    );
  }

  return connection;
}

// The same daemon coming back keeps the session its live mounts run on; any other gets a new one.
function mountSession(key: string, instance: string | undefined): MountSession {
  const held = mountSessions.get(key);
  if (held && instance !== undefined && held.instance === instance) {
    clearTimeout(held.expiry);

    return held;
  }
  endMountSession(key);
  const session: MountSession = {
    sub: crypto.randomUUID(),
    namespaces: new Set(),
    ...(instance ? { instance: instance } : {}),
  };
  mountSessions.set(key, session);

  return session;
}

function endMountSession(key: string): void {
  const session = mountSessions.get(key);
  if (!session) return;
  clearTimeout(session.expiry);
  mountSessions.delete(key);
  for (const namespace of session.namespaces)
    waitUntil(revokeSandboxTokens(namespace, session.sub));
}

function mirrorConnection(write: () => Promise<void>): void {
  Promise.resolve()
    .then(write)
    .catch((error: unknown): void => {
      logWarn("Machine connection mirror failed", {
        error: toErrorMessage(error),
      });
    });
}

async function refreshCredential(
  socket: Bun.ServerWebSocket<MachineSocketData>,
  token: string,
): Promise<void> {
  const authorization = `Bearer ${token}`;
  let auth: Awaited<ReturnType<typeof resolveBearerAuth>>;
  try {
    auth = await resolveBearerAuth({ authorization: authorization });
  } catch (error: unknown) {
    logWarn("Machine sandbox credential refresh failed", {
      accountId: socket.data.accountId,
      error: toErrorMessage(error),
    });

    return;
  }
  if (socket.data.closed) return;
  const ticket =
    auth?.kind === "deployment" &&
    auth.account.accountId === socket.data.accountId
      ? auth.stageTicket
      : undefined;
  const stage = socket.data.stage;
  if (
    socket.data.expiresAt === undefined ||
    ticket?.sandboxWrite !== true ||
    ticket.projectId !== stage?.projectId ||
    ticket.stageId !== stage?.stageId
  ) {
    logWarn("Machine sandbox credential refresh refused", {
      accountId: socket.data.accountId,
    });
    socket.close(
      MACHINE_CLOSE.unauthorized.code,
      MACHINE_CLOSE.unauthorized.reason,
    );

    return;
  }
  // Two refreshes can resolve out of order; the older ticket never wins.
  if (ticket.expiresAt <= socket.data.expiresAt) return;
  socket.data.authorization = authorization;
  socket.data.expiresAt = ticket.expiresAt;
  armExpiry(socket);
  const connection = socket.data.key
    ? connections.get(socket.data.key)
    : undefined;
  if (connection?.socket === socket) {
    sendReady(socket, connection.ref.sandboxConfigId);
  }
}

function registryKey(accountId: string, sandboxConfigId: string): string {
  return `${accountId}:${sandboxConfigId}`;
}

function rejectPending(connection: MachineConnection, reason: string): void {
  for (const pending of connection.pending.values()) {
    clearTimeout(pending.timer);
    pending.reject(new Error(reason));
  }
  connection.pending.clear();
}

function sendFrame(
  connection: MachineConnection,
  frame: MachineRequest,
  timeoutMs: number,
): Promise<MachineReply> {
  return new Promise((resolve, reject): void => {
    // The expiry timer runs late under load: never send a frame past the credential's deadline.
    const expiresAt = connection.socket.data.expiresAt;
    if (expiresAt !== undefined && expiresAt <= Date.now()) {
      connection.socket.close(
        MACHINE_CLOSE.expired.code,
        MACHINE_CLOSE.expired.reason,
      );
      reject(
        new Error(
          `machine sandbox "${connection.name}" is reconnecting with a fresh credential`,
        ),
      );

      return;
    }
    const timer = setTimeout((): void => {
      connection.pending.delete(frame.id);
      reject(
        new Error(
          `machine sandbox did not answer within ${Math.round(timeoutMs / 1000)}s`,
        ),
      );
    }, timeoutMs);
    connection.pending.set(frame.id, {
      reject: reject,
      resolve: resolve,
      timer: timer,
    });
    connection.socket.send(JSON.stringify(frame));
  });
}

function sendHeartbeats(): void {
  for (const connection of connections.values()) {
    mirrorConnection(() =>
      getStorage().machineConnections.seen(connection.ref),
    );
    void revalidate(connection.socket);
  }
}

async function revalidate(
  socket: Bun.ServerWebSocket<MachineSocketData>,
): Promise<void> {
  const authorization = socket.data.authorization ?? "";
  const pinned = socket.data.machine;
  const check = (socket.data.checks ?? 0) + 1;
  socket.data.checks = check;
  let auth: Awaited<ReturnType<typeof resolveBearerAuth>> = null;
  let machine: MachineSocketData["machine"];
  let registered = false;
  let deleted = false;
  try {
    if (pinned) {
      machine = await resolveMachineKey(authorization, false);
    } else {
      const held = socket.data.claim;
      auth = await resolveBearerAuth({ authorization: authorization });
      registered =
        held?.id !== undefined &&
        (await getStorage().machineKeys.registered(held.id));
      deleted =
        held?.id !== undefined &&
        socket.data.accountId !== undefined &&
        !(await getStorage().sandboxConfigs.getById(
          socket.data.accountId,
          held.id,
        ));
    }
  } catch (error: unknown) {
    logWarn("Machine sandbox revalidation failed", {
      accountId: socket.data.accountId,
      error: toErrorMessage(error),
    });

    return;
  }
  // A refresh that landed meanwhile is the bearer to judge now, not this one.
  if (
    socket.data.closed ||
    socket.data.authorization !== authorization ||
    socket.data.checks !== check
  ) {
    return;
  }
  if (pinned && machine?.sandboxConfigId === pinned.sandboxConfigId) {
    socket.data.machine = machine;

    return;
  }
  if (deleted) {
    socket.close(
      MACHINE_CLOSE.unknownSandbox.code,
      MACHINE_CLOSE.unknownSandbox.reason,
    );

    return;
  }
  if (registered) {
    socket.close(
      MACHINE_CLOSE.registered.code,
      MACHINE_CLOSE.registered.reason,
    );

    return;
  }
  const claim = socket.data.claim;
  if (
    auth &&
    auth.kind !== "admin" &&
    auth.account.accountId === socket.data.accountId &&
    (auth.kind !== "role" ||
      claim === undefined ||
      authorize(rolePrincipal(auth.role), "sandboxes:write", claim).allow)
  )
    return;
  const expiresAt = socket.data.expiresAt;
  // Closing as expired makes the daemon reconnect with a fresh ticket instead of stopping.
  const close =
    expiresAt !== undefined && expiresAt <= Date.now()
      ? MACHINE_CLOSE.expired
      : MACHINE_CLOSE.unauthorized;
  socket.close(close.code, close.reason);
}

// Undefined for any other credential, and for a token that was revoked or rotated away.
// `bmac_<key hash>.<issued at>.<nonce>.<signature>`. The heartbeat re-reads the row only: the
// proof was checked once at upgrade and is too short-lived to check again.
async function resolveMachineKey(
  authorization: string,
  prove: boolean,
): Promise<(MachineSocketData["machine"] & { accountId: string }) | undefined> {
  const token = extractBearerToken(authorization);
  if (!token?.startsWith(MACHINE_KEY_PREFIX)) return undefined;
  const signed = token.slice(0, token.lastIndexOf("."));
  const [keyHash = "", issuedAt = "", nonce = ""] = signed
    .slice(MACHINE_KEY_PREFIX.length)
    .split(".");
  const resolved = await getStorage().machineKeys.resolveByKeyHash(keyHash);
  if (!resolved) return undefined;
  if (prove) {
    const used = `${keyHash}.${nonce}`;
    const fresh =
      Math.abs(Date.now() - Number(issuedAt)) <= MACHINE_PROOF_WINDOW_MS &&
      nonce !== "";
    const signature = token.slice(signed.length + 1);
    if (!fresh || !(await signedBy(resolved.publicKey, signed, signature))) {
      return undefined;
    }
    // Checked and spent with no await between, and only for a real signature: two upgrades
    // cannot share one proof, and a stranger cannot fill the list.
    if (usedProofs.has(used)) return undefined;
    for (const [proof, expiresAt] of usedProofs) {
      if (expiresAt < Date.now()) usedProofs.delete(proof);
    }
    usedProofs.set(used, Date.now() + 2 * MACHINE_PROOF_WINDOW_MS);
  }

  return {
    accountId: resolved.accountId,
    sandboxConfigId: resolved.sandboxConfigId,
    allowedAgents: new Set(resolved.allowedAgents),
  };
}

async function signedBy(
  publicKey: string,
  message: string,
  signature: string,
): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      "spki",
      Buffer.from(publicKey, "base64"),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );

    return await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      Buffer.from(signature, "base64url"),
      new TextEncoder().encode(message),
    );
  } catch {
    return false;
  }
}

function sendReady(
  socket: Bun.ServerWebSocket<MachineSocketData>,
  sandboxId: string,
): void {
  const expiresAt = socket.data.expiresAt;
  const ready: MachineReadyFrame = {
    type: "ready",
    sandboxId: sandboxId,
    ...(expiresAt === undefined ? {} : { expiresInMs: expiresAt - Date.now() }),
  };
  socket.send(JSON.stringify(ready));
}

function settleReply(key: string, reply: MachineReply): void {
  const connection = connections.get(key);
  const pending = connection?.pending.get(reply.id);
  if (!connection || !pending) {
    logWarn("Machine reply for an unknown request", { id: reply.id });

    return;
  }
  clearTimeout(pending.timer);
  connection.pending.delete(reply.id);
  pending.resolve(reply);
}
