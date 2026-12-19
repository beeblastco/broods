import { Buffer } from "node:buffer";
import { LIVE_TERMINAL_SANDBOX_PROVIDERS } from "@broods/convex/model/sandboxProviders";
import { isUnreachableError } from "../shared/errors.ts";
import {
  roleDenial,
  rolePrincipal,
} from "@broods/convex/model/apiAuthorization";
import {
  assertSandboxBudget,
  BudgetExhaustedError,
  planRefusalResponse,
} from "../harness/plan-limits.ts";
import { cloudflareConnection } from "../harness/sandbox/cloudflare-executor.ts";
import { signTerminalToken } from "../../../cloudflare-sandbox/src/terminal-token.ts";
import { createSandboxExecutor } from "../harness/sandbox/index.ts";
import { recheckMachine } from "../harness/sandbox/machine-executor.ts";
import {
  attachProcess,
  killProcess,
  MAX_ATTACHED_PROCESSES,
  MAX_STDIN_BYTES,
  PROCESS_ID,
  readProcess,
  startProcess,
  writeProcessStdin,
  type ProcessTarget,
} from "../harness/sandbox/processes.ts";
import { readServices } from "../harness/sandbox/services.ts";
import {
  MAX_RELAY_BODY_BYTES,
  openPortToken,
  PORT_TOKEN_HEADER,
  relayPortRequest,
  sealPortToken,
  wakeInstance,
} from "../harness/sandbox/port-relay.ts";
import type { SandboxExecutor } from "../harness/sandbox/types.ts";
import {
  downloadSandboxFile,
  MAX_SANDBOX_FILE_BYTES,
  sandboxFilePath,
  uploadSandboxFile,
} from "../harness/sandbox/file-transfer.ts";
import {
  deleteSandboxInstance,
  getSandboxExternalId,
  saveSandboxInstance,
} from "../harness/sandbox/instance-store.ts";
import {
  MICROVM_SHELL_AUTH_HEADER,
  microvmShellConnection,
} from "../harness/sandbox/microvm-executor.ts";
import { workdirTerminalTarget } from "../harness/sandbox/workdir-executor.ts";
import {
  queueMirrorRemove,
  queueMirrorWrite,
} from "../harness/sandbox/mirror-writes.ts";
import {
  extractBearerToken,
  isServiceToken,
  resolveBearerAuth,
  type AuthContext,
} from "../shared/auth.ts";
import { resolveCliLoginAuth } from "../shared/cli-login.ts";
import { handleMcpServiceRpc } from "./mcp-service.ts";
import {
  recordSandboxAuditEvent,
  type SandboxAuditActor,
} from "../shared/convex/sandbox-audit-events.ts";
import {
  sandboxInstanceIsControllable,
  setSandboxInstanceStatus,
  type SandboxInstanceStatus,
} from "../shared/convex/sandbox-instances.ts";
import {
  findSandboxSnapshot,
  upsertSandboxSnapshot,
} from "../shared/convex/sandbox-snapshots.ts";
import {
  normalizeCreateAccountInput,
  type AccountRecord,
} from "../shared/domain/accounts.ts";
import type {
  SandboxConfig,
  SandboxProvider,
} from "../shared/domain/sandbox-config.ts";
import { requireSecretsEnv } from "../shared/env.ts";
import type { SandboxControlPlane } from "../shared/sandbox-sizes.ts";
import {
  errorResponse,
  jsonResponse,
  methodNotAllowed,
  normalizePath,
  parseJsonBody,
  type CoreRequest,
} from "../shared/http.ts";
import { logDebug, logError, logWarn } from "../shared/log.ts";
import { configObject, parseOr } from "@broods/convex/model/storedJson";
import { parseInput, stringRecord } from "@broods/convex/model/inputSchema";
import { runWithObservabilityScope } from "../shared/otel.ts";
import {
  resolveSandboxLifecycle,
  workspaceSandboxLimits,
} from "../shared/sandbox.ts";
import { getStorage } from "../shared/storage.ts";
import {
  adminMutation,
  adminQuery,
  internal,
} from "../shared/convex/client.ts";
import {
  runsOnOwnCredentials,
  sandboxControlPlane,
} from "../shared/workspaces.ts";
import {
  assertNoRetiredOptions,
  sandboxScope,
  type SandboxScope,
} from "@broods/convex/model/sandboxRules";
import {
  CLIENT_ERROR_STATUS,
  ClientError,
  clientErrorData,
  clientErrorResponse,
} from "@broods/convex/model/clientError";
import {
  sealTerminalTicket,
  TERMINAL_TICKET_TTL_MS,
  TERMINAL_WEBSOCKET_PATH,
} from "../shared/terminal-ticket.ts";
import {
  deleteAccountRuntimeData,
  revokeAccountWorkspaceTokens,
  deleteAccountAttachments,
  deleteAccountSkills,
  deleteAccountBundles,
} from "./cleanup.ts";

const SANDBOX_LIFECYCLE_ROUTE =
  /^\/v1\/sandboxes\/([^/]+)\/(suspend|resume|terminate|snapshot|refresh|exec|terminal|stop|start|fork|timeout|network|services)$/;
const SANDBOX_FILES_ROUTE = /^\/v1\/sandboxes\/([^/]+)\/files$/;
const SANDBOX_PROCESS_ROUTE =
  /^\/v1\/sandboxes\/([^/]+)\/processes(?:\/([^/]+)(?:\/(attach|stdin|kill))?)?$/;
const SANDBOX_PORT_ROUTE =
  /^\/v1\/sandboxes\/([^/]+)\/ports(?:\/([^/]+)(?:\/tokens(?:\/([^/]+))?)?)?$/;
const PORT_INGRESS_ROUTE = /^\/v1\/ports\/([^/]+)\/([^/]+)(\/.*)?$/;
const PORT_TOKEN_DEFAULT_TTL_SECONDS = 24 * 60 * 60;
const PORT_TOKEN_MAX_TTL_SECONDS = 365 * 24 * 60 * 60;
const PORT_RELAY_TIMEOUT_SECONDS = 60;
const MAX_COMMAND_LENGTH = 20_000;
const ENV_INPUT = stringRecord("must be an object with string values");
const COMPUTE_ACTIONS: ReadonlySet<SandboxAuditAction> = new Set([
  "download",
  "exec",
  "fork",
  "resume",
  "start",
  "terminal",
  "upload",
]);
const MAX_RESERVATION_KEY_LENGTH = 200;

