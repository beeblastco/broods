// Spans every stage of a project, so it takes a `broods login` token, not a stage-scoped key.

import { v } from "convex/values";
import {
  httpAction,
  internalMutation,
  internalQuery,
} from "../_generated/server";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { assertStageName } from "../lib/slug";
import {
  cliLoginTokenHash,
  resolveActiveCliToken,
  type AccountLogin,
} from "./auth";
import {
  duplicateStageContents,
  kindForStageName,
  removeStage,
} from "../stage";
import { stageNameEquals, resolveProject } from "../model/projectScope";
import { memberAccess, memberGrants } from "../model/access";
import {
  getOrgMembership,
  orgIdOf,
  orgRoleMeets,
  userByAuthId,
} from "../model/ownership/org";
import { getProjectForRole } from "../model/ownership/project";
import { byDefaultThenName } from "../model/defaultStage";
import { json, jsonError, methodNotAllowed } from "../model/httpJson";
import { activeDeployment } from "../model/usageEndpoints";
import {
  mintStageSessionTicket,
  stageSessionValidator,
  stageTicketSecret,
  type StageSession,
} from "../agent/deployments";
import { appendAuditEvent } from "../model/auditEvents";
import {
  observabilityTicketExpiry,
  sealObservabilityTicket,
} from "../model/observabilityTicket";
import { ClientError, clientErrorResponse } from "../model/clientError";
import { deploymentRegionValidator } from "../schema";

const CANONICAL_NAMES = {
  development: "Development",
  production: "Production",
} as const;

const stageValidator = v.object({
  id: v.id("stages"),
  name: v.string(),
  kind: v.union(
    v.literal("development"),
    v.literal("production"),
    v.literal("custom"),
  ),
  isDefault: v.boolean(),
  deploymentRegion: v.optional(deploymentRegionValidator),
  agentCount: v.number(),
  variableCount: v.number(),
  updatedAt: v.number(),
});

export const createByAccount = internalMutation({
  args: {
    accountId: v.id("accounts"),
    project: v.string(),
    name: v.string(),
    duplicateFrom: v.optional(v.string()),
  },
  returns: v.union(
    v.null(),
    v.object({
      stage: stageValidator,
      clonedFrom: v.union(v.null(), v.string()),
    }),
  ),
  handler: async (ctx, args) => {
    const projectDoc = await projectForAccount(
      ctx,
      args.accountId,
      args.project,
    );
    if (!projectDoc) return null;

    const trimmed = args.name.trim();
    if (!trimmed) throw new ClientError("Stage name is required");

    const stages = await ctx.db
      .query("stages")
      .withIndex("by_projectId", (q) => q.eq("projectId", projectDoc._id))
      .collect();
    const kind = kindForStageName(trimmed);
    const displayName =
      kind === "custom" ? assertStageName(trimmed) : CANONICAL_NAMES[kind];
    if (stages.some((entry) => stageNameEquals(entry.name, displayName))) {
      throw new ClientError(`Stage ${displayName} already exists`, "conflict");
    }

    const source = args.duplicateFrom
      ? stages.find((entry) =>
          stageNameEquals(entry.name, args.duplicateFrom ?? ""),
        )
      : undefined;
    if (args.duplicateFrom && !source) {
      throw new ClientError(
        `Source stage ${args.duplicateFrom} was not found`,
        "not_found",
      );
    }

    // Never the default: cliSync.ensureStage repairs Development-is-default on the next sync.
    const now = Date.now();
    const stageId = await ctx.db.insert("stages", {
      authId: projectDoc.authId,
      projectId: projectDoc._id,
      name: displayName,
      kind: kind,
      isDefault: false,
      updatedAt: now,
    });
    if (source) {
      await duplicateStageContents(
        ctx,
        projectDoc.authId,
        projectDoc._id,
        source._id,
        stageId,
        now,
      );
    }
    await ctx.db.patch(projectDoc._id, { updatedAt: now });

    const created = await ctx.db.get(stageId);
    if (!created) throw new Error("Stage was not created");

    return {
      stage: await summarize(ctx, projectDoc._id, created),
      clonedFrom: source?.name ?? null,
    };
  },
});

