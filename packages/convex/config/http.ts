// Traefik (apps/edge) sends the public config-plane paths here; handlers live in config/routes/.

import { httpAction, type ActionCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import {
  ADMIN_ONLY_REFUSAL,
  memberDenial,
  memberRolePrincipal,
} from "../model/access";
import {
  roleDenial,
  rolePrincipal,
  type ApiResource,
  type RolePrincipal,
} from "../model/apiAuthorization";
import type { AuditActor } from "../model/auditEvents";
import { CLIENT_ERROR_STATUS, clientErrorData } from "../model/clientError";
import { POLICY_STILL_REFERENCED } from "../model/policyReferences";
import {
  STAGE_SCOPED_RESOURCE_TYPES,
  type StageScopedResourceType,
} from "../model/projectScope";
import { resolveRequestId, withRequestId } from "../model/requestId";
import { handleAccountRoute, parseAccountRoute } from "./routes/accounts";
import {
  handleAuditRoute,
  parseAuditRoute,
  type AuditLeaf,
} from "./routes/audit";
import { handleUsageRoute } from "./routes/usage";
import {
  handleAgentChannelDirectoryRoute,
  handleAgentConfigRoute,
} from "./routes/agents";
import { handleChannelRecordRoute } from "./routes/channels";
import {
  handleConnectionsRoute,
  parseConnectionsPath,
} from "./routes/connections";
import { handleCronRoute } from "./routes/crons";
import { handleAgentDreamsRoute } from "./routes/dreams";
import { handleAccountEnvVarRoute } from "./routes/envVars";
import { handleHookRoute } from "./routes/hooks";
import { handleMcpRoute, handleMcpUploadsRoute } from "./routes/mcp";
import { handlePolicyConfigRoute } from "./routes/policies";
import { handleAssumeRoleRoute, handleRoleRoute } from "./routes/roles";
import { handleMachineRoute } from "./routes/machines";
import { handleSandboxConfigRoute } from "./routes/sandboxes";
import {
  auditActorForAuth,
  jsonError,
  lentLoginRefusal,
  observedLoginRefusal,
  requireAccount,
  runTokenRefusal,
  type ConfigAuth,
} from "./routes/shared";
import { handleSkillRoute } from "./routes/skills";
import {
  handleDownloadRedeemRoute,
  handleWorkspaceLinkRoute,
  handleWorkspaceFilesRoute,
  parseDownloadRoute,
} from "./routes/workspaceFiles";
import {
  handleWorkspaceCheckpointsRoute,
  type CheckpointRoute,
} from "./routes/workspaceCheckpoints";
import {
  handleWorkspaceConfigRoute,
  type WorkspaceAction,
} from "./routes/workspaces";

type ConfigRoute =
  | { kind: "skills"; skillName?: string }
  | { kind: "hooks"; hookId?: string }
  | { kind: "mcp"; serverId?: string }
  | { kind: "mcpBundleUpload" }
  | { kind: "workspaceFiles"; workspaceId: string }
  | {
      kind: "workspaceLinks";
      workspaceId: string;
      link: "download" | "upload";
    }
  | ({ kind: "workspaceCheckpoints" } & CheckpointRoute)
  | { kind: "crons"; cronId?: string; runs: boolean }
  | {
      kind: "workspaces";
      workspaceId?: string;
      action?: WorkspaceAction;
    }
  | { kind: "sandboxes"; sandboxId?: string }
  | { kind: "policies"; policyId?: string }
  | { kind: "channels"; channelId?: string }
  | { kind: "agents"; agentId?: string }
  | { kind: "agentDreams"; agentId: string; undoDreamId?: string }
  | { kind: "agentChannelDirectory"; agentId: string; channelType: string }
  | { kind: "env"; name?: string }
  | { kind: "audit"; leaf: AuditLeaf }
  | { kind: "usage" }
  | { kind: "roles"; roleId?: string }
  | { kind: "machines"; sandboxId?: string };

type ResourceRoute = Exclude<ConfigRoute, { kind: "roles" | "machines" }>;

interface NeededRight {
  method: string;
  resource: ApiResource;
}

export const handle = httpAction(async (ctx, req): Promise<Response> =>
  withRequestId(
    await handleConfigRequest(ctx, req),
    resolveRequestId(req.headers.get("x-request-id")),
  ),
);

async function handleConfigRequest(
  ctx: ActionCtx,
  req: Request,
): Promise<Response> {
  let readsPolicyReferences = true;
  try {
    const pathname = new URL(req.url).pathname;

    const refusal =
      runTokenRefusal(req) ??
      (managesCredentials(req.method, pathname)
        ? await lentLoginRefusal(ctx, req)
        : null) ??
      (await observedLoginRefusal(ctx, req));
    if (refusal) return refusal;

    // Authenticates its own caller kinds, so it runs before the shared bearer funnel.
    if (pathname === "/v1/account/assume-role") {
      return await handleAssumeRoleRoute(ctx, req);
    }

    // Authenticates itself too: account key or CLI login, never a role session.
    const connectionsPath = parseConnectionsPath(pathname);
    if (connectionsPath) {
      return await handleConnectionsRoute(ctx, req, connectionsPath);
    }

    const accountRoute = parseAccountRoute(pathname);
    if (accountRoute) return await handleAccountRoute(ctx, req, accountRoute);

    // No Authorization header: the token in the path is the whole credential.
    const downloadToken = parseDownloadRoute(pathname);
    if (downloadToken)
      return await handleDownloadRedeemRoute(ctx, req, downloadToken);

    const accountAuth = await requireAccount(ctx, req);
    if (accountAuth instanceof Response) return accountAuth;
    const account = accountAuth.account;
    const actor = auditActorForAuth(accountAuth);
    const route = parseRoute(pathname);
    if (!route) return jsonError(404, "Not found");

    // Roles and machines have no policy action, so a member's role cannot grant them.
    if (
      accountAuth.kind === "member" &&
      (route.kind === "roles" || route.kind === "machines")
    ) {
      return jsonError(403, ADMIN_ONLY_REFUSAL);
    }

    // A session that could edit roles could grant itself anything.
    if (route.kind === "roles") {
      if (accountAuth.kind !== "account") {
        return jsonError(403, "Role management requires the account key");
      }

      return await handleRoleRoute(ctx, req, account._id, actor, route.roleId);
    }

    // Registering a computer hands out a shell on it.
    if (route.kind === "machines") {
      if (accountAuth.kind !== "account") {
        return jsonError(
          403,
          "Registering a computer requires the account key",
        );
      }

      return await handleMachineRoute(
        ctx,
        req,
        account._id,
        actor,
        route.sandboxId,
      );
    }

    const access = await routeAccess(
      ctx,
      account._id,
      accountAuth,
      req.method,
      route,
    );
    readsPolicyReferences = access.readsPolicyReferences;
    if (access.denial) return jsonError(403, access.denial);

    return await dispatchResourceRoute(
      ctx,
      req,
      account._id,
      actor,
      route,
      access.role,
    );
  } catch (err) {
    const clientError = clientErrorData(err);
    if (clientError) {
      // A role that cannot read agents or channels gets the refusal without their names.
      const message =
        !readsPolicyReferences &&
        clientError.message.startsWith(POLICY_STILL_REFERENCED)
          ? `${POLICY_STILL_REFERENCED} an agent or a channel record still lists this policy. Detach it before deleting it.`
          : clientError.message;

      return jsonError(CLIENT_ERROR_STATUS[clientError.code], message);
    }
    if (err instanceof SyntaxError) return jsonError(400, err.message);
    console.error("config HTTP request failed", err);

    return jsonError(500, "Internal server error");
  }
}

// A role or member is judged per route. `role` rides to the routes whose writes check what
// they name: env vars it may read, refs inside its stage.
async function routeAccess(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  auth: Extract<ConfigAuth, { kind: "account" | "member" | "role" }>,
  method: string,
  route: ResourceRoute,
): Promise<{
  denial: string | null;
  role?: RolePrincipal;
  readsPolicyReferences: boolean;
}> {
  if (auth.kind === "account") {
    return { denial: null, readsPolicyReferences: true };
  }
  const resource = apiResourceForRoute(route);
  const needs = neededRights(route, method, resource);
  if (auth.kind === "member") {
    const { policies } = auth;
    const scope = await resourceStageScope(ctx, accountId, resource);

    return {
      denial: firstDenial(needs, (need) =>
        memberDenial(policies, need.method, need.resource, scope),
      ),
      role: memberRolePrincipal(
        accountId,
        auth.cliLogin.authId,
        policies,
        scope,
      ),
      readsPolicyReferences:
        memberDenial(policies, "GET", { type: "agents" }) === null &&
        memberDenial(policies, "GET", { type: "channels" }) === null,
    };
  }
  const principal = rolePrincipal(auth.role);
  const pinned =
    principal.projectId !== undefined || principal.stageId !== undefined;
  const scope = pinned
    ? await resourceStageScope(ctx, accountId, resource)
    : null;

  return {
    denial: firstDenial(needs, (need) =>
      roleDenial(principal, need.method, { ...need.resource, ...scope }),
    ),
    role: auth.role,
    readsPolicyReferences:
      roleDenial(principal, "GET", { type: "agents" }) === null &&
      roleDenial(principal, "GET", { type: "channels" }) === null,
  };
}

// A fork also makes a workspace beside its source, which has no id yet. It and a download link
// hand out what the source holds, so they need the read right as well.
function neededRights(
  route: ResourceRoute,
  method: string,
  resource: ApiResource,
): NeededRight[] {
  const own = { method: method, resource: resource };
  const reads = { method: "GET", resource: resource };
  if (route.kind === "workspaceCheckpoints" && route.leaf === "fork") {
    return [own, reads, { method: method, resource: { type: "workspaces" } }];
  }

  return route.kind === "workspaceLinks" && route.link === "download"
    ? [own, reads]
    : [own];
}

function firstDenial(
  needs: NeededRight[],
  denial: (need: NeededRight) => string | null,
): string | null {
  return needs.map(denial).find((reason) => reason !== null) ?? null;
}

function apiResource(
  type: ApiResource["type"],
  id: string | undefined,
): ApiResource {
  return { type: type, ...(id !== undefined ? { id: id } : {}) };
}

function apiResourceForRoute(route: ResourceRoute): ApiResource {
  switch (route.kind) {
    case "skills":
      return apiResource("skills", route.skillName);
    case "hooks":
      return apiResource("hooks", route.hookId);
    case "mcp":
      return apiResource("mcp", route.serverId);
    // A collection-level MCP write, not an operation on a server named "uploads".
    case "mcpBundleUpload":
      return apiResource("mcp", undefined);
    case "workspaceFiles":
    case "workspaceLinks":
    case "workspaceCheckpoints":
    case "workspaces":
      return apiResource("workspaces", route.workspaceId);
    case "crons":
      return apiResource("crons", route.cronId);
    case "sandboxes":
      return apiResource("sandboxes", route.sandboxId);
    case "policies":
      return apiResource("policies", route.policyId);
    case "channels":
      return apiResource("channels", route.channelId);
    case "agents":
    case "agentDreams":
    case "agentChannelDirectory":
      return apiResource("agents", route.agentId);
    case "env":
      return apiResource("env", route.name);
    case "audit":
      return apiResource("audit", undefined);
    case "usage":
      return apiResource("account", undefined);
  }
}

// Collections and account-scoped resources stay unscoped, which a stage-pinned role is refused.
async function resourceStageScope(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  resource: ApiResource,
): Promise<{ projectId: Id<"projects">; stageId: Id<"stages"> } | null> {
  if (resource.id === undefined || !isStageScoped(resource.type)) return null;

  return await ctx.runQuery(internal.account.roles.resourceScope, {
    accountId: accountId,
    type: resource.type,
    id: resource.id,
  });
}

function isStageScoped(
  type: ApiResource["type"],
): type is StageScopedResourceType {
  return (STAGE_SCOPED_RESOURCE_TYPES as readonly string[]).includes(type);
}

async function dispatchResourceRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  actor: AuditActor,
  route: ResourceRoute,
  role: RolePrincipal | undefined,
): Promise<Response> {
  switch (route.kind) {
    case "skills":
      return await handleSkillRoute(
        ctx,
        req,
        accountId,
        actor,
        route.skillName,
      );
    case "hooks":
      return await handleHookRoute(ctx, req, accountId, actor, route.hookId);
    case "mcp":
      return await handleMcpRoute(
        ctx,
        req,
        accountId,
        actor,
        role,
        route.serverId,
      );
    case "mcpBundleUpload":
      return await handleMcpUploadsRoute(ctx, req, accountId);
    case "workspaceFiles":
      return await handleWorkspaceFilesRoute(
        ctx,
        req,
        accountId,
        actor,
        route.workspaceId,
      );
    case "workspaceLinks":
      return await handleWorkspaceLinkRoute(
        ctx,
        req,
        accountId,
        actor,
        route.workspaceId,
        route.link,
      );
    case "workspaceCheckpoints":
      return await handleWorkspaceCheckpointsRoute(
        ctx,
        req,
        accountId,
        actor,
        route,
      );
    case "crons":
      return await handleCronRoute(
        ctx,
        req,
        accountId,
        actor,
        route.cronId,
        route.runs,
        role,
      );
    case "workspaces":
      return await handleWorkspaceConfigRoute(
        ctx,
        req,
        accountId,
        actor,
        role,
        route.workspaceId,
        route.action,
      );
    case "sandboxes":
      return await handleSandboxConfigRoute(
        ctx,
        req,
        accountId,
        actor,
        route.sandboxId,
      );
    case "policies":
      return await handlePolicyConfigRoute(
        ctx,
        req,
        accountId,
        actor,
        route.policyId,
      );
    case "channels":
      return await handleChannelRecordRoute(
        ctx,
        req,
        accountId,
        actor,
        route.channelId,
        role,
      );
    case "agents":
      return await handleAgentConfigRoute(
        ctx,
        req,
        accountId,
        actor,
        route.agentId,
        role,
      );
    case "agentDreams":
      return await handleAgentDreamsRoute(
        ctx,
        req,
        accountId,
        actor,
        route.agentId,
        route.undoDreamId,
      );
    case "agentChannelDirectory":
      return await handleAgentChannelDirectoryRoute(
        ctx,
        req,
        accountId,
        route.agentId,
        route.channelType,
      );
    case "env":
      return await handleAccountEnvVarRoute(
        ctx,
        req,
        accountId,
        actor,
        route.name,
      );
    case "audit":
      return await handleAuditRoute(ctx, req, accountId, actor, route.leaf);
    case "usage":
      return await handleUsageRoute(ctx, req, accountId);
  }
}

