import type { FunctionArgs } from "convex/server";
import { z } from "zod/mini";
import { type ActionCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  DEPLOYMENT_REGIONS,
  type CliManifest,
  type GeneratedIds,
} from "./types";
import { terminateReservedInstances } from "../config/routes/shared";
import {
  isExternalResourceKind,
  placeholderIds,
  prunes,
  resourceName,
  rewriteEnvRefs,
  type ExternalResourceKind,
} from "../model/cliSync";
import { reservedBy } from "../model/cliSyncResources";
import { hexFromBytes } from "../model/accountSecrets";
import {
  normalizeAccountHookUpload,
  type RequiredAccountHookUpload,
} from "../model/accountHooks";
import {
  assertMcpRow,
  MCP_CLEARABLE_FIELDS,
  normalizeMcpInput,
  type McpInput,
} from "../model/mcp";
import {
  assertCronContext,
  normalizeCreateCronInput,
} from "../model/cronRules";
import {
  heldMcpBundle,
  putHookBundle,
  storeMcpBundle,
  type StoredMcpBundle,
} from "../model/bundles";
import { remapKeys, stableJson, stripUndefined } from "../model/objects";
import type { ProjectStageScope } from "../model/projectScope";
import { uploadQuotaResponse, type UploadKind } from "../model/uploads";
import { json, jsonError, methodNotAllowed } from "../model/httpJson";
import {
  DEFAULT_SANDBOX_PROVIDER,
  normalizeCreateSandboxConfigInput,
} from "../model/sandboxRules";
import { apiErrorBody } from "../model/apiError";
import { ClientError, clientErrorData } from "../model/clientError";
import { parseInput, skillFileDeclarations } from "../model/inputSchema";
import { MAX_SKILL_BUNDLE_BYTES } from "../model/skillLimits";
import { manifestHash } from "../model/manifestSnapshot";
import {
  stageDeployChanges,
  type StageDeployChange,
  type StageDeployInfo,
} from "../model/stageDeploy";
import { stageDeployInfoSchema } from "../model/stageDeploySchema";
import { stageSourceProblem, type StageSource } from "../model/stageSource";
import { stageSourceSchema } from "../model/stageSourceSchema";
import { storeStageSync } from "../model/stageSourceStore";

export type CliAuth =
  | {
      accountId: Id<"accounts">;
      secretHash: string;
      scoped: boolean;
      deployKeyId?: Id<"deployKeys">;
    }
  | {
      accountId: Id<"accounts">;
      secretHash: string;
      scoped: true;
      cliTokenId: Id<"cliTokens">;
      cliAuthId: string;
    }
  | {
      accountId: Id<"accounts">;
      secretHash: string;
      scoped: true;
      applyAuthId: string;
    };

export type RouteParts =
  | { kind: "manifest"; project: string; stage: string }
  | { kind: "mcpBundleUpload"; project: string; stage: string }
  | { kind: "skillUpload"; project: string; stage: string }
  | { kind: "logs"; project: string; stage: string }
  | { kind: "runtimeKey"; project: string; stage: string }
  | { kind: "userTokenSecret"; project: string; stage: string }
  | { kind: "envList"; project: string; stage: string }
  | { kind: "env"; project: string; stage: string; name: string }
  | { kind: "sandboxAdd"; project: string; stage: string }
  | { kind: "handChanges"; project: string; stage: string }
  | { kind: "deploys"; project: string; stage: string }
  | {
      kind: "resource";
      project: string;
      stage: string;
      resourceKind: "agent" | "workspace" | "sandbox" | "cron";
      name: string;
    };

const pruneTargetsSchema = z.array(
  z.object({ kind: z.string(), name: z.string() }),
);

type CronResponse = {
  cronId: string;
  name: string;
  agentId: string;
  events: unknown[];
  conversationKey?: string;
  context?: unknown;
  model?: unknown;
  tools?: unknown;
  scheduleExpression: string;
  timezone?: string;
  status: "active" | "paused";
  description?: string;
};

type DesiredCron = Omit<CronResponse, "cronId">;

type DeleteTarget = FunctionArgs<
  typeof internal.cli.sync.deleteTargetsBySecretHash
>["target"];

type ExternalIds = Pick<GeneratedIds, "skills" | "hooks" | "mcp">;

type StageRef = { secretHash: string; project: string; stage: string };

// `kind:name` another stage manages: skills and hooks are account-wide rows keyed by name.
type ForeignExternalResources = ReadonlySet<string>;

type DeclaredSkillFiles = z.output<typeof skillFileDeclarations>;

// A skill carries inline files, an uploaded blob, or neither when the account already holds it.
type PreparedExternal = {
  skills: Array<
    | { name: string; files: unknown[] }
    | { name: string; files: DeclaredSkillFiles; held: true }
    | {
        name: string;
        files: DeclaredSkillFiles;
        filesStorageId: Id<"_storage">;
      }
  >;
  hooks: RequiredAccountHookUpload[];
  // `held`: sent with its sha256 alone, because the stage's row already stores that bundle.
  mcp: Array<{ name: string; input: McpInput; held?: StoredMcpBundle }>;
};

// Hook name to the row this stage alone recorded.
type OwnedHooks = ReadonlyMap<string, string>;

// owned: names only this stage records, to the row it recorded; the only rows a prune removes.
type ExternalOwnership = {
  foreign: ForeignExternalResources;
  owned: Record<ExternalResourceKind, ReadonlyMap<string, string>>;
};

export async function handleEnvListRoute(
  ctx: ActionCtx,
  req: Request,
  route: Extract<RouteParts, { kind: "envList" }>,
  auth: CliAuth,
): Promise<Response> {
  if (req.method !== "GET") return methodNotAllowed(["GET"]);
  const variables = await ctx.runQuery(internal.cli.sync.listEnvBySecretHash, {
    secretHash: auth.secretHash,
    project: route.project,
    stage: route.stage,
  });

  return json({ variables: variables });
}

export async function handleEnvRoute(
  ctx: ActionCtx,
  req: Request,
  route: Extract<RouteParts, { kind: "env" }>,
  auth: CliAuth,
): Promise<Response> {
  if (req.method === "GET") {
    if ("deployKeyId" in auth) {
      return jsonError(
        403,
        "Project keys cannot read environment values; use `broods login` or the account key",
      );
    }
    const result = await ctx.runMutation(internal.cli.sync.getEnvBySecretHash, {
      secretHash: auth.secretHash,
      project: route.project,
      stage: route.stage,
      name: route.name,
      revealedByCliTokenId: "cliTokenId" in auth ? auth.cliTokenId : undefined,
      revealedByCliAuthId: "cliAuthId" in auth ? auth.cliAuthId : undefined,
      revealedByDeployKeyId:
        "deployKeyId" in auth ? auth.deployKeyId : undefined,
    });

    return result
      ? json(result)
      : jsonError(404, "Environment variable not found");
  }

  if (req.method === "DELETE") {
    const result = await ctx.runMutation(
      internal.cli.sync.removeEnvBySecretHash,
      {
        secretHash: auth.secretHash,
        project: route.project,
        stage: route.stage,
        name: route.name,
        ...cliAuditActor(auth),
      },
    );

    return json({ removed: result.removed });
  }

  if (req.method === "PUT") {
    const body = (await req.json()) as { value?: unknown };
    if (typeof body.value !== "string") {
      return jsonError(400, "Request body must include string value");
    }
    await ctx.runMutation(internal.cli.sync.setEnvBySecretHash, {
      secretHash: auth.secretHash,
      project: route.project,
      stage: route.stage,
      name: route.name,
      value: body.value,
      ...cliAuditActor(auth),
    });

    return json({ ok: true });
  }

  return methodNotAllowed(["GET", "DELETE", "PUT"]);
}

