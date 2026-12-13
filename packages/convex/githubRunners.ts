// GitHub Actions jobs on Broods sandboxes: an org maps a `runs-on` label to a sandbox config, and
// each queued job of a private repo gets an ephemeral JIT runner core runs once. Off unless
// GITHUB_ACTIONS_RUNNERS is true; the App must then subscribe to Workflow job events.

import { type Infer, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
} from "./_generated/server";
import { isOrgAdmin } from "./github";
import { ClientError } from "./model/clientError";
import { githubApp, githubRequest, installationToken } from "./model/github";
import { userByAuthId } from "./model/ownership/org";
import { serviceEnv, serviceHeaders } from "./model/serviceBridge";
import { githubRunnerJobsFields } from "./schema";

const LABEL = /^[A-Za-z0-9._-]{1,100}$/;
const JOB_LIST_LIMIT = 50;
const RUNNER_ASSET = /^actions-runner-linux-x64-[0-9.]+\.tar\.gz$/;
const ERROR_MAX_LENGTH = 500;
// GitHub's built-in runner group.
const DEFAULT_RUNNER_GROUP = 1;

const runnerView = v.object({
  label: v.string(),
  sandboxId: v.string(),
  accountId: v.id("accounts"),
  createdAt: v.number(),
});

const jobView = v.object({
  ...githubRunnerJobsFields,
  _id: v.id("githubRunnerJobs"),
  _creationTime: v.number(),
});

type RunnerView = Infer<typeof runnerView>;

interface WorkflowJobEvent {
  action: string;
  installation: { id: number };
  repository: { name: string; private: boolean; owner: { login: string } };
  workflow_job: {
    id: number;
    run_id: number;
    name: string;
    labels: string[];
    conclusion: string | null;
  };
}

interface JitConfig {
  runner: { id: number };
  encoded_jit_config: string;
}

interface RunnerRelease {
  assets: { name: string; browser_download_url: string }[];
}

export function runnersEnabled(): boolean {
  return process.env.GITHUB_ACTIONS_RUNNERS === "true";
}

/** The org's labels with the sandbox each runs on, and its latest jobs. */
export const status = internalQuery({
  args: { orgId: v.id("orgs") },
  returns: v.object({
    enabled: v.boolean(),
    runners: v.array(runnerView),
    jobs: v.array(jobView),
  }),
  handler: async (ctx, args) => {
    const runners = await ctx.db
      .query("githubRunners")
      .withIndex("by_orgId_and_label", (q) => q.eq("orgId", args.orgId))
      .collect();
    const jobs = await ctx.db
      .query("githubRunnerJobs")
      .withIndex("by_orgId", (q) => q.eq("orgId", args.orgId))
      .order("desc")
      .take(JOB_LIST_LIMIT);

    return {
      enabled: runnersEnabled(),
      runners: runners.map(view),
      jobs: jobs,
    };
  },
});

export const addRunner = internalMutation({
  args: {
    authId: v.string(),
    orgId: v.id("orgs"),
    accountId: v.id("accounts"),
    label: v.string(),
    sandboxId: v.string(),
  },
  returns: runnerView,
  handler: async (ctx, { authId, ...args }): Promise<RunnerView> => {
    await requireOrgAdmin(ctx, authId, args.orgId);
    if (!runnersEnabled())
      throw new ClientError(
        "GitHub Actions runners are off on this deployment: its operator sets GITHUB_ACTIONS_RUNNERS=true",
        "conflict",
      );
    if (!LABEL.test(args.label))
      throw new ClientError(
        "label must be 1 to 100 letters, digits, '.', '_' or '-'",
      );
    const sandbox = ctx.db.normalizeId("sandboxConfigs", args.sandboxId);
    const record = sandbox ? await ctx.db.get(sandbox) : null;
    if (!record || record.accountId !== args.accountId)
      throw new ClientError("Sandbox not found", "not_found");
    const existing = await ctx.db
      .query("githubRunners")
      .withIndex("by_orgId_and_label", (q) =>
        q.eq("orgId", args.orgId).eq("label", args.label),
      )
      .unique();
    if (existing) await ctx.db.delete(existing._id);
    const id = await ctx.db.insert("githubRunners", {
      ...args,
      createdAt: Date.now(),
    });
    const row = await ctx.db.get(id);
    if (!row) throw new Error("runner row was not written");

    return view(row);
  },
});

