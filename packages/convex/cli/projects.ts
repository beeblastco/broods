// Spans every stage of a project, so it takes a `broods login` token, not a stage-scoped key.

import { v } from "convex/values";
import {
  httpAction,
  internalMutation,
  internalQuery,
} from "../_generated/server";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { ActionCtx, MutationCtx, QueryCtx } from "../_generated/server";
import { cliLoginTokenHash, type AccountLogin } from "./auth";
import { ADMIN_ONLY_REFUSAL } from "../model/access";
import { readOnlyAfterLogs } from "../config/routes/shared";
import { purgeProject } from "../model/cascade";
import { ensureProject } from "../model/cliSync";
import { resolveProject } from "../model/projectScope";
import { getProjectForRole } from "../model/ownership/project";
import { json, jsonError, methodNotAllowed } from "../model/httpJson";
import { clientErrorResponse } from "../model/clientError";

// Caps reads under Convex's per-transaction limit; it only understates a project too full to clean.
const COUNT_LIMIT = 1000;

const projectValidator = v.object({
  id: v.id("projects"),
  name: v.string(),
  slug: v.string(),
  empty: v.boolean(),
  stageCount: v.number(),
  agentCount: v.number(),
  variableCount: v.number(),
  deploymentCount: v.number(),
  fileCount: v.number(),
  updatedAt: v.number(),
});

export const httpHandle = httpAction(async (ctx, req): Promise<Response> => {
  try {
    const tokenHash = await cliLoginTokenHash(req);
    // The dock's lent login may list and create, never delete.
    if (req.method === "GET" || req.method === "POST") {
      return await listOrCreate(ctx, req, tokenHash);
    }

    const resolved = tokenHash
      ? await ctx.runMutation(internal.cli.auth.resolveCliToken, {
          tokenHash: tokenHash,
        })
      : null;
    if (!resolved) {
      return jsonError(401, "Project commands require a `broods login` token");
    }

    if (req.method === "DELETE") {
      const projectId =
        new URL(req.url).searchParams.get("projectId")?.trim() ?? "";
      if (!projectId) {
        return jsonError(400, "A projectId query parameter is required");
      }
      const deleted = await ctx.runMutation(
        internal.cli.projects.removeByAccount,
        {
          accountId: resolved.accountId,
          authId: resolved.authId,
          projectId: projectId,
        },
      );
      if (deleted === "forbidden") {
        return jsonError(403, "Deleting a project requires an org admin role");
      }

      return deleted
        ? json({ deleted: deleted })
        : jsonError(404, "Project was not found");
    }

    return methodNotAllowed(["GET", "POST", "DELETE"]);
  } catch (error) {
    const clientError = clientErrorResponse(error);
    if (clientError) return clientError;
    if (error instanceof SyntaxError || error instanceof URIError) {
      return jsonError(400, "Request body or path is invalid");
    }
    console.error("CLI project request failed", error);

    return jsonError(500, "Project request failed");
  }
});

export const httpOnboarding = httpAction(async (ctx, req) => {
  try {
    const tokenHash = await cliLoginTokenHash(req);
    if (!tokenHash) return jsonError(401, "Invalid CLI token");

    if (req.method === "GET") {
      const context = await ctx.runMutation(
        internal.cli.auth.getOnboardingContext,
        {
          tokenHash: tokenHash,
        },
      );
      if (!context) return jsonError(401, "Invalid CLI token");

      return json(context);
    }

    if (req.method === "POST") {
      const body = (await req.json()) as {
        orgId?: unknown;
        createOrgName?: unknown;
      };
      if (typeof body.createOrgName === "string" && body.createOrgName.trim()) {
        const context = await ctx.runMutation(
          internal.cli.auth.createOnboardingOrg,
          {
            tokenHash: tokenHash,
            name: body.createOrgName,
          },
        );
        if (!context) return jsonError(401, "Invalid CLI token");

        return json(context);
      }
      if (typeof body.orgId !== "string" || !body.orgId.trim()) {
        return jsonError(
          400,
          "Request body must include orgId or createOrgName",
        );
      }
      const context = await ctx.runMutation(
        internal.cli.auth.selectOnboardingOrg,
        {
          tokenHash: tokenHash,
          orgId: body.orgId as Id<"orgs">,
        },
      );
      if (!context) return jsonError(401, "Invalid CLI token");

      return json(context);
    }

    return methodNotAllowed(["GET", "POST"]);
  } catch (error) {
    const clientError = clientErrorResponse(error);
    if (clientError) return clientError;
    console.error("CLI onboarding request failed", error);
    if (error instanceof SyntaxError) {
      return jsonError(400, "Request body must be valid JSON");
    }

    return jsonError(500, "Onboarding request failed");
  }
});

export const listByAccount = internalQuery({
  args: { accountId: v.id("accounts") },
  returns: v.union(v.null(), v.array(projectValidator)),
  handler: async (ctx, args) => {
    const account = await ctx.db.get(args.accountId);
    if (!account || account.status !== "active") return null;
    const orgId = ctx.db.normalizeId("orgs", account.orgId);
    if (!orgId) return null;

    const projectDocs = await ctx.db
      .query("projects")
      .withIndex("by_orgId_and_slug", (q) => q.eq("orgId", orgId))
      .collect();
    const projects = [];
    for (const project of projectDocs) {
      projects.push(await summarize(ctx, project));
    }

    return projects.sort((left, right) =>
      left.empty !== right.empty
        ? left.empty
          ? 1
          : -1
        : left.name.localeCompare(right.name),
    );
  },
});