export async function handleDeploysRoute(
  ctx: ActionCtx,
  req: Request,
  route: Extract<RouteParts, { kind: "deploys" }>,
  auth: CliAuth,
): Promise<Response> {
  if (req.method !== "GET") return methodNotAllowed(["GET"]);
  const deploys = await ctx.runQuery(internal.cli.sync.deploysBySecretHash, {
    secretHash: auth.secretHash,
    project: route.project,
    stage: route.stage,
  });

  return json({ deploys: deploys ?? [] });
}

export async function handleHandChangesRoute(
  ctx: ActionCtx,
  req: Request,
  route: Extract<RouteParts, { kind: "handChanges" }>,
  auth: CliAuth,
): Promise<Response> {
  if (req.method !== "GET") return methodNotAllowed(["GET"]);
  const [result, held] = await Promise.all([
    ctx.runQuery(internal.cli.sync.handChangesBySecretHash, {
      secretHash: auth.secretHash,
      project: route.project,
      stage: route.stage,
    }),
    heldMcpHashes(ctx, auth.accountId, route),
  ]);

  // `deploy` reads only this before it syncs, so it answers what the stage holds too.
  return json({
    ...(result ?? { syncedAt: null, changes: [], unchecked: null }),
    heldMcpBundles: held,
  });
}

export function handleLogsRoute(req: Request): Response {
  if (req.method !== "GET") return methodNotAllowed(["GET"]);

  return jsonError(
    410,
    "Log streaming has moved to the gateway observability WebSocket",
  );
}

export async function handleManifestRoute(
  ctx: ActionCtx,
  req: Request,
  route: Extract<RouteParts, { kind: "manifest" }>,
  auth: CliAuth,
): Promise<Response> {
  if (req.method === "GET") {
    const [result, held] = await Promise.all([
      ctx.runQuery(internal.cli.sync.getManifestBySecretHash, {
        secretHash: auth.secretHash,
        project: route.project,
        stage: route.stage,
      }),
      heldMcpHashes(ctx, auth.accountId, route),
    ]);

    return result
      ? json({
          ...result,
          manifestHash: await manifestHash(result.manifest.resources),
          heldMcpBundles: held,
        })
      : jsonError(404, "Manifest not found");
  }
  if (req.method === "PUT")
    return await handleManifestSync(ctx, req, route, auth);

  return methodNotAllowed(["GET", "PUT"]);
}

// The CLI passes the uploaded storage id as `bundleStorageId` or `filesStorageId` in the manifest.
export async function handleUploadRoute(
  ctx: ActionCtx,
  req: Request,
  auth: CliAuth,
  kind: Exclude<UploadKind, "workspace">,
): Promise<Response> {
  if (req.method !== "POST") return methodNotAllowed(["POST"]);
  const grant = await ctx.runMutation(internal.account.uploads.grant, {
    accountId: auth.accountId,
    kind: kind,
  });
  if ("retryAt" in grant) {
    return uploadQuotaResponse(grant.retryAt);
  }

  return json({ uploadUrl: grant.uploadUrl });
}

export async function handleResourceDeleteRoute(
  ctx: ActionCtx,
  req: Request,
  route: Extract<RouteParts, { kind: "resource" }>,
  auth: CliAuth,
): Promise<Response> {
  if (req.method !== "DELETE") return methodNotAllowed(["DELETE"]);
  if (route.resourceKind === "cron") {
    await deleteCronByName(ctx, auth, route);
  } else {
    if (route.resourceKind !== "agent") {
      await terminateDoomedInstances(ctx, auth, route, {
        kind: route.resourceKind,
        name: route.name,
      });
    }
    const result = await ctx.runMutation(
      internal.cli.sync.deleteResourceBySecretHash,
      {
        secretHash: auth.secretHash,
        project: route.project,
        stage: route.stage,
        kind: route.resourceKind,
        name: route.name,
      },
    );
    if (result.reserved) {
      return jsonError(
        409,
        `Sandbox "${route.name}" still has a reserved instance that could not be terminated. ` +
          "Terminate it from the dashboard, then retry.",
        { code: "sandbox_instance_reserved" },
      );
    }
  }

  return json({ deleted: true });
}

export async function handleSandboxAddRoute(
  ctx: ActionCtx,
  req: Request,
  route: Extract<RouteParts, { kind: "sandboxAdd" }>,
  auth: CliAuth,
): Promise<Response> {
  if (req.method !== "POST") return methodNotAllowed(["POST"]);
  const body = (await req.json()) as {
    name?: unknown;
    config?: unknown;
    agent?: unknown;
  };
  if (body.agent !== undefined && typeof body.agent !== "string") {
    return jsonError(400, "agent must be an agent name");
  }
  const input = normalizeCreateSandboxConfigInput({
    name: body.name,
    config: body.config ?? {
      provider: DEFAULT_SANDBOX_PROVIDER,
      permissionMode: "ask",
    },
  });
  const added = await ctx.runMutation(internal.canvas.addSandboxBySecretHash, {
    secretHash: auth.secretHash,
    project: route.project,
    stage: route.stage,
    name: input.name,
    config: input.config,
    agent: body.agent,
    ...cliAuditActor(auth),
  });

  return json({ sandboxId: added.sandboxId, name: input.name }, 201);
}

export async function handleRuntimeKeyRoute(
  ctx: ActionCtx,
  req: Request,
  route: Extract<RouteParts, { kind: "runtimeKey" }>,
  auth: CliAuth,
): Promise<Response> {
  if (req.method !== "GET") return methodNotAllowed(["GET"]);

  const deployment = await ctx.runMutation(
    internal.cli.sync.ensureRuntimeKeyBySecretHash,
    {
      secretHash: auth.secretHash,
      project: route.project,
      stage: route.stage,
      createdByAuthId: "cliAuthId" in auth ? auth.cliAuthId : undefined,
    },
  );

  return deployment
    ? json({
        apiKey: deployment.apiKey,
        keyHint: deployment.keyHint,
        endpointId: deployment.endpointId,
        projectSlug: deployment.projectSlug,
        stageSlug: deployment.stageSlug,
      })
    : jsonError(404, "Project or stage not found");
}

// Returns the new secret this once; tokens the previous secret signed stop opening.
export async function handleUserTokenSecretRoute(
  ctx: ActionCtx,
  req: Request,
  route: Extract<RouteParts, { kind: "userTokenSecret" }>,
  auth: CliAuth,
): Promise<Response> {
  if (req.method !== "POST") return methodNotAllowed(["POST"]);
  const rotated = await ctx.runMutation(
    internal.cli.sync.rotateUserTokenSecretBySecretHash,
    {
      secretHash: auth.secretHash,
      project: route.project,
      stage: route.stage,
      cliAuthId: "cliAuthId" in auth ? auth.cliAuthId : undefined,
      actorKind:
        "deployKeyId" in auth && auth.deployKeyId ? "deployKey" : "cli",
      actorId:
        "deployKeyId" in auth && auth.deployKeyId
          ? auth.deployKeyId
          : "cliAuthId" in auth
            ? auth.cliAuthId
            : auth.accountId,
    },
  );

  return rotated
    ? json(rotated)
    : jsonError(
        404,
        "Project or stage not found, or it has no runtime key yet",
      );
}