// Mints a credential, changes who holds one, or changes the audit trail. Reads stay open.
function managesCredentials(method: string, pathname: string): boolean {
  return (
    method !== "GET" &&
    (pathname === "/v1/roles" ||
      pathname.startsWith("/v1/roles/") ||
      pathname.startsWith("/v1/machines/") ||
      pathname === "/v1/account/assume-role" ||
      pathname.startsWith("/v1/account/connections/") ||
      pathname === "/v1/account" ||
      pathname === "/v1/account/keys" ||
      pathname.startsWith("/v1/audit/") ||
      /^\/v1\/workspaces\/[^/]+\/(?:download|upload)-links$/.test(pathname) ||
      pathname.endsWith("/rotate-secret"))
  );
}

function parseAgentRoute(pathname: string): ConfigRoute | null {
  const channelDirectory = pathname.match(
    /^\/v1\/agents\/([^/]+)\/channels\/([^/]+)\/directory$/,
  );
  if (channelDirectory?.[1] && channelDirectory[2]) {
    return {
      kind: "agentChannelDirectory",
      agentId: decodeURIComponent(channelDirectory[1]),
      channelType: decodeURIComponent(channelDirectory[2]),
    };
  }

  const dreams = pathname.match(
    /^\/v1\/agents\/([^/]+)\/dreams(?:\/([^/]+)\/undo)?$/,
  );
  if (dreams?.[1]) {
    return {
      kind: "agentDreams",
      agentId: decodeURIComponent(dreams[1]),
      ...(dreams[2] ? { undoDreamId: decodeURIComponent(dreams[2]) } : {}),
    };
  }
  const agents = pathname.match(/^\/v1\/agents(?:\/([^/]+))?$/);
  if (agents)
    return {
      kind: "agents",
      ...(agents[1] ? { agentId: decodeURIComponent(agents[1]) } : {}),
    };

  return null;
}

