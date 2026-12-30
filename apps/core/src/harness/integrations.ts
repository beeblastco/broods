import { z } from "zod/mini";
import type { ApiErrorInit } from "@broods/convex/model/apiError";
import {
  authorize,
  rolePrincipal,
  type RolePrincipal,
} from "@broods/convex/model/apiAuthorization";
import {
  userConversationKey,
  userConversationPrefix,
  type UserToken,
} from "@broods/convex/model/userToken";
import { context as otelContextApi } from "@opentelemetry/api";
import type {
  JSONValue,
  SystemModelMessage,
  ToolModelMessage,
  UserContent,
  UserModelMessage,
} from "ai";
import {
  systemModelMessageSchema,
  toolModelMessageSchema,
  userModelMessageSchema,
} from "ai";
import type { Attachment } from "chat";
import {
  OBSERVABILITY_TICKET_PREFIX,
  openObservabilityTicket,
} from "@broods/convex/model/observabilityTicket";
import {
  extractBearerToken,
  resolveBearerAuth,
  resolveDirectAuthAndAgent,
  type AuthContext,
  type DirectAuthAndAgentResult,
} from "../shared/auth.ts";
import type {
  ChannelActions,
  ChannelQuestionAnswer,
  ChannelAdapter,
  ChannelIdentity,
  ChannelRequest,
  ChannelResponse,
  InboundMessage,
  ParsedChannelContext,
  ParsedChannelMessage,
} from "../shared/channels.ts";
import {
  extractText,
  formatChannelErrorText,
  reachSet,
  supportsInlineCommands,
} from "../shared/channels.ts";
import { parseCommand } from "../shared/commands.ts";
import { createDiscordChannel } from "../shared/discord-channel.ts";
import type { AccountRecord } from "../shared/domain/accounts.ts";
import { normalizeModelConfig } from "@broods/convex/model/agentRules";
import {
  applyRunOverrides,
  channelPartitionOf,
  RUN_OVERRIDE_RESERVED_MODEL_KEYS,
  toRuntimeAgentConfig,
  type AgentConfig,
  type RunOverrides,
} from "../shared/domain/agent-config.ts";
import type { AgentRecord } from "../shared/domain/agents.ts";
import {
  channelPrincipalChain,
  type PrincipalLink,
} from "../shared/domain/principal.ts";
import {
  channelActorRoles,
  channelRecordMatchesWorkspace,
  channelRuntimeAgentConfig,
  resolveChannelAgentId,
  type ChannelRecord,
} from "../shared/domain/channel-record.ts";
import { getHarnessPublicUrl, requireEnv } from "../shared/env.ts";
import { toErrorMessage } from "../shared/errors.ts";
import {
  createGoogleChatChannel,
  parseServiceAccountKey,
} from "../shared/gchat-channel.ts";
import { createGmailChannel } from "../shared/gmail-channel.ts";
import { createGitHubChannel } from "../shared/github-channel.ts";
import { createInstagramChannel } from "../shared/instagram-channel.ts";
import type { QuestionAnswer } from "../../../../packages/broods/src/websocket-contracts.ts";
import {
  errorResponse,
  jsonResponse,
  methodNotAllowed,
  type CoreRequest,
} from "../shared/http.ts";
import { createLinearChannel } from "../shared/linear-channel.ts";
import { createNotionChannel } from "../shared/notion-channel.ts";
import {
  collectSecretValues,
  logDebug,
  logError,
  logInfo,
  logWarn,
} from "../shared/log.ts";
import { configObject, parseOr } from "@broods/convex/model/storedJson";
import {
  getObservabilityContext,
  mintTraceId,
  runWithObservabilityScope,
  setObservabilityContext,
} from "../shared/otel.ts";
import { createPancakeChannel } from "../shared/pancake-channel.ts";
import {
  ACCOUNT_NAMESPACE_PREFIX,
  accountAgentScopedKey,
  assertValidPublicConversationKey,
  assertValidPublicEventId,
  channelScopeKeyFromConversation,
  createRunId,
  CRON_CONVERSATION_PREFIX,
  DIRECT_API_CONVERSATION_PREFIX,
  isRunId,
  normalizeDirectIdentifier,
  parseAccountAgentScopedKey,
  subagentParentEventId,
  publicConversationKeyFromScoped,
  publicEventIdForScope,
  scopedDirectConversationKey,
  scopedDirectEventId,
} from "../shared/runtime-keys.ts";
import { runtime } from "../shared/convex/runtime.ts";
import type { WorkspaceConfigRecord } from "../shared/domain/workspace-config.ts";
import { deleteLegacyFiles } from "../shared/legacy-import.ts";
import {
  accountReservationKeys,
  releaseReservedSandboxes,
} from "../shared/sandbox-cleanup.ts";
import { createMessengerChannel } from "../shared/messenger-channel.ts";
import { createSlackChannel } from "../shared/slack-channel.ts";
import type { AgentDeploymentScope } from "../shared/storage.ts";
import { getStorage } from "../shared/storage.ts";
import { createTeamsChannel } from "../shared/teams-channel.ts";
import { createTelegramChannel } from "../shared/telegram-channel.ts";
import { createTwilioChannel } from "../shared/twilio-channel.ts";
import {
  isolatedWorkspaceNamespace,
  resolveAgentRuntime,
  workspaceNamespace,
} from "../shared/workspaces.ts";
import { createWhatsAppChannel } from "../shared/whatsapp-channel.ts";
import { createZaloChannel } from "../shared/zalo-channel.ts";
import {
  applyMessageSendingHook,
  createAgentHookDispatcher,
} from "./hook-dispatcher.ts";
import {
  deploymentScopeMatches,
  embeddableKeyReaches,
  statusAccessDenial,
} from "./status-access.ts";
import {
  getAsyncAgentResult,
  type AsyncAgentResultRecord,
} from "./async-agent-result.ts";
import {
  conversationAgentConfig,
  getIngressStatus,
  getIngressStatusByEventId,
  INGRESS_RETRY_HEADERS,
  type ChannelTargetRefs,
  type IngressConfigRef,
  type IngressMode,
  type IngressStatusRecord,
  type PublicDeploymentIngress,
} from "./ingress.ts";
import { toLifecycleValue } from "./lifecycle.ts";
import { workspaceDisk } from "./sandbox/file-system-mount.ts";
import { RUN_TOOLS } from "@broods/convex/model/cronRules";
import {
  channelPolicyIdentity,
  evaluateChannelInvoke,
  refusesInvocation,
} from "./policy.ts";
import type { ConversationIngressEvent, RunSchedule } from "./session.ts";
import { WORKER_QUEUE_FULL } from "./worker-queue.ts";
import {
  conversationFilesSchema,
  MAX_CONVERSATION_FILES_BODY_BYTES,
  readConversationFiles,
  writeConversationFiles,
} from "./conversation-files.ts";

// Under Slack's and Discord's 3s, so a slow hook or a large file never earns a retry.
const QUESTION_ANSWER = z.looseObject({
  statusId: z.string(),
  answers: configObject,
});
const CHANNEL_ACK_BUDGET_MS = 2_000;
const CHANNEL_CREDENTIAL_CANDIDATE_LIMIT = 25;
// Listing (and decrypting) runs before any signature check, so caching it holds an unsigned
// flood to one read per window. A request that verifies lists again before it runs.
const CHANNEL_AGENT_LIST_TTL_MS = 10_000;
const CHANNEL_AGENT_LIST_RELOAD_AFTER_MS = 1_000;
const CHANNEL_AGENT_LIST_CACHE_LIMIT = 256;
// How often a closed conversation's folder is tried while a run of before the close still writes.
const CLOSE_PASSES = 3;
const KEPT_IN_TRASH = {
  nowhere: undefined,
  purging: "its purge has not ended yet",
  trashed: "its workspace is in the trash",
};
// A day longer than GitHub lets a webhook be delivered again.
const CLOSE_CLAIM_SECONDS = 4 * 24 * 60 * 60;
// A message this long after a close still counts as older: it may be sent along with the close, and
// the provider's clock may differ from ours.
const CLOSE_LEEWAY_MS = 60_000;
export const READ_ONLY_SESSION_MESSAGE =
  "This stage session can only read: your role does not allow runs:write";
const RUN_PATH = "/v1/runs";
const RUN_PATH_PREFIX = `${RUN_PATH}/`;
const RUN_STOP_PATH = `${RUN_PATH}/stop`;
const STOP_BODY = z.union([
  z.object({ runId: z.string() }),
  z.object({ agentId: z.string(), eventId: z.string() }),
]);
const FILES_SUFFIX = "/files";

type ChannelReceipt =
  | { kind: "response"; response: ChannelResponse }
  | { kind: "ignore"; response: ChannelResponse }
  | { kind: "accepted"; ack: ChannelResponse; admitted?: Promise<void> };

interface BeforeClose {
  arrivedAt: number;
  closedAt: number | undefined;
  lastMessage: Promise<number>;
}

type DirectIngressEvent =
  | UserModelMessage
  | ToolModelMessage
  | (SystemModelMessage & { persist: false });

type PublicEndpointPath = {
  endpointId: string;
  projectSlug?: string;
  stageSlug?: string;
};

type ChannelTarget =
  | { kind: "resolved"; agent: AgentRecord; record?: ChannelRecord }
  | { kind: "unavailable" };

interface ChannelReceiver {
  agent: AgentRecord;
  adapter: ChannelAdapter;
}

// Kept apart: with no agent in the webhook URL, these are the operator's whole diagnosis.
type ChannelCredentialHolder =
  | { kind: "holder"; receivers: ChannelReceiver[] }
  | { kind: "unconfigured"; configured: boolean }
  | { kind: "unknown-stage" }
  | { kind: "unverified" }
  | { kind: "unavailable" };

export type ReentryTarget = Pick<
  DirectInboundEvent,
  | "agentConfig"
  | "configRef"
  | "conversationKey"
  | "replyTarget"
  | "endpointId"
  | "projectSlug"
  | "stageSlug"
>;

export interface DirectInboundEvent {
  accountId: string;
  agentId: string;
  agentConfig: AgentConfig;
  configRef?: IngressConfigRef;
  endpointId?: string;
  projectSlug?: string;
  stageSlug?: string;
  // Proof of a public deployment route; endpointId alone is not, other runs set it too.
  publicDeploymentIngress?: PublicDeploymentIngress;
  eventId: string;
  asyncResultEventId?: string;
  publicEventId: string;
  runId: string;
  conversationKey: string;
  publicConversationKey: string;
  events: DirectIngressEvent[];
  background?: boolean;
  continuation?: boolean;
  requestedMode: IngressMode;
  idempotencyKey: string;
  ownerGeneration?: number;
  hasHistory?: boolean;
  pendingResultCreated?: boolean;
  connectionId?: string;
  ephemeralSystem?: SystemModelMessage[];
  replyTarget?: {
    channelName: string;
    identity?: ChannelIdentity;
    source: Record<string, unknown>;
  };
  cronRun?: { cronId: string; runId: string };
  schedule?: RunSchedule;
  // Set for an inherited job only, never from a request: it reads another conversation.
  historyFrom?: string;
  // Stored on its envelope, so a queued or resumed run keeps it; nothing is guessed.
  principalChain?: PrincipalLink[];
  // Hooks must not trust the chain, as when someone else steered the run that sent it.
  startedByUnknown?: boolean;
  // The user token's credential: in memory only, never on an envelope, ledger row or log.
  userCredential?: string;
  // Settles open ask_questions prompts and resumes; it runs no turn of its own.
  answers?: QuestionAnswer[];
}

export type IngressDispatchScope = Pick<
  DirectInboundEvent,
  | "accountId"
  | "agentId"
  | "conversationKey"
  | "publicConversationKey"
  | "endpointId"
  | "projectSlug"
  | "stageSlug"
>;

export interface AsyncDirectInboundEvent extends DirectInboundEvent {
  statusUrl: string;
}

export interface StatusRunTarget {
  accountId: string;
  runId: string;
}

// All but `runId` come off the envelope, so the caller cannot name an agent it does not own.
export interface StatusInboundEvent extends StatusRunTarget {
  agentId: string;
  eventId: string;
  publicEventId: string;
  ingress: IngressStatusRecord;
}

// Authenticated by the per-job token, so no account key rides inside the sandbox.
export interface SandboxJobCompletionInboundEvent {
  resultId: string;
  token: string;
  status: "completed" | "failed";
  response?: JSONValue;
  error?: string;
}

export interface ChannelInboundEvent {
  accountId?: string;
  agentId?: string;
  agentConfig?: AgentConfig;
  endpointId?: string;
  projectSlug?: string;
  stageSlug?: string;
  eventId: string;
  conversationKey: string;
  content: UserContent;
  attachments?: Attachment[];
  events: ConversationIngressEvent[];
  channelName: string;
  identity?: ChannelIdentity;
  source: Record<string, unknown>;
  channelTarget?: ChannelTargetRefs;
  channel: ChannelActions;
  channelFactory?: (source: Record<string, unknown>) => ChannelActions;
  commandToken?: string;
  answer?: ChannelQuestionAnswer;
}

export interface ChannelContextEvent {
  accountId?: string;
  agentId?: string;
  agentConfig?: AgentConfig;
  endpointId?: string;
  projectSlug?: string;
  stageSlug?: string;
  eventId: string;
  conversationKey: string;
  content: UserContent;
  attachments?: Attachment[];
  events: ConversationIngressEvent[];
  channelName: string;
  identity?: ChannelIdentity;
  source: Record<string, unknown>;
}