type SandboxLifecycleAction =
  | "suspend"
  | "resume"
  | "terminate"
  | "snapshot"
  | "refresh"
  | "exec"
  | "terminal"
  | "stop"
  | "start"
  | "fork"
  | "timeout"
  | "network"
  | "services";

type SandboxAuditAction =
  | Exclude<SandboxLifecycleAction, "services">
  | "upload"
  | "download";

interface SandboxAuditDetails {
  durationMs?: number;
  errorMessage?: string;
  exitCode?: number | null;
  status?: SandboxInstanceStatus;
  truncated?: boolean;
}

interface SandboxLifecycleContext {
  accountId: string;
  audit: (
    result: "ok" | "error",
    details?: SandboxAuditDetails,
  ) => Promise<void>;
  body: Record<string, unknown>;
  config: SandboxConfig;
  controlPlane: SandboxControlPlane;
  executor: SandboxExecutor;
  name: string;
  provider: SandboxProvider;
  ref: { reservationKey: string };
  reservationKey: string;
  scope: SandboxScope;
}

class AccountEndpointUnauthorizedError extends Error {
  constructor() {
    super("Unauthorized");
  }
}

// A fixed message so provider hosts never leak to the caller; the audit row has the cause.
class SandboxProviderUnreachableError extends Error {
  constructor(provider: SandboxProvider, cause: unknown) {
    super(`Sandbox provider "${provider}" is unreachable`, { cause: cause });
  }
}

export async function handler(request: CoreRequest): Promise<Response> {
  // Concurrent tenants share this process; each request needs its own log redaction.
  return runWithObservabilityScope(() => handleAccountRequest(request));
}

async function handleAccountRequest(request: CoreRequest): Promise<Response> {
  const method = request.method;
  const rawPath = normalizePath(request.path);
  const headers = request.headers;

  try {
    logDebug("Account manage request received", {
      method: method,
      rawPath: rawPath,
    });

    const isAccountSelfDelete =
      method === "DELETE" && rawPath === "/v1/account";
    const bearer = await resolveBearerAuth(headers, {
      // Cleanup can fail after the account is disabled; only its own secret may retry.
      allowDisabledAccountSecret: isAccountSelfDelete,
    });
    // `broods sandbox` verbs carry the CLI login; no other route here takes one.
    const auth =
      bearer ??
      (SANDBOX_LIFECYCLE_ROUTE.test(rawPath)
        ? await resolveCliLoginAuth(headers.authorization, method)
        : null);
    if (auth instanceof Response) return auth;
    if (!auth) {
      logWarn("Account manage request unauthorized", {
        method: method,
        rawPath: rawPath,
      });

      return errorResponse(401, "Unauthorized");
    }

    if (isAccountSelfDelete) {
      const account = requireAccountAuth(auth);

      return deleteAccountResponse(account);
    }

    const mcpServiceResponse = await handleMcpServiceRoute(
      auth,
      method,
      rawPath,
      request,
    );
    if (mcpServiceResponse) return mcpServiceResponse;

    // The config plane calls this after a computer is revoked, rotated or re-listed.
    const recheck = rawPath.match(
      /^\/v1\/sandboxes\/([^/]+)\/machine\/recheck$/,
    );
    if (method === "POST" && recheck?.[1]) {
      if (auth.kind !== "account" || auth.viaServiceToken !== true) {
        return errorResponse(403, "Forbidden");
      }
      await recheckMachine(
        auth.account.accountId,
        decodeURIComponent(recheck[1]),
      );

      return jsonResponse(200, { rechecked: true });
    }

    const selfSandboxLifecycleMatch = rawPath.match(SANDBOX_LIFECYCLE_ROUTE);
    if (selfSandboxLifecycleMatch?.[1] && selfSandboxLifecycleMatch[2]) {
      return await handleSandboxLifecycleRoute(
        auth,
        method,
        selfSandboxLifecycleMatch[1],
        selfSandboxLifecycleMatch[2] as SandboxLifecycleAction,
        request,
      );
    }

    if (auth.kind !== "admin") {
      return errorResponse(403, "Forbidden");
    }

    if (method === "POST" && rawPath === "/v1/accounts") {
      const body = parseJsonBody(request);
      const created = await getStorage().accounts.create(
        normalizeCreateAccountInput(body),
      );

      return jsonResponse(201, {
        account: toCreateAccountResponse(created.account),
        secret: created.secret,
      });
    }

    const accountMatch = rawPath.match(/^\/v1\/accounts\/([^/]+)$/);
    if (accountMatch?.[1]) {
      const accountId = decodeURIComponent(accountMatch[1]);
      if (method === "DELETE") {
        const account = await getStorage().accounts.getById(accountId);
        if (!account) {
          return errorResponse(404, "Account not found");
        }

        return deleteAccountResponse(account);
      }
    }

    return errorResponse(404, "Not found");
  } catch (err) {
    logError("Account manage request failed", {
      method: method,
      rawPath: rawPath,
      error: errorText(err),
      errorName: err instanceof Error ? err.name : undefined,
      stack: err instanceof Error ? err.stack : undefined,
    });

    return errorResponseForError(err);
  }
}

async function handleMcpServiceRoute(
  auth: AuthContext,
  method: string,
  rawPath: string,
  request: CoreRequest,
): Promise<Response | null> {
  if (method !== "POST" || rawPath !== "/v1/mcp-service/rpc") return null;
  // Config plane only: the service token is never valid on a request through the edge.
  const token = extractBearerToken(request.headers.authorization);
  if (
    auth.kind !== "account" ||
    !token ||
    !isServiceToken(request.headers, token)
  ) {
    return errorResponse(403, "Forbidden");
  }

  return await handleMcpServiceRpc(auth.account.accountId, request);
}

async function handleSandboxLifecycleRoute(
  auth: AuthContext,
  method: string,
  rawSandboxId: string,
  action: SandboxLifecycleAction,
  request: CoreRequest,
): Promise<Response> {
  if (action === "services")
    return await readSandboxServices(auth, method, rawSandboxId, request);
  if (method !== "POST") {
    requireRouteAccount(auth);

    return methodNotAllowed(["POST"]);
  }
  const context = await sandboxLifecycleContext(
    auth,
    method,
    rawSandboxId,
    action,
    parseOr(configObject, parseJsonBody(request), {}),
  );
  if (context instanceof Response) return context;
  if (action === "exec") return execSandbox(context);
  if (action === "fork") return forkSandbox(context);
  if (action === "network") return applySandboxNetwork(context);
  if (action === "refresh") return refreshSandboxStatus(context);
  if (action === "resume") return suspendOrResumeSandbox(context, "resume");
  if (action === "snapshot") return snapshotSandbox(context);
  if (action === "start" || action === "stop")
    return stopOrStartSandbox(context, action);
  if (action === "suspend") return suspendOrResumeSandbox(context, "suspend");
  if (action === "terminal") return openSandboxTerminal(context);
  if (action === "timeout") return resetSandboxTimeout(context);

  return terminateSandbox(context);
}

