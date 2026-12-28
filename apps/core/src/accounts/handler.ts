import {
  LIVE_TERMINAL_SANDBOX_PROVIDERS,
  RETIRED_DISK_FILES,
} from "@broods/convex/model/sandboxProviders";
import { isUnreachableError } from "../shared/errors.ts";
import {
  roleDenial,
  rolePrincipal,
} from "@broods/convex/model/apiAuthorization";
import {
  CLI_TOKEN_PREFIX,
  READ_ONLY_AFTER_LOGS,
} from "@broods/convex/model/accountSecrets";
import {
  assertSandboxBudget,
  BudgetExhaustedError,
  planRefusalResponse,
} from "../harness/plan-limits.ts";
import {
  tellNotice,
  withOwed,
} from "../harness/sandbox/file-system-session.ts";
import { cloudflareConnection } from "../harness/sandbox/cloudflare-executor.ts";
import { signTerminalToken } from "../../../cloudflare-sandbox/src/terminal-token.ts";
import { createSandboxExecutor } from "../harness/sandbox/index.ts";
import { recheckMachine } from "../harness/sandbox/machine-executor.ts";
import type { SandboxExecutor } from "../harness/sandbox/types.ts";
import {
  deleteSandboxInstance,
  getSandboxExternalId,
  getSandboxReservationRecord,
} from "../harness/sandbox/instance-store.ts";
import {
  MICROVM_SHELL_AUTH_HEADER,
  microvmShellConnection,
} from "../harness/sandbox/microvm-executor.ts";
import {
  assertNamesWorkspace,
  keyNamespace,
} from "../harness/sandbox/utils.ts";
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
  hashAccountSecret,
  normalizeCreateAccountInput,
  type AccountRecord,
} from "../shared/domain/accounts.ts";
import type {
  SandboxConfig,
  SandboxConfigRecord,
  SandboxProvider,
} from "../shared/domain/sandbox-config.ts";
import { requireSecretsEnv } from "../shared/env.ts";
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
import { runWithObservabilityScope } from "../shared/otel.ts";
import { retiredDiskKeys } from "../shared/sandbox-cleanup.ts";
import { workspaceSandboxLimits } from "../shared/sandbox.ts";
import { getStorage } from "../shared/storage.ts";
import {
  runsOnOwnCredentials,
  sandboxControlPlane,
} from "../shared/workspaces.ts";
import {
  assertNoRetiredOptions,
  sandboxScope,
  type SandboxScope,
} from "@broods/convex/model/sandboxRules";
import { fileSystemDisk } from "@broods/convex/model/fileSystem";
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
  type TerminalTicket,
} from "../shared/terminal-ticket.ts";
import {
  deleteAccountRuntimeData,
  revokeAccountWorkspaceTokens,
  deleteAccountAttachments,
  deleteAccountSkills,
  deleteAccountBundles,
} from "./cleanup.ts";

// What a `broods login` may do; everything else takes a key or a role session.
const LOGIN_ACTIONS: ReadonlySet<SandboxLifecycleAction> = new Set([
  "resume",
  "snapshot",
  "suspend",
  "terminate",
]);

const COMPUTE_ACTIONS: ReadonlySet<SandboxLifecycleAction> = new Set([
  "exec",
  "resume",
  "terminal",
]);