function parseCollectionRoute(pathname: string): ConfigRoute | null {
  const audit = parseAuditRoute(pathname);
  if (audit) return { kind: "audit", leaf: audit };
  if (pathname === "/v1/usage") return { kind: "usage" };

  const env = pathname.match(/^\/v1\/env(?:\/([^/]+))?$/);
  if (env)
    return {
      kind: "env",
      ...(env[1] ? { name: decodeURIComponent(env[1]) } : {}),
    };

  const skills = pathname.match(/^\/v1\/skills(?:\/([^/]+))?$/);
  if (skills)
    return {
      kind: "skills",
      ...(skills[1] ? { skillName: decodeURIComponent(skills[1]) } : {}),
    };

  // Before the generic mcp match: `uploads` is a route, not a server id.
  if (pathname === "/v1/mcp/uploads") return { kind: "mcpBundleUpload" };

  const mcp = pathname.match(/^\/v1\/mcp(?:\/([^/]+))?$/);
  if (mcp)
    return {
      kind: "mcp",
      ...(mcp[1] ? { serverId: decodeURIComponent(mcp[1]) } : {}),
    };

  const hooks = pathname.match(/^\/v1\/hooks(?:\/([^/]+))?$/);
  if (hooks)
    return {
      kind: "hooks",
      ...(hooks[1] ? { hookId: decodeURIComponent(hooks[1]) } : {}),
    };

  const sandboxes = pathname.match(/^\/v1\/sandboxes(?:\/([^/]+))?$/);
  if (sandboxes)
    return {
      kind: "sandboxes",
      ...(sandboxes[1] ? { sandboxId: decodeURIComponent(sandboxes[1]) } : {}),
    };

  const policies = pathname.match(/^\/v1\/policies(?:\/([^/]+))?$/);
  if (policies)
    return {
      kind: "policies",
      ...(policies[1] ? { policyId: decodeURIComponent(policies[1]) } : {}),
    };

  const machines = pathname.match(/^\/v1\/machines(?:\/([^/]+))?$/);
  if (machines)
    return {
      kind: "machines",
      ...(machines[1] ? { sandboxId: decodeURIComponent(machines[1]) } : {}),
    };

  const roles = pathname.match(/^\/v1\/roles(?:\/([^/]+))?$/);
  if (roles)
    return {
      kind: "roles",
      ...(roles[1] ? { roleId: decodeURIComponent(roles[1]) } : {}),
    };

  const channels = pathname.match(/^\/v1\/channels(?:\/([^/]+))?$/);
  if (channels)
    return {
      kind: "channels",
      ...(channels[1] ? { channelId: decodeURIComponent(channels[1]) } : {}),
    };

  return null;
}