// Runs a status read in the instance, so on most providers it wakes a suspended one.
async function readSandboxServices(
  auth: AuthContext,
  method: string,
  rawSandboxId: string,
  request: CoreRequest,
): Promise<Response> {
  if (method !== "GET") {
    requireRouteAccount(auth);

    return methodNotAllowed(["GET"]);
  }
  const context = await sandboxLifecycleContext(
    auth,
    method,
    rawSandboxId,
    "refresh",
    { reservationKey: request.query.get("reservationKey") },
  );
  if (context instanceof Response) return context;

  return jsonResponse(200, {
    services: await readServices(
      context.executor,
      { ...context.config, controlPlane: context.controlPlane },
      context.reservationKey,
    ),
  });
}

// Bytes in and out of one reservation, streamed past the text body every other verb takes.
export async function handleSandboxFilesRequest(
  request: Request,
): Promise<Response> {
  try {
    const url = new URL(request.url);
    const [, rawSandboxId = ""] = SANDBOX_FILES_ROUTE.exec(url.pathname) ?? [];
    const auth = await sandboxRouteAuth(request);
    if (auth instanceof Response) return auth;
    if (request.method !== "GET" && request.method !== "PUT")
      return methodNotAllowed(["GET", "PUT"]);
    const upload = request.method === "PUT";
    const path = sandboxFilePath(url.searchParams.get("path"));
    const context = await sandboxLifecycleContext(
      auth,
      upload ? "POST" : "GET",
      rawSandboxId,
      upload ? "upload" : "download",
      { reservationKey: url.searchParams.get("reservationKey") },
    );
    if (context instanceof Response) return context;
    const ref = { reservationKey: context.reservationKey, path: path };
    if (upload) {
      if (
        Number(request.headers.get("content-length")) > MAX_SANDBOX_FILE_BYTES
      )
        return errorResponse(
          413,
          `A sandbox file transfer takes up to ${MAX_SANDBOX_FILE_BYTES / 1024 / 1024} MiB`,
        );
      const bytes = new Uint8Array(await request.arrayBuffer());
      await auditedSandboxCall(context, () =>
        uploadSandboxFile(context.executor, ref, bytes),
      );
      await context.audit("ok", { status: "running" });

      return jsonResponse(200, { path: path, bytes: bytes.byteLength });
    }
    const bytes = await auditedSandboxCall(context, () =>
      downloadSandboxFile(context.executor, context.provider, ref),
    );
    if (!bytes) {
      await context.audit("error", { errorMessage: "no such file" });

      return errorResponse(404, `No file at ${path}`);
    }
    await context.audit("ok", { status: "running" });

    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    if (!clientErrorData(err))
      logError("Sandbox file call failed", { error: errorText(err) });

    return errorResponseForError(err);
  }
}

export function routesToSandboxFiles(pathname: string): boolean {
  return SANDBOX_FILES_ROUTE.test(pathname);
}

export function routesToSandboxProcesses(pathname: string): boolean {
  return SANDBOX_PROCESS_ROUTE.test(pathname);
}

// Start, read, attach to, write stdin to and kill a long-lived process on one reservation.
export async function handleSandboxProcessRequest(
  request: Request,
): Promise<Response> {
  try {
    const url = new URL(request.url);
    const [, rawSandboxId = "", processId, verb] =
      SANDBOX_PROCESS_ROUTE.exec(url.pathname) ?? [];
    const auth = await sandboxRouteAuth(request);
    if (auth instanceof Response) return auth;
    const reads = processId !== undefined && (verb ?? "attach") === "attach";
    const method = reads ? "GET" : "POST";
    if (request.method !== method) return methodNotAllowed([method]);
    if (processId !== undefined && !PROCESS_ID.test(processId))
      return errorResponse(404, "Process not found");
    const body = reads
      ? { reservationKey: url.searchParams.get("reservationKey") }
      : parseOr(configObject, await request.json().catch((): null => null), {});
    const context = await sandboxLifecycleContext(
      auth,
      method,
      rawSandboxId,
      "exec",
      body,
    );
    if (context instanceof Response) return context;
    const target: ProcessTarget = {
      executor: context.executor,
      reservationKey: context.reservationKey,
      scope: `${context.accountId}\n${rawSandboxId}\n${context.reservationKey}`,
    };
    if (processId === undefined)
      return await startSandboxProcess(context, target);
    if (verb === "kill" || verb === "stdin")
      return await controlSandboxProcess(context, target, processId, verb);

    return await readSandboxProcess(context, target, processId, url, verb);
  } catch (err) {
    if (!clientErrorData(err))
      logError("Sandbox process call failed", { error: errorText(err) });

    return errorResponseForError(err);
  }
}

export function routesToSandboxPorts(pathname: string): boolean {
  return SANDBOX_PORT_ROUTE.test(pathname) || PORT_INGRESS_ROUTE.test(pathname);
}

// Exposes ports and mints their tokens under /v1/sandboxes/{id}/ports, and serves /v1/ports.
export async function handleSandboxPortRequest(
  request: Request,
): Promise<Response> {
  const url = new URL(request.url);
  const ingress = PORT_INGRESS_ROUTE.exec(url.pathname);
  try {
    if (ingress)
      return await servePort(
        request,
        ingress[1] ?? "",
        ingress[2] ?? "",
        `${ingress[3] ?? "/"}${url.search}`,
      );

    return await managePorts(request, url);
  } catch (err) {
    if (!clientErrorData(err))
      logError("Sandbox port call failed", { error: errorText(err) });

    return errorResponseForError(err);
  }
}

// An account key, role session or CLI login on a route that reads its own body.
async function sandboxRouteAuth(
  request: Request,
): Promise<AuthContext | Response> {
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  const auth =
    (await resolveBearerAuth(headers)) ??
    (await resolveCliLoginAuth(headers.authorization, request.method));

  return auth ?? errorResponse(401, "Unauthorized");
}