export const removeRunner = internalMutation({
  args: { authId: v.string(), orgId: v.id("orgs"), label: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    await requireOrgAdmin(ctx, args.authId, args.orgId);
    const row = await ctx.db
      .query("githubRunners")
      .withIndex("by_orgId_and_label", (q) =>
        q.eq("orgId", args.orgId).eq("label", args.label),
      )
      .unique();
    if (!row) return false;
    await ctx.db.delete(row._id);

    return true;
  },
});

/** A `workflow_job` delivery: a queued job with a mapped label gets a runner. */
export const jobEvent = internalMutation({
  args: { payload: v.string() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    if (!runnersEnabled()) return null;
    const event = JSON.parse(args.payload) as WorkflowJobEvent;
    const job = event.workflow_job;
    const existing = await ctx.db
      .query("githubRunnerJobs")
      .withIndex("by_jobId", (q) => q.eq("jobId", job.id))
      .unique();
    if (existing) {
      if (event.action === "in_progress" && existing.status !== "completed")
        await ctx.db.patch(existing._id, {
          status: "running",
          updatedAt: Date.now(),
        });
      if (event.action === "completed")
        await ctx.db.patch(existing._id, {
          status: "completed",
          ...(job.conclusion ? { conclusion: job.conclusion } : {}),
          updatedAt: Date.now(),
        });

      return null;
    }
    // A public repo's fork can queue a job: it never reaches the account's sandboxes.
    if (event.action !== "queued" || event.repository.private !== true)
      return null;
    const match = await runnerFor(ctx, event.installation.id, job.labels);
    if (!match) return null;
    const now = Date.now();
    const jobRowId = await ctx.db.insert("githubRunnerJobs", {
      orgId: match.orgId,
      accountId: match.accountId,
      installationId: event.installation.id,
      owner: event.repository.owner.login,
      repo: event.repository.name,
      jobId: job.id,
      runId: job.run_id,
      name: job.name,
      label: match.label,
      labels: job.labels,
      status: "queued",
      createdAt: now,
      updatedAt: now,
    });
    await ctx.scheduler.runAfter(0, internal.githubRunners.dispatch, {
      jobRowId: jobRowId,
      sandboxId: match.sandboxId,
    });

    return null;
  },
});