// Crons are account-wide but belong to their agent's stage; another stage's namesake is untouched.
export function stageCronByName<T extends { name: string; agentId: string }>(
  existing: T[],
  stageAgentIds: Set<string>,
  name: string,
): T | null {
  return (
    existing.find(
      (job) => job.name === name && stageAgentIds.has(job.agentId),
    ) ?? null
  );
}

// Refuses a name another stage manages, or one the account holds that this stage did not deploy.
// Returns the hook rows this stage deployed: the only ones a fenced deploy may update.
async function assertExternalNamesAllowed(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  route: Extract<RouteParts, { kind: "manifest" }>,
  manifest: CliManifest,
): Promise<OwnedHooks> {
  const declared = (kind: "skill" | "hook"): string[] => [
    ...new Set(
      manifest.resources
        .filter((entry) => entry.kind === kind)
        .map((entry) => resourceName(entry.name)),
    ),
  ];
  const skills = declared("skill");
  const hooks = declared("hook");
  if (skills.length === 0 && hooks.length === 0) return new Map();
  const { foreign, owned } = await externalOwnership(ctx, accountId, route);
  const managed = [
    ...skills.map((name) => `skill:${name}`),
    ...hooks.map((name) => `hook:${name}`),
  ].filter((key) => foreign.has(key));
  if (managed.length > 0)
    throw new ClientError(
      `Managed by another stage of this account: ${managed.join(", ")}. A project key or an Apply cannot change these names from this stage, even if it deployed them too. Rename them in this stage's code, or have an org owner or admin deploy it with \`broods login\``,
      "conflict",
    );
  const unowned = skills.filter((name) => !owned.skill.has(name));
  const [rows, stored] = await Promise.all([
    hooks.length > 0
      ? ctx.runQuery(internal.account.hooks.list, { accountId: accountId })
      : [],
    unowned.length > 0
      ? ctx.runAction(internal.aws.skills.existing, {
          accountId: accountId,
          names: unowned,
        })
      : [],
  ]);
  // By row id: a hook made again under a recorded name is not the one this stage deployed.
  const otherHooks = hooks.filter((name) => {
    const named = rows.filter((row) => row.name === name);

    return (
      named.length > 0 && !named.some((row) => row._id === owned.hook.get(name))
    );
  });
  const taken = [
    ...stored.map((name) => `skill:${name}`),
    ...otherHooks.map((name) => `hook:${name}`),
  ];
  if (taken.length > 0)
    throw new ClientError(
      `Already in this account and not deployed by this stage: ${taken.join(", ")}. A project key or an Apply cannot replace these. Rename them in this stage's code, or have an org owner or admin run \`broods login\` and deploy this stage once to take them over`,
      "conflict",
    );

  return owned.hook;
}

function asOptionalRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;

  return value as Record<string, unknown>;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ClientError(`${label} config must be an object`);
  }

  return value as Record<string, unknown>;
}

// No Buffer: Convex HTTP actions run in the web runtime.
function base64ArrayBuffer(value: string): ArrayBuffer {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes.buffer as ArrayBuffer;
}

// Apply signs in as the member who pressed it; CI says so itself, a laptop says nothing.
function deployActor(
  auth: CliAuth,
  deploy: StageDeployInfo,
): {
  origin: "cli" | "apply" | "github";
  authId?: string;
  deployKeyId?: Id<"deployKeys">;
} {
  if ("applyAuthId" in auth)
    return { origin: "apply", authId: auth.applyAuthId };
  const origin = deploy.ci ? "github" : "cli";
  if ("deployKeyId" in auth && auth.deployKeyId)
    return { origin: origin, deployKeyId: auth.deployKeyId };

  return {
    origin: origin,
    ...("cliAuthId" in auth ? { authId: auth.cliAuthId } : {}),
  };
}

function cliAuditActor(auth: CliAuth): {
  actorKind: "cli" | "deployKey";
  actorId: string;
} {
  if ("deployKeyId" in auth && auth.deployKeyId) {
    return { actorKind: "deployKey", actorId: auth.deployKeyId };
  }
  const actorId =
    "cliAuthId" in auth
      ? auth.cliAuthId
      : "applyAuthId" in auth
        ? auth.applyAuthId
        : auth.accountId;

  return { actorKind: "cli", actorId: actorId };
}

function cronEvents(config: Record<string, unknown>, label: string): unknown[] {
  if (Array.isArray(config.events) && config.events.length > 0)
    return config.events;
  if (typeof config.prompt === "string" && config.prompt.trim()) {
    return [{ role: "user", content: [{ type: "text", text: config.prompt }] }];
  }

  throw new ClientError(`${label}.events must be a non-empty array`);
}

function cronStatus(value: unknown): "active" | "paused" {
  if (value === undefined) return "active";
  if (value === "active" || value === "paused") return value;
  throw new ClientError("Cron job status must be active or paused");
}

async function deleteCronByName(
  ctx: ActionCtx,
  auth: CliAuth,
  route: Extract<RouteParts, { kind: "resource" }>,
): Promise<void> {
  const [stage, existing] = await Promise.all([
    ctx.runQuery(internal.cli.sync.getManifestBySecretHash, {
      secretHash: auth.secretHash,
      project: route.project,
      stage: route.stage,
    }),
    ctx.runQuery(internal.agent.crons.list, { accountId: auth.accountId }),
  ]);
  if (!stage) return;
  const stageAgentIds = new Set<string>(Object.values(stage.ids.agents ?? {}));
  const cron = stageCronByName(existing, stageAgentIds, route.name);
  if (!cron) return;
  await ctx.runMutation(internal.agent.crons.remove, {
    accountId: auth.accountId,
    cronId: cron._id,
  });
}

function desiredCrons(
  manifest: CliManifest,
  agentIds: Record<string, string>,
): DesiredCron[] {
  return manifest.resources
    .filter((resource) => resource.kind === "cron")
    .map((resource) => {
      const config = asRecord(resource.config, `cron:${resource.name}`);
      const localAgentName = stringField(
        config.agentId,
        `cron:${resource.name}.agentId`,
      );
      const agentId = agentIds[localAgentName];
      if (!agentId)
        throw new ClientError(
          `Cron job ${resource.name} references unknown deployed agent: ${localAgentName}`,
        );

      // Keyed by resource name, as the diff and generated ids are, whatever config.name says.
      return stripUndefined({
        name: resource.name,
        description: optionalStringField(
          config.description ?? resource.description,
        ),
        agentId: agentId,
        events: cronEvents(config, `cron:${resource.name}`),
        conversationKey: optionalStringField(config.conversationKey),
        context: config.context,
        model: config.model,
        tools: config.tools,
        scheduleExpression: stringField(
          config.scheduleExpression,
          `cron:${resource.name}.scheduleExpression`,
        ),
        timezone: optionalStringField(config.timezone),
        status: cronStatus(config.status),
      });
    });
}