// The role is judged before any 404, so the status never reveals ids it may not act on.
async function sandboxLifecycleContext(
  auth: AuthContext,
  method: string,
  rawSandboxId: string,
  action: SandboxAuditAction,
  body: Record<string, unknown>,
): Promise<SandboxLifecycleContext | Response> {
  const accountId = requireRouteAccount(auth);
  const sandboxId = decodeURIComponent(rawSandboxId);
  const record = await getStorage().sandboxConfigs.getById(
    accountId,
    sandboxId,
  );
  const denial =
    auth.kind === "role"
      ? roleDenial(rolePrincipal(auth.role), method, {
          type: "sandboxes",
          id: sandboxId,
          projectId: record?.projectId,
          stageId: record?.stageId,
        })
      : null;
  if (denial) return errorResponse(403, denial);
  if (!record) {
    return errorResponse(404, "Sandbox not found");
  }
  // Terminate boots nothing, so it still tears down a sandbox an old config made.
  if (action !== "terminate") {
    const refusal = retiredOptionsRefusal(accountId, sandboxId, record.config);
    if (refusal) return refusal;
  }
  const reservationKey =
    typeof body.reservationKey === "string" ? body.reservationKey.trim() : "";
  if (!reservationKey) {
    return errorResponse(400, "reservationKey is required");
  }
  // The registry row owns it: a key derived from config strands a live sandbox once it changes.
  if (
    !(await sandboxInstanceIsControllable(accountId, sandboxId, reservationKey))
  ) {
    return errorResponse(
      403,
      "reservationKey does not belong to this account or sandbox config",
    );
  }
  if (COMPUTE_ACTIONS.has(action) && !runsOnOwnCredentials(record.config)) {
    try {
      await assertSandboxBudget(accountId);
    } catch (err) {
      if (!(err instanceof BudgetExhaustedError)) throw err;

      return planRefusalResponse({ kind: "budget", message: err.message });
    }
  }
  const actor = sandboxAuditActor(auth, body.actor);
  const controlPlane = sandboxControlPlane(accountId, record);

  return {
    accountId: accountId,
    audit: async (result, details = {}): Promise<void> => {
      await recordSandboxAuditEvent({
        accountId: accountId,
        sandboxConfigId: sandboxId,
        reservationKey: reservationKey,
        provider: record.config.provider,
        action: action,
        result: result,
        actor: actor,
        ...details,
      });
    },
    body: body,
    config: record.config,
    controlPlane: controlPlane,
    name: record.name,
    // Names the record's stage, so a machine created here may boot the record's own snapshot.
    executor: createSandboxExecutor({
      ...record.config,
      controlPlane: controlPlane,
    }),
    provider: record.config.provider,
    ref: { reservationKey: reservationKey },
    reservationKey: reservationKey,
    scope: sandboxScope(record),
  };
}

function requireRouteAccount(auth: AuthContext): string {
  return auth.kind === "role"
    ? auth.account.accountId
    : requireAccountAuth(auth, { allowServiceToken: true }).accountId;
}

async function auditedSandboxCall<T>(
  context: SandboxLifecycleContext,
  call: () => Promise<T>,
): Promise<T> {
  try {
    return await call();
  } catch (err) {
    await context.audit("error", { errorMessage: errorText(err) });
    throw isUnreachableError(err)
      ? new SandboxProviderUnreachableError(context.provider, err)
      : err;
  }
}

async function execSandbox(
  context: SandboxLifecycleContext,
): Promise<Response> {
  const code = typeof context.body.code === "string" ? context.body.code : "";
  if (!code.trim()) {
    await context.audit("error", { errorMessage: "code is required" });

    return errorResponse(400, "code is required");
  }
  if (code.length > MAX_COMMAND_LENGTH) {
    await context.audit("error", {
      errorMessage: "code must be 20000 characters or less",
    });

    return errorResponse(400, "code must be 20000 characters or less");
  }

  const limits = workspaceSandboxLimits(context.provider);
  const timeoutSeconds = boundedInteger(
    context.body.timeoutSeconds,
    context.config.timeout ?? limits.defaultTimeoutSeconds,
    limits.maxTimeoutSeconds,
  );
  const outputLimitBytes = boundedInteger(
    context.body.outputLimitBytes,
    context.config.outputLimitBytes ?? limits.defaultOutputLimitBytes,
    limits.maxOutputLimitBytes,
  );
  const env =
    context.body.env === undefined
      ? undefined
      : parseInput(ENV_INPUT, context.body.env, "env ");
  const result = await auditedSandboxCall(context, () =>
    context.executor.run({
      code: code,
      reservationKey: context.reservationKey,
      timeoutSeconds: timeoutSeconds,
      outputLimitBytes: outputLimitBytes,
      ...(env ? { env: env } : {}),
    }),
  );
  await queueMirrorStatus(context, "running");
  await context.audit(result.ok ? "ok" : "error", {
    status: "running",
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    truncated: result.truncated === true,
  });

  return jsonResponse(200, {
    ok: result.ok,
    runtime: result.runtime,
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    durationMs: result.durationMs,
    truncated: result.truncated === true,
    provider: result.provider,
  });
}

async function startSandboxProcess(
  context: SandboxLifecycleContext,
  target: ProcessTarget,
): Promise<Response> {
  const command =
    typeof context.body.command === "string" ? context.body.command : "";
  if (!command.trim() || command.length > MAX_COMMAND_LENGTH)
    return errorResponse(
      400,
      `command is required, ${MAX_COMMAND_LENGTH} characters or less`,
    );
  const env =
    context.body.env === undefined
      ? undefined
      : parseInput(ENV_INPUT, context.body.env, "env ");
  const cwd =
    typeof context.body.cwd === "string" && context.body.cwd.trim()
      ? context.body.cwd
      : undefined;
  const processId = await auditedSandboxCall(context, () =>
    startProcess(target, command, {
      ...(cwd ? { cwd: cwd } : {}),
      ...(env ? { env: env } : {}),
    }),
  );
  await queueMirrorStatus(context, "running");
  await context.audit("ok", { status: "running" });

  return jsonResponse(201, {
    processId: processId,
    state: "running",
    cursor: 0,
  });
}

async function controlSandboxProcess(
  context: SandboxLifecycleContext,
  target: ProcessTarget,
  processId: string,
  verb: "kill" | "stdin",
): Promise<Response> {
  if (verb === "stdin")
    return await writeSandboxProcessStdin(context, target, processId);
  const killed = await auditedSandboxCall(context, () =>
    killProcess(target, processId),
  );

  return killed.state === "unknown"
    ? errorResponse(404, "Process not found")
    : jsonResponse(200, killed);
}