type SandboxLifecycleAction =
  | "suspend"
  | "resume"
  | "terminate"
  | "snapshot"
  | "refresh"
  | "exec"
  | "terminal";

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
    const lifecycle = rawPath.match(
      /^\/v1\/sandboxes\/([^/]+)\/(suspend|resume|terminate|snapshot|refresh|exec|terminal)$/,
    );
    const token = extractBearerToken(headers.authorization);
    const auth =
      lifecycle && token?.startsWith(CLI_TOKEN_PREFIX)
        ? await loginSandboxAuth(token, lifecycle[2] as SandboxLifecycleAction)
        : await resolveBearerAuth(headers, {
            // Cleanup can fail after the account is disabled; only its own secret may retry.
            allowDisabledAccountSecret: isAccountSelfDelete,
          });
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

    if (lifecycle?.[1] && lifecycle[2]) {
      return await handleSandboxLifecycleRoute(
        auth,
        method,
        lifecycle[1],
        lifecycle[2] as SandboxLifecycleAction,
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
          return errorResponse(404, "Account not found", {
            code: "account_not_found",
          });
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
  const accountId =
    auth.kind === "role"
      ? auth.account.accountId
      : requireAccountAuth(auth, { allowServiceToken: true }).accountId;
  if (method !== "POST") {
    return methodNotAllowed(["POST"]);
  }
  const sandboxId = decodeURIComponent(rawSandboxId);
  const record = await getStorage().sandboxConfigs.getById(
    accountId,
    sandboxId,
  );
  // Judge the role before any 404, so the status never reveals ids it may not act on.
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

  return await handleSandboxLifecycle(auth, accountId, record, action, request);
}

async function handleSandboxLifecycle(
  auth: AuthContext,
  accountId: string,
  record: SandboxConfigRecord,
  action: SandboxLifecycleAction,
  request: CoreRequest,
): Promise<Response> {
  const sandboxId = record.sandboxId;
  // Terminate boots nothing, so it still tears down a sandbox an old config made.
  if (action !== "terminate") {
    const refusal = retiredOptionsRefusal(accountId, sandboxId, record.config);
    if (refusal) return refusal;
  }

  const body = parseOr(configObject, parseJsonBody(request), {});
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
  const context: SandboxLifecycleContext = {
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
    name: record.name,
    // Names the record's stage, so a machine created here may boot the record's own snapshot.
    executor: createSandboxExecutor({
      ...record.config,
      controlPlane: sandboxControlPlane(accountId, record),
    }),
    provider: record.config.provider,
    ref: { reservationKey: reservationKey },
    reservationKey: reservationKey,
    scope: sandboxScope(record),
  };
  if (action === "exec") return execSandbox(context);
  if (action === "refresh") return refreshSandboxStatus(context);
  if (action === "resume") return suspendOrResumeSandbox(context, "resume");
  if (action === "snapshot") return snapshotSandbox(context);
  if (action === "suspend") return suspendOrResumeSandbox(context, "suspend");
  if (action === "terminal") return openSandboxTerminal(context);

  return terminateSandbox(context);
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

// In a mount whose file server is down a command hangs, so it is refused first, as an agent's is.
async function assertFileServerAnswers({
  provider,
  reservationKey,
}: SandboxLifecycleContext): Promise<void> {
  const reserved = await getSandboxReservationRecord(provider, reservationKey);
  if (reserved?.mountRoot === undefined && reserved?.mountSub === undefined)
    return;
  const disk = await fileSystemDisk(keyNamespace(reservationKey));
  await disk.summary();
}

async function execSandbox(
  context: SandboxLifecycleContext,
): Promise<Response> {
  const code = typeof context.body.code === "string" ? context.body.code : "";
  if (!code.trim()) {
    await context.audit("error", { errorMessage: "code is required" });

    return errorResponse(400, "code is required");
  }
  if (code.length > 20_000) {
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
  const result = await auditedSandboxCall(context, async () => {
    // A config that is no longer persistent runs every command in a new sandbox.
    if (context.config.persistent !== true)
      assertNamesWorkspace(context.ref, context.reservationKey);
    await assertFileServerAnswers(context);

    return await context.executor.run({
      code: code,
      reservationKey: context.reservationKey,
      timeoutSeconds: timeoutSeconds,
      outputLimitBytes: outputLimitBytes,
    });
  });
  await queueMirrorStatus(context, "running");
  await context.audit(result.ok ? "ok" : "error", {
    status: "running",
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    truncated: result.truncated === true,
  });

  const late = result.timedOut
    ? `${/[^\n]$/.test(result.stderr) ? "\n" : ""}[timed out after ${timeoutSeconds}s]\n`
    : "";

  return jsonResponse(200, {
    ok: result.ok,
    runtime: result.runtime,
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: `${tellNotice(withOwed(keyNamespace(context.reservationKey), result))}${result.stderr}${late}`,
    durationMs: result.durationMs,
    truncated: result.truncated === true,
    provider: result.provider,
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
  let target: Omit<TerminalTicket, "accountId" | "expiresAt">;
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
  if ((await retiredDiskKeys(context.accountId, [context])).length > 0) {
    await context.audit("error", { errorMessage: RETIRED_DISK_FILES });

    return errorResponse(409, RETIRED_DISK_FILES);
  }
  // Named, only that machine ends, and a later one of the key keeps its rows.
  const externalId =
    typeof context.body.externalId === "string"
      ? context.body.externalId
      : undefined;
  await auditedSandboxCall(context, async () => {
    await context.executor.release?.({
      ...context.ref,
      ...(externalId ? { expectedExternalId: externalId } : {}),
    });
  });
  await deleteSandboxInstance(
    context.provider,
    context.reservationKey,
    context.accountId,
    externalId,
  );
  await queueMirrorRemove(
    context.accountId,
    context.reservationKey,
    externalId,
  );
  await context.audit("ok", { status: "terminating" });

  return jsonResponse(200, { status: "terminated" });
}

// On the row's lane, so an exec upsert queued before it never lands after and undoes it.
async function queueMirrorStatus(
  context: SandboxLifecycleContext,
  status: SandboxInstanceStatus,
  options?: { observed?: boolean; errorMessage?: string },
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
  // The file server refuses tokens issued before the cut, so one minted right now is cut too.
  await revokeAccountWorkspaceTokens(account.accountId, Date.now() + 1);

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

// Judged here, not in `resolveBearerAuth`, so no other core route starts taking logins.
async function loginSandboxAuth(
  token: string,
  action: SandboxLifecycleAction,
): Promise<AuthContext | Response | null> {
  const login = await getStorage().accounts.getByLogin(
    hashAccountSecret(token),
  );
  if (!login) return null;
  if (!login.admin) {
    return errorResponse(
      403,
      "Only an org owner or admin can act on a sandbox with a broods login.",
    );
  }
  if (!LOGIN_ACTIONS.has(action)) {
    return errorResponse(
      403,
      `A broods login cannot use ${action} on a sandbox. Use the dashboard, the account key, or a role session with sandboxes:write.`,
    );
  }
  if (login.readOnly) {
    return errorResponse(403, READ_ONLY_AFTER_LOGS.message, {
      code: READ_ONLY_AFTER_LOGS.code,
    });
  }

  return {
    kind: "account",
    account: login.account,
    signedInUserId: login.authId,
  };
}

// Only the config plane, on the service token, may name the dashboard user it acts for.
function sandboxAuditActor(
  auth: AuthContext,
  input: unknown,
): SandboxAuditActor {
  if (auth.kind === "role") return { source: "service", id: auth.role.roleId };
  if (auth.kind !== "account" || !auth.viaServiceToken) {
    return {
      source: "service",
      ...(auth.kind === "account" && auth.signedInUserId
        ? { id: auth.signedInUserId }
        : {}),
    };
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