async function externalOwnership(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  route: Extract<RouteParts, { kind: "manifest" }>,
): Promise<ExternalOwnership> {
  const rows = await ctx.runQuery(
    internal.cli.sync.listExternalResourcesForAccount,
    { accountId: accountId, project: route.project, stage: route.stage },
  );
  const foreign = new Set(
    rows.filter((row) => !row.own).map((row) => `${row.kind}:${row.name}`),
  );
  const owned: Record<ExternalResourceKind, Map<string, string>> = {
    skill: new Map(),
    hook: new Map(),
    mcp: new Map(),
  };
  for (const row of rows) {
    if (
      row.own &&
      (row.kind === "mcp" || !foreign.has(`${row.kind}:${row.name}`))
    )
      owned[row.kind].set(row.name, row.externalId);
  }

  return { foreign: foreign, owned: owned };
}

// By server name, from the stage's own rows: what a sync may name by sha256 instead of sending.
async function heldMcpBundles(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  route: { project: string; stage: string },
): Promise<Map<string, StoredMcpBundle>> {
  const scope = await ctx.runQuery(internal.account.mcp.resolveScope, {
    accountId: accountId,
    project: route.project,
    stage: route.stage,
  });
  const rows = scope
    ? await ctx.runQuery(internal.account.mcp.listForStage, {
        stageId: scope.stageId,
      })
    : [];

  return new Map(
    rows.flatMap((row): Array<[string, StoredMcpBundle]> => {
      const held = heldMcpBundle(row);

      return held ? [[row.name, held]] : [];
    }),
  );
}

// `heldMcpBundles` as a read answers it: server name to the sha256 a sync may name.
async function heldMcpHashes(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  route: { project: string; stage: string },
): Promise<Record<string, string>> {
  const held = await heldMcpBundles(ctx, accountId, route);

  return Object.fromEntries(
    [...held].map(([name, bundle]) => [name, bundle.sha256]),
  );
}