// One read from `cursor`, or with `attach` a stream of everything from there on.
async function readSandboxProcess(
  context: SandboxLifecycleContext,
  target: ProcessTarget,
  processId: string,
  url: URL,
  verb: string | undefined,
): Promise<Response> {
  const cursor = Number(url.searchParams.get("cursor") ?? 0);
  if (!Number.isSafeInteger(cursor) || cursor < 0)
    return errorResponse(400, "cursor must be a byte offset of 0 or more");
  const read = await auditedSandboxCall(context, () =>
    readProcess(target, processId, cursor, 0),
  );
  if (read.state === "unknown") return errorResponse(404, "Process not found");
  if (verb === undefined) return jsonResponse(200, read);
  const stream = attachProcess(target, processId, cursor, {
    shared: url.searchParams.get("shared") === "true",
  });
  if (!stream)
    return errorResponse(
      429,
      `This instance already has ${MAX_ATTACHED_PROCESSES} attached process sessions`,
    );

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
    },
  });
}

async function writeSandboxProcessStdin(
  context: SandboxLifecycleContext,
  target: ProcessTarget,
  processId: string,
): Promise<Response> {
  const data = typeof context.body.data === "string" ? context.body.data : "";
  const close = context.body.close === true;
  if (!data && !close)
    return errorResponse(400, "Give data, close: true, or both");
  if (Buffer.byteLength(data, "utf8") > MAX_STDIN_BYTES)
    return errorResponse(
      413,
      `stdin takes up to ${MAX_STDIN_BYTES / 1024} KiB per call`,
    );
  const result = await auditedSandboxCall(context, () =>
    writeProcessStdin(target, processId, data, close),
  );
  if (result === "unknown") return errorResponse(404, "Process not found");
  if (result !== "written")
    return errorResponse(
      409,
      result === "exited" ? "The process has exited" : "Its stdin is closed",
    );

  return jsonResponse(200, {
    processId: processId,
    bytes: Buffer.byteLength(data, "utf8"),
    closed: close,
  });
}

async function managePorts(request: Request, url: URL): Promise<Response> {
  const [, rawSandboxId = "", rawPort, rawTokenId] =
    SANDBOX_PORT_ROUTE.exec(url.pathname) ?? [];
  const tokens = url.pathname.includes("/tokens");
  const methods = portMethods(rawPort, rawTokenId, tokens);
  if (!methods.includes(request.method)) return methodNotAllowed(methods);
  const auth = await sandboxRouteAuth(request);
  if (auth instanceof Response) return auth;
  const body =
    request.method === "GET" || request.method === "DELETE"
      ? { reservationKey: url.searchParams.get("reservationKey") }
      : parseOr(configObject, await request.json().catch((): null => null), {});
  const context = await sandboxLifecycleContext(
    auth,
    request.method === "GET" ? "GET" : "POST",
    rawSandboxId,
    "network",
    body,
  );
  if (context instanceof Response) return context;
  const keys = {
    accountId: context.accountId,
    sandboxConfigId: decodeURIComponent(rawSandboxId),
    reservationKey: context.reservationKey,
  };
  const actor =
    auth.kind === "role"
      ? { kind: "role" as const, id: auth.role.roleId }
      : { kind: "apiAccountSecret" as const };
  if (rawPort === undefined)
    return jsonResponse(200, {
      ports: (await adminQuery(internal.sandbox.ports.list, keys)).map(
        portAnswer,
      ),
    });
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    return errorResponse(400, "port must be a whole number from 1 to 65535");
  if (tokens)
    return await managePortTokens(request.method, context, {
      ...keys,
      port: port,
      actor: actor,
      ...(rawTokenId ? { tokenId: decodeURIComponent(rawTokenId) } : {}),
    });
  if (request.method === "DELETE")
    return (await adminMutation(internal.sandbox.ports.unexpose, {
      ...keys,
      port: port,
      actor: actor,
    }))
      ? jsonResponse(200, { port: port, exposed: false })
      : errorResponse(404, `Port ${port} is not exposed`);
  const exposed = await adminMutation(internal.sandbox.ports.expose, {
    ...keys,
    port: port,
    public: context.body.public === true,
    now: Date.now(),
    actor: actor,
  });

  return jsonResponse(exposed.created ? 201 : 200, portAnswer(exposed.port));
}

function portMethods(
  rawPort: string | undefined,
  rawTokenId: string | undefined,
  tokens: boolean,
): string[] {
  if (rawPort === undefined) return ["GET"];
  if (rawTokenId !== undefined) return ["DELETE"];

  return tokens ? ["GET", "POST"] : ["PUT", "DELETE"];
}

async function managePortTokens(
  method: string,
  context: SandboxLifecycleContext,
  keys: {
    accountId: string;
    sandboxConfigId: string;
    reservationKey: string;
    port: number;
    actor: { kind: "role" | "apiAccountSecret"; id?: string };
    tokenId?: string;
  },
): Promise<Response> {
  const { actor, tokenId, ...scope } = keys;
  if (method === "GET")
    return jsonResponse(200, {
      tokens: await adminQuery(internal.sandbox.ports.listTokens, {
        ...scope,
        now: Date.now(),
      }),
    });
  if (tokenId !== undefined) {
    const revoked = await adminMutation(internal.sandbox.ports.revokeToken, {
      ...scope,
      tokenId: tokenId,
      actor: actor,
    });

    return revoked
      ? jsonResponse(200, revoked)
      : errorResponse(404, "Port token not found");
  }
  const ttlSeconds = boundedInteger(
    context.body.ttlSeconds,
    PORT_TOKEN_DEFAULT_TTL_SECONDS,
    PORT_TOKEN_MAX_TTL_SECONDS,
  );
  const now = Date.now();
  const sub = `pt-${crypto.randomUUID()}`;
  const expiresAt = now + ttlSeconds * 1000;
  const created = await adminMutation(internal.sandbox.ports.createToken, {
    ...scope,
    name:
      typeof context.body.name === "string" && context.body.name.trim()
        ? context.body.name.trim().slice(0, 200)
        : sub,
    sub: sub,
    expiresAt: expiresAt,
    now: now,
    actor: actor,
  });

  return jsonResponse(201, {
    ...created.token,
    token: sealPortToken(sub, expiresAt),
    header: PORT_TOKEN_HEADER,
    path: portPath(created.routeId, keys.port),
  });
}