export const httpHandle = httpAction(async (ctx, req): Promise<Response> => {
  try {
    const tokenHash = await cliLoginTokenHash(req);
    const resolved = tokenHash
      ? await ctx.runMutation(internal.cli.auth.resolveCliToken, {
          tokenHash: tokenHash,
        })
      : null;
    if (!resolved) {
      return jsonError(401, "Stage commands require a `broods login` token");
    }

    if (req.method === "GET") {
      const project = new URL(req.url).searchParams.get("project") ?? "";
      if (!project.trim()) {
        return jsonError(400, "A project query parameter is required");
      }
      const stages = await ctx.runQuery(internal.cli.stages.listByAccount, {
        accountId: resolved.accountId,
        project: project,
      });

      return stages
        ? json({ stages: stages })
        : jsonError(404, `Project ${project} was not found`);
    }

    if (req.method === "POST") {
      const body = (await req.json()) as {
        project?: unknown;
        name?: unknown;
        from?: unknown;
      };
      if (typeof body.project !== "string" || !body.project.trim()) {
        return jsonError(400, "Request body must include a project");
      }
      if (typeof body.name !== "string" || !body.name.trim()) {
        return jsonError(400, "Request body must include a name");
      }
      if (body.from !== undefined && typeof body.from !== "string") {
        return jsonError(400, "`from` must be a stage name");
      }
      const created = await ctx.runMutation(
        internal.cli.stages.createByAccount,
        {
          accountId: resolved.accountId,
          project: body.project,
          name: body.name,
          ...(body.from ? { duplicateFrom: body.from } : {}),
        },
      );

      return created
        ? json(created)
        : jsonError(404, `Project ${body.project} was not found`);
    }

    if (req.method === "DELETE") {
      const stageId =
        new URL(req.url).searchParams.get("stageId")?.trim() ?? "";
      if (!stageId) {
        return jsonError(400, "A stageId query parameter is required");
      }
      const deleted = await ctx.runMutation(
        internal.cli.stages.removeByAccount,
        {
          accountId: resolved.accountId,
          authId: resolved.authId,
          stageId: stageId,
        },
      );
      if (deleted === "forbidden") {
        return jsonError(403, "Deleting a stage requires an org admin role");
      }

      return deleted
        ? json({ deleted: deleted })
        : jsonError(404, "Stage was not found");
    }

    return methodNotAllowed(["GET", "POST", "DELETE"]);
  } catch (error) {
    const clientError = clientErrorResponse(error);
    if (clientError) return clientError;
    if (error instanceof SyntaxError) {
      return jsonError(400, "Request body must be valid JSON");
    }
    console.error("CLI stage request failed", error);

    return jsonError(500, "Stage request failed");
  }
});

export const mintSessionByAccount = internalMutation({
  args: {
    accountId: v.id("accounts"),
    authId: v.string(),
    project: v.string(),
    stage: v.string(),
  },
  returns: v.union(v.null(), stageSessionValidator),
  handler: async (ctx, args): Promise<StageSession | null> => {
    const projectDoc = await projectForAccount(
      ctx,
      args.accountId,
      args.project,
    );
    if (!projectDoc) return null;
    const stages = await ctx.db
      .query("stages")
      .withIndex("by_projectId", (q) => q.eq("projectId", projectDoc._id))
      .collect();
    const stage = stages.find((entry) =>
      stageNameEquals(entry.name, args.stage),
    );
    if (!stage) return null;
    const user = await userByAuthId(ctx, args.authId);
    const membership = user
      ? await getOrgMembership(ctx, projectDoc.orgId, user._id)
      : null;
    const admin = membership !== null && orgRoleMeets(membership.role, "admin");
    const policies =
      user && !admin
        ? ((await memberAccess(ctx, projectDoc.orgId, user))?.policies ?? [])
        : [];
    const scope = { projectId: projectDoc._id, stageId: stage._id };
    // Below admin the role decides, read live; a ticket keeps what it got for its short TTL.
    if (!admin && !memberGrants(policies, "runs:read", scope, {})) {
      throw new ClientError(
        `Your role does not allow runs:read on ${args.project}/${args.stage}`,
        "forbidden",
      );
    }
    const sandboxWrite =
      admin || memberGrants(policies, "sandboxes:write", scope, {});
    const runsWrite = admin || memberGrants(policies, "runs:write", scope, {});

    return await mintStageSessionTicket(ctx, projectDoc._id, stage._id, {
      ...(sandboxWrite ? { sandboxWrite: true as const } : {}),
      ...(runsWrite ? {} : { readOnly: true as const }),
      ...(admin ? { admin: true as const } : {}),
      viewer: { kind: "cli", authId: args.authId },
    });
  },
});