async function handleManifestSync(
  ctx: ActionCtx,
  req: Request,
  route: Extract<RouteParts, { kind: "manifest" }>,
  auth: CliAuth,
): Promise<Response> {
  const secretHash = auth.secretHash;
  const accountId = auth.accountId;
  const body = (await req.json()) as {
    manifest?: unknown;
    prune?: unknown;
    rotateRuntimeKey?: boolean;
    revision?: unknown;
    source?: unknown;
    deploy?: unknown;
  };
  const deployInfo =
    body.deploy === undefined
      ? undefined
      : stageDeployInfoSchema.safeParse(body.deploy);
  if (deployInfo && !deployInfo.success) {
    return jsonError(
      400,
      "deploy must be { title?, commitSha?, branch?, dirty?, ci? }",
    );
  }
  // Apply always deploys, whatever version of the CLI its sandbox installed.
  const deploy = deployInfo?.data ?? ("applyAuthId" in auth ? {} : undefined);
  const source =
    body.source === undefined
      ? undefined
      : stageSourceSchema.safeParse(body.source);
  const sourceProblem =
    source && !source.success
      ? "source must be { files: [{ path, content }], commitSha? }"
      : source?.data
        ? stageSourceProblem(source.data.files)
        : null;
  if (sourceProblem) return jsonError(400, `Invalid source: ${sourceProblem}`);
  const manifest = body.manifest;
  if (!manifest || typeof manifest !== "object") {
    return jsonError(400, "Request body must include manifest");
  }
  if (!manifestMatchesRoute(manifest, route)) {
    return jsonError(400, "Manifest project/stage must match the request path");
  }
  const rawRegion: unknown = (manifest as { region?: unknown }).region;
  const region = DEPLOYMENT_REGIONS.find((known) => known === rawRegion);
  if (rawRegion !== undefined && !region) {
    return jsonError(
      400,
      `Unknown region ${JSON.stringify(rawRegion)}. Use one of: ${DEPLOYMENT_REGIONS.join(", ")}`,
    );
  }
  if (
    body.revision !== undefined &&
    (typeof body.revision !== "number" || !Number.isInteger(body.revision))
  ) {
    return jsonError(400, "revision must be an integer");
  }
  const pruneTargets = Array.isArray(body.prune)
    ? pruneTargetsSchema.safeParse(body.prune)
    : undefined;
  if (pruneTargets && !pruneTargets.success) {
    return jsonError(400, "prune must be true or a list of { kind, name }");
  }
  const pruneOnly = pruneTargets?.data.map(
    (target): string => `${target.kind}:${target.name.trim()}`,
  );
  const prune = body.prune === true || pruneOnly !== undefined;
  const originalManifest = manifest as CliManifest;
  const skills = parseSkills(originalManifest);
  const mcpNames = originalManifest.resources
    .filter((entry) => entry.kind === "mcp")
    .map((entry) => entry.name);
  // The held bundle is looked up by name, so two of one name would both get it.
  const twice = mcpNames.find((name, index) => mcpNames.indexOf(name) < index);
  if (twice) throw new ClientError(`mcp:${twice} is declared twice`);
  // The account key and a login token may move an account-wide name between stages
  // (dev, then deploy); only a project key and an apply ticket are fenced.
  const fenced = "deployKeyId" in auth || "applyAuthId" in auth;
  // Before the held check, so a fenced key learns only that a name is taken, nothing of its files.
  const ownedHooks = fenced
    ? await assertExternalNamesAllowed(ctx, accountId, route, originalManifest)
    : undefined;
  const held = skills.filter((skill) => "held" in skill);
  const namedMcp = originalManifest.resources.filter(namesMcpBundle);
  let heldMcp = new Map<string, StoredMcpBundle>();
  const refuseUnheld = async (): Promise<Response | null> => {
    const staleSkills =
      held.length > 0
        ? await ctx.runAction(internal.aws.skills.unheld, {
            accountId: accountId,
            project: route.project,
            stage: route.stage,
            skills: held.map((skill) => ({
              name: skill.name,
              files: skill.files,
            })),
          })
        : [];
    if (namedMcp.length > 0) {
      heldMcp = await heldMcpBundles(ctx, accountId, route);
    }
    const staleMcp = namedMcp
      .filter(
        ({ name, config }) =>
          heldMcp.get(name)?.sha256 !== asOptionalRecord(config)?.sha256,
      )
      .map(({ name }) => name);

    return staleSkills.length + staleMcp.length > 0
      ? json(
          {
            ...apiErrorBody(
              409,
              `The account does not hold the files of ${[
                ...staleSkills.map((name) => `skill ${name}`),
                ...staleMcp.map((name) => `MCP server ${name}`),
              ].join(", ")}; upload them`,
              staleSkills.length > 0
                ? { code: "skill_upload_required" }
                : { code: "mcp_upload_required" },
            ),
            skills: staleSkills,
            mcp: staleMcp,
          },
          409,
        )
      : null;
  };
  // Before the revision is claimed, so the CLI uploads these and sends the same revision again.
  const refused = await refuseUnheld();
  if (refused) return refused;
  const scope = await ctx.runMutation(
    internal.cli.sync.ensureScopeBySecretHash,
    {
      secretHash: secretHash,
      project: route.project,
      stage: route.stage,
      ...(region ? { region: region } : {}),
      revision: body.revision,
    },
  );
  const claimed: Array<Id<"_storage">> = [];
  let recorded = false;
  const recordDeploy = async (
    outcome:
      | { changes: StageDeployChange[]; manifestHash: string }
      | { changes: StageDeployChange[]; error: string },
  ): Promise<number | null> => {
    if (!deploy || recorded) return null;
    recorded = true;

    return await ctx.runMutation(internal.stageDeploys.record, {
      stageId: scope.stageId,
      ...deployActor(auth, deploy),
      title: deploy.title,
      commitSha: deploy.commitSha,
      branch: deploy.branch,
      dirty: deploy.dirty,
      ...outcome,
    });
  };
  const readManifest = async (): Promise<CliManifest | null> =>
    deploy
      ? ((
          await ctx.runQuery(internal.cli.sync.getManifestBySecretHash, {
            secretHash: secretHash,
            project: route.project,
            stage: route.stage,
          })
        )?.manifest ?? null)
      : null;
  // Undefined until read: a failure before that has no earlier state to compare with.
  let before: CliManifest | null | undefined;
  try {
    before = await readManifest();
    // Again under the stage lock: another sync of this stage may have replaced one meanwhile.
    const replaced = await refuseUnheld();
    if (replaced) return replaced;
    // Every rule runs before the first write, so a refused manifest changes nothing.
    const external = await prepareExternalResources(
      ctx,
      originalManifest,
      skills,
      new Map(namedMcp.map(({ name }) => [name, heldMcp.get(name)!])),
      claimed,
    );
    await validateManifest(ctx, scope, originalManifest);
    const externalIds: ExternalIds = { skills: {}, hooks: {}, mcp: {} };
    const recordExternal = (
      pruneRecords: boolean,
      resources = originalManifest.resources,
    ): Promise<null> =>
      ctx.runMutation(internal.cli.sync.recordExternalResourcesBySecretHash, {
        secretHash: secretHash,
        project: route.project,
        stage: route.stage,
        resources: resources as never,
        ids: externalIds,
        prune: pruneRecords,
        pruneOnly: pruneOnly,
      });
    try {
      await syncExternalResources(
        ctx,
        accountId,
        scope,
        external,
        externalIds,
        ownedHooks,
      );
    } catch (error) {
      // Or the fence refuses the retry. An unfenced deploy may have reached another stage's names.
      const written = writtenResources(originalManifest.resources, externalIds);
      if (fenced && written.length > 0)
        await recordExternal(false, written).catch((cause: unknown): void =>
          console.error("written resources not recorded", cause),
        );
      throw error;
    }
    await recordExternal(false);
    const syncManifest = rewriteExternalResourceRefs(
      originalManifest,
      externalIds,
    );
    const result = await ctx.runMutation(
      internal.cli.sync.syncManifestBySecretHash,
      {
        secretHash: secretHash,
        manifest: syncManifest as never,
        prune: prune,
        pruneOnly: pruneOnly,
      },
    );
    let reservedResources: string[] = [];
    if (prune) {
      // Ownership re-read now: a name another stage recorded meanwhile is not ours to remove.
      const { owned } = await externalOwnership(ctx, accountId, route);
      await pruneExternalResources(ctx, {
        accountId: accountId,
        stageId: scope.stageId,
        manifest: originalManifest,
        owned: owned,
        pruneOnly: pruneOnly,
        secretHash: secretHash,
      });
      await recordExternal(true);
      await terminateDoomedInstances(ctx, auth, route, {
        resources: syncManifest.resources,
        pruneOnly: pruneOnly,
      });
      reservedResources = await ctx.runMutation(
        internal.cli.sync.pruneSandboxesBySecretHash,
        {
          secretHash: secretHash,
          manifest: syncManifest,
          pruneOnly: pruneOnly,
        },
      );
    }
    await syncSkillNodeFiles(ctx, {
      accountId: accountId,
      secretHash: secretHash,
      project: route.project,
      stage: route.stage,
      skills: external.skills,
    });

    const cronIds = await syncCrons(
      ctx,
      accountId,
      syncManifest,
      result.ids,
      prune,
      pruneOnly,
      { secretHash: secretHash, project: route.project, stage: route.stage },
    );
    const refreshed = await ctx.runQuery(
      internal.cli.sync.getManifestBySecretHash,
      {
        secretHash: secretHash,
        project: route.project,
        stage: route.stage,
      },
    );

    const synced = await recordStageSync(
      ctx,
      scope.stageId,
      refreshed?.manifest.resources ?? syncManifest.resources,
      source?.data,
    );

    const deployment = await ctx.runMutation(
      internal.cli.sync.ensureRuntimeKeyBySecretHash,
      {
        secretHash: secretHash,
        project: route.project,
        stage: route.stage,
        rotate: body.rotateRuntimeKey === true,
        createdByAuthId: "cliAuthId" in auth ? auth.cliAuthId : undefined,
        auditSync: {
          resourceCount: originalManifest.resources.length,
          prune: prune,
          ...cliAuditActor(auth),
        },
      },
    );

    // The stage is already synced: a history row that cannot be written must not fail the deploy.
    const deployNumber = await recordDeploy({
      changes: stageDeployChanges(
        before?.resources ?? [],
        refreshed?.manifest.resources ?? syncManifest.resources,
      ),
      manifestHash: synced.manifestHash,
    }).catch((error: unknown): null => {
      console.error("deploy history row not written", error);

      return null;
    });

    // `refreshed` carries no warnings, so the sync's are merged back in either way.
    return json({
      ...(refreshed ?? {
        ...result,
        ids: { ...result.ids, ...externalIds, crons: cronIds },
      }),
      warnings: { ...result.warnings, reservedResources: reservedResources },
      deployment: deployment,
      revision: scope.revision,
      manifestHash: synced.manifestHash,
      ...(deployNumber !== null ? { deployNumber: deployNumber } : {}),
      ...(synced.sourceRevision !== null
        ? { sourceRevision: synced.sourceRevision }
        : {}),
    });
  } catch (error) {
    // The refusal is what the caller must see, whether or not it could be recorded.
    // A sync that fails after its first write has changed the stage: the row says what.
    const now = await readManifest().catch((): null => null);
    await recordDeploy({
      changes:
        now && before !== undefined
          ? stageDeployChanges(before?.resources ?? [], now.resources)
          : [],
      error:
        clientErrorData(error)?.message ?? "The deploy failed on the server.",
    }).catch((): null => null);
    throw error;
  } finally {
    await ctx.runMutation(internal.cli.sync.finishManifestSync, {
      stageId: scope.stageId,
      revision: scope.revision,
    });
    // A blob left behind here is the nightly prune's.
    await Promise.allSettled(claimed.map((id) => ctx.storage.delete(id)));
  }
}

function manifestMatchesRoute(
  manifest: object,
  route: Extract<RouteParts, { kind: "manifest" }>,
): boolean {
  const candidate = manifest as { project?: unknown; stage?: unknown };

  return candidate.project === route.project && candidate.stage === route.stage;
}

// An MCP server sent with its bundle's sha256 and nothing that says where it runs.
function namesMcpBundle(resource: CliManifest["resources"][number]): boolean {
  const config = asOptionalRecord(resource.config);

  return (
    resource.kind === "mcp" &&
    typeof config?.sha256 === "string" &&
    [config.url, config.bundle, config.bundleStorageId, config.sandbox].every(
      (value) => value === undefined,
    )
  );
}