interface IntegrationHandlers {
  handleDirectRequest(event: DirectInboundEvent): Promise<Response>;
  handleAsyncRequest?(event: AsyncDirectInboundEvent): Promise<Response>;
  handleStatusRequest?(event: StatusInboundEvent): Promise<Response>;
  handleStopRequest?(event: StatusInboundEvent): Promise<Response>;
  handleSandboxJobCompletionRequest?(
    event: SandboxJobCompletionInboundEvent,
  ): Promise<Response>;
  /** Rejects with WORKER_QUEUE_FULL when a full run queue turned it away. */
  handleChannelRequest(event: ChannelInboundEvent): Promise<void>;
  handleChannelContext?(event: ChannelContextEvent): Promise<void>;
}

export interface ChannelRegistry {
  webhookChannels: ChannelAdapter[];
}

export interface IntegrationRoutingOptions {
  authResolver?: (
    headers: Record<string, string>,
  ) => Promise<AuthContext | null>;
  accountLoader?: (accountId: string) => Promise<AccountRecord | null>;
  agentLoader?: (
    accountId: string,
    agentId: string,
  ) => Promise<AgentRecord | null>;
  agentLister?: (accountId: string) => Promise<AgentRecord[]>;
  stageAgentLister?: (
    accountId: string,
    endpointId: string,
  ) => Promise<AgentRecord[]>;
  channelRecordLoader?: (
    accountId: string,
    platform: string,
    externalId: string,
  ) => Promise<ChannelRecord | null>;
  deploymentLoader?: (
    accountId: string,
    agentId: string,
  ) => Promise<AgentDeploymentScope | null>;
  asyncAgentResultLoader?: (
    eventId: string,
  ) => Promise<AsyncAgentResultRecord | null>;
  ingressStatusLoader?: (options: {
    accountId: string;
    runId: string;
  }) => Promise<IngressStatusRecord | null>;
  ingressStatusByEventIdLoader?: (options: {
    accountId: string;
    agentId: string;
    eventId: string;
  }) => Promise<IngressStatusRecord | null>;
  directApiEnabled?: boolean;
  cacheAgentLists?: boolean;
  waitUntil?: (promise: Promise<unknown>) => void;
}

interface HttpRoutingContext {
  authResolver(headers: Record<string, string>): Promise<AuthContext | null>;
  accountLoader(accountId: string): Promise<AccountRecord | null>;
  agentLoader(accountId: string, agentId: string): Promise<AgentRecord | null>;
  agentLister(accountId: string): Promise<AgentRecord[]>;
  stageAgentLister(
    accountId: string,
    endpointId: string,
  ): Promise<AgentRecord[]>;
  channelRecordLoader(
    accountId: string,
    platform: string,
    externalId: string,
  ): Promise<ChannelRecord | null>;
  deploymentLoader(
    accountId: string,
    agentId: string,
  ): Promise<AgentDeploymentScope | null>;
  asyncAgentResultLoader(
    eventId: string,
  ): Promise<AsyncAgentResultRecord | null>;
  ingressStatusLoader(options: {
    accountId: string;
    runId: string;
  }): Promise<IngressStatusRecord | null>;
  ingressStatusByEventIdLoader(options: {
    accountId: string;
    agentId: string;
    eventId: string;
  }): Promise<IngressStatusRecord | null>;
  directApiEnabled: boolean;
  cacheAgentLists: boolean;
  useCombinedDirectLookup: boolean;
  waitUntil(promise: Promise<unknown>): void;
}

interface WebhookRoute {
  accountId: string;
  channelName: string;
  endpointId?: string;
}

class DirectForbiddenError extends Error {
  readonly init: ApiErrorInit;

  constructor(message: string, init: ApiErrorInit) {
    super(message);
    this.init = init;
  }
}

const channelAgentLists = new Map<
  string,
  { agents: Promise<AgentRecord[]>; loadedAt: number; expiresAt: number }
>();

class DirectNotFoundError extends Error {}

class StatusUrlConfigError extends Error {}

export async function routeIncomingEvent(
  request: CoreRequest,
  handlers: IntegrationHandlers,
  options: IntegrationRoutingOptions = {},
): Promise<Response> {
  return createIncomingEventRouter(options)(request, handlers);
}

export function createIncomingEventRouter(
  options: IntegrationRoutingOptions = {},
): (request: CoreRequest, handlers: IntegrationHandlers) => Promise<Response> {
  const authResolver = options.authResolver ?? resolveBearerAuth;
  const accountLoader =
    options.accountLoader ??
    ((accountId: string): Promise<AccountRecord | null> =>
      getStorage().accounts.getById(accountId));
  const agentLoader =
    options.agentLoader ??
    ((accountId: string, agentId: string): Promise<AgentRecord | null> =>
      getStorage().agents.getById(accountId, agentId));
  const agentLister =
    options.agentLister ??
    ((accountId: string): Promise<AgentRecord[]> =>
      getStorage().agents.listForProduction(accountId));
  const stageAgentLister =
    options.stageAgentLister ??
    ((accountId: string, endpointId: string): Promise<AgentRecord[]> =>
      getStorage().agents.listForEndpoint(accountId, endpointId));
  const channelRecordLoader =
    options.channelRecordLoader ??
    ((
      accountId: string,
      platform: string,
      externalId: string,
    ): Promise<ChannelRecord | null> =>
      getStorage().channelRecords.getByExternalId(
        accountId,
        platform,
        externalId,
      ));
  const deploymentLoader =
    options.deploymentLoader ??
    ((
      accountId: string,
      agentId: string,
    ): Promise<AgentDeploymentScope | null> =>
      getStorage().agentDeployments.getByAgentId?.(accountId, agentId) ??
      Promise.resolve(null));
  const asyncAgentResultLoader =
    options.asyncAgentResultLoader ?? getAsyncAgentResult;
  const ingressStatusLoader = options.ingressStatusLoader ?? getIngressStatus;
  const ingressStatusByEventIdLoader =
    options.ingressStatusByEventIdLoader ?? getIngressStatusByEventId;
  const directApiEnabled = options.directApiEnabled ?? true;
  const waitUntil = options.waitUntil ?? ((): void => {});

  return async (
    request: CoreRequest,
    handlers: IntegrationHandlers,
  ): Promise<Response> =>
    handleHttpRequest(request, handlers, {
      authResolver: authResolver,
      accountLoader: accountLoader,
      agentLoader: agentLoader,
      agentLister: agentLister,
      stageAgentLister: stageAgentLister,
      channelRecordLoader: channelRecordLoader,
      deploymentLoader: deploymentLoader,
      asyncAgentResultLoader: asyncAgentResultLoader,
      ingressStatusLoader: ingressStatusLoader,
      ingressStatusByEventIdLoader: ingressStatusByEventIdLoader,
      directApiEnabled: directApiEnabled,
      cacheAgentLists: options.cacheAgentLists ?? false,
      useCombinedDirectLookup:
        !options.authResolver &&
        !options.agentLoader &&
        !options.deploymentLoader,
      waitUntil: waitUntil,
    });
}