// A private port answers 401 to a missing, forged, expired or revoked token, and so does a
// route that does not exist, so the status never tells which routes are live.
async function servePort(
  request: Request,
  routeId: string,
  rawPort: string,
  target: string,
): Promise<Response> {
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    return errorResponse(404, "Not found");
  const token = request.headers.get(PORT_TOKEN_HEADER);
  const sub = token ? openPortToken(token) : null;
  const route = await adminQuery(internal.runtimeLookups.sandboxPortRoute, {
    routeId: routeId,
    port: port,
    ...(sub ? { sub: sub } : {}),
    now: Date.now(),
  });
  if (!route?.allowed)
    return errorResponse(
      401,
      `This port is private: send a port token in ${PORT_TOKEN_HEADER}`,
    );
  const record = await getStorage().sandboxConfigs.getById(
    route.accountId,
    route.sandboxConfigId,
  );
  if (!record) return errorResponse(404, "Sandbox not found");
  const body =
    request.method === "GET" || request.method === "HEAD"
      ? null
      : new Uint8Array(await request.arrayBuffer());
  if (body && body.byteLength > MAX_RELAY_BODY_BYTES)
    return errorResponse(
      413,
      `A port request body takes up to ${MAX_RELAY_BODY_BYTES / 1024} KiB`,
    );
  const executor = createSandboxExecutor({
    ...record.config,
    controlPlane: sandboxControlPlane(route.accountId, record),
  });
  const ref = { reservationKey: route.reservationKey };
  if (route.status === "suspended" || route.status === "suspending")
    await wakeInstance(executor, ref, () =>
      setSandboxInstanceStatus(route.accountId, ref.reservationKey, "running"),
    );
  const limits = workspaceSandboxLimits(record.config.provider);

  return await relayPortRequest(executor, ref, {
    port: port,
    target: target,
    method: request.method,
    headers: request.headers,
    body: body,
    timeoutSeconds: Math.min(
      PORT_RELAY_TIMEOUT_SECONDS,
      limits.maxTimeoutSeconds,
    ),
    outputLimitBytes: limits.maxOutputLimitBytes,
  });
}

function portAnswer(port: {
  port: number;
  public: boolean;
  routeId: string;
  createdAt: number;
}): {
  port: number;
  public: boolean;
  path: string;
  createdAt: number;
} {
  return {
    port: port.port,
    public: port.public,
    path: portPath(port.routeId, port.port),
    createdAt: port.createdAt,
  };
}

function portPath(routeId: string, port: number): string {
  return `/v1/ports/${routeId}/${port}/`;
}

async function applySandboxNetwork(
  context: SandboxLifecycleContext,
): Promise<Response> {
  if (!context.executor.applyNetwork)
    return unsupportedSandboxAction(context, "a live network update");
  await auditedSandboxCall(context, async () => {
    await context.executor.applyNetwork?.(context.ref);
  });
  await context.audit("ok", { status: "running" });

  return jsonResponse(200, { network: context.config.network ?? null });
}

// The fork is a new instance of the same sandbox config under its own reservation key.
async function forkSandbox(
  context: SandboxLifecycleContext,
): Promise<Response> {
  if (!context.executor.fork) return unsupportedSandboxAction(context, "fork");
  const asked =
    typeof context.body.forkKey === "string" ? context.body.forkKey.trim() : "";
  const forkKey =
    asked ||
    `${context.reservationKey.slice(0, MAX_RESERVATION_KEY_LENGTH - 14)}-fork-${crypto.randomUUID().slice(0, 8)}`;
  if (
    forkKey.length > MAX_RESERVATION_KEY_LENGTH ||
    forkKey === context.reservationKey
  ) {
    await context.audit("error", { errorMessage: "invalid forkKey" });

    return errorResponse(
      400,
      `forkKey must differ from reservationKey and be at most ${MAX_RESERVATION_KEY_LENGTH} characters`,
    );
  }
  const fork = await auditedSandboxCall(context, async () =>
    context.executor.fork!({
      reservationKey: context.reservationKey,
      forkKey: forkKey,
    }),
  );
  await context.audit("ok", { status: "running" });

  return jsonResponse(200, {
    status: "running",
    reservationKey: fork.reservationKey,
    externalId: fork.externalId,
  });
}

// The registry row's idle clock restarts too, which the onTimeout sweep reads.
async function resetSandboxTimeout(
  context: SandboxLifecycleContext,
): Promise<Response> {
  await auditedSandboxCall(context, async () => {
    await context.executor.keepAlive?.(context.ref);
  });
  const ttl = context.controlPlane.releaseAfterIdleSeconds;
  const externalId = await getSandboxExternalId(
    context.provider,
    context.reservationKey,
  );
  if (ttl && externalId)
    await saveSandboxInstance(
      context.provider,
      context.reservationKey,
      externalId,
      context.accountId,
      ttl,
    );
  await queueMirrorStatus(context, "running", { onlyFrom: "running" });
  await context.audit("ok", {});

  return jsonResponse(200, {
    idleTimeoutSeconds: resolveSandboxLifecycle(context.config.lifecycle)
      .idleTimeoutSeconds,
  });
}

async function stopOrStartSandbox(
  context: SandboxLifecycleContext,
  action: "stop" | "start",
): Promise<Response> {
  if (!context.executor[action]) {
    return unsupportedSandboxAction(
      context,
      action === "stop"
        ? "stop (a cold stop that keeps the disk and drops memory)"
        : "start",
    );
  }
  await auditedSandboxCall(context, async () => {
    if (action === "stop") await context.executor.stop?.(context.ref);
    else await context.executor.start?.(context.ref);
  });
  const status = action === "stop" ? "suspended" : "running";
  await queueMirrorStatus(context, status);
  await context.audit("ok", { status: status });

  return jsonResponse(200, {
    status: action === "stop" ? "stopped" : "running",
  });
}