function optionalStringField(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

// By recorded row id: a same-named row another stage or the dashboard made is never removed.
async function pruneExternalResources(
  ctx: ActionCtx,
  options: {
    accountId: Id<"accounts">;
    stageId: Id<"stages">;
    manifest: CliManifest;
    owned: ExternalOwnership["owned"];
    pruneOnly: string[] | undefined;
    secretHash: string;
  },
): Promise<void> {
  const { accountId, manifest, owned, pruneOnly, secretHash, stageId } =
    options;
  const declared = new Set(
    manifest.resources.map(
      (entry) => `${entry.kind}:${resourceName(entry.name)}`,
    ),
  );
  const undeclared = (kind: ExternalResourceKind): Map<string, string> =>
    new Map(
      [...owned[kind]].filter(
        ([name]) =>
          !declared.has(`${kind}:${name}`) && prunes(pruneOnly, kind, name),
      ),
    );
  const skills = undeclared("skill");
  const hookIds = new Set(undeclared("hook").values());
  const serverIds = new Set(undeclared("mcp").values());

  for (const name of skills.keys()) {
    await ctx.runAction(internal.aws.skills.remove, {
      accountId: accountId,
      skillName: name,
    });
    await ctx.runMutation(internal.cli.sync.replaceSkillNodeFilesBySecretHash, {
      secretHash: secretHash,
      project: manifest.project,
      stage: manifest.stage,
      skillName: name,
      files: [],
    });
  }
  if (hookIds.size > 0) {
    const rows = await ctx.runQuery(internal.account.hooks.list, {
      accountId: accountId,
    });
    for (const hook of rows.filter((row) => hookIds.has(row._id))) {
      await ctx.runMutation(internal.account.hooks.remove, {
        accountId: accountId,
        hookId: hook._id,
      });
    }
  }
  if (serverIds.size > 0) {
    const rows = await ctx.runQuery(internal.account.mcp.listForStage, {
      stageId: stageId,
    });
    for (const server of rows.filter((row) => serverIds.has(row._id))) {
      await ctx.runMutation(internal.account.mcp.remove, {
        accountId: accountId,
        serverId: server._id,
      });
    }
  }
}

function rewriteExternalConfigRefs(
  config: Record<string, unknown>,
  ids: ExternalIds,
): Record<string, unknown> {
  const result = { ...config };
  const skills = asOptionalRecord(result.skills);
  if (skills && Array.isArray(skills.allowed)) {
    result.skills = {
      ...skills,
      allowed: skills.allowed.map((entry) =>
        typeof entry === "string" && ids.skills[entry]
          ? ids.skills[entry]
          : entry,
      ),
    };
  }
  const mcp = asOptionalRecord(result.mcp);
  if (mcp) {
    result.mcp = remapKeys(mcp, ids.mcp);
  }
  const hooks = asOptionalRecord(result.hooks);
  if (hooks && Array.isArray(hooks.code)) {
    result.hooks = {
      ...hooks,
      code: hooks.code.map((entry) => {
        const hook = asOptionalRecord(entry);
        if (!hook) return entry;
        const hookId =
          typeof hook.hookId === "string" && ids.hooks[hook.hookId]
            ? ids.hooks[hook.hookId]
            : hook.hookId;

        return { ...hook, hookId: hookId };
      }),
    };
  }

  return result;
}

function rewriteExternalResourceRefs(
  manifest: CliManifest,
  ids: ExternalIds,
): CliManifest {
  return {
    ...manifest,
    resources: manifest.resources.map((resource) => {
      if (resource.kind !== "agent") return resource;

      return {
        ...resource,
        config: rewriteExternalConfigRefs(
          asRecord(resource.config, `agent:${resource.name}`),
          ids,
        ),
      };
    }),
  };
}

function stringField(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim())
    throw new ClientError(`${label} must be a non-empty string`);

  return value;
}

function skillNodeFile(
  entry: unknown,
  skillName: string,
): { path: string; mimeType: string; bytes: ArrayBuffer } {
  const file = asRecord(entry, `skill:${skillName}.files[]`);
  const path = stringField(file.path, `skill:${skillName}.files[].path`);
  const contentBase64 = stringField(
    file.contentBase64,
    `skill:${skillName}.files[].contentBase64`,
  );

  return {
    path: path,
    mimeType:
      typeof file.contentType === "string" ? file.contentType : "text/plain",
    bytes: base64ArrayBuffer(contentBase64),
  };
}

async function syncCrons(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  manifest: CliManifest,
  ids: GeneratedIds,
  prune: boolean,
  pruneOnly: string[] | undefined,
  stage: { secretHash: string; project: string; stage: string },
): Promise<Record<string, string>> {
  const desired = desiredCrons(manifest, ids.agents ?? {});
  if (desired.length === 0 && prune !== true) return {};
  const existing = await ctx.runQuery(internal.agent.crons.list, {
    accountId: accountId,
  });
  const stageAgentIds = new Set<string>(Object.values(ids.agents ?? {}));
  // Also the undeclared agents this stage still records: their declared crons are still ours.
  const current = await ctx.runQuery(
    internal.cli.sync.getManifestBySecretHash,
    stage,
  );
  const recordedAgentIds = new Set<string>(
    Object.values(current?.ids.agents ?? {}),
  );
  const declaredBefore = existing.filter((job) => job.managedBy === "cli");
  const cronIds: Record<string, string> = {};
  const kept = new Set<string>();
  for (const job of desired) {
    // A job moved off an agent the code dropped is retargeted, never left running beside a copy.
    const existingJob =
      stageCronByName(existing, stageAgentIds, job.name) ??
      stageCronByName(declaredBefore, recordedAgentIds, job.name);
    if (existingJob) kept.add(existingJob._id);
    cronIds[job.name] = await upsertDeclaredCron(
      ctx,
      accountId,
      job,
      existingJob,
    );
  }

  // Only jobs code declared: an agent's own schedules survive the prune.
  if (prune === true) {
    for (const job of existing) {
      if (job.managedBy !== "cli") continue;
      if (
        !recordedAgentIds.has(job.agentId) ||
        kept.has(job._id) ||
        !prunes(pruneOnly, "cron", job.name)
      )
        continue;
      await ctx.runMutation(internal.agent.crons.remove, {
        accountId: accountId,
        cronId: job._id,
      });
    }
  }

  return cronIds;
}

async function upsertDeclaredCron(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  job: DesiredCron,
  existingJob: Pick<Doc<"crons">, "_id" | "agentId" | "context"> | null,
): Promise<string> {
  if (existingJob) {
    // The previous agent's timezone and conversation do not follow the job to its new agent.
    const moved = existingJob.agentId !== job.agentId;
    const updated = await ctx.runMutation(internal.agent.crons.update, {
      accountId: accountId,
      cronId: existingJob._id,
      patch: {
        ...job,
        context: job.context ?? null,
        model: job.model ?? null,
        tools: job.tools ?? null,
        ...(moved ? { timezone: job.timezone ?? null } : {}),
        ...(moved ||
        job.model ||
        job.tools ||
        job.context ||
        existingJob.context
          ? { conversationKey: job.conversationKey ?? null }
          : {}),
      },
      managedBy: "cli",
    });
    // Null when the row was deleted after it was listed.
    if (updated) return updated.cronId;
  }
  const created = (await ctx.runMutation(internal.agent.crons.create, {
    accountId: accountId,
    input: job,
    managedBy: "cli",
  })) as { cronId: string };

  return created.cronId;
}

