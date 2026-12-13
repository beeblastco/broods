/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");
const INSTALLATION = 42;

afterEach((): void => {
  vi.unstubAllEnvs();
});

function workflowJob(
  action: string,
  labels: string[],
  conclusion?: string,
): string {
  return JSON.stringify({
    action: action,
    installation: { id: INSTALLATION },
    repository: { name: "web", private: true, owner: { login: "acme" } },
    workflow_job: {
      id: 7,
      run_id: 70,
      name: "build",
      labels: labels,
      conclusion: conclusion ?? null,
    },
  });
}

// Only an org admin maps a label, to a sandbox of the org's account; a private repo's queued job
// with that label gets one job row, and GitHub's later events move its status.
test("runner labels and the jobs they take", async (): Promise<void> => {
  vi.stubEnv("GITHUB_ACTIONS_RUNNERS", "true");
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const orgId = await ctx.db.insert("orgs", {
      name: "acme",
      slug: "acme",
      ownerAuthId: "owner",
      plan: "free",
      createdAt: 1,
    });
    for (const authId of ["owner", "stranger"])
      await ctx.db.insert("users", {
        authId: authId,
        email: `${authId}@example.com`,
        name: authId,
        plan: "free",
      });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "acme",
      secretHash: "hash",
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    });
    await ctx.db.insert("githubInstallations", {
      orgId: orgId,
      installationId: INSTALLATION,
      login: "acme",
      accountType: "Organization",
      updatedAt: 1,
    });
    const sandboxId = await ctx.db.insert("sandboxConfigs", {
      accountId: accountId,
      name: "ci",
      createdAt: 1,
      updatedAt: 1,
    });

    return { orgId: orgId, accountId: accountId, sandboxId: sandboxId };
  });
  const add = (authId: string, sandboxId: string) =>
    t.mutation(internal.githubRunners.addRunner, {
      authId: authId,
      orgId: ids.orgId,
      accountId: ids.accountId,
      label: "broods-linux",
      sandboxId: sandboxId,
    });
  await expect(add("stranger", ids.sandboxId)).rejects.toThrow("org admin");
  await expect(add("owner", "missing")).rejects.toThrow("Sandbox not found");
  await add("owner", ids.sandboxId);

  await t.mutation(internal.githubRunners.jobEvent, {
    payload: workflowJob("queued", ["self-hosted", "ubuntu-latest"]),
  });
  const fromPublic = JSON.parse(workflowJob("queued", ["broods-linux"])) as {
    repository: { private: boolean };
  };
  fromPublic.repository.private = false;
  await t.mutation(internal.githubRunners.jobEvent, {
    payload: JSON.stringify(fromPublic),
  });
  expect(
    (await t.query(internal.githubRunners.status, { orgId: ids.orgId })).jobs,
  ).toEqual([]);

  vi.useFakeTimers();
  await t.mutation(internal.githubRunners.jobEvent, {
    payload: workflowJob("queued", ["self-hosted", "broods-linux"]),
  });
  await t.mutation(internal.githubRunners.jobEvent, {
    payload: workflowJob("queued", ["self-hosted", "broods-linux"]),
  });
  const queued = await t.query(internal.githubRunners.status, {
    orgId: ids.orgId,
  });
  expect(queued.jobs.map((job) => [job.jobId, job.label, job.status])).toEqual([
    [7, "broods-linux", "queued"],
  ]);
  await t.mutation(internal.githubRunners.jobEvent, {
    payload: workflowJob(
      "completed",
      ["self-hosted", "broods-linux"],
      "success",
    ),
  });
  const done = await t.query(internal.githubRunners.status, {
    orgId: ids.orgId,
  });
  expect(done.jobs[0]?.status).toBe("completed");
  expect(done.jobs[0]?.conclusion).toBe("success");
  vi.useRealTimers();
});

test("runners are off unless the operator turns them on", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  await t.mutation(internal.githubRunners.jobEvent, {
    payload: workflowJob("queued", ["broods-linux"]),
  });
  const rows = await t.run(
    async (ctx) => await ctx.db.query("githubRunnerJobs").collect(),
  );
  expect(rows).toEqual([]);
});