async function handleHttpRequest(
  request: CoreRequest,
  handlers: IntegrationHandlers,
  context: HttpRoutingContext,
): Promise<Response> {
  const method = request.method;
  const headers = request.headers;

  const filesEndpoint = request.path.endsWith(FILES_SUFFIX)
    ? parsePublicEndpointPath(request.path.slice(0, -FILES_SUFFIX.length))
    : null;
  if (filesEndpoint) {
    return await handleConversationFilesRequest(
      request,
      filesEndpoint,
      context,
    );
  }

  const stopping = method === "POST" && request.path === RUN_STOP_PATH;
  if (
    stopping ||
    (method === "GET" && request.path.startsWith(RUN_PATH_PREFIX))
  ) {
    const auth = await context.authResolver(headers);
    if (!auth || auth.kind === "admin") return unauthorizedResponse();

    let run: StatusInboundEvent | Response;
    try {
      run = await loadRun(request, auth, stopping, context);
    } catch (err) {
      return badRequestResponse(err);
    }
    if (run instanceof Response) return run;
    const answer = stopping
      ? await handlers.handleStopRequest?.(run)
      : await handlers.handleStatusRequest?.(run);

    return answer ?? notFoundResponse();
  }

  // A provider console GETs a webhook URL to check it is live; a GET with a query may be a
  // subscription handshake (Meta's `hub.challenge`), so it goes to the channels like a delivery.
  if (method === "GET" && !(request.search && matchWebhookPath(request.path))) {
    return matchWebhookPath(request.path)
      ? jsonResponse(200, { status: "ok", method: "POST" })
      : notFoundResponse();
  }

  if (method !== "GET" && method !== "POST") {
    return methodNotAllowed(["GET", "POST"]);
  }

  const channelRequest: ChannelRequest = {
    method: method,
    rawPath: request.path,
    rawQueryString: request.search,
    headers: headers,
    body: request.body,
  };

  const sandboxJobCompletionMatch = request.path.match(
    /^\/v1\/sandbox-jobs\/([^/]+)\/complete$/,
  );
  if (sandboxJobCompletionMatch?.[1]) {
    if (!handlers.handleSandboxJobCompletionRequest) {
      return notFoundResponse();
    }
    try {
      return handlers.handleSandboxJobCompletionRequest(
        parseSandboxJobCompletionPayload(
          sandboxJobCompletionMatch[1],
          request.headers,
          request.body,
        ),
      );
    } catch (err) {
      return badRequestResponse(err);
    }
  }

  const webhookRoute = matchWebhookPath(request.path);
  // Not the generic 401: that reads as bad credentials to a provider on a retired URL.
  if (!webhookRoute && request.path.startsWith("/v1/webhooks/")) {
    logWarn("Webhook path does not match a known webhook shape", {
      method: request.method,
      rawPath: request.path,
    });

    return errorResponse(
      404,
      "Unknown webhook URL. Provider webhooks are /v1/webhooks/{accountId}/{channel} for a production stage, or /v1/webhooks/{accountId}/dev/{endpointId}/{channel} for any other stage. The agent is chosen by credentials and channel records, never named in the URL.",
      { code: "unknown_webhook_url" },
    );
  }
  if (webhookRoute) {
    const accountId = webhookRoute.accountId;
    const channelName = webhookRoute.channelName;
    const endpointId = webhookRoute.endpointId;
    const agentId = "(by channel)";
    logDebug("Webhook request matched account route", {
      accountId: accountId,
      agentId: agentId,
      channel: channelName,
      endpointId: endpointId ?? "(production)",
      method: request.method,
      rawPath: request.path,
    });

    let account: AccountRecord | null;
    try {
      account = await context.accountLoader(accountId);
    } catch (err) {
      logError("Webhook account load failed", {
        accountId: accountId,
        agentId: agentId,
        channel: channelName,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
    if (!account || account.status !== "active") {
      logWarn("Webhook account not found or inactive", {
        accountId: accountId,
        agentId: agentId,
        channel: channelName,
      });

      return notFoundResponse();
    }
    let holder: ChannelCredentialHolder;
    try {
      holder = await findChannelCredentialHolder(
        context,
        account.accountId,
        channelName,
        channelRequest,
        endpointId,
      );
    } catch (err) {
      logError("Webhook agent load failed", {
        accountId: account.accountId,
        agentId: agentId,
        channel: channelName,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
    // A GET nothing claims is the liveness check, whatever its query (Pancake's `?secret=`).
    if (holder.kind === "unconfigured" && method === "GET") {
      return jsonResponse(200, { status: "ok", method: "POST" });
    }
    if (holder.kind === "unconfigured") {
      logWarn("Webhook channel not configured by any agent", {
        accountId: account.accountId,
        channel: channelName,
        channelConfigured: holder.configured,
      });

      return integrationNotConfigured(
        holder.configured ? `Webhook ${channelName}` : channelName,
      );
    }
    if (holder.kind === "unknown-stage") {
      logWarn("Webhook stage endpoint not found", {
        accountId: account.accountId,
        channel: channelName,
        endpointId: endpointId,
      });

      return errorResponse(
        404,
        `No stage of this account is deployed at ${endpointId}. Re-copy the webhook URL that broods printed for the stage.`,
        { code: "unknown_webhook_stage" },
      );
    }
    if (holder.kind === "unverified") {
      logWarn("Webhook credentials verified by no agent", {
        accountId: account.accountId,
        channel: channelName,
      });

      return unauthorizedResponse();
    }
    // Not 404: that tells the provider to give up on the event.
    if (holder.kind === "unavailable") {
      return errorResponse(503, "Channel lookup failed, retry the delivery");
    }
    return handleChannelWebhook(
      holder.receivers,
      channelRequest,
      handlers,
      account,
      context,
    );
  }

  const publicEndpoint = parsePublicEndpointPath(request.path);

  const socketScope = socketScopePath(request.path);
  if (socketScope === "observability") {
    const readOnly = await observabilityTicketScope(request.headers);
    if (readOnly) return jsonResponse(200, readOnly);
  }

  let parsedBody: unknown;
  let hasParsedBody = false;
  let combinedDirect: DirectAuthAndAgentResult | undefined;
  if (!socketScope && context.useCombinedDirectLookup && method === "POST") {
    try {
      parsedBody = JSON.parse(request.body);
      hasParsedBody = true;
      const bodyRecord = parseOr(configObject, parsedBody);
      if (
        bodyRecord &&
        typeof bodyRecord.agentId === "string" &&
        bodyRecord.agentId.trim().length > 0
      ) {
        const agentId = normalizeDirectIdentifier(
          "agentId",
          bodyRecord.agentId,
        );
        combinedDirect = await resolveDirectAuthAndAgent(
          request.headers,
          agentId,
        );
      }
    } catch {
      // Invalid JSON or agentId falls through so auth errors precede 400 validation errors.
    }
  }

  const auth =
    combinedDirect !== undefined
      ? combinedDirect.auth
      : await context.authResolver(request.headers);

  // Observability takes only a member's stage ticket: the embeddable key sits in frontends,
  // and logs carry every user's chats and tool payloads.
  if (socketScope) {
    if (
      auth?.kind !== "deployment" ||
      (socketScope === "observability" && !auth.stageTicket)
    ) {
      return unauthorizedResponse();
    }

    return jsonResponse(200, {
      accountId: auth.account.accountId,
      projectSlug: auth.projectSlug,
      stageSlug: auth.stageSlug,
      endpointIds: [auth.endpointId],
      // A ticket is checked once at the upgrade, so the gateway closes the socket at expiry.
      ...(auth.stageTicket ? { expiresAt: auth.stageTicket.expiresAt } : {}),
      ...(auth.user
        ? {
            conversationPrefix: userConversationPrefix(auth.user.userId),
            userTokenExpiresAt: auth.user.expiresAt,
          }
        : {}),
    });
  }

  if (auth?.kind === "agent") {
    return runTokenScopeResponse(auth.agentId);
  }

  // Gate every path, not the known shapes, so a POST to a retired URL cannot start a run.
  if (!context.directApiEnabled) {
    return directApiDisabledResponse();
  }

  // A scoped URL takes only a runtime key, for its own stage; the body's agentId picks the agent.
  if (
    publicEndpoint &&
    (auth?.kind !== "deployment" ||
      !deploymentMatchesPath(auth, publicEndpoint))
  ) {
    return unauthorizedResponse();
  }
  if (
    auth?.kind !== "deployment" &&
    auth?.kind !== "account" &&
    auth?.kind !== "role"
  ) {
    return unauthorizedResponse();
  }
  const deployment = auth.kind === "deployment" ? auth : undefined;

  // Returned, not awaited: a handler's own failure must reach the server's 500, not a 400.
  try {
    const parsed = {
      ...(await parseDirectPayload(
        request.body,
        request.headers,
        auth.account,
        context,
        deployment,
        auth.kind === "role" ? auth.role : undefined,
        hasParsedBody
          ? {
              parsedBody: parsedBody,
              preloadedAgent: combinedDirect?.preloadedAgent,
              preloadedDeployment: combinedDirect?.preloadedDeployment,
            }
          : undefined,
      )),
      principalChain: [
        ...(deployment?.user
          ? [{ kind: "user", id: deployment.user.userId } as const]
          : []),
        ...(auth.kind === "account" && auth.signedInUserId
          ? [
              {
                kind: "user",
                id: auth.signedInUserId,
                channel: "mcp",
              } as const,
            ]
          : []),
        { kind: "api", keyKind: auth.kind } as const,
      ],
      ...(deployment?.user?.credential !== undefined
        ? { userCredential: deployment.user.credential }
        : {}),
      ...(deployment
        ? {
            publicDeploymentIngress: publicDeploymentIngress(deployment),
          }
        : {}),
    };
    if (!parsed.background) {
      return handlers.handleDirectRequest(parsed);
    }
    if (!handlers.handleAsyncRequest) {
      return notFoundResponse();
    }

    return handlers.handleAsyncRequest({
      ...parsed,
      statusUrl: buildStatusUrl(parsed.runId),
    });
  } catch (err) {
    return badRequestResponse(err);
  }
}

// A miss on a cached listing over a second old retries once on a fresh listing.
async function findChannelCredentialHolder(
  context: HttpRoutingContext,
  accountId: string,
  channelName: string,
  request: ChannelRequest,
  endpointId?: string,
): Promise<ChannelCredentialHolder> {
  const holder = await scanChannelCredentialHolder(
    context,
    accountId,
    channelName,
    request,
    endpointId,
  );
  if (
    !context.cacheAgentLists ||
    holder.kind === "holder" ||
    holder.kind === "unavailable" ||
    !dropAgedChannelAgentList(channelAgentListKey(accountId, endpointId))
  ) {
    return holder;
  }

  return scanChannelCredentialHolder(
    context,
    accountId,
    channelName,
    request,
    endpointId,
  );
}

async function scanChannelCredentialHolder(
  context: HttpRoutingContext,
  accountId: string,
  channelName: string,
  request: ChannelRequest,
  endpointId?: string,
): Promise<ChannelCredentialHolder> {
  let listed: AgentRecord[];
  try {
    // Own stage only: a sibling stage with the same provider credentials is never a candidate.
    listed = await listWebhookAgents(context, accountId, endpointId);
  } catch (err) {
    logWarn("Channel credential holder lookup failed", {
      accountId: accountId,
      channel: channelName,
      endpointId: endpointId,
      error: err instanceof Error ? err.message : String(err),
    });

    return { kind: "unavailable" };
  }
  if (endpointId && listed.length === 0) {
    return { kind: "unknown-stage" };
  }
  // Sorted, and capped on agents that configure the channel (not the raw list), so which agents
  // are tried, and which verifying one receives, never depends on the lister's order.
  const candidates: ChannelReceiver[] = [];
  let configured = false;
  let truncated = false;
  for (const candidate of [...listed].sort((left, right) =>
    left.agentId.localeCompare(right.agentId),
  )) {
    // Before any adapter: unsigned traffic must not instantiate every agent's SDK clients.
    if (!candidate.config.channels?.[channelName]) continue;
    configured = true;
    const adapter = createChannelRegistry(
      candidate.config,
    ).webhookChannels.find(
      (channel) => channel.name === channelName && channel.canHandle(request),
    );
    if (!adapter) continue;
    if (candidates.length >= CHANNEL_CREDENTIAL_CANDIDATE_LIMIT) {
      truncated = true;
      break;
    }
    candidates.push({ agent: candidate, adapter: adapter });
  }
  if (truncated) {
    logWarn("Channel credential candidates truncated", {
      accountId: accountId,
      channel: channelName,
      limit: CHANNEL_CREDENTIAL_CANDIDATE_LIMIT,
    });
  }

  // With no agent in the URL this scan picks the receiver: two agents sharing
  // one provider app must resolve the same way on every request.
  candidates.sort((left, right) =>
    left.agent.agentId.localeCompare(right.agent.agentId),
  );
  const receivers: ChannelReceiver[] = [];
  for (const candidate of candidates) {
    if (!(await candidate.adapter.authenticate(request))) continue;
    receivers.push(candidate);
    if (!candidate.adapter.routesEachEntry) break;
  }
  if (receivers.length > 0 && candidates.length > 1) {
    logInfo("Channel credentials matched multiple agents", {
      accountId: accountId,
      channel: channelName,
      candidates: candidates.length,
      receivingAgentIds: receivers.map((receiver) => receiver.agent.agentId),
    });
  }
  if (receivers.length > 0) {
    return context.cacheAgentLists
      ? await reverifyReceivers(
          context,
          {
            accountId: accountId,
            channelName: channelName,
            endpointId: endpointId,
          },
          request,
          receivers,
        )
      : { kind: "holder", receivers: receivers };
  }

  return candidates.length > 0
    ? { kind: "unverified" }
    : { kind: "unconfigured", configured: configured };
}

function listWebhookAgents(
  context: HttpRoutingContext,
  accountId: string,
  endpointId: string | undefined,
  fresh = false,
): Promise<AgentRecord[]> {
  const list = (): Promise<AgentRecord[]> =>
    endpointId
      ? context.stageAgentLister(accountId, endpointId)
      : context.agentLister(accountId);
  if (fresh || !context.cacheAgentLists) return list();

  return cachedChannelAgentList(
    channelAgentListKey(accountId, endpointId),
    list,
  );
}

function channelAgentListKey(
  accountId: string,
  endpointId: string | undefined,
): string {
  return endpointId ? `${accountId}\u0000${endpointId}` : accountId;
}

function dropAgedChannelAgentList(key: string): boolean {
  const cached = channelAgentLists.get(key);
  if (
    !cached ||
    Date.now() - cached.loadedAt < CHANNEL_AGENT_LIST_RELOAD_AFTER_MS
  ) {
    return false;
  }
  channelAgentLists.delete(key);

  return true;
}

// So a revoked deployment, a changed policy or a rotated secret applies at once.
async function reverifyReceivers(
  context: HttpRoutingContext,
  route: { accountId: string; channelName: string; endpointId?: string },
  request: ChannelRequest,
  receivers: ChannelReceiver[],
): Promise<ChannelCredentialHolder> {
  const current: ChannelReceiver[] = [];
  try {
    const listed = new Map(
      (
        await listWebhookAgents(
          context,
          route.accountId,
          route.endpointId,
          true,
        )
      ).map((agent) => [agent.agentId, agent] as const),
    );
    for (const receiver of receivers) {
      const agent = listed.get(receiver.agent.agentId);
      if (!agent?.config.channels?.[route.channelName]) continue;
      const adapter = createChannelRegistry(agent.config).webhookChannels.find(
        (channel) =>
          channel.name === route.channelName && channel.canHandle(request),
      );
      if (!adapter || !(await adapter.authenticate(request))) continue;
      current.push({ agent: agent, adapter: adapter });
    }
  } catch (err) {
    logWarn("Channel receiver reload failed", {
      accountId: route.accountId,
      channel: route.channelName,
      endpointId: route.endpointId,
      error: err instanceof Error ? err.message : String(err),
    });

    return { kind: "unavailable" };
  }

  return current.length > 0
    ? { kind: "holder", receivers: current }
    : { kind: "unverified" };
}

function cachedChannelAgentList(
  key: string,
  load: () => Promise<AgentRecord[]>,
): Promise<AgentRecord[]> {
  const now = Date.now();
  const cached = channelAgentLists.get(key);
  if (cached && cached.expiresAt > now) return cached.agents;
  for (const [stale, entry] of channelAgentLists) {
    if (entry.expiresAt <= now) channelAgentLists.delete(stale);
  }
  const oldest = channelAgentLists.keys().next();
  if (
    channelAgentLists.size >= CHANNEL_AGENT_LIST_CACHE_LIMIT &&
    !oldest.done
  ) {
    channelAgentLists.delete(oldest.value);
  }
  const entry = {
    agents: load(),
    loadedAt: now,
    expiresAt: now + CHANNEL_AGENT_LIST_TTL_MS,
  };
  channelAgentLists.set(key, entry);
  entry.agents.catch((): void => {
    if (channelAgentLists.get(key) === entry) channelAgentLists.delete(key);
  });

  return entry.agents;
}

export function resetChannelAgentListsForTests(): void {
  channelAgentLists.clear();
}

// A failed lookup is unavailable, never "no record": running without the record's policies
// and denyTools would be an escalation.
async function resolveChannelTarget(
  context: HttpRoutingContext,
  account: AccountRecord,
  agent: AgentRecord,
  channelName: string,
  identity: ChannelIdentity | undefined,
): Promise<ChannelTarget> {
  if (!identity?.channelId) return { kind: "resolved", agent: agent };

  // try/catch, not .catch(): a loader may throw synchronously, which must not become a 500.
  let record: ChannelRecord | null = null;
  try {
    record = await context.channelRecordLoader(
      account.accountId,
      channelName,
      identity.channelId,
    );
  } catch (err) {
    logWarn("Channel record lookup failed", {
      accountId: account.accountId,
      channel: channelName,
      channelId: identity.channelId,
      error: err instanceof Error ? err.message : String(err),
    });

    return { kind: "unavailable" };
  }
  if (
    record &&
    !channelRecordMatchesWorkspace(record.workspaceRef, identity.workspaceRef)
  ) {
    logDebug("Channel record belongs to a different provider workspace", {
      accountId: account.accountId,
      channel: channelName,
      channelId: identity.channelId,
      recordWorkspaceRef: record.workspaceRef,
      messageWorkspaceRef: identity.workspaceRef,
    });
    record = null;
  }
  if (!record) return { kind: "resolved", agent: agent };

  const boundAgentId = resolveChannelAgentId(record);
  if (!boundAgentId || boundAgentId === agent.agentId) {
    return { kind: "resolved", agent: agent, record: record };
  }

  const bound = await context.agentLoader(account.accountId, boundAgentId);
  if (!bound) {
    logWarn("Channel record binds an agent that is missing", {
      accountId: account.accountId,
      channel: channelName,
      channelRecordId: record.channelRecordId,
      boundAgentId: boundAgentId,
    });

    return { kind: "resolved", agent: agent, record: record };
  }

  return { kind: "resolved", agent: bound, record: record };
}

function identityWithChannelRoles(
  identity: ChannelIdentity | undefined,
  record: ChannelRecord | undefined,
): ChannelIdentity | undefined {
  if (!identity || !record) return identity;
  const roles = channelActorRoles(record, identity.userId);

  return roles.length > 0 ? { ...identity, userRoles: roles } : identity;
}

async function refuseChannelInvoke(
  agentConfig: AgentConfig,
  account: AccountRecord,
  agentId: string,
  channelName: string,
  identity: ChannelIdentity | undefined,
): Promise<string | null> {
  const decision = await evaluateChannelInvoke(agentConfig, {
    trigger: "channel",
    accountId: account.accountId,
    agentId: agentId,
    channel: channelName,
    ...channelPolicyIdentity(identity),
  });
  if (!decision) return null;

  const context = {
    accountId: account.accountId,
    agentId: agentId,
    channel: channelName,
    channelId: identity?.channelId,
    userId: identity?.userId,
    reason: decision.reason,
  };
  // `allowed` already folds in each policy's mode; an audit-mode hit is logged, then let through.
  if (decision.allowed) {
    if (decision.auditedRuleIds.length > 0) {
      logWarn("Agent policy would deny agent.invoke (audit)", {
        ...context,
        auditedRuleIds: decision.auditedRuleIds,
      });
    }

    return null;
  }

  logWarn("Agent policy denied agent.invoke (enforce)", {
    ...context,
    matchedRuleIds: decision.matchedRuleIds,
  });

  return decision.reason;
}

function channelReplySource(
  adapter: ChannelAdapter,
  message: InboundMessage,
  record: ChannelRecord | undefined,
): Record<string, unknown> {
  const replyIn = record?.config.replyIn;
  if (!replyIn || !adapter.applyReplyIn) return message.source;

  return adapter.applyReplyIn(message.source, replyIn);
}

async function handleChannelWebhook(
  receivers: ChannelReceiver[],
  request: ChannelRequest,
  handlers: IntegrationHandlers,
  account: AccountRecord,
  context: HttpRoutingContext,
): Promise<Response> {
  const admissions: Promise<void>[] = [];
  let ack: ChannelResponse | undefined;
  let ignored: ChannelResponse | undefined;
  // Once acked, a full-queue refusal goes to the channel: a 503 would reach nobody.
  let acked = false;
  try {
    for (const receiver of receivers) {
      const receipt = await receiveChannelWebhook(
        receiver,
        request,
        handlers,
        account,
        context,
        (): boolean => acked,
      );
      if (receipt.kind === "response") {
        return toResponse(receipt.response);
      }
      if (receipt.kind === "ignore") {
        ignored ??= receipt.response;
        continue;
      }
      ack ??= receipt.ack;
      if (receipt.admitted) {
        // No unhandled rejection while later receivers parse; the race below still sees it.
        receipt.admitted.catch((): void => {});
        admissions.push(receipt.admitted);
      }
    }
    if (admissions.length > 0) {
      const admitted = Promise.all(admissions).then((): void => undefined);
      context.waitUntil(admitted);
      let ackTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        admitted,
        new Promise<void>((resolve): void => {
          ackTimer = setTimeout((): void => {
            acked = true;
            resolve();
          }, CHANNEL_ACK_BUDGET_MS);
        }),
      ]).finally((): void => clearTimeout(ackTimer));
    }

    return toResponse(ack ?? ignored ?? { statusCode: 200 });
  } catch (err) {
    // Nothing was recorded, so the redelivery after Retry-After is admitted as new.
    if (err instanceof Error && err.message === WORKER_QUEUE_FULL) {
      return errorResponse(503, WORKER_QUEUE_FULL, {}, INGRESS_RETRY_HEADERS);
    }
    logError("Failed to process webhook request", {
      channel: receivers[0]?.adapter.name,
      error: err instanceof Error ? err.message : String(err),
    });

    return errorResponse(500, "Internal server error");
  }
}

async function receiveChannelWebhook(
  receiver: ChannelReceiver,
  request: ChannelRequest,
  handlers: IntegrationHandlers,
  account: AccountRecord,
  context: HttpRoutingContext,
  acked: () => boolean,
): Promise<ChannelReceipt> {
  const { adapter, agent } = receiver;
  // Before any lookup: a message that is admitted during one reopens the conversation.
  const before = readBeforeClose(account.accountId, agent, adapter, request);
  const deployment = await context.deploymentLoader(
    account.accountId,
    agent.agentId,
  );
  const previousObservabilityContext = getObservabilityContext();
  if (deployment) {
    setObservabilityContext({
      accountId: account.accountId,
      project: deployment.projectSlug,
      stage: deployment.stageSlug,
      endpointId: deployment.endpointId,
      agentId: agent.agentId,
      conversationKey: `webhook:${adapter.name}:${agent.agentId}`,
      traceId: mintTraceId(),
      otelContext: otelContextApi.active(),
      secretValues: collectSecretValues(agent.config),
    });
  }

  try {
    logDebug("Channel webhook received", {
      channel: adapter.name,
      accountId: account.accountId,
      agentId: agent.agentId,
      method: request.method,
    });

    const parsed = await adapter.parse(request);
    logDebug("Channel webhook parsed", {
      channel: adapter.name,
      accountId: account.accountId,
      agentId: agent.agentId,
      kind: parsed.kind,
      ...(parsed.kind === "batch" ? { size: parsed.results.length } : {}),
      ...(parsed.kind === "message"
        ? {
            eventId: parsed.message.eventId,
            conversationKey: parsed.message.conversationKey,
            source: parsed.message.source,
          }
        : {}),
    });

    if (parsed.kind === "response") {
      logInfo("Channel webhook responded without agent run", {
        channel: adapter.name,
        accountId: account.accountId,
        agentId: agent.agentId,
        reason: parsed.reason,
        statusCode: parsed.response.statusCode,
      });

      return { kind: "response", response: parsed.response };
    }

    if (parsed.kind === "ignore") {
      logDebug(`Channel webhook ignored: ${parsed.reason ?? "unspecified"}`, {
        channel: adapter.name,
        accountId: account.accountId,
        agentId: agent.agentId,
        reason: parsed.reason,
        statusCode: parsed.response?.statusCode ?? 200,
      });

      return {
        kind: "ignore",
        response: parsed.response ?? { statusCode: 200 },
      };
    }

    if (parsed.kind === "cleanup") {
      const response = parsed.ack ?? { statusCode: 200 };
      logInfo("Channel webhook accepted for workspace cleanup", {
        channel: adapter.name,
        accountId: account.accountId,
        agentId: agent.agentId,
        eventId: parsed.eventId,
        conversationKey: parsed.conversationKey,
        statusCode: response.statusCode,
      });
      context.waitUntil(
        Promise.resolve().then(() =>
          cleanupChannelPartitions({
            accountId: account.accountId,
            agentId: agent.agentId,
            agentConfig: agent.config,
            channelName: parsed.channelName,
            conversationKey: parsed.conversationKey,
            eventId: parsed.eventId,
            before: before,
          }),
        ),
      );

      return { kind: "accepted", ack: response };
    }

    // A full queue stops the batch; turns already admitted come back as duplicates.
    const admitted =
      parsed.kind === "batch"
        ? runWithObservabilityScope(async (): Promise<void> => {
            for (const result of parsed.results) {
              try {
                const admit = await acceptChannelTurn(
                  adapter,
                  result,
                  handlers,
                  account,
                  agent,
                  deployment,
                  context,
                );
                await admit?.(acked);
              } catch (err) {
                if (err instanceof Error && err.message === WORKER_QUEUE_FULL) {
                  throw err;
                }
                logError("Channel batch turn not admitted", {
                  channel: adapter.name,
                  accountId: account.accountId,
                  eventId: result.message.eventId,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }
          }, getObservabilityContext())
        : (
            await acceptChannelTurn(
              adapter,
              parsed,
              handlers,
              account,
              agent,
              deployment,
              context,
            )
          )?.(acked);

    return {
      kind: "accepted",
      ack: parsed.ack ?? { statusCode: 200 },
      ...(admitted ? { admitted: admitted } : {}),
    };
  } finally {
    if (deployment) {
      setObservabilityContext(previousObservabilityContext);
    }
  }
}

async function acceptChannelTurn(
  adapter: ChannelAdapter,
  result: ParsedChannelMessage | ParsedChannelContext,
  handlers: IntegrationHandlers,
  account: AccountRecord,
  agent: AgentRecord,
  deployment: AgentDeploymentScope | null,
  context: HttpRoutingContext,
): Promise<((acked: () => boolean) => Promise<void>) | undefined> {
  if (result.kind === "context") {
    const { message, ack } = result;
    const response = ack ?? { statusCode: 200 };
    const target = await resolveChannelTarget(
      context,
      account,
      agent,
      message.channelName,
      message.identity,
    );
    if (target.kind === "unavailable") {
      logWarn("Channel context dropped; record lookup unavailable", {
        channel: adapter.name,
        accountId: account.accountId,
        conversationKey: message.conversationKey,
      });

      return undefined;
    }
    const targetDeployment =
      target.agent.agentId === agent.agentId
        ? deployment
        : await context.deploymentLoader(
            account.accountId,
            target.agent.agentId,
          );
    const contextIdentity = identityWithChannelRoles(
      message.identity,
      target.record,
    );
    logInfo("Channel webhook accepted as context", {
      channel: adapter.name,
      accountId: account.accountId,
      agentId: target.agent.agentId,
      channelRecordId: target.record?.channelRecordId,
      eventId: message.eventId,
      conversationKey: message.conversationKey,
      statusCode: response.statusCode,
    });

    context.waitUntil(
      Promise.resolve().then(() =>
        handlers.handleChannelContext?.({
          eventId: accountAgentScopedKey(
            account.accountId,
            target.agent.agentId,
            message.eventId,
          ),
          conversationKey: accountAgentScopedKey(
            account.accountId,
            target.agent.agentId,
            message.conversationKey,
          ),
          content: message.content,
          ...(message.attachments?.length
            ? { attachments: message.attachments }
            : {}),
          events: message.events ?? [
            { role: "user", content: message.content },
          ],
          channelName: message.channelName,
          ...(contextIdentity ? { identity: contextIdentity } : {}),
          source: message.source,
          accountId: account.accountId,
          agentId: target.agent.agentId,
          agentConfig: channelRuntimeAgentConfig(
            target,
            message.channelName,
            agent.config,
          ),
          ...(targetDeployment
            ? {
                endpointId: targetDeployment.endpointId,
                projectSlug: targetDeployment.projectSlug,
                stageSlug: targetDeployment.stageSlug,
              }
            : {}),
        }),
      ),
    );

    return undefined;
  }

  const { message, ack } = result;
  const response = ack ?? { statusCode: 200 };
  const target = await resolveChannelTarget(
    context,
    account,
    agent,
    message.channelName,
    message.identity,
  );
  if (target.kind === "unavailable") {
    logWarn("Channel turn refused; record lookup unavailable", {
      channel: adapter.name,
      accountId: account.accountId,
      conversationKey: message.conversationKey,
    });
    context.waitUntil(
      adapter
        .actions(message)
        .sendText(
          formatChannelErrorText(
            "I can't reach my channel configuration right now. Try again in a moment.",
          ),
        )
        .catch(() => {}),
    );

    return undefined;
  }
  // Every later reply, a background job's included, routes on this rewritten source.
  const source = channelReplySource(adapter, message, target.record);
  // The receiving adapter replies, even for another agent: the provider app must match.
  const channel = adapter.actions({ ...message, source: source });
  const targetDeployment =
    target.agent.agentId === agent.agentId
      ? deployment
      : await context.deploymentLoader(account.accountId, target.agent.agentId);
  logInfo("Channel webhook accepted", {
    channel: adapter.name,
    accountId: account.accountId,
    agentId: target.agent.agentId,
    channelRecordId: target.record?.channelRecordId,
    eventId: message.eventId,
    conversationKey: message.conversationKey,
    statusCode: response.statusCode,
  });

  const identity = identityWithChannelRoles(message.identity, target.record);
  const targetConfig = channelRuntimeAgentConfig(
    target,
    message.channelName,
    agent.config,
  );
  const refusal = await refuseChannelInvoke(
    targetConfig,
    account,
    target.agent.agentId,
    message.channelName,
    identity,
  );
  if (refusal) {
    context.waitUntil(
      channel
        .sendText(formatChannelErrorText(refusal))
        .catch((err: unknown) => {
          logError("Failed to send channel policy refusal", {
            channel: adapter.name,
            error: err instanceof Error ? err.message : String(err),
          });
        }),
    );

    return undefined;
  }

  // Own scope: admission can outlive this request, whose finally restores the context.
  return (acked): Promise<void> =>
    runWithObservabilityScope(
      (): Promise<void> =>
        processChannelMessage(
          {
            eventId: accountAgentScopedKey(
              account.accountId,
              target.agent.agentId,
              message.eventId,
            ),
            conversationKey: accountAgentScopedKey(
              account.accountId,
              target.agent.agentId,
              message.conversationKey,
            ),
            content: message.content,
            ...(message.attachments?.length
              ? { attachments: message.attachments }
              : {}),
            events: message.events ?? [
              { role: "user", content: message.content },
            ],
            channelName: message.channelName,
            ...(identity ? { identity: identity } : {}),
            source: source,
            channelTarget: {
              ...(target.agent.agentId !== agent.agentId
                ? { credentialAgentId: agent.agentId }
                : {}),
              ...(target.record
                ? { channelRecordId: target.record.channelRecordId }
                : {}),
            },
            channel: channel,
            channelFactory: (replySource): ChannelActions =>
              adapter.actions({ ...message, source: replySource }),
            ...(message.answer ? { answer: message.answer } : {}),
            accountId: account.accountId,
            agentId: target.agent.agentId,
            agentConfig: targetConfig,
            ...(targetDeployment
              ? {
                  endpointId: targetDeployment.endpointId,
                  projectSlug: targetDeployment.projectSlug,
                  stageSlug: targetDeployment.stageSlug,
                }
              : {}),
          },
          handlers,
          (): boolean => result.redelivers === true && !acked(),
        ),
      getObservabilityContext(),
    );
}

// The time and the conversation's last message as its close arrived; undefined when the request
// closes none that has a folder of its own.
function readBeforeClose(
  accountId: string,
  agent: AgentRecord,
  adapter: ChannelAdapter,
  request: ChannelRequest,
): BeforeClose | undefined {
  const partition = channelPartitionOf(agent.config, adapter.name);
  const closed =
    partition?.by === "conversation" ? adapter.closes?.(request) : undefined;
  if (!closed) return undefined;
  const lastMessage = lastMessageOf(accountId, closed.conversationKey);
  // A lookup that fails first ends the webhook, and nobody awaits this then.
  lastMessage.catch((): void => {});

  return {
    arrivedAt: Date.now(),
    closedAt: closed.closedAt,
    lastMessage: lastMessage,
  };
}

function lastMessageOf(
  accountId: string,
  conversationKey: string,
): Promise<number> {
  return runtime.query("latestConversationMessage", {
    accountId: accountId,
    conversationKey: channelScopeKeyFromConversation(
      conversationKey,
      "conversation",
    ),
  });
}

async function cleanupChannelPartitions(options: {
  accountId: string;
  agentId: string;
  agentConfig: AgentConfig;
  channelName: string;
  conversationKey: string;
  eventId: string;
  before: BeforeClose | undefined;
}): Promise<void> {
  const partition = channelPartitionOf(
    options.agentConfig,
    options.channelName,
  );
  if (partition?.by !== "conversation" || !options.before) {
    return;
  }

  const { arrivedAt, closedAt = Infinity, lastMessage } = options.before;
  const lastBefore = Math.min(await lastMessage, closedAt + CLOSE_LEEWAY_MS);
  const conversationKey = channelScopeKeyFromConversation(
    options.conversationKey,
    "conversation",
  );
  // Delivered again, a close would take a message that reopened the conversation for an older one.
  const isFirst = await runtime.mutate("claimEvent", {
    accountId: options.accountId,
    key: `close:${options.agentId}:${options.eventId}`,
    ttlSeconds: CLOSE_CLAIM_SECONDS,
  });
  if (!isFirst) return;
  const isReopened = async (): Promise<boolean> =>
    (await lastMessageOf(options.accountId, options.conversationKey)) >
    lastBefore;
  const storage = getStorage();
  let deleted = 0;
  let reservedSandboxesReleased = 0;
  for (const ref of options.agentConfig.workspaces ?? []) {
    const record = await storage.workspaceConfigs.getById(
      options.accountId,
      ref.workspaceId,
    );
    if (!record) {
      logWarn(
        "Channel cleanup passed a workspace over that is in the trash or gone",
        { accountId: options.accountId, workspaceId: ref.workspaceId },
      );
      continue;
    }
    if (record.config.isolation !== "conversation") continue;
    const provider: string | undefined = record.config.storage?.provider;
    if (provider === "disk") {
      logWarn("Channel cleanup left a retired disk workspace alone", {
        accountId: options.accountId,
        workspaceId: ref.workspaceId,
      });
      continue;
    }

    const namespace = isolatedWorkspaceNamespace(
      workspaceNamespace(options.accountId, ref.workspaceId),
      "conversation",
      {
        channelName: options.channelName,
        channelScopeKey: channelScopeKeyFromConversation(
          options.conversationKey,
        ),
        conversationKey: conversationKey,
        partition: partition,
      },
    );
    const folder = {
      accountId: options.accountId,
      workspaceId: ref.workspaceId,
      namespace: namespace,
    };
    try {
      const outcome = await deleteClosedFolder(
        options.accountId,
        namespace,
        record,
        arrivedAt,
        isReopened,
      );
      deleted += outcome.deleted;
      reservedSandboxesReleased += outcome.released;
      if (outcome.kept)
        logWarn("Channel cleanup left a conversation's folder", {
          ...folder,
          reason: outcome.kept,
        });
    } catch (error) {
      logError("Channel cleanup could not delete a conversation's folder", {
        ...folder,
        error: toErrorMessage(error),
      });
    }
  }

  logInfo("Channel workspace scoped cleanup completed", {
    accountId: options.accountId,
    channelName: options.channelName,
    conversationKey: options.conversationKey,
    deleted: deleted,
    reservedSandboxesReleased: reservedSandboxesReleased,
  });
}

// Reads the disk's state first and then asks for a new message: one that comes later writes past
// that state, and the file server refuses the purge, as after a delete or restore of the workspace.
// A run of before the close may write past it too, so it is tried again. An own bucket's files are
// the customer's objects and go with the disk.
async function deleteClosedFolder(
  accountId: string,
  namespace: string,
  { config: { storage }, fence }: WorkspaceConfigRecord,
  arrivedAt: number,
  isReopened: () => Promise<boolean>,
): Promise<{ deleted: number; released: number; kept?: string }> {
  const disk = await workspaceDisk(storage, namespace);
  let deleted = 0;
  let released = 0;
  for (let pass = 0; pass < CLOSE_PASSES; pass++) {
    const mark = await disk.mark();
    const kept = (await isReopened())
      ? "it is used again"
      : !mark && KEPT_IN_TRASH[(await disk.inTrash()) ?? "nowhere"];
    if (kept) return { deleted: deleted, released: released, kept: kept };
    released += await releaseReservedSandboxes(
      accountId,
      await accountReservationKeys(accountId, namespace),
    );
    if (!storage?.bucket) {
      // Again, as the release takes a while: a disk made since reads its files from these objects.
      if (await isReopened())
        return {
          deleted: deleted,
          released: released,
          kept: "it is used again",
        };
      // Before the disk: while one is left, a new disk would show it again.
      deleted += await deleteLegacyFiles(namespace);
    }
    // A purge, as a conversation that opens again gets an empty disk and not one in the trash.
    const isGone = mark
      ? (await disk.destroy({
          purge: true,
          fence: fence,
          before: arrivedAt,
          since: mark,
          files: Boolean(storage?.bucket),
        })) !== "overtaken"
      : !(await disk.mark());
    if (isGone) return { deleted: deleted, released: released };
  }

  return { deleted: deleted, released: released, kept: "it still changes" };
}

export function attachMetadataToLatestUserIngress(
  events: ConversationIngressEvent[],
  metadata: unknown,
): ConversationIngressEvent[] {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.role !== "user") continue;
    const next = [...events];
    next[i] = { ...event, metadata: metadata };

    return next;
  }

  return events;
}

// Failures are answered in the channel; rejects only on a full queue the provider redelivers.
async function processChannelMessage(
  event: ChannelInboundEvent,
  handlers: IntegrationHandlers,
  redeliver: () => boolean,
): Promise<void> {
  const previousObservabilityContext = getObservabilityContext();
  const hasDeploymentScope = Boolean(
    event.accountId &&
    event.agentId &&
    event.endpointId &&
    event.projectSlug &&
    event.stageSlug,
  );
  if (hasDeploymentScope) {
    setObservabilityContext({
      accountId: event.accountId!,
      project: event.projectSlug!,
      stage: event.stageSlug!,
      endpointId: event.endpointId!,
      agentId: event.agentId!,
      conversationKey: event.conversationKey,
      traceId: mintTraceId(),
      otelContext: otelContextApi.active(),
      secretValues: collectSecretValues(event.agentConfig),
    });
  }

  try {
    logInfo("Channel message processing started", {
      channel: event.channelName,
      accountId: event.accountId,
      agentId: event.agentId,
      eventId: event.eventId,
      conversationKey: event.conversationKey,
      source: event.source,
    });

    let content = event.content;
    let events = event.events;
    if (event.agentConfig && !event.answer) {
      const hooks = await createAgentHookDispatcher(
        event.accountId,
        event.agentConfig,
        channelPrincipalChain(event.identity, event.channelName),
      );
      const mutation = await hooks.runMutation("channel.message.received", {
        channel: event.channelName,
        text: extractText(event.content),
        source: toLifecycleValue(event.source),
      });
      if (mutation?.drop === true) {
        logInfo("Channel message dropped by onMessageReceived hook", {
          channel: event.channelName,
          eventId: event.eventId,
          conversationKey: event.conversationKey,
        });

        return;
      }
      if (typeof mutation?.text === "string") {
        content = rewriteUserContentText(content, mutation.text);
        // The turn is built from the events (handler.ts), so the rewrite must reach them.
        events = rewriteLatestUserIngressText(events, mutation.text);
      }
      if (mutation !== undefined && mutation.metadata !== undefined) {
        events = attachMetadataToLatestUserIngress(events, mutation.metadata);
      }
    }

    if (!event.answer) {
      ackInbound(event, "sendTyping", () => event.channel.sendTyping());
      ackInbound(event, "reactToMessage", () => event.channel.reactToMessage());
    }

    await handlers.handleChannelRequest({
      ...event,
      content: content,
      events: events,
      commandToken: event.answer
        ? undefined
        : (resolveCommandToken(content, event.source, event.channelName) ??
          undefined),
    });
    logInfo("Channel message admitted", {
      channel: event.channelName,
      accountId: event.accountId,
      agentId: event.agentId,
      eventId: event.eventId,
      conversationKey: event.conversationKey,
    });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    if (error === WORKER_QUEUE_FULL && redeliver()) throw err;
    logError("Failed to process channel message", {
      channel: event.channelName,
      eventId: event.eventId,
      error: error,
    });
    await event.channel
      .sendText(formatChannelErrorText(error, event.channelName))
      .catch((sendErr) => {
        logError("Failed to send channel error message", {
          channel: event.channelName,
          eventId: event.eventId,
          error: sendErr instanceof Error ? sendErr.message : String(sendErr),
        });
      });
  } finally {
    if (hasDeploymentScope) {
      setObservabilityContext(previousObservabilityContext);
    }
  }
}

function ackInbound(
  event: ChannelInboundEvent,
  action: "reactToMessage" | "sendTyping",
  send: () => Promise<void>,
): void {
  const scope = {
    channel: event.channelName,
    eventId: event.eventId,
    conversationKey: event.conversationKey,
  };
  void (async function (): Promise<void> {
    try {
      await send();
      logDebug(`Channel ${action} accepted`, scope);
    } catch (err) {
      logWarn(`Channel ${action} failed`, {
        ...scope,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
}

export function rewriteLatestUserIngressText(
  events: ConversationIngressEvent[],
  text: string,
): ConversationIngressEvent[] {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.role !== "user") continue;
    const next = [...events];
    next[i] = {
      ...event,
      content: rewriteUserContentText(event.content, text),
    };

    return next;
  }

  return events;
}

function rewriteUserContentText(
  content: UserContent,
  text: string,
): UserContent {
  if (typeof content === "string") {
    return text;
  }
  const attachments = content.filter((part) => part.type !== "text");

  return attachments.length > 0
    ? [{ type: "text", text: text }, ...attachments]
    : text;
}

function resolveCommandToken(
  content: UserContent,
  source: Record<string, unknown>,
  channelName: string,
): string | null {
  if (typeof source.commandToken === "string") {
    return parseCommand(source.commandToken);
  }

  if (!supportsInlineCommands(channelName)) {
    return null;
  }

  const inlineCommand = parseCommand(extractText(content));
  if (inlineCommand) {
    return inlineCommand;
  }

  return null;
}

function toResponse(response: ChannelResponse): Response {
  return new Response(response.body ?? "", {
    status: response.statusCode ?? 200,
    headers: response.headers ?? {},
  });
}

function integrationNotConfigured(name: string): Response {
  return errorResponse(503, `${name} integration is not configured`);
}

function directApiDisabledResponse(): Response {
  return errorResponse(404, "Direct API is disabled");
}

function createChannelRegistry(config: AgentConfig): ChannelRegistry {
  const telegramChannel = createTelegramChannelFromConfig(config);
  const googleChatChannel = createGoogleChatChannelFromConfig(config);
  const githubChannel = createGitHubChannelFromConfig(config);
  const gmailChannel = createGmailChannelFromConfig(config);
  const linearChannel = createLinearChannelFromConfig(config);
  const notionChannel = createNotionChannelFromConfig(config);
  const slackChannel = createSlackChannelFromConfig(config);
  const discordChannel = createDiscordChannelFromConfig(config);
  const pancakeChannel = createPancakeChannelFromConfig(config);
  const teamsChannel = createTeamsChannelFromConfig(config);
  const twilioChannel = createTwilioChannelFromConfig(config);
  const zaloChannel = createZaloChannelFromConfig(config);
  const instagramChannel = createInstagramChannelFromConfig(config);
  const messengerChannel = createMessengerChannelFromConfig(config);
  const whatsAppChannel = createWhatsAppChannelFromConfig(config);

  return {
    webhookChannels: [
      telegramChannel,
      googleChatChannel,
      githubChannel,
      gmailChannel,
      linearChannel,
      notionChannel,
      slackChannel,
      discordChannel,
      pancakeChannel,
      teamsChannel,
      twilioChannel,
      zaloChannel,
      instagramChannel,
      messengerChannel,
      whatsAppChannel,
    ].filter((channel): channel is ChannelAdapter => channel !== null),
  };
}

export function channelAdapterFromConfig(
  config: AgentConfig,
  channelName: string,
): ChannelAdapter | null {
  return (
    createChannelRegistry(config).webhookChannels.find(
      (candidate): boolean => candidate.name === channelName,
    ) ?? null
  );
}

export function channelActionsFromConfig(
  config: AgentConfig,
  channelName: string,
  source: Record<string, unknown>,
): ChannelActions | null {
  const adapter = channelAdapterFromConfig(config, channelName);
  if (!adapter) {
    return null;
  }

  return adapter.actions({
    eventId: "",
    conversationKey: "",
    channelName: channelName,
    content: "",
    source: source,
  });
}

export async function sendChannelReply(options: {
  config: AgentConfig;
  accountId: string;
  channelName: string;
  source: Record<string, unknown>;
  text: string;
  startedBy?: PrincipalLink[] | undefined;
}): Promise<void> {
  const registry = createChannelRegistry(options.config);
  const adapter = registry.webhookChannels.find(
    (channel) => channel.name === options.channelName,
  );
  if (!adapter) {
    throw new Error(
      `Channel ${options.channelName} is not configured for this agent`,
    );
  }

  const hooks = await createAgentHookDispatcher(
    options.accountId,
    options.config,
    options.startedBy,
  );
  const text = await applyMessageSendingHook(
    hooks,
    options.channelName,
    options.text,
  );
  if (text === null) {
    logInfo("Channel reply dropped by onMessageSending hook", {
      channel: options.channelName,
    });

    return;
  }

  const message: InboundMessage = {
    eventId: "",
    conversationKey: "",
    channelName: options.channelName,
    content: text,
    source: options.source,
  };

  await adapter.actions(message).sendText(text);
}

function runTokenScopeResponse(agentId: string): Response {
  return errorResponse(
    403,
    `A run token may only GET /v1/runs/{runId} for agent ${agentId}'s runs. Starting runs with a run token is not enabled yet.`,
    { code: "run_token_scope" },
  );
}

// An end user's own conversation folder, read or replaced with the runtime key plus their token.
// Without a token there is no folder of theirs: the root is the owner's, never a visitor's.
async function handleConversationFilesRequest(
  request: CoreRequest,
  endpoint: PublicEndpointPath,
  context: HttpRoutingContext,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "PUT")
    return methodNotAllowed(["GET", "PUT"]);
  if (!context.directApiEnabled) return directApiDisabledResponse();
  const auth = await context.authResolver(request.headers);
  if (auth?.kind !== "deployment" || !deploymentMatchesPath(auth, endpoint))
    return unauthorizedResponse();
  try {
    const agentId = normalizeDirectIdentifier(
      "agentId",
      request.query.get("agentId") ?? "",
    );
    const [agent, deployment] = await Promise.all([
      context.agentLoader(auth.account.accountId, agentId),
      context.deploymentLoader(auth.account.accountId, agentId),
    ]);
    if (!agent) throw new DirectNotFoundError("Agent not found");
    const user = admitStageCredential(auth, agent, deployment)
      ? auth.user
      : undefined;
    if (!user)
      throw new DirectForbiddenError(
        "Conversation files need the runtime key with a user token: they are that user's folder.",
        { code: "user_token_required" },
      );
    const { conversationKey } = directConversationKeys(
      request.query.get("conversationKey") ?? "",
      false,
      auth.account.accountId,
      agent.agentId,
      { user: user },
    );
    const runtime = await resolveAgentRuntime(
      toRuntimeAgentConfig(agent.config),
      { accountId: auth.account.accountId, agentId: agent.agentId },
      { userConversationKey: conversationKey },
    );
    const name = request.query.get("workspace");
    const ws = runtime.workspaces.find((entry) =>
      name ? entry.name === name : true,
    );
    if (!ws?.sandbox)
      throw new DirectNotFoundError(
        name
          ? `No workspace ${name} with a sandbox on this agent`
          : "This agent has no workspace with a sandbox",
      );
    const target = { ...ws, sandbox: ws.sandbox };
    if (request.method === "GET")
      return jsonResponse(200, { files: await readConversationFiles(target) });
    if (request.body.length > MAX_CONVERSATION_FILES_BODY_BYTES)
      return errorResponse(413, "A conversation files body is capped at 6 MiB");
    const body = conversationFilesSchema.safeParse(JSON.parse(request.body));
    if (!body.success)
      throw new Error("Body must be { files: [{ path, contentBase64 }] }");
    await writeConversationFiles(target, body.data.files);

    return jsonResponse(200, { files: body.data.files.length });
  } catch (err) {
    return badRequestResponse(err);
  }
}

function parsePublicEndpointPath(rawPath: string): PublicEndpointPath | null {
  const scoped = rawPath.match(
    /^\/v1\/projects\/([^/]+)\/stages\/([^/]+)\/agents\/([^/]+)$/,
  );
  if (scoped?.[1] && scoped[2] && scoped[3]) {
    return {
      projectSlug: decodeURIComponent(scoped[1]),
      stageSlug: decodeURIComponent(scoped[2]),
      endpointId: decodeURIComponent(scoped[3]),
    };
  }

  const unscoped = rawPath.match(/^\/v1\/agents\/([^/]+)$/);
  if (unscoped?.[1]) {
    return { endpointId: decodeURIComponent(unscoped[1]) };
  }

  return null;
}

function deploymentMatchesPath(
  auth: Extract<AuthContext, { kind: "deployment" }>,
  endpoint: PublicEndpointPath,
): boolean {
  return (
    auth.endpointId === endpoint.endpointId &&
    (endpoint.projectSlug === undefined ||
      auth.projectSlug === endpoint.projectSlug) &&
    (endpoint.stageSlug === undefined || auth.stageSlug === endpoint.stageSlug)
  );
}

function publicDeploymentIngress(
  auth: Extract<AuthContext, { kind: "deployment" }>,
): PublicDeploymentIngress {
  return {
    accountId: auth.account.accountId,
    endpointId: auth.endpointId,
    stageSlug: auth.stageSlug,
    projectSlug: auth.projectSlug,
  };
}

async function parseDirectPayload(
  bodyText: string,
  headers: Record<string, string>,
  account: AccountRecord,
  context: Pick<HttpRoutingContext, "agentLoader" | "deploymentLoader">,
  deploymentAuth?: Extract<AuthContext, { kind: "deployment" }>,
  role?: RolePrincipal,
  preloaded?: {
    parsedBody?: unknown;
    preloadedAgent?: AgentRecord | null;
    preloadedDeployment?: AgentDeploymentScope | null;
  },
): Promise<DirectInboundEvent> {
  let parsed: unknown;

  if (preloaded && "parsedBody" in preloaded) {
    parsed = preloaded.parsedBody;
  } else {
    try {
      parsed = JSON.parse(bodyText);
    } catch (err) {
      throw new Error(
        `Invalid request JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const record = parseOr(configObject, parsed);
  if (!record) {
    throw new Error("Request body must be a JSON object");
  }

  if (
    typeof record.eventId !== "string" ||
    typeof record.conversationKey !== "string"
  ) {
    throw new Error("Request body must include eventId and conversationKey");
  }
  const background = parseBooleanField(record.background, "background");
  const continuation = parseBooleanField(record.continue, "continue");

  if (
    typeof record.agentId !== "string" ||
    record.agentId.trim().length === 0
  ) {
    throw new Error("Request body must include agentId");
  }
  const agentId = normalizeDirectIdentifier("agentId", record.agentId);
  const [agent, deployment, roleRuns] = await Promise.all([
    preloaded?.preloadedAgent !== undefined
      ? Promise.resolve(preloaded.preloadedAgent)
      : context.agentLoader(account.accountId, agentId),
    preloaded?.preloadedDeployment !== undefined
      ? Promise.resolve(preloaded.preloadedDeployment)
      : context.deploymentLoader(account.accountId, agentId),
    role ? roleMayRun(role, agentId, ["runs:write"]) : Promise.resolve(true),
  ]);
  if (!agent || !roleRuns) {
    throw new DirectNotFoundError("Agent not found");
  }
  const embeddableKey = admitStageCredential(deploymentAuth, agent, deployment);
  // The embeddable key acts for a user, a role for itself; a ticket or account key for the stage.
  const user = embeddableKey
    ? deploymentAuth?.user
    : role
      ? roleNamespace(role)
      : undefined;
  if (embeddableKey && !user && agent.requireUserToken === true) {
    throw new DirectForbiddenError(userTokenRequiredMessage(agent.agentId), {
      code: "user_token_required",
    });
  }

  const rawEventId = user
    ? userScopedEventId(user, record.eventId as string)
    : assertValidPublicEventId(record.eventId as string);
  const conversation = directConversationKeys(
    record.conversationKey,
    continuation,
    account.accountId,
    agent.agentId,
    embeddableKey || role ? { user: user } : null,
  );

  const events = parseDirectIngressEvents(record);
  const answers = parseDirectQuestionAnswers(record.answers);
  if (
    record.webhookUrl !== undefined ||
    headers["x-webhook-secret"] !== undefined
  ) {
    throw new Error(
      "Per-request webhook callbacks are no longer supported; configure config.hooks.webhook on the agent",
    );
  }

  const overrides = parseRunOverrides(record);
  assertRunOverridesAllowed(
    embeddableKey || role !== undefined,
    agent,
    overrides,
    events,
  );
  const runtimeConfig = conversationAgentConfig(
    agent.config,
    conversation.publicConversationKey,
  );
  const decision = await evaluateChannelInvoke(runtimeConfig, {
    accountId: account.accountId,
    agentId: agent.agentId,
    project: deployment?.projectSlug,
    stage: deployment?.stageSlug,
    endpointId: deployment?.endpointId,
    trigger: "direct",
    delivery: "direct",
    conversationKey: conversation.conversationKey,
    override: {
      model: overrides?.model,
      tools: overrides?.tools,
      hasModel: !!overrides?.model,
      hasTools: !!overrides?.tools,
      hasSystem:
        !!overrides?.system ||
        events.some((event): boolean => event.role === "system"),
    },
  });
  if (
    refusesInvocation(
      decision,
      !!(
        overrides?.model?.provider ||
        overrides?.model?.modelId ||
        overrides?.tools
      ),
    )
  ) {
    throw new DirectForbiddenError(
      "Invocation was refused by an agent policy",
      { code: "invocation_denied" },
    );
  }
  assertOneDirectPayloadShape(continuation, {
    eventCount: events.length,
    answerCount: answers.length,
    hasOverrides: overrides !== undefined,
  });
  const connectionId =
    typeof record.connectionId === "string" &&
    record.connectionId.trim().length > 0
      ? record.connectionId.trim()
      : undefined;
  const requestedMode = parseIngressMode(record.mode) ?? "steer";
  const rawIdempotencyKey = record.idempotencyKey;
  if (
    rawIdempotencyKey !== undefined &&
    typeof rawIdempotencyKey !== "string"
  ) {
    throw new Error("idempotencyKey must be a string");
  }
  const idempotencyKey =
    rawIdempotencyKey === undefined
      ? rawEventId
      : normalizeDirectIdentifier("idempotencyKey", rawIdempotencyKey);

  return {
    accountId: account.accountId,
    agentId: agent.agentId,
    agentConfig: applyRunOverrides(runtimeConfig, overrides),
    configRef: { model: overrides?.model, tools: overrides?.tools },
    ...(deployment
      ? {
          endpointId: deployment.endpointId,
          projectSlug: deployment.projectSlug,
          stageSlug: deployment.stageSlug,
        }
      : {}),
    eventId: scopedDirectEventId(account.accountId, agent.agentId, rawEventId),
    publicEventId: rawEventId,
    runId: createRunId(),
    ...conversation,
    events: events,
    background: background,
    continuation: continuation,
    requestedMode: requestedMode,
    idempotencyKey: idempotencyKey,
    ...(connectionId ? { connectionId: connectionId } : {}),
    ...(overrides?.system ? { ephemeralSystem: overrides.system } : {}),
    ...(answers.length > 0 ? { answers: answers } : {}),
  };
}

function directConversationKeys(
  requested: string,
  continuation: boolean,
  accountId: string,
  agentId: string,
  embeddable: { user?: UserToken } | null,
): Pick<DirectInboundEvent, "conversationKey" | "publicConversationKey"> {
  if (continuation && requested.startsWith(ACCOUNT_NAMESPACE_PREFIX)) {
    const scope = parseAccountAgentScopedKey(requested);
    const publicKey = publicConversationKeyFromScoped(
      requested,
      accountId,
      agentId,
    );
    // The embeddable key continues only its own user's direct-API conversations, never a job's.
    if (
      !scope ||
      scope.accountId !== accountId ||
      scope.agentId !== agentId ||
      (embeddable &&
        (!scope.key.startsWith(DIRECT_API_CONVERSATION_PREFIX) ||
          publicKey.startsWith(CRON_CONVERSATION_PREFIX) ||
          !embeddableKeyReaches(embeddable.user, publicKey)))
    ) {
      throw new DirectNotFoundError("Conversation not found");
    }

    return { conversationKey: requested, publicConversationKey: publicKey };
  }
  const user = embeddable?.user;
  const requestedKey = normalizeDirectIdentifier("conversationKey", requested);
  const publicKey = user
    ? userConversationKey(user, requestedKey)
    : requestedKey;
  if (publicKey === null) {
    throw new DirectForbiddenError(
      "The user token does not list this conversationKey.",
      { code: "user_token_conversation", param: "conversationKey" },
    );
  }
  const bare = user
    ? publicKey.slice(userConversationPrefix(user.userId).length)
    : publicKey;
  if (assertValidPublicConversationKey(bare) !== bare) {
    throw new Error("conversationKey must not start or end with whitespace");
  }
  if (embeddable && publicKey.startsWith(CRON_CONVERSATION_PREFIX)) {
    throw new Error("conversationKey belongs to a scheduled job");
  }

  return {
    conversationKey: scopedDirectConversationKey(accountId, agentId, publicKey),
    publicConversationKey: publicKey,
  };
}

function userScopedEventId(user: UserToken, requested: string): string {
  const prefix = userConversationPrefix(user.userId);
  const bare = normalizeDirectIdentifier("eventId", requested);

  return `${prefix}${assertValidPublicEventId(bare.startsWith(prefix) ? bare.slice(prefix.length) : bare)}`;
}

// `#` is outside a user token's id pattern, so no signed user token can reach a role's runs.
function roleNamespace(role: RolePrincipal): UserToken {
  return { userId: `#${role.roleId}`, expiresAt: Number.MAX_SAFE_INTEGER };
}

/** The run a status or stop request names, or the refusal its credential gets. */
async function loadRun(
  request: CoreRequest,
  auth: Exclude<AuthContext, { kind: "admin" }>,
  stopping: boolean,
  context: HttpRoutingContext,
): Promise<StatusInboundEvent | Response> {
  const target = stopping
    ? parseStopBody(request.body)
    : { runId: runIdFromPath(request.path) };
  // An event id is chosen by the caller, not issued, so an app's key may not name a run by it.
  if ("eventId" in target && auth.kind === "deployment" && !auth.stageTicket) {
    throw new Error("A runtime key stops a run by its runId");
  }
  const run = await findRun(target, auth, context);
  // Another caller's run answers like a missing one, so a role learns nothing of it.
  if (
    !run ||
    (auth.kind === "role" && !(await roleReachesRun(auth.role, run)))
  ) {
    return errorResponse(
      404,
      `No run ${"runId" in target ? target.runId : target.eventId}`,
      { code: "run_not_found" },
    );
  }

  return (await runDenial(auth, run, stopping, context)) ?? run;
}

async function findRun(
  target: z.infer<typeof STOP_BODY>,
  auth: Exclude<AuthContext, { kind: "admin" }>,
  context: HttpRoutingContext,
): Promise<StatusInboundEvent | null> {
  const { accountId } = auth.account;
  const ingress =
    "runId" in target
      ? await context.ingressStatusLoader({
          accountId: accountId,
          runId: assertRunId(target.runId),
        })
      : await context.ingressStatusByEventIdLoader({
          accountId: accountId,
          agentId: target.agentId,
          // A trace shows the scoped id, a run's status the caller's own.
          eventId: parseAccountAgentScopedKey(target.eventId)
            ? target.eventId
            : scopedDirectEventId(
                accountId,
                target.agentId,
                auth.kind === "role"
                  ? userScopedEventId(roleNamespace(auth.role), target.eventId)
                  : target.eventId,
              ),
        });
  const runId = "runId" in target ? target.runId : ingress?.runId;
  if (!ingress || !runId) return null;

  return {
    accountId: accountId,
    runId: runId,
    agentId: ingress.agentId,
    eventId: ingress.eventId,
    publicEventId: publicEventIdForScope(
      ingress.eventId,
      accountId,
      ingress.agentId,
      ingress.eventId,
    ),
    ingress: ingress,
  };
}

async function runDenial(
  auth: AuthContext,
  run: StatusInboundEvent,
  stopping: boolean,
  context: HttpRoutingContext,
): Promise<Response | null> {
  if (auth.kind === "agent" && (stopping || run.agentId !== auth.agentId)) {
    return runTokenScopeResponse(auth.agentId);
  }
  if (
    auth.kind === "role" &&
    stopping &&
    !(await roleMayRun(auth.role, run.agentId, ["runs:write"]))
  ) {
    return errorResponse(403, "This credential may read runs, not stop them");
  }
  if (auth.kind !== "deployment") return null;
  if (stopping && auth.stageTicket) {
    if (auth.stageTicket.readOnly) {
      return errorResponse(403, READ_ONLY_SESSION_MESSAGE, {
        code: "read_only_session",
      });
    }
    // It stops what runs in its stage, a chat channel's run too, whose answer it cannot read.
    if (deploymentScopeMatches(auth, await runStage(run, context))) return null;
  }
  const denial = await statusAccessDenial(auth, run, context);

  return denial && errorResponse(403, denial.message, { code: denial.code });
}

// A subagent the parent made up is deployed nowhere itself: it runs in its parent's stage.
async function runStage(
  run: StatusInboundEvent,
  context: HttpRoutingContext,
): Promise<AgentDeploymentScope | null> {
  const own = await context.deploymentLoader(run.accountId, run.agentId);
  if (own) return own;
  const parentEventId = subagentParentEventId(run.publicEventId);
  const parent = parentEventId && parseAccountAgentScopedKey(parentEventId);

  return parent
    ? await context.deploymentLoader(run.accountId, parent.agentId)
    : null;
}

async function roleReachesRun(
  role: RolePrincipal,
  run: StatusInboundEvent,
): Promise<boolean> {
  if (!(await roleMayRun(role, run.agentId, ["runs:read", "runs:write"]))) {
    return false;
  }
  const publicKey = publicConversationKeyFromScoped(
    run.ingress.conversationKey,
    run.accountId,
    run.agentId,
  );

  return embeddableKeyReaches(roleNamespace(role), publicKey);
}

function userTokenRequiredMessage(agentId: string): string {
  return `Agent ${agentId} requires a signed user token with the runtime key. Send it in the X-Broods-User-Token header (signUserToken in the broods SDK), or turn the requirement off for this agent.`;
}

function assertOneDirectPayloadShape(
  continuation: boolean,
  body: { eventCount: number; answerCount: number; hasOverrides: boolean },
): void {
  const { eventCount, answerCount, hasOverrides } = body;
  if (continuation && (eventCount > 0 || answerCount > 0)) {
    throw new Error(
      "Request body cannot combine continue with events or answers",
    );
  }
  if ((continuation || answerCount > 0) && hasOverrides) {
    throw new Error(
      "Request body cannot combine continue or answers with system, model or tool overrides",
    );
  }
  if (!continuation && eventCount === 0 && answerCount === 0) {
    throw new Error(
      "Request body must include a non-empty events or answers array",
    );
  }
  if (eventCount > 0 && answerCount > 0) {
    throw new Error(
      "Request body cannot combine events with answers; send the answers first",
    );
  }
}

// A run token, or a user token that lists its conversations, runs no agent:
// a task always opens a fresh conversation.
export async function listRunnableAgents(
  auth: AuthContext,
): Promise<AgentRecord[]> {
  const agents = getStorage().agents;
  if (auth.kind === "account") {
    return agents.listForAccount(auth.account.accountId);
  }
  if (auth.kind === "role") {
    const { projectId, stageId } = auth.role;
    if (projectId === undefined || stageId === undefined) return [];
    const stage = await agents.listForStage(
      auth.account.accountId,
      projectId,
      stageId,
    );
    const principal = rolePrincipal(auth.role);

    return stage.filter(
      ({ agentId }) =>
        authorize(principal, "runs:write", {
          type: "runs",
          id: agentId,
          projectId: projectId,
          stageId: stageId,
        }).allow,
    );
  }
  if (auth.kind !== "deployment" || auth.stageTicket?.readOnly) return [];
  if (!auth.stageTicket && auth.user?.conversations !== undefined) return [];
  const stage = await agents.listForEndpoint(
    auth.account.accountId,
    auth.endpointId,
  );

  return auth.stageTicket
    ? stage
    : stage.filter(
        (agent) =>
          agent.config.publicAccess === true &&
          (agent.requireUserToken !== true || auth.user !== undefined),
      );
}

/** Whether a pinned role may take one of `actions` on runs of `agentId` and denies none of them. */
export async function roleMayRun(
  role: RolePrincipal,
  agentId: string,
  actions: ("runs:read" | "runs:write")[],
): Promise<boolean> {
  if (role.projectId === undefined || role.stageId === undefined) return false;
  const scope = await getStorage().agentDeployments.getByAgentId?.(
    role.accountId,
    agentId,
  );
  if (!scope) return false;
  const principal = rolePrincipal(role);
  const resource = {
    type: "runs" as const,
    id: agentId,
    projectId: scope.projectId,
    stageId: scope.stageId,
  };

  const decisions = actions.map((action) =>
    authorize(principal, action, resource),
  );
  // A rule that denies one of the actions outranks another action's allow.
  const denied = decisions.some(
    ({ allow, matchedRuleIds }) => !allow && matchedRuleIds.length > 0,
  );

  return !denied && decisions.some(({ allow }) => allow);
}

/** Throws unless the credential reaches the agent; true only for the embeddable key. */
function admitStageCredential(
  auth: Extract<AuthContext, { kind: "deployment" }> | undefined,
  agent: AgentRecord,
  deployment: AgentDeploymentScope | null,
): boolean {
  if (!auth) return false;
  // Another stage's agent answers like an unknown one, so nothing leaks.
  if (!deploymentScopeMatches(auth, deployment)) {
    throw new DirectNotFoundError("Agent not found");
  }
  if (auth.stageTicket?.readOnly) {
    throw new DirectForbiddenError(READ_ONLY_SESSION_MESSAGE, {
      code: "read_only_session",
    });
  }
  // A member's ticket already reads every trace in the stage, so it runs private agents too.
  if (auth.stageTicket) return false;
  if (agent.config.publicAccess !== true) {
    throw new DirectForbiddenError(
      `Agent ${agent.agentId} is not publicly accessible. Enable public access and redeploy, or reach it through an internal endpoint or channel webhook.`,
      { code: "public_access_disabled", param: "agentId" },
    );
  }

  return true;
}

function assertRunOverridesAllowed(
  embeddableKey: boolean,
  agent: AgentRecord,
  overrides: RunOverrides | undefined,
  events: DirectIngressEvent[],
): void {
  if (
    embeddableKey &&
    agent.config.allowRunOverrides !== true &&
    (overrides !== undefined || events.some((event) => event.role === "system"))
  ) {
    throw new DirectForbiddenError(
      `Agent ${agent.agentId} does not accept system messages, model or tool overrides from a runtime or scoped key. Set allowRunOverrides: true and redeploy to allow them.`,
      { code: "run_overrides_disabled", param: "allowRunOverrides" },
    );
  }
}

function parseDirectQuestionAnswers(value: unknown): QuestionAnswer[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error("Request body field 'answers' must be an array");
  }

  return value.map((value): QuestionAnswer => {
    const entry = parseOr(QUESTION_ANSWER, value);
    if (!entry) {
      throw new Error(
        "Each answer must be an object with statusId and answers",
      );
    }
    const answers: QuestionAnswer["answers"] = {};
    for (const [questionId, labels] of Object.entries(entry.answers)) {
      if (
        !Array.isArray(labels) ||
        !labels.every((label) => typeof label === "string")
      ) {
        throw new Error(
          `Answer for question '${questionId}' must be an array of strings`,
        );
      }
      answers[questionId] = labels;
    }

    return { statusId: entry.statusId, answers: answers };
  });
}

function parseIngressMode(value: unknown): IngressMode | undefined {
  if (value === undefined) return undefined;
  if (
    value === "reject" ||
    value === "followup" ||
    value === "collect" ||
    value === "steer"
  ) {
    return value;
  }
  throw new Error("mode must be reject, followup, collect, or steer");
}

export function parseRunOverrides(
  record: Record<string, unknown>,
): RunOverrides | undefined {
  if (record.params !== undefined) {
    throw new Error(
      "Request body params is not supported; use top-level system and model",
    );
  }
  const overrides: RunOverrides = {};

  if (record.tools !== undefined)
    overrides.tools = RUN_TOOLS.parse(record.tools);
  if (record.system !== undefined) {
    overrides.system = parseSystemOverride(record.system);
  }

  if (record.model !== undefined) {
    if (
      typeof record.model !== "object" ||
      record.model === null ||
      Array.isArray(record.model)
    ) {
      throw new Error("model must be an object");
    }
    const reserved = new Set<string>(RUN_OVERRIDE_RESERVED_MODEL_KEYS);
    const model: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record.model)) {
      if (reserved.has(key)) {
        throw new Error(`model.${key} cannot be overridden per run`);
      }
      model[key] = value;
    }
    normalizeModelConfig(model, "model");
    if (Object.keys(model).length > 0) {
      overrides.model = model;
    }
  }

  return Object.keys(overrides).length > 0 ? overrides : undefined;
}

function parseSystemOverride(raw: unknown): SystemModelMessage[] {
  const values = Array.isArray(raw) ? raw : [raw];
  if (values.length === 0) {
    throw new Error("system must include at least one SystemModelMessage");
  }

  return values.map((value) => {
    const parsed = systemModelMessageSchema.safeParse(value);
    if (!parsed.success) {
      throw new Error(
        `system must be a SystemModelMessage or array of SystemModelMessage: ${
          parsed.error.issues[0]?.message ?? "invalid system message"
        }`,
      );
    }

    return parsed.data;
  });
}

function assertRunId(runId: string): string {
  if (!isRunId(runId)) {
    throw new Error("Run id is not one this API issued");
  }

  return runId;
}

function parseStopBody(body: string): z.infer<typeof STOP_BODY> {
  const parsed = STOP_BODY.safeParse(JSON.parse(body));
  if (!parsed.success) {
    throw new Error("Send the run's runId, or its agentId and eventId");
  }

  return parsed.data;
}

function runIdFromPath(rawPath: string): string {
  const match = rawPath.match(/^\/v1\/runs\/([^/]+)$/);

  return match?.[1] ? decodeURIComponent(match[1]) : "";
}

function parseSandboxJobCompletionPayload(
  rawResultId: string,
  headers: Record<string, string>,
  bodyText: string,
): SandboxJobCompletionInboundEvent {
  const token = headers["x-job-token"]?.trim();
  if (!token) {
    throw new Error(
      "Background job completion requires the x-job-token header",
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch (err) {
    throw new Error(
      `Invalid request JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const record = parseOr(configObject, parsed);
  if (!record) {
    throw new Error("Background job completion body must be an object");
  }

  if (record.status !== "completed" && record.status !== "failed") {
    throw new Error(
      "Background job completion status must be completed or failed",
    );
  }

  return {
    resultId: decodeURIComponent(rawResultId),
    token: token,
    status: record.status,
    ...(record.response !== undefined
      ? { response: record.response as JSONValue }
      : {}),
    ...(typeof record.error === "string" ? { error: record.error } : {}),
  };
}

// A read-only ticket answers here and is refused by every other route's auth.
async function observabilityTicketScope(
  headers: CoreRequest["headers"],
): Promise<Record<string, unknown> | null> {
  const token = extractBearerToken(headers.authorization);
  if (!token?.startsWith(OBSERVABILITY_TICKET_PREFIX)) return null;
  const ticket = await openObservabilityTicket(
    token,
    requireEnv("STAGE_TICKET_SECRET"),
  );
  const account = ticket
    ? await getStorage().accounts.getById(ticket.accountId)
    : null;
  if (!ticket || account?.status !== "active") return null;

  return {
    accountId: ticket.accountId,
    projectSlug: ticket.projectSlug,
    stageSlug: ticket.stageSlug,
    endpointIds: [ticket.endpointId],
    expiresAt: ticket.expiresAt,
  };
}

function socketScopePath(rawPath: string): "agent" | "observability" | null {
  if (rawPath === "/v1/internal/observability-scope") return "observability";

  return rawPath === "/v1/internal/agent-socket-scope" ? "agent" : null;
}

function decodePathSegments(segments: string[]): string[] | null {
  try {
    return segments.map((segment) => decodeURIComponent(segment));
  } catch {
    return null;
  }
}

// `dev` keeps the stage form at four segments, so the retired three-segment form still 404s.
function matchWebhookPath(rawPath: string): WebhookRoute | null {
  const stageMatch = rawPath.match(
    /^\/v1\/webhooks\/([^/]+)\/dev\/([^/]+)\/([^/]+)$/,
  );
  if (stageMatch?.[1] && stageMatch[2] && stageMatch[3]) {
    const decoded = decodePathSegments([
      stageMatch[1],
      stageMatch[2],
      stageMatch[3],
    ]);

    return decoded
      ? {
          accountId: decoded[0]!,
          channelName: decoded[2]!,
          endpointId: decoded[1]!,
        }
      : null;
  }

  const accountMatch = rawPath.match(/^\/v1\/webhooks\/([^/]+)\/([^/]+)$/);
  if (accountMatch?.[1] && accountMatch[2]) {
    const decoded = decodePathSegments([accountMatch[1], accountMatch[2]]);

    return decoded
      ? { accountId: decoded[0]!, channelName: decoded[1]! }
      : null;
  }

  return null;
}

function unauthorizedResponse(): Response {
  return errorResponse(401, "Unauthorized");
}

function badRequestResponse(err: unknown): Response {
  if (err instanceof DirectForbiddenError) {
    return errorResponse(403, err.message, err.init);
  }
  if (err instanceof DirectNotFoundError) {
    return errorResponse(404, err.message);
  }
  if (err instanceof StatusUrlConfigError) {
    return errorResponse(500, err.message);
  }

  return errorResponse(
    400,
    err instanceof Error ? err.message : "Invalid request",
  );
}

function notFoundResponse(): Response {
  return errorResponse(404, "Not found");
}

function buildStatusUrl(runId: string): string {
  const baseUrl = getHarnessPublicUrl();
  if (!baseUrl) {
    throw new StatusUrlConfigError("PUBLIC_BASE_URL is not configured");
  }

  return `${baseUrl}/v1/runs/${encodeURIComponent(runId)}`;
}

function parseBooleanField(value: unknown, name: string): boolean {
  if (value !== undefined && typeof value !== "boolean") {
    throw new Error(`Request body field '${name}' must be a boolean`);
  }

  return value === true;
}

function parseDirectIngressEvents(
  record: Record<string, unknown>,
): DirectIngressEvent[] {
  const explicitEvents = record.events;

  if (explicitEvents == null) {
    return [];
  }

  if (!Array.isArray(explicitEvents)) {
    throw new Error("Request body field 'events' must be an array");
  }

  return explicitEvents.map(parseDirectIngressEvent);
}

function parseDirectIngressEvent(rawEvent: unknown): DirectIngressEvent {
  if (!rawEvent || typeof rawEvent !== "object") {
    throw new Error("Each direct event must be an object");
  }

  const candidate = rawEvent as Record<string, unknown>;
  const persist = candidate.persist;
  if (persist !== undefined && typeof persist !== "boolean") {
    throw new Error("Event field 'persist' must be a boolean when provided");
  }

  if (persist !== undefined && candidate.role !== "system") {
    throw new Error("Only system-role events may set persist");
  }

  if (candidate.role === "user") {
    const parsedUser = userModelMessageSchema.safeParse(candidate);
    if (!parsedUser.success) {
      throw new Error(
        `Invalid direct event: ${parsedUser.error.issues[0]?.message ?? "must match UserModelMessage"}`,
      );
    }

    return parsedUser.data;
  }

  if (candidate.role === "tool") {
    const parsedTool = toolModelMessageSchema.safeParse(candidate);
    if (!parsedTool.success) {
      throw new Error(
        `Invalid direct event: ${parsedTool.error.issues[0]?.message ?? "must match ToolModelMessage"}`,
      );
    }
    if (
      parsedTool.data.content.length === 0 ||
      !parsedTool.data.content.every(
        (part) => part.type === "tool-approval-response",
      )
    ) {
      throw new Error(
        "Direct API tool events may include only tool-approval-response parts",
      );
    }

    return parsedTool.data;
  }

  if (candidate.role !== "system") {
    throw new Error(
      "Direct API accepts only user, tool approval, and ephemeral system events",
    );
  }

  if (persist === true) {
    throw new Error("Direct API system events cannot be persisted");
  }

  const parsedSystem = systemModelMessageSchema.safeParse(candidate);
  if (!parsedSystem.success) {
    throw new Error(
      `Invalid direct event: ${parsedSystem.error.issues[0]?.message ?? "must match SystemModelMessage"}`,
    );
  }

  return {
    ...parsedSystem.data,
    persist: false,
  };
}

function createTelegramChannelFromConfig(
  config: AgentConfig,
): ChannelAdapter | null {
  const channel = config.channels?.telegram;
  if (!channel?.botToken || !channel.webhookSecret) {
    return null;
  }

  return createTelegramChannel(
    channel.botToken,
    channel.webhookSecret,
    reachSet(channel.allowedChannelIds),
    reachSet(channel.allowedUserIds),
    channel.reactionEmoji ?? "👀",
    channel.apiUrl,
    channel.botUsername ? { botUsername: channel.botUsername } : {},
  );
}

function createGoogleChatChannelFromConfig(
  config: AgentConfig,
): ChannelAdapter | null {
  const channel = config.channels?.gchat;
  if (
    !channel?.credentials ||
    !(channel.endpointUrl || channel.googleChatProjectNumber)
  ) {
    return null;
  }
  const credentials = parseServiceAccountKey(channel.credentials);
  if (!credentials) {
    logWarn(
      "config.channels.gchat.credentials is not a service-account key JSON",
    );

    return null;
  }

  return createGoogleChatChannel({
    allowedChannelIds: reachSet(channel.allowedChannelIds),
    allowedUserIds: reachSet(channel.allowedUserIds),
    credentials: credentials,
    endpointUrl: channel.endpointUrl,
    googleChatProjectNumber: channel.googleChatProjectNumber,
    userName: channel.userName,
    workspaceAddOnServiceAccountEmail:
      channel.workspaceAddOnServiceAccountEmail,
  });
}

function createGitHubChannelFromConfig(
  config: AgentConfig,
): ChannelAdapter | null {
  const channel = config.channels?.github;
  if (!channel?.webhookSecret || !channel.appId || !channel.privateKey) {
    return null;
  }

  return createGitHubChannel(
    channel.webhookSecret,
    channel.appId,
    channel.privateKey,
    reachSet(channel.allowedChannelIds),
    reachSet(channel.allowedUserIds),
    channel.apiUrl,
    channel.botUserName,
    channel.botUserId,
    {
      triggerOnIssueOpen: channel.triggerOnIssueOpen,
      triggerOnPROpen: channel.triggerOnPROpen,
    },
  );
}

function createGmailChannelFromConfig(
  config: AgentConfig,
): ChannelAdapter | null {
  const channel = config.channels?.gmail;
  if (
    !channel?.clientId ||
    !channel.clientSecret ||
    !channel.refreshToken ||
    !channel.mailbox ||
    !channel.serviceAccountEmail ||
    !channel.subscription
  ) {
    return null;
  }

  return createGmailChannel({
    allowedChannelIds: reachSet(
      channel.allowedChannelIds?.map((id): string => id.toLowerCase()),
    ),
    allowedUserIds: reachSet(
      channel.allowedUserIds?.map((id): string => id.toLowerCase()),
    ),
    audience: channel.audience,
    autoSend: channel.autoSend === true,
    clientId: channel.clientId,
    clientSecret: channel.clientSecret,
    mailbox: channel.mailbox,
    publicBaseUrl: getHarnessPublicUrl(),
    refreshToken: channel.refreshToken,
    serviceAccountEmail: channel.serviceAccountEmail,
    subscription: channel.subscription,
  });
}

function createLinearChannelFromConfig(
  config: AgentConfig,
): ChannelAdapter | null {
  const channel = config.channels?.linear;
  if (!channel?.apiKey || !channel.webhookSecret || !channel.userName) {
    return null;
  }

  return createLinearChannel({
    allowedChannelIds: reachSet(channel.allowedChannelIds),
    allowedUserIds: reachSet(channel.allowedUserIds),
    apiKey: channel.apiKey,
    apiUrl: channel.apiUrl,
    userName: channel.userName,
    webhookSecret: channel.webhookSecret,
  });
}

// With no verificationToken yet, the connection takes only Notion's one-time handshake.
function createNotionChannelFromConfig(
  config: AgentConfig,
): ChannelAdapter | null {
  const channel = config.channels?.notion;
  if (!channel?.token) {
    return null;
  }

  return createNotionChannel({
    allowedChannelIds: reachSet(channel.allowedChannelIds),
    allowedUserIds: reachSet(channel.allowedUserIds),
    keywords: channel.keywords,
    mentionMode: channel.mentionMode,
    token: channel.token,
    userName: channel.userName,
    verificationToken: channel.verificationToken,
  });
}

function createSlackChannelFromConfig(
  config: AgentConfig,
): ChannelAdapter | null {
  const channel = config.channels?.slack;
  if (!channel?.botToken || !channel.signingSecret) {
    return null;
  }

  return createSlackChannel(
    channel.botToken,
    channel.signingSecret,
    reachSet(channel.allowedChannelIds),
    reachSet(channel.allowedUserIds),
    channel.reactionEmoji ?? "eyes",
    channel.apiUrl,
  );
}

function createDiscordChannelFromConfig(
  config: AgentConfig,
): ChannelAdapter | null {
  const channel = config.channels?.discord;
  if (!channel?.botToken || !channel.publicKey) {
    return null;
  }

  return createDiscordChannel(
    channel.botToken,
    channel.publicKey,
    reachSet(channel.allowedChannelIds),
    reachSet(channel.allowedUserIds),
    channel.apiUrl,
    {
      ...(channel.botUserId ? { botUserId: channel.botUserId } : {}),
      ...(channel.mentionRoleIds
        ? { mentionRoleIds: channel.mentionRoleIds }
        : {}),
    },
  );
}

function createPancakeChannelFromConfig(
  config: AgentConfig,
): ChannelAdapter | null {
  const channel = config.channels?.pancake;
  if (!channel?.pageId || !channel.pageAccessToken || !channel.webhookSecret) {
    return null;
  }

  return createPancakeChannel(
    channel.pageId,
    channel.pageAccessToken,
    channel.webhookSecret,
    reachSet(channel.allowedChannelIds),
    reachSet(channel.allowedUserIds),
    channel.senderId,
  );
}

function createTeamsChannelFromConfig(
  config: AgentConfig,
): ChannelAdapter | null {
  const channel = config.channels?.teams;
  if (
    !channel?.appId ||
    !channel.appPassword ||
    (channel.appType !== "MultiTenant" && !channel.appTenantId)
  ) {
    return null;
  }

  return createTeamsChannel({
    allowedChannelIds: reachSet(channel.allowedChannelIds),
    allowedUserIds: reachSet(channel.allowedUserIds),
    apiUrl: channel.apiUrl,
    appId: channel.appId,
    appPassword: channel.appPassword,
    appTenantId: channel.appTenantId,
    appType: channel.appType,
    userName: channel.userName,
  });
}

function createTwilioChannelFromConfig(
  config: AgentConfig,
): ChannelAdapter | null {
  const channel = config.channels?.twilio;
  if (!channel?.accountSid || !channel.authToken) {
    return null;
  }

  return createTwilioChannel({
    accountSid: channel.accountSid,
    allowedChannelIds: reachSet(channel.allowedChannelIds),
    allowedUserIds: reachSet(channel.allowedUserIds),
    apiUrl: channel.apiUrl,
    authToken: channel.authToken,
    messagingServiceSid: channel.messagingServiceSid,
    phoneNumber: channel.phoneNumber,
    publicBaseUrl: getHarnessPublicUrl(),
    statusCallbackUrl: channel.statusCallbackUrl,
    userName: channel.userName,
    webhookUrl: channel.webhookUrl,
  });
}

function createZaloChannelFromConfig(
  config: AgentConfig,
): ChannelAdapter | null {
  const channel = config.channels?.zalo;
  if (!channel?.botToken || !channel.webhookSecret) {
    return null;
  }

  return createZaloChannel(channel.botToken, channel.webhookSecret, {
    allowedChannelIds: reachSet(channel.allowedChannelIds),
    allowedUserIds: reachSet(channel.allowedUserIds),
  });
}

function createInstagramChannelFromConfig(
  config: AgentConfig,
): ChannelAdapter | null {
  const channel = config.channels?.instagram;
  if (
    !channel?.accessToken ||
    !channel.accountId ||
    !channel.appSecret ||
    !channel.verifyToken
  ) {
    return null;
  }

  return createInstagramChannel({
    accessToken: channel.accessToken,
    accountId: channel.accountId,
    allowedChannelIds: reachSet(channel.allowedChannelIds),
    allowedUserIds: reachSet(channel.allowedUserIds),
    apiVersion: channel.apiVersion,
    appSecret: channel.appSecret,
    userName: channel.userName,
    verifyToken: channel.verifyToken,
  });
}

function createMessengerChannelFromConfig(
  config: AgentConfig,
): ChannelAdapter | null {
  const channel = config.channels?.messenger;
  if (!channel?.appSecret || !channel.pageAccessToken || !channel.verifyToken) {
    return null;
  }

  return createMessengerChannel({
    allowedChannelIds: reachSet(channel.allowedChannelIds),
    allowedUserIds: reachSet(channel.allowedUserIds),
    apiVersion: channel.apiVersion,
    appSecret: channel.appSecret,
    pageAccessToken: channel.pageAccessToken,
    userName: channel.userName,
    verifyToken: channel.verifyToken,
  });
}

function createWhatsAppChannelFromConfig(
  config: AgentConfig,
): ChannelAdapter | null {
  const channel = config.channels?.whatsapp;
  if (
    !channel?.accessToken ||
    !channel.appSecret ||
    !channel.phoneNumberId ||
    !channel.verifyToken
  ) {
    return null;
  }

  return createWhatsAppChannel({
    accessToken: channel.accessToken,
    allowedChannelIds: reachSet(channel.allowedChannelIds),
    allowedUserIds: reachSet(channel.allowedUserIds),
    apiUrl: channel.apiUrl,
    apiVersion: channel.apiVersion,
    appSecret: channel.appSecret,
    phoneNumberId: channel.phoneNumberId,
    userName: channel.userName,
    verifyToken: channel.verifyToken,
  });
}