// Fills `ids` as it writes, so a failure part way still tells what was written.
async function syncExternalResources(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  scope: ProjectStageScope,
  external: PreparedExternal,
  ids: ExternalIds,
  ownedHooks: OwnedHooks | undefined,
): Promise<void> {
  await syncSkillResources(ctx, accountId, external.skills, ids.skills);
  await syncHookResources(
    ctx,
    accountId,
    external.hooks,
    ids.hooks,
    ownedHooks,
  );
  await syncMcpResources(ctx, accountId, scope, external.mcp, ids.mcp);
}

async function syncHookResources(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  desired: PreparedExternal["hooks"],
  ids: Record<string, string>,
  owned: OwnedHooks | undefined,
): Promise<void> {
  if (desired.length === 0) return;
  const existingHooks = await ctx.runQuery(internal.account.hooks.list, {
    accountId: accountId,
  });
  // Fenced, a hook made since the check is not in here, and the create below refuses its name.
  const existing = new Map(
    existingHooks
      .filter((hook) => !owned || owned.get(hook.name) === hook._id)
      .map((hook) => [hook.name, hook]),
  );

  for (const upload of desired) {
    const current = existing.get(upload.name);
    const bundleStorageKey =
      current?.sha256 === upload.sha256
        ? current.bundleStorageKey
        : await putHookBundle(ctx, {
            accountId: accountId,
            sha256: upload.sha256,
            bundle: upload.bundle,
          });
    const fields = {
      accountId: accountId,
      name: upload.name,
      ...(upload.description !== undefined
        ? { description: upload.description }
        : {}),
      events: upload.events,
      bundleStorageKey: bundleStorageKey,
      sha256: upload.sha256,
    };
    if (current) {
      await ctx.runMutation(internal.account.hooks.update, {
        ...fields,
        hookId: current._id,
      });
      ids[upload.name] = current._id;
    } else {
      ids[upload.name] = await ctx.runMutation(internal.account.hooks.create, {
        ...fields,
        nameMustBeFree: owned !== undefined,
      });
    }
  }
}

function parseSkills(manifest: CliManifest): PreparedExternal["skills"] {
  const blobs = new Set<string>();
  const names = new Set<string>();

  return manifest.resources
    .filter((entry) => entry.kind === "skill")
    .map((resource): PreparedExternal["skills"][number] => {
      if (names.has(resource.name)) {
        throw new ClientError(`skill:${resource.name} is declared twice`);
      }
      names.add(resource.name);
      const config = asRecord(resource.config, `skill:${resource.name}`);
      const files = config.files;
      if (!Array.isArray(files))
        throw new ClientError(`skill:${resource.name}.files must be an array`);
      if (
        files.some(
          (entry) =>
            asRecord(entry, `skill:${resource.name}.files[]`).contentBase64 !==
            undefined,
        )
      ) {
        for (const entry of files) skillNodeFile(entry, resource.name);

        return { name: resource.name, files: files };
      }
      const declared = parseInput(
        skillFileDeclarations,
        files,
        `skill:${resource.name}.files`,
      );
      if (config.filesStorageId === undefined) {
        return { name: resource.name, files: declared, held: true };
      }
      const filesStorageId = stringField(
        config.filesStorageId,
        `skill:${resource.name}.filesStorageId`,
      );
      if (blobs.has(filesStorageId)) {
        throw new ClientError(
          `skill:${resource.name}.filesStorageId is used by another skill`,
        );
      }
      blobs.add(filesStorageId);

      return {
        name: resource.name,
        files: declared,
        filesStorageId: filesStorageId as Id<"_storage">,
      };
    });
}

async function prepareExternalResources(
  ctx: ActionCtx,
  manifest: CliManifest,
  skills: PreparedExternal["skills"],
  heldMcp: ReadonlyMap<string, StoredMcpBundle>,
  claimed: Array<Id<"_storage">>,
): Promise<PreparedExternal> {
  for (const skill of skills) {
    if (!("filesStorageId" in skill)) continue;
    await ctx.runMutation(internal.account.uploads.claim, {
      storageId: skill.filesStorageId,
      maxBytes: MAX_SKILL_BUNDLE_BYTES,
    });
    claimed.push(skill.filesStorageId);
  }
  const changed = skills.filter((skill) => !("held" in skill));
  if (changed.length > 0) {
    await ctx.runAction(internal.aws.skills.validateSkills, {
      skills: changed,
    });
  }
  const hooks: PreparedExternal["hooks"] = [];
  for (const resource of manifest.resources.filter(
    (entry) => entry.kind === "hook",
  )) {
    const config = asRecord(resource.config, `hook:${resource.name}`);
    const events = config.events;
    if (!Array.isArray(events))
      throw new ClientError(`hook:${resource.name}.events must be an array`);
    const upload = await normalizeAccountHookUpload(
      {
        name: resource.name,
        ...(config.description !== undefined ||
        resource.description !== undefined
          ? {
              description: stringField(
                config.description ?? resource.description,
                `hook:${resource.name}.description`,
              ),
            }
          : {}),
        events: events,
        bundle: stringField(config.bundle, `hook:${resource.name}.bundle`),
      },
      { requireBundle: true },
    );
    hooks.push(upload);
  }
  const mcp: PreparedExternal["mcp"] = [];
  for (const resource of manifest.resources.filter(
    (entry) => entry.kind === "mcp",
  )) {
    const held = heldMcp.get(resource.name);
    // env() refs (an oauth secret) register as `${NAME}`, never the value.
    const config = rewriteEnvRefs(
      asRecord(resource.config, `mcp:${resource.name}`),
      new Set(),
    );
    const input = await normalizeMcpInput(
      {
        name: resource.name,
        ...(resource.description !== undefined
          ? { description: resource.description }
          : {}),
        ...config,
      },
      { requireConnection: held === undefined },
    );
    if (held) input.transport = "hosted";
    assertMcpRow({ ...input, transport: input.transport ?? "http" });
    mcp.push({ name: resource.name, input: input, held: held });
  }

  return { skills: skills, hooks: hooks, mcp: mcp };
}

