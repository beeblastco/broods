import {
  paginationOptsValidator,
  paginationResultValidator,
} from "convex/server";
import { v } from "convex/values";
import { internalQuery, query } from "../_generated/server";
import { authKit } from "../auth";
import { orgIdOf } from "../model/ownership/org";
import { getProjectForRole } from "../model/ownership/project";
import { resolveProject } from "../model/projectScope";
import {
  RESOURCES,
  resourceUsage,
  type ResourceUsage,
} from "../model/resourceUsage";
import { usageServiceKindValidator } from "../schema";

const resourceAmountsFields = {
  sandboxHours: v.number(),
  hostedMcpHours: v.number(),
  hostedMcpRequests: v.number(),
  storageGb: v.union(v.number(), v.null()),
  egressGb: v.number(),
  ingressGb: v.number(),
};

const resourceUsageValidator = v.object({
  project: v.string(),
  from: v.string(),
  to: v.string(),
  trackedFrom: v.union(v.string(), v.null()),
  totals: v.object(resourceAmountsFields),
  rows: v.array(
    v.object({
      agent: v.union(
        v.object({ id: v.string(), name: v.string(), deleted: v.boolean() }),
        v.null(),
      ),
      shared: v.boolean(),
      service: v.union(
        v.object({
          kind: usageServiceKindValidator,
          id: v.string(),
          name: v.string(),
          deleted: v.boolean(),
        }),
        v.null(),
      ),
      totals: v.object(resourceAmountsFields),
      days: v.array(v.object({ day: v.string(), ...resourceAmountsFields })),
    }),
  ),
});

const MONTH = /^\d{4}-\d{2}$/;

/** The dashboard's Resources tab and Billing ledger: one calendar month, to a signed-in member. */
export const forMonth = query({
  args: { projectId: v.id("projects"), month: v.string() },
  returns: v.union(resourceUsageValidator, v.null()),
  handler: async (ctx, args): Promise<ResourceUsage | null> => {
    const user = await authKit.getAuthUser(ctx);
    if (!user) throw new Error("User not found or not authenticated");
    const project = MONTH.test(args.month)
      ? await getProjectForRole(ctx, user.id, args.projectId)
      : null;
    if (!project) return null;
    const account = await ctx.db
      .query("accounts")
      .withIndex("by_orgId", (q) => q.eq("orgId", project.orgId))
      .unique();

    return account
      ? await resourceUsage(
          ctx,
          project,
          account._id,
          { from: `${args.month}-01`, to: `${args.month}-31` },
          {},
        )
      : null;
  },
});

/** `GET /v1/usage?view=resources`: the route has already checked the caller and the dates. */
export const forProject = internalQuery({
  args: {
    accountId: v.id("accounts"),
    project: v.string(),
    from: v.string(),
    to: v.string(),
    resource: v.optional(v.union(...RESOURCES.map((name) => v.literal(name)))),
    agent: v.optional(v.string()),
    service: v.optional(v.string()),
  },
  returns: v.union(resourceUsageValidator, v.null()),
  handler: async (ctx, args): Promise<ResourceUsage | null> => {
    const account = await ctx.db.get(args.accountId);
    const project = account
      ? await resolveProject(ctx, orgIdOf(ctx, account), args.project)
      : null;

    return account && project
      ? await resourceUsage(
          ctx,
          project,
          account._id,
          { from: args.from, to: args.to },
          {
            ...(args.resource ? { resource: args.resource } : {}),
            ...(args.agent ? { agent: args.agent } : {}),
            ...(args.service ? { service: args.service } : {}),
          },
        )
      : null;
  },
});

export const contributions = query({
  args: {
    projectId: v.id("projects"),
    resource: v.union(
      v.literal("sandbox"),
      v.literal("mcp"),
      v.literal("ingress"),
      v.literal("egress"),
    ),
    serviceId: v.optional(v.string()),
    agentId: v.optional(v.string()),
    from: v.number(),
    to: v.number(),
    paginationOpts: paginationOptsValidator,
  },
  returns: paginationResultValidator(
    v.object({
      id: v.id("resourceContributions"),
      at: v.number(),
      amount: v.number(),
      agentId: v.optional(v.id("agents")),
      traces: v.array(
        v.object({ stageId: v.id("stages"), traceId: v.string() }),
      ),
    }),
  ),
  handler: async (ctx, args) => {
    const user = await authKit.getAuthUser(ctx);
    if (!user || !(await getProjectForRole(ctx, user.id, args.projectId)))
      throw new Error("Project not found");
    const since = Math.max(args.from, Date.now() - 90 * 86400000);
    if (args.agentId) {
      const agentId = ctx.db.normalizeId("agents", args.agentId);
      if (!agentId) {
        return { page: [], isDone: true, continueCursor: "" };
      }
      const result = await ctx.db
        .query("resourceContributions")
        .withIndex("by_service_agent", (q) =>
          q
            .eq("projectId", args.projectId)
            .eq("resource", args.resource)
            .eq("serviceId", args.serviceId)
            .eq("agentId", agentId)
            .gte("at", since)
            .lt("at", args.to),
        )
        .order("desc")
        .paginate(args.paginationOpts);

      return {
        ...result,
        page: result.page.map((row) => ({
          id: row._id,
          at: row.at,
          amount: row.amount,
          agentId: row.agentId,
          traces: row.traces,
        })),
      };
    }
    const result = await ctx.db
      .query("resourceContributions")
      .withIndex("by_service", (q) =>
        q
          .eq("projectId", args.projectId)
          .eq("resource", args.resource)
          .eq("serviceId", args.serviceId)
          .gte("at", since)
          .lt("at", args.to),
      )
      .order("desc")
      .paginate(args.paginationOpts);

    return {
      ...result,
      page: result.page.map((row) => ({
        id: row._id,
        at: row.at,
        amount: row.amount,
        agentId: row.agentId,
        traces: row.traces,
      })),
    };
  },
});