// Keyed by name like `broods dev`, so a later sync of that name lands in this project.
export const createByAccount = internalMutation({
  args: { accountId: v.id("accounts"), name: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      created: v.boolean(),
      project: projectValidator,
      stageId: v.union(v.null(), v.id("stages")),
    }),
  ),
  handler: async (ctx, args) => {
    const account = await ctx.db.get(args.accountId);
    if (!account || account.status !== "active") return null;
    const existing = await resolveProject(
      ctx,
      ctx.db.normalizeId("orgs", account.orgId),
      args.name,
    );
    const project = existing ?? (await ensureProject(ctx, account, args.name));
    const stage = await ctx.db
      .query("stages")
      .withIndex("by_projectId", (q) => q.eq("projectId", project._id))
      .filter((q) => q.eq(q.field("isDefault"), true))
      .first();

    return {
      created: existing === null,
      project: await summarize(ctx, project),
      stageId: stage?._id ?? null,
    };
  },
});

// By id, never name: names are not unique. Re-checks the role: a demoted admin is refused.
export const removeByAccount = internalMutation({
  args: {
    accountId: v.id("accounts"),
    authId: v.string(),
    projectId: v.string(),
  },
  returns: v.union(v.null(), v.literal("forbidden"), projectValidator),
  handler: async (ctx, args) => {
    const account = await ctx.db.get(args.accountId);
    if (!account || account.status !== "active") return null;
    const orgId = ctx.db.normalizeId("orgs", account.orgId);
    if (!orgId) return null;

    const projectId = ctx.db.normalizeId("projects", args.projectId);
    if (!projectId) return null;
    const projectDoc = await ctx.db.get(projectId);
    if (!projectDoc || projectDoc.orgId !== orgId) return null;

    const authorized = await getProjectForRole(
      ctx,
      args.authId,
      projectId,
      "admin",
    );
    if (!authorized) return "forbidden";

    const summary = await summarize(ctx, projectDoc);
    await purgeProject(ctx, projectId);

    return summary;
  },
});

async function listOrCreate(
  ctx: ActionCtx,
  req: Request,
  tokenHash: string | null,
): Promise<Response> {
  const login: AccountLogin | null = tokenHash
    ? await ctx.runMutation(internal.cli.auth.resolveAccountLogin, {
        tokenHash: tokenHash,
      })
    : null;
  if (!login) {
    return jsonError(401, "Project commands require a `broods login` token");
  }
  if (login.memberPolicies) return jsonError(403, ADMIN_ONLY_REFUSAL);
  if (req.method === "GET") {
    const projects = await ctx.runQuery(internal.cli.projects.listByAccount, {
      accountId: login.account._id,
    });

    return projects
      ? json({ projects: projects })
      : jsonError(403, "Account is not active");
  }
  if (login.observed) return readOnlyAfterLogs();
  const body = (await req.json()) as { name?: unknown } | null;
  const name = body?.name;
  if (typeof name !== "string" || !name.trim()) {
    return jsonError(400, "Request body must include a name");
  }
  const created = await ctx.runMutation(internal.cli.projects.createByAccount, {
    accountId: login.account._id,
    name: name,
  });

  return created
    ? json(created, created.created ? 201 : 200)
    : jsonError(403, "Account is not active");
}

async function summarize(
  ctx: MutationCtx | QueryCtx,
  project: Doc<"projects">,
): Promise<{
  id: Id<"projects">;
  name: string;
  slug: string;
  empty: boolean;
  stageCount: number;
  agentCount: number;
  variableCount: number;
  deploymentCount: number;
  fileCount: number;
  updatedAt: number;
}> {
  const stages = await ctx.db
    .query("stages")
    .withIndex("by_projectId", (q) => q.eq("projectId", project._id))
    .take(COUNT_LIMIT);
  const agents = await ctx.db
    .query("agentConfigs")
    .withIndex("by_projectId_and_stageId", (q) =>
      q.eq("projectId", project._id),
    )
    .take(COUNT_LIMIT);
  const variables = await ctx.db
    .query("environmentVariables")
    .withIndex("by_projectId_and_stageId", (q) =>
      q.eq("projectId", project._id),
    )
    .take(COUNT_LIMIT);
  const deployments = await ctx.db
    .query("agentDeployments")
    .withIndex("by_projectId_and_stageId_and_status", (q) =>
      q.eq("projectId", project._id),
    )
    .take(COUNT_LIMIT);
  const files = await ctx.db
    .query("workspaceFiles")
    .withIndex("by_projectId_nodeId_and_path", (q) =>
      q.eq("projectId", project._id),
    )
    .take(COUNT_LIMIT);

  return {
    id: project._id,
    name: project.name,
    slug: project.slug,
    empty:
      stages.length === 0 &&
      agents.length === 0 &&
      variables.length === 0 &&
      deployments.length === 0 &&
      files.length === 0,
    stageCount: stages.length,
    agentCount: agents.length,
    variableCount: variables.length,
    deploymentCount: deployments.length,
    fileCount: files.length,
    updatedAt: project.updatedAt,
  };
}