// A lent login must name its conversation, or reading logs could not make that conversation
// read-only. Marked in the mint, so no ticket exists before the login stops writing.
export const mintObservabilityByLogin = internalMutation({
  args: { tokenHash: v.string(), project: v.string(), stage: v.string() },
  returns: v.union(v.null(), stageSessionValidator),
  handler: async (ctx, args): Promise<StageSession | null> => {
    const resolved = await resolveActiveCliToken(ctx, args.tokenHash, true);
    if (!resolved) return null;
    const { account, token } = resolved;
    const now = Date.now();
    // Expiring this instant, it would mark and audit an opening whose ticket cannot open.
    if (token.expiresAt !== undefined && token.expiresAt <= now) return null;
    const conversation = token.lentConversation;
    if (token.lentToAgent === true && conversation === undefined) return null;
    const projectDoc = await projectForAccount(ctx, account._id, args.project);
    if (!projectDoc) return null;
    const stages = await ctx.db
      .query("stages")
      .withIndex("by_projectId", (q) => q.eq("projectId", projectDoc._id))
      .collect();
    const stage = stages.find((entry) =>
      stageNameEquals(entry.name, args.stage),
    );
    const deployment = stage
      ? await activeDeployment(ctx, projectDoc._id, stage._id)
      : null;
    if (!deployment) return null;
    if (
      resolved.memberPolicies &&
      !memberGrants(
        resolved.memberPolicies,
        "runs:read",
        { projectId: projectDoc._id, stageId: deployment.stageId },
        {},
      )
    )
      return null;
    // Each read mints a ticket, so a conversation audits its first opening of a stage, not every
    // read: an agent debugging would otherwise push real events out of the audit log.
    const marks =
      token.lentToAgent === true && conversation !== undefined
        ? await ctx.db
            .query("observedConversations")
            .withIndex("by_authId_and_conversationKey", (q) =>
              q.eq("authId", token.authId).eq("conversationKey", conversation),
            )
            .collect()
        : [];
    const opened = marks.some((mark) => mark.stageId === deployment.stageId);
    if (token.lentToAgent === true && conversation !== undefined && !opened)
      await ctx.db.insert("observedConversations", {
        authId: token.authId,
        conversationKey: conversation,
        stageId: deployment.stageId,
        observedAt: now,
      });
    const expiresAt = observabilityTicketExpiry(now, token.expiresAt);
    if (!opened)
      await appendAuditEvent(ctx.db, {
        accountId: account._id,
        projectId: projectDoc._id,
        stageId: deployment.stageId,
        actor: { kind: "cli", id: token.authId },
        action: "observability.opened",
        resource: {
          kind: "deployment",
          id: deployment.endpointId,
          name: `${deployment.projectSlug}/${deployment.stageSlug}`,
        },
        summary:
          token.lentToAgent === true
            ? "The dock agent opened this stage's logs"
            : "A login opened this stage's logs",
      });

    return {
      token: await sealObservabilityTicket(
        {
          accountId: deployment.accountId,
          endpointId: deployment.endpointId,
          projectSlug: deployment.projectSlug,
          stageSlug: deployment.stageSlug,
          expiresAt: expiresAt,
        },
        stageTicketSecret(),
      ),
      expiresAt: expiresAt,
      projectSlug: deployment.projectSlug,
      stageSlug: deployment.stageSlug,
    };
  },
});

export const observabilitySessionHttpHandle = httpAction(
  async (ctx, req): Promise<Response> => {
    try {
      const tokenHash = await cliLoginTokenHash(req);
      const body: { project?: unknown; stage?: unknown } | null =
        await req.json();
      if (typeof body?.project !== "string" || !body.project.trim())
        return jsonError(400, "Request body must include a project");
      if (typeof body.stage !== "string" || !body.stage.trim())
        return jsonError(400, "Request body must include a stage");
      const session = tokenHash
        ? await ctx.runMutation(internal.cli.stages.mintObservabilityByLogin, {
            tokenHash: tokenHash,
            project: body.project,
            stage: body.stage,
          })
        : null;

      return session
        ? json(session)
        : jsonError(403, "This login cannot read that stage's logs");
    } catch (error) {
      if (error instanceof SyntaxError)
        return jsonError(400, "Request body must be valid JSON");
      console.error("Observability session failed", error);

      return jsonError(500, "Observability session failed");
    }
  },
);