async function syncMcpResources(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  scope: ProjectStageScope,
  desired: PreparedExternal["mcp"],
  ids: Record<string, string>,
): Promise<void> {
  if (desired.length === 0) return;
  const existingServers = await ctx.runQuery(
    internal.account.mcp.listForStage,
    {
      stageId: scope.stageId,
    },
  );
  const existing = new Map(
    existingServers.map((server) => [server.name, server]),
  );

  for (const { name, input, held } of desired) {
    const current = existing.get(name);
    const storedBundle =
      held ?? (await storeMcpBundle(ctx, accountId, input, current ?? null));
    const patch = {
      name: input.name!,
      ...(input.transport !== undefined ? { transport: input.transport } : {}),
      ...(input.url !== undefined ? { url: input.url } : {}),
      ...(input.sandbox !== undefined ? { sandbox: input.sandbox } : {}),
      ...(input.command !== undefined ? { command: input.command } : {}),
      ...storedBundle,
      ...(input.description !== undefined
        ? { description: input.description }
        : {}),
      ...(input.headers !== undefined ? { headers: input.headers } : {}),
      ...(input.oauth !== undefined ? { oauth: input.oauth } : {}),
      ...(input.allowedTools !== undefined
        ? { allowedTools: input.allowedTools }
        : {}),
      ...(input.sensitive !== undefined ? { sensitive: input.sensitive } : {}),
      // The manifest is the whole server: a dropped `runtime` means "auto".
      ...(input.transport === "hosted"
        ? { runtime: input.runtime ?? "auto" }
        : {}),
    };
    if (current) {
      const clear = MCP_CLEARABLE_FIELDS.filter(
        (field) => input[field] === undefined && current[field] !== undefined,
      );
      // Skip identical patches: updatedAt is core's MCP cache identity, a bump re-probes all.
      const row = current as unknown as Record<string, unknown>;
      const unchanged =
        clear.length === 0 &&
        Object.entries(patch).every(
          ([key, value]) => stableJson(value) === stableJson(row[key]),
        );
      if (!unchanged) {
        await ctx.runMutation(internal.account.mcp.update, {
          accountId: accountId,
          serverId: current._id,
          ...patch,
          clear: clear,
        });
      }
      ids[name] = current._id;
    } else {
      const serverId = await ctx.runMutation(internal.account.mcp.create, {
        accountId: accountId,
        projectId: scope.projectId,
        stageId: scope.stageId,
        ...patch,
      });
      ids[name] = serverId;
    }
  }
}

async function syncSkillNodeFiles(
  ctx: ActionCtx,
  options: StageRef & {
    accountId: Id<"accounts">;
    skills: PreparedExternal["skills"];
  },
): Promise<void> {
  const sent = options.skills.filter((skill) => !("held" in skill));
  const stale = await Promise.all(
    sent.map(
      async (skill): Promise<boolean> =>
        "filesStorageId" in skill ||
        (await ctx.runQuery(internal.cli.sync.staleSkillNode, {
          accountId: options.accountId,
          project: options.project,
          stage: options.stage,
          name: skill.name,
          // Of the bytes sent: nothing checks the sha256 an inline file declares.
          files: await Promise.all(
            skill.files.map(async (entry) => {
              const { path, bytes } = skillNodeFile(entry, skill.name);
              const digest = await crypto.subtle.digest("SHA-256", bytes);

              return {
                path: path,
                sha256: hexFromBytes(new Uint8Array(digest)),
              };
            }),
          ),
        })),
    ),
  );
  for (const skill of sent.filter((_skill, index) => stale[index])) {
    const storedFiles =
      "filesStorageId" in skill
        ? await ctx.runAction(internal.aws.skills.storeUploadedFiles, {
            files: skill.files,
            filesStorageId: skill.filesStorageId,
          })
        : await Promise.all(
            skill.files.map(async (entry) => {
              const { path, mimeType, bytes } = skillNodeFile(
                entry,
                skill.name,
              );

              return {
                path: path,
                storageId: await ctx.storage.store(
                  new Blob([bytes], { type: mimeType }),
                ),
                mimeType: mimeType,
                sizeBytes: bytes.byteLength,
              };
            }),
          );

    await ctx.runMutation(internal.cli.sync.replaceSkillNodeFilesBySecretHash, {
      secretHash: options.secretHash,
      project: options.project,
      stage: options.stage,
      skillName: skill.name,
      files: storedFiles.map((file) => ({
        ...file,
        name: file.path.split("/").pop() || file.path,
      })),
    });
  }
}

async function syncSkillResources(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  desired: PreparedExternal["skills"],
  ids: Record<string, string>,
): Promise<void> {
  for (const skill of desired) {
    if ("held" in skill) ids[skill.name] = `${accountId}/${skill.name}`;
  }
  // Inline skills fit one action's arguments; an upload of up to 30 MiB gets an action of its own.
  const inline = desired.filter(
    (skill) => !("held" in skill) && !("filesStorageId" in skill),
  );
  const batches = [
    ...(inline.length > 0 ? [inline] : []),
    ...desired
      .filter((skill) => "filesStorageId" in skill)
      .map((skill) => [skill]),
  ];
  for (const batch of batches) {
    try {
      const created = await ctx.runAction(internal.aws.skills.createSkill, {
        accountId: accountId,
        skills: batch.map((skill) => ({
          expectedName: skill.name,
          input: { source: "files", files: skill.files },
          ...("filesStorageId" in skill
            ? { filesStorageId: skill.filesStorageId }
            : {}),
        })),
      });
      for (const skill of created) ids[skill.name] = skill.path;
    } catch (error) {
      // One skill that failed leaves the rest of its batch written.
      const written = await ctx
        .runAction(internal.aws.skills.existing, {
          accountId: accountId,
          names: batch.map((skill) => skill.name),
        })
        .catch((): string[] => []);
      for (const name of written) ids[name] = `${accountId}/${name}`;
      throw error;
    }
  }
}

// Before the rows go: core loads the sandbox config by id and finds a workspace via its row.
async function terminateDoomedInstances(
  ctx: ActionCtx,
  auth: CliAuth,
  route: { project: string; stage: string },
  target: DeleteTarget,
): Promise<void> {
  const holders = await ctx.runQuery(
    internal.cli.sync.deleteTargetsBySecretHash,
    {
      secretHash: auth.secretHash,
      project: route.project,
      stage: route.stage,
      target: target,
    },
  );
  if (holders.length === 0) return;
  await terminateReservedInstances(ctx, auth.accountId, (instance): boolean =>
    holders.some((holder): boolean => reservedBy(instance, holder)),
  );
}

async function validateManifest(
  ctx: ActionCtx,
  scope: ProjectStageScope,
  manifest: CliManifest,
): Promise<void> {
  const names = (kind: CliManifest["resources"][number]["kind"]): string[] =>
    manifest.resources
      .filter((entry) => entry.kind === kind)
      .map((entry) => resourceName(entry.name));
  await ctx.runQuery(internal.cli.sync.validateManifestForStage, {
    projectId: scope.projectId,
    stageId: scope.stageId,
    manifest: rewriteExternalResourceRefs(manifest, {
      skills: placeholderIds(names("skill")),
      hooks: placeholderIds(names("hook")),
      mcp: placeholderIds(names("mcp")),
    }),
  });
  for (const job of desiredCrons(manifest, placeholderIds(names("agent")))) {
    assertCronContext(normalizeCreateCronInput(job));
  }
}

// The hash is of the manifest read back, so a rerun on the same source lands on the same one.
async function recordStageSync(
  ctx: ActionCtx,
  stageId: Id<"stages">,
  resources: CliManifest["resources"],
  source: StageSource | undefined,
): Promise<{ manifestHash: string; sourceRevision: number | null }> {
  const hash = await manifestHash(resources);

  return {
    manifestHash: hash,
    sourceRevision: await storeStageSync(ctx, stageId, hash, source, "cli"),
  };
}

function writtenResources(
  resources: CliManifest["resources"],
  ids: ExternalIds,
): CliManifest["resources"] {
  const written: Record<ExternalResourceKind, Record<string, string>> = {
    skill: ids.skills,
    hook: ids.hooks,
    mcp: ids.mcp,
  };

  return resources.filter(
    ({ kind, name }) =>
      isExternalResourceKind(kind) &&
      written[kind][resourceName(name)] !== undefined,
  );
}