function parseCronRoute(pathname: string): ConfigRoute | null {
  const cronRuns = pathname.match(/^\/v1\/crons\/([^/]+)\/runs$/);
  if (cronRuns?.[1])
    return {
      kind: "crons",
      cronId: decodeURIComponent(cronRuns[1]),
      runs: true,
    };

  const crons = pathname.match(/^\/v1\/crons(?:\/([^/]+))?$/);
  if (crons)
    return {
      kind: "crons",
      ...(crons[1] ? { cronId: decodeURIComponent(crons[1]) } : {}),
      runs: false,
    };

  return null;
}

function parseRoute(pathname: string): ConfigRoute | null {
  return (
    parseCollectionRoute(pathname) ??
    parseWorkspaceRoute(pathname) ??
    parseAgentRoute(pathname) ??
    parseCronRoute(pathname)
  );
}

function parseWorkspaceRoute(pathname: string): ConfigRoute | null {
  const files = pathname.match(/^\/v1\/workspaces\/([^/]+)\/files$/);
  if (files?.[1])
    return {
      kind: "workspaceFiles",
      workspaceId: decodeURIComponent(files[1]),
    };

  const checkpoints = pathname.match(
    /^\/v1\/workspaces\/([^/]+)\/checkpoints(?:\/([^/]+)(?:\/(changes|fork|restore))?)?$/,
  );
  if (checkpoints?.[1])
    return {
      kind: "workspaceCheckpoints",
      workspaceId: decodeURIComponent(checkpoints[1]),
      ...(checkpoints[2] ? { name: decodeURIComponent(checkpoints[2]) } : {}),
      ...(checkpoints[3] === "changes" ||
      checkpoints[3] === "fork" ||
      checkpoints[3] === "restore"
        ? { leaf: checkpoints[3] }
        : {}),
    };

  const links = pathname.match(
    /^\/v1\/workspaces\/([^/]+)\/(download|upload)-links$/,
  );
  if (links?.[1] && (links[2] === "download" || links[2] === "upload"))
    return {
      kind: "workspaceLinks",
      workspaceId: decodeURIComponent(links[1]),
      link: links[2],
    };

  const action = pathname.match(
    /^\/v1\/workspaces\/([^/]+)\/(undelete|relist)$/,
  );
  if (action?.[1] && (action[2] === "undelete" || action[2] === "relist"))
    return {
      kind: "workspaces",
      workspaceId: decodeURIComponent(action[1]),
      action: action[2],
    };

  const workspaces = pathname.match(/^\/v1\/workspaces(?:\/([^/]+))?$/);
  if (workspaces)
    return {
      kind: "workspaces",
      ...(workspaces[1]
        ? { workspaceId: decodeURIComponent(workspaces[1]) }
        : {}),
    };

  return null;
}