// Logs, stream and machine trade the login token for a stage ticket, not the frontend key.
export const sessionHttpHandle = httpAction(
  async (ctx, req): Promise<Response> => {
    try {
      const tokenHash = await cliLoginTokenHash(req);
      // A member may mint one too: the mint judges their role for that stage.
      const resolved: AccountLogin | null = tokenHash
        ? await ctx.runMutation(internal.cli.auth.resolveAccountLogin, {
            tokenHash: tokenHash,
          })
        : null;
      if (!resolved || resolved.lentToAgent) {
        return jsonError(401, "Stage sessions require a `broods login` token");
      }
      const body = (await req.json()) as { project?: unknown; stage?: unknown };
      if (typeof body.project !== "string" || !body.project.trim()) {
        return jsonError(400, "Request body must include a project");
      }
      if (typeof body.stage !== "string" || !body.stage.trim()) {
        return jsonError(400, "Request body must include a stage");
      }
      const session = await ctx.runMutation(
        internal.cli.stages.mintSessionByAccount,
        {
          accountId: resolved.account._id,
          authId: resolved.authId,
          project: body.project,
          stage: body.stage,
        },
      );

      return session
        ? json(session)
        : jsonError(
            404,
            `${body.project}/${body.stage} has no deployment. Run \`broods dev\` or \`broods deploy\` first.`,
          );
    } catch (error) {
      const clientError = clientErrorResponse(error);
      if (clientError) return clientError;
      if (error instanceof SyntaxError) {
        return jsonError(400, "Request body must be valid JSON");
      }
      console.error("CLI stage session request failed", error);

      return jsonError(500, "Stage session request failed");
    }
  },
);

export const listByAccount = internalQuery({
  args: {
    accountId: v.id("accounts"),
    project: v.string(),
  },
  returns: v.union(v.null(), v.array(stageValidator)),
  handler: async (ctx, args) => {
    const projectDoc = await projectForAccount(
      ctx,
      args.accountId,
      args.project,
    );
    if (!projectDoc) return null;

    const stageDocs = await ctx.db
      .query("stages")
      .withIndex("by_projectId", (q) => q.eq("projectId", projectDoc._id))
      .collect();
    const stages = [];
    for (const stage of stageDocs) {
      stages.push(await summarize(ctx, projectDoc._id, stage));
    }

    return stages.sort(byDefaultThenName);
  },
});

// By id, as the project delete. Re-checks the role: a demoted admin is refused.
export const removeByAccount = internalMutation({
  args: {
    accountId: v.id("accounts"),
    authId: v.string(),
    stageId: v.string(),
  },
  returns: v.union(v.null(), v.literal("forbidden"), stageValidator),
  handler: async (ctx, args) => {
    const account = await ctx.db.get(args.accountId);
    if (!account || account.status !== "active") return null;

    const stageId = ctx.db.normalizeId("stages", args.stageId);
    const stage = stageId && (await ctx.db.get(stageId));
    if (!stage) return null;
    const projectDoc = await ctx.db.get(stage.projectId);
    if (!projectDoc || projectDoc.orgId !== orgIdOf(ctx, account)) return null;

    const authorized = await getProjectForRole(
      ctx,
      args.authId,
      projectDoc._id,
      "admin",
    );
    if (!authorized) return "forbidden";

    const summary = await summarize(ctx, projectDoc._id, stage);
    await removeStage(ctx, stage);

    return summary;
  },
});

async function projectForAccount(
  ctx: MutationCtx | QueryCtx,
  accountId: Id<"accounts">,
  project: string,
): Promise<Doc<"projects"> | null> {
  const account = await ctx.db.get(accountId);
  if (!account || account.status !== "active") return null;

  return await resolveProject(ctx, orgIdOf(ctx, account), project);
}

async function summarize(
  ctx: MutationCtx | QueryCtx,
  projectId: Id<"projects">,
  stage: Doc<"stages">,
): Promise<{
  id: Id<"stages">;
  name: string;
  kind: Doc<"stages">["kind"];
  isDefault: boolean;
  deploymentRegion?: Doc<"stages">["deploymentRegion"];
  agentCount: number;
  variableCount: number;
  updatedAt: number;
}> {
  const agents = await ctx.db
    .query("agentConfigs")
    .withIndex("by_projectId_and_stageId", (q) =>
      q.eq("projectId", projectId).eq("stageId", stage._id),
    )
    .collect();
  const variables = await ctx.db
    .query("environmentVariables")
    .withIndex("by_projectId_and_stageId", (q) =>
      q.eq("projectId", projectId).eq("stageId", stage._id),
    )
    .collect();

  return {
    id: stage._id,
    name: stage.name,
    kind: stage.kind,
    isDefault: stage.isDefault,
    ...(stage.deploymentRegion
      ? { deploymentRegion: stage.deploymentRegion }
      : {}),
    agentCount: agents.length,
    variableCount: variables.length,
    updatedAt: stage.updatedAt,
  };
}