async function openSandboxTerminal(
  context: SandboxLifecycleContext,
): Promise<Response> {
  if (!LIVE_TERMINAL_SANDBOX_PROVIDERS.has(context.provider)) {
    return unsupportedSandboxAction(context, "a live terminal");
  }
  const externalId = await getSandboxExternalId(
    context.provider,
    context.reservationKey,
  );
  if (!externalId) {
    await context.audit("error", {
      errorMessage: "No reserved sandbox instance for this reservation key",
    });

    return errorResponse(
      404,
      "No reserved sandbox instance for this reservation key",
    );
  }
  // The PTY needs a running guest.
  let gone = false;
  if (context.executor.getInstanceInfo && context.executor.resume) {
    const info = await context.executor.getInstanceInfo(context.ref);
    gone = info?.state === "terminating";
    if (info?.state === "suspended") {
      await auditedSandboxCall(context, async () => {
        await context.executor.resume?.(context.ref);
      });
      await queueMirrorStatus(context, "running");
    }
  }
  let target: {
    url: string;
    authorization: string;
    authorizationHeader?: string;
  };
  let bearerExpiresAt: number | undefined;
  if (context.provider === "lambda") {
    try {
      const shell = await microvmShellConnection(externalId);
      target = { ...shell, authorizationHeader: MICROVM_SHELL_AUTH_HEADER };
    } catch (error) {
      // Likely launched before SHELL_INGRESS: connectors cannot be added to a live VM.
      const message = errorText(error);
      await context.audit("error", { errorMessage: message });

      return errorResponse(
        409,
        `MicroVM shell access unavailable (${message}); terminate and re-reserve the instance to enable the live terminal`,
      );
    }
  } else if (context.provider === "cloudflare") {
    // A stopped Container lost its disk; the next exec starts a fresh one.
    const info = await auditedSandboxCall(context, async () =>
      context.executor.getInstanceInfo?.(context.ref),
    );
    if (!info) {
      await context.audit("error", {
        errorMessage: "Container is not running",
      });

      return errorResponse(
        409,
        "The Cloudflare container is not running; run a command to start it",
      );
    }
    const { baseURL, apiKey } = cloudflareConnection();
    bearerExpiresAt = Date.now() + TERMINAL_TICKET_TTL_MS;
    // A per-terminal token, so the gateway never holds the bridge key to every sandbox.
    target = {
      url: `${baseURL.replace(/^http/, "ws")}/v1/sandboxes/${externalId}/terminal?name=${encodeURIComponent(context.name)}`,
      authorization: `Bearer ${await signTerminalToken(
        apiKey,
        externalId,
        bearerExpiresAt,
      )}`,
    };
  } else {
    // The host mints a token for a deleted sandbox too, and answers 404 for one it forgot.
    if (gone) {
      await context.audit("error", {
        errorMessage: "Sandbox no longer exists on the workdir host",
      });

      return errorResponse(
        404,
        "The sandbox no longer exists on the workdir host",
      );
    }
    target = await auditedSandboxCall(context, () =>
      workdirTerminalTarget(context.config, externalId),
    );
  }
  const expiresAt = bearerExpiresAt ?? Date.now() + TERMINAL_TICKET_TTL_MS;
  const token = sealTerminalTicket(
    { ...target, accountId: context.accountId, expiresAt: expiresAt },
    requireSecretsEnv("TERMINAL_TICKET_SECRET")[0],
  );
  await context.audit("ok", { status: "running" });

  return jsonResponse(200, {
    token: token,
    expiresAt: expiresAt,
    websocketPath: TERMINAL_WEBSOCKET_PATH,
  });
}

async function refreshSandboxStatus(
  context: SandboxLifecycleContext,
): Promise<Response> {
  if (!context.executor.getInstanceInfo) {
    return unsupportedSandboxAction(context, "instance status refresh");
  }
  // Read first, so a removal of the machine it saw never takes a replacement's row.
  const reserved = await getSandboxExternalId(
    context.provider,
    context.reservationKey,
  );
  const info = await auditedSandboxCall(context, async () =>
    context.executor.getInstanceInfo?.(context.ref),
  );
  if (!info || info.state === "terminating") {
    await queueMirrorRemove(
      context.accountId,
      context.reservationKey,
      info?.externalId ?? reserved ?? undefined,
    );
    await context.audit("ok", { status: "terminating" });

    return jsonResponse(200, { status: "terminated" });
  }
  const status = info.state === "unknown" ? "error" : info.state;
  const errorMessage =
    info.errorMessage ??
    (info.state === "unknown"
      ? "provider reported an unrecognised state"
      : undefined);
  const changed = await queueMirrorStatus(context, status, {
    observed: true,
    errorMessage: errorMessage,
  });
  if (changed) {
    await context.audit(status === "error" ? "error" : "ok", {
      status: status,
      errorMessage: errorMessage,
    });
  }

  return jsonResponse(200, { status: status, externalId: info.externalId });
}

async function snapshotSandbox(
  context: SandboxLifecycleContext,
): Promise<Response> {
  if (!context.executor.snapshot) {
    return unsupportedSandboxAction(context, "snapshot");
  }
  const name =
    typeof context.body.name === "string" ? context.body.name.trim() : "";
  if (!name) {
    await context.audit("error", { errorMessage: "name is required" });

    return errorResponse(400, "name is required");
  }
  const result = await auditedSandboxCall(context, async () =>
    context.executor.snapshot!(context.ref),
  );
  const externalImageId = result.externalImageId ?? result.snapshotId;
  const status = result.status ?? "active";
  // The variant the sandbox ran, so a sandbox pinned to this snapshot keeps that image's tools.
  const baseImage =
    context.provider === "lambda"
      ? await lambdaBaseImage(context)
      : context.provider;
  try {
    await upsertSandboxSnapshot({
      accountId: context.accountId,
      scope: context.scope,
      name: name,
      provider: context.provider,
      baseImage: baseImage,
      externalImageId: externalImageId,
      status: status,
    });
  } catch (err) {
    const refusal = clientErrorData(err);
    if (!refusal) throw err;
    await context.audit("error", { errorMessage: refusal.message });

    return errorResponse(CLIENT_ERROR_STATUS[refusal.code], refusal.message);
  }
  // Running even after a Vercel capture stops it: Vercel lacks Resume, its next call resumes it.
  await context.audit("ok", { status: "running" });

  return jsonResponse(200, {
    status: status,
    snapshotId: result.snapshotId,
    externalImageId: externalImageId,
  });
}

async function suspendOrResumeSandbox(
  context: SandboxLifecycleContext,
  action: "suspend" | "resume",
): Promise<Response> {
  if (
    (action === "suspend" && !context.executor.suspend) ||
    (action === "resume" && !context.executor.resume)
  ) {
    return unsupportedSandboxAction(context, action);
  }
  await auditedSandboxCall(context, async () => {
    if (action === "suspend") await context.executor.suspend?.(context.ref);
    else await context.executor.resume?.(context.ref);
  });
  const status = action === "suspend" ? "suspended" : "running";
  await queueMirrorStatus(context, status);
  await context.audit("ok", { status: status });

  return jsonResponse(200, { status: status });
}