// Mints the job's JIT runner and hands it to core, which runs it once on a fresh sandbox.
export const dispatch = internalAction({
  args: { jobRowId: v.id("githubRunnerJobs"), sandboxId: v.string() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const job = await ctx.runQuery(internal.githubRunners.job, {
      jobRowId: args.jobRowId,
    });
    const app = githubApp();
    if (!job || !app) return null;
    try {
      const token = await installationToken(app, job.installationId);
      const jit = await githubRequest<JitConfig>(
        app,
        token,
        "POST",
        `/repos/${encodeURIComponent(job.owner)}/${encodeURIComponent(job.repo)}/actions/runners/generate-jitconfig`,
        {
          name: `broods-${job.jobId}`,
          runner_group_id: DEFAULT_RUNNER_GROUP,
          labels: job.labels,
          work_folder: "_work",
        },
      );
      await ctx.runMutation(internal.githubRunners.update, {
        jobRowId: args.jobRowId,
        status: "starting",
        runnerId: jit.runner.id,
      });
      const release = await githubRequest<RunnerRelease>(
        app,
        token,
        "GET",
        "/repos/actions/runner/releases/latest",
      );
      const asset = release.assets.find((entry) =>
        RUNNER_ASSET.test(entry.name),
      );
      if (!asset) throw new Error("No Linux x64 runner in the latest release");
      const service = serviceEnv();
      const response = await fetch(`${service.url}/v1/runner-jobs`, {
        method: "POST",
        headers: serviceHeaders(job.accountId, service.secret),
        body: JSON.stringify({
          jobRowId: args.jobRowId,
          accountId: job.accountId,
          sandboxId: args.sandboxId,
          jitConfig: jit.encoded_jit_config,
          runnerUrl: asset.browser_download_url,
        }),
      });
      if (!response.ok)
        throw new Error(
          `Core refused the job (${response.status}): ${(await response.text()).slice(0, 200)}`,
        );
    } catch (err) {
      await ctx.runMutation(internal.githubRunners.finish, {
        jobRowId: args.jobRowId,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    return null;
  },
});

export const job = internalQuery({
  args: { jobRowId: v.id("githubRunnerJobs") },
  returns: v.union(jobView, v.null()),
  handler: async (ctx, args): Promise<Doc<"githubRunnerJobs"> | null> => {
    return await ctx.db.get(args.jobRowId);
  },
});

export const update = internalMutation({
  args: {
    jobRowId: v.id("githubRunnerJobs"),
    status: githubRunnerJobsFields.status,
    runnerId: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const row = await ctx.db.get(args.jobRowId);
    if (row && row.status !== "completed")
      await ctx.db.patch(args.jobRowId, {
        status: args.status,
        ...(args.runnerId !== undefined ? { runnerId: args.runnerId } : {}),
        updatedAt: Date.now(),
      });

    return null;
  },
});

/** Core's word that the runner's sandbox is gone; the runner is deleted from GitHub too. */
export const finish = internalMutation({
  args: {
    jobRowId: v.id("githubRunnerJobs"),
    error: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const row = await ctx.db.get(args.jobRowId);
    if (!row) return null;
    await ctx.db.patch(row._id, {
      status: args.error ? "failed" : "completed",
      ...(args.error ? { error: args.error.slice(0, ERROR_MAX_LENGTH) } : {}),
      updatedAt: Date.now(),
    });
    if (row.runnerId !== undefined)
      await ctx.scheduler.runAfter(0, internal.githubRunners.deleteRunner, {
        installationId: row.installationId,
        owner: row.owner,
        repo: row.repo,
        runnerId: row.runnerId,
      });

    return null;
  },
});

// An ephemeral runner GitHub already dropped answers 404, which is the end state wanted.
export const deleteRunner = internalAction({
  args: {
    installationId: v.number(),
    owner: v.string(),
    repo: v.string(),
    runnerId: v.number(),
  },
  returns: v.null(),
  handler: async (_ctx, args): Promise<null> => {
    const app = githubApp();
    if (!app) return null;
    const token = await installationToken(app, args.installationId);
    await githubRequest(
      app,
      token,
      "DELETE",
      `/repos/${encodeURIComponent(args.owner)}/${encodeURIComponent(args.repo)}/actions/runners/${args.runnerId}`,
    ).catch((): null => null);

    return null;
  },
});

// A label runs the account's sandboxes for anyone who can push a workflow: org admins only.
async function requireOrgAdmin(
  ctx: MutationCtx,
  authId: string,
  orgId: Id<"orgs">,
): Promise<void> {
  const [org, user] = await Promise.all([
    ctx.db.get(orgId),
    userByAuthId(ctx, authId),
  ]);
  if (!org || !user || !(await isOrgAdmin(ctx, org, user)))
    throw new ClientError(
      "Only an org admin changes runner labels",
      "forbidden",
    );
}

async function runnerFor(
  ctx: MutationCtx,
  installationId: number,
  labels: readonly string[],
): Promise<(RunnerView & { orgId: Id<"orgs"> }) | null> {
  const installations = await ctx.db
    .query("githubInstallations")
    .withIndex("by_installationId", (q) =>
      q.eq("installationId", installationId),
    )
    .collect();
  for (const installation of installations)
    for (const label of labels) {
      const runner = await ctx.db
        .query("githubRunners")
        .withIndex("by_orgId_and_label", (q) =>
          q.eq("orgId", installation.orgId).eq("label", label),
        )
        .unique();
      if (runner) return { ...view(runner), orgId: runner.orgId };
    }

  return null;
}

function view(row: Doc<"githubRunners">): RunnerView {
  return {
    label: row.label,
    sandboxId: row.sandboxId,
    accountId: row.accountId,
    createdAt: row.createdAt,
  };
}