async function terminateSandbox(
  context: SandboxLifecycleContext,
): Promise<Response> {
  if (!context.executor.release) {
    return unsupportedSandboxAction(context, "terminate");
  }
  await auditedSandboxCall(context, async () => {
    await context.executor.release?.(context.ref);
  });
  await deleteSandboxInstance(
    context.provider,
    context.reservationKey,
    context.accountId,
  );
  await queueMirrorRemove(context.accountId, context.reservationKey);
  await context.audit("ok", { status: "terminating" });

  return jsonResponse(200, { status: "terminated" });
}

// On the row's lane, so an exec upsert queued before it never lands after and undoes it.
async function queueMirrorStatus(
  context: SandboxLifecycleContext,
  status: SandboxInstanceStatus,
  options?: Parameters<typeof setSandboxInstanceStatus>[3],
): Promise<boolean> {
  let changed = false;
  await queueMirrorWrite(context.accountId, context.reservationKey, {
    kind: "status",
    send: async (): Promise<void> => {
      changed = await setSandboxInstanceStatus(
        context.accountId,
        context.reservationKey,
        status,
        options,
      );
    },
  });

  return changed;
}

async function unsupportedSandboxAction(
  context: SandboxLifecycleContext,
  capability: string,
): Promise<Response> {
  const message = `provider ${context.provider} does not support ${capability}`;
  await context.audit("error", { errorMessage: message });

  return errorResponse(409, message);
}

async function deleteAccountResponse(
  account: Extract<AuthContext, { kind: "account" }>["account"],
): Promise<Response> {
  const disabled =
    account.status === "disabled"
      ? account
      : await getStorage().accounts.disable(account.accountId);
  if (!disabled) {
    return errorResponse(404, "Account not found", {
      code: "account_not_found",
    });
  }
  // Byeol refuses tokens issued before the cut, so one minted this second is cut too.
  await revokeAccountWorkspaceTokens(
    account.accountId,
    Math.floor(Date.now() / 1000) + 1,
  );

  // Cron rows and their schedules go with the Convex account cascade.
  const [
    runtime,
    agentsDeleted,
    skillObjectsDeleted,
    bundleObjectsDeleted,
    attachmentObjectsDeleted,
    accountHooksDeleted,
    mcpDeleted,
    channelRecordsDeleted,
  ] = await Promise.all([
    deleteAccountRuntimeData(disabled),
    getStorage().agents.removeAllForAccount(account.accountId),
    deleteAccountSkills(account.accountId),
    deleteAccountBundles(account.accountId),
    deleteAccountAttachments(account.accountId),
    getStorage().accountHooks.removeAllForAccount(account.accountId),
    getStorage().mcp.removeAllForAccount(account.accountId),
    getStorage().channelRecords.removeAllForAccount(account.accountId),
  ]);
  await getStorage().accounts.remove(account.accountId);

  return jsonResponse(200, {
    deleted: true,
    cleanup: {
      ...runtime,
      agentsDeleted: agentsDeleted,
      skillObjectsDeleted: skillObjectsDeleted,
      bundleObjectsDeleted: bundleObjectsDeleted,
      attachmentObjectsDeleted: attachmentObjectsDeleted,
      accountHooksDeleted: accountHooksDeleted,
      mcpDeleted: mcpDeleted,
      channelRecordsDeleted: channelRecordsDeleted,
    },
  });
}

function boundedInteger(
  value: unknown,
  defaultValue: number,
  max: number,
): number {
  if (value === undefined || value === null) {
    return defaultValue;
  }
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    return defaultValue;
  }

  return parsed;
}

function errorResponseForError(err: unknown): Response {
  if (err instanceof AccountEndpointUnauthorizedError) {
    return errorResponse(401, err.message);
  }
  if (err instanceof SandboxProviderUnreachableError) {
    return errorResponse(502, err.message);
  }

  return (
    clientErrorResponse(err) ?? errorResponse(500, "Internal server error")
  );
}

// Any error but the refusal is answered generically, so its text stays out of the response.
function retiredOptionsRefusal(
  accountId: string,
  sandboxId: string,
  config: SandboxConfig,
): Response | null {
  try {
    assertNoRetiredOptions(config.provider, config.options ?? {});

    return null;
  } catch (err) {
    const refusal = clientErrorData(err);
    if (refusal) return errorResponse(400, refusal.message);
    logWarn("Sandbox config check failed", {
      accountId: accountId,
      sandboxId: sandboxId,
      error: errorText(err),
    });

    return errorResponse(400, "Invalid sandbox configuration");
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function lambdaBaseImage(
  context: SandboxLifecycleContext,
): Promise<string> {
  if (context.config.image) return context.config.image;
  const pinned = context.config.snapshot
    ? await findSandboxSnapshot(context.accountId, context.config.snapshot)
    : null;

  return pinned?.accountId === context.accountId ? pinned.baseImage : "default";
}

function requireAccountAuth(
  auth: AuthContext,
  options: { allowServiceToken?: boolean } = {},
): Extract<AuthContext, { kind: "account" }>["account"] {
  if (
    auth.kind === "deployment" ||
    auth.kind === "role" ||
    auth.kind === "agent"
  ) {
    throw new AccountEndpointUnauthorizedError();
  }
  if (auth.kind !== "account") {
    throw new ClientError("Admin must use account-specific endpoints");
  }
  if (auth.viaServiceToken && options.allowServiceToken !== true) {
    throw new ClientError(
      "Service token is not allowed for this account endpoint",
    );
  }

  return auth.account;
}

// Only the config plane, on the service token, may name the dashboard user it acts for.
function sandboxAuditActor(
  auth: AuthContext,
  input: unknown,
): SandboxAuditActor {
  if (auth.kind === "role") return { source: "service", id: auth.role.roleId };
  if (auth.kind !== "account" || !auth.viaServiceToken) {
    return { source: "service" };
  }
  const value = parseOr(configObject, input);
  if (!value) {
    return { source: "unknown" };
  }
  const source =
    value.source === "dashboard" ||
    value.source === "agent" ||
    value.source === "service"
      ? value.source
      : "unknown";

  return {
    source: source,
    ...(typeof value.id === "string" && value.id.trim()
      ? { id: value.id.trim() }
      : {}),
    ...(typeof value.email === "string" && value.email.trim()
      ? { email: value.email.trim() }
      : {}),
    ...(typeof value.name === "string" && value.name.trim()
      ? { name: value.name.trim() }
      : {}),
  };
}

function toCreateAccountResponse(
  account: AccountRecord,
): Record<string, unknown> {
  return {
    accountId: account.accountId,
    username: account.username,
    ...(account.description ? { description: account.description } : {}),
  };
}
