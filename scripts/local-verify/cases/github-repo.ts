import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { BroodsAccountClient } from "../../../packages/broods/src/account.ts";
import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import type { Doc } from "../../../packages/convex/_generated/dataModel.ts";
import { WORKFLOW_PATH } from "../../../packages/convex/model/github.ts";
import {
  startFakeGitHub,
  type FakeGitHub,
  type FakeRepo,
} from "../fake-github.ts";
import {
  adminRun,
  assertStep,
  cliLogin,
  connectMachine,
  convexOutputJson,
  pollUntil,
  type VerifyContext,
} from "../harness.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const CLI = join(REPO_ROOT, "packages", "broods", "src", "cli", "index.ts");
const SDK = join(REPO_ROOT, "packages", "broods", "src", "index.ts");
const USER = { login: "octo", code: "octo-code" };
const USER_INSTALLATION = 101;
const ORG_INSTALLATION = 202;
const MEMBER_INSTALLATION = 303;
const NEW_INSTALLATION = 404;
const ORG_REPO = 9001;

interface Status {
  configured: boolean;
  canConnect: boolean;
  installations: Array<{ installationId: number; login: string }>;
  repo?: {
    fullName: string;
    rootDirectory: string;
    productionBranch: string;
    developmentBranch?: string;
    protectedSecrets: boolean;
    setupPullRequestUrl?: string;
  };
  deploys: Array<{
    branch: string;
    conclusion?: string;
    error?: string;
    status: string;
  }>;
}

/** What every step shares: the stack, the fake and the admin's calls. */
interface Run {
  context: VerifyContext;
  github: FakeGitHub;
  workspace: string;
  /** Runs a dashboard function as the admin, without blocking the fake GitHub. */
  asAdmin: (fn: string, args: Record<string, unknown>) => Promise<unknown>;
  refused: (fn: string, args: Record<string, unknown>) => Promise<void>;
  status: (projectId: string) => Promise<Status>;
}

/** An imported project and the keys GitHub holds for it. */
interface Imported {
  projectId: string;
  slug: string;
  production: string;
  development: string;
}

/**
 * A GitHub repo link end to end against a fake GitHub: connect, import a monorepo (`apps/agents`),
 * seal stage keys and commit the workflow (PR on protected `main`, direct on `dev`), deploy each
 * stage with the real CLI, land `workflow_run` on the dashboard, unlink; also create and uninstall.
 */
export async function githubRepo(context: VerifyContext): Promise<void> {
  const asAdmin = async (
    fn: string,
    args: Record<string, unknown>,
  ): Promise<unknown> => {
    const cli = await context.convexAsync(adminRun(fn, args));
    assertStep(`${fn} answers the admin`, cli.ok, cli.output.slice(-300));

    return convexOutputJson(cli.output);
  };
  const github = startFakeGitHub({
    ...context.github,
    installations: [
      { id: USER_INSTALLATION, login: USER.login, type: "User" },
      { id: ORG_INSTALLATION, login: "acme", type: "Organization" },
      {
        id: MEMBER_INSTALLATION,
        login: "partner",
        type: "Organization",
        role: "member",
      },
    ],
    user: USER,
  });
  const run: Run = {
    context: context,
    github: github,
    workspace: mkdtempSync(join(tmpdir(), "broods-github-")),
    asAdmin: asAdmin,
    refused: async (
      fn: string,
      args: Record<string, unknown>,
    ): Promise<void> => {
      const cli = await context.convexAsync(adminRun(fn, args));
      assertStep(`${fn} is refused`, !cli.ok, cli.output.slice(-300));
    },
    status: async (projectId: string): Promise<Status> =>
      (await asAdmin("github:status", { projectId: projectId })) as Status,
  };
  await asAdmin("user:ensureSynced", {});
  const previous = (await asAdmin(
    "dashboardReads:activeOrg",
    {},
  )) as Doc<"orgs"> | null;
  const orgId = String(
    await asAdmin("org/orgs:create", { name: `github-${context.runId}` }),
  );
  const appEnv = githubAppEnv(context);
  try {
    await setAppEnv(run, appEnv);
    await asAdmin("org/orgs:setActive", { orgId: orgId });
    const provisioned = context.convex(
      adminRun("org/lifecycle:provision", { orgId: orgId }),
    );
    assertStep(
      "the org is provisioned",
      provisioned.ok,
      provisioned.output.slice(-300),
    );
    const imported = await importRepo(run);
    await deployFromRepo(run, imported);
    await actionsRunner(run);
    const created = await createRepo(run);
    await uninstall(run, created);
  } finally {
    github.stop();
    // The fake is gone, so the standing stack must not offer GitHub.
    for (const name of Object.keys(appEnv)) {
      await context.convexAsync(["env", "remove", name]);
    }
    rmSync(run.workspace, { recursive: true, force: true });
    if (previous) await asAdmin("org/orgs:setActive", { orgId: previous._id });
    await asAdmin("org/orgs:remove", { orgId: orgId });
  }
}

// A queued job whose runs-on names a mapped label gets a JIT runner, run once on a fresh
// sandbox of the label's config; the runner is deleted from GitHub when its sandbox is done.
async function actionsRunner(run: Run): Promise<void> {
  const { context, github } = run;
  const token = await cliLogin(context);
  const cli = new BroodsSyncClient({ baseUrl: context.edgeUrl, token: token });
  const account = new BroodsAccountClient({
    baseUrl: context.edgeUrl,
    sessionToken: token,
  });
  const name = `runner-${context.runId}`;
  const { sandboxId } = await account.createSandbox({
    name: name,
    config: {
      provider: "machine",
      permissionMode: "bypass",
      network: { mode: "allow-all" },
    },
  });
  // A machine on the account key serves any caller; a registered one only listed agents.
  const { accountId } = await account.getAccount();
  const rotated = await fetch(
    `${context.edgeUrl}/v1/accounts/${accountId}/rotate-secret`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${context.adminSecret}` },
    },
  );
  const { secret } = (await rotated.json()) as { secret: string };
  const machine = await connectMachine(context, {
    computer: false,
    name: name,
    sandboxId: sandboxId,
    credential: async (): Promise<string> => secret,
  });
  try {
    await cli.githubAddRunner("broods-linux", sandboxId);
    const hook = `${context.configPlaneUrl}/github/webhook`;
    const job = (
      action: string,
      id = 5001,
      labels = ["self-hosted", "broods-linux"],
    ): Record<string, unknown> => ({
      action: action,
      installation: { id: ORG_INSTALLATION },
      repository: { name: "web", private: true, owner: { login: "acme" } },
      workflow_job: {
        id: id,
        run_id: 500,
        name: "build",
        labels: labels,
        conclusion: action === "completed" ? "success" : null,
      },
    });
    await github.deliver(
      hook,
      "workflow_job",
      job("queued", 5000, ["ubuntu-latest"]),
    );
    await github.deliver(hook, "workflow_job", job("queued"));
    const deleted = await pollUntil(
      { initialIntervalMs: 250, maxIntervalMs: 1_000, timeoutMs: 60_000 },
      async (): Promise<true | null> =>
        github.runners.deleted.length > 0 ? true : null,
    );
    const minted = github.runners.minted;
    assertStep(
      "a queued job with a mapped label runs one JIT runner on its sandbox, then the runner goes",
      deleted === true &&
        minted.length === 1 &&
        minted[0]?.labels.includes("broods-linux") === true &&
        github.runners.started.length === 1 &&
        github.runners.started[0] === minted[0].jitConfig &&
        github.runners.deleted[0] === minted[0].id,
      `${JSON.stringify(github.runners)}\n${JSON.stringify((await cli.githubRunners()).jobs)}\n${machine.output().slice(-500)}`,
    );
    await github.deliver(hook, "workflow_job", job("completed"));
    const status = await cli.githubRunners();
    assertStep(
      "broods github runners lists the job, completed",
      status.runners.some((runner) => runner.label === "broods-linux") &&
        status.jobs.length === 1 &&
        status.jobs[0]?.status === "completed" &&
        status.jobs[0].conclusion === "success",
      JSON.stringify(status),
    );
    await cli.githubRemoveRunner("broods-linux");
  } finally {
    await machine.stop();
  }
}

// Connect the App, scan acme/web for broods/, and link it.
async function importRepo(run: Run): Promise<Imported> {
  const { projectId, slug } = await newProject(run, "gh-import");
  await connect(run, projectId);
  await scan(run, projectId);

  return await link(run, projectId, slug);
}

// Connect signs in and keeps the accounts that have the App, then installs it on a new one.
async function connect(run: Run, projectId: string): Promise<void> {
  const { context, github, asAdmin } = run;
  github.addRepo({
    id: ORG_REPO,
    fullName: "acme/web",
    installationId: ORG_INSTALLATION,
    protectedBranches: ["main"],
    files: {
      "bun.lock": "{}\n",
      "package.json": '{ "name": "web", "private": true }\n',
      "apps/agents/broods/index.ts": agentSource("imported-agent"),
      "apps/agents/broods/_generated/api.ts": "export {};\n",
      "node_modules/pkg/broods/index.ts": "export {};\n",
    },
  });
  const fresh = await run.status(projectId);
  assertStep(
    "an org admin sees GitHub configured with nothing connected",
    fresh.configured && fresh.canConnect && fresh.installations.length === 0,
    JSON.stringify(fresh),
  );

  // A return path a URL parser resolves to another origin is dropped.
  const signIn = (await asAdmin("github:begin", {
    returnTo: "/\\evil.example/x",
  })) as { url: string };
  const state = new URL(signIn.url).searchParams.get("state") ?? "";
  assertStep(
    "connect signs the user in to GitHub",
    new URL(signIn.url).pathname === "/login/oauth/authorize" &&
      state.length > 0,
    signIn.url,
  );
  const finished = (await context.measure(
    "finish the GitHub sign-in",
    async () => asAdmin("github:finish", { state: state, code: USER.code }),
  )) as { returnTo?: string; installUrl?: string };
  assertStep(
    "a return path to another origin is not kept",
    finished.returnTo === undefined && finished.installUrl === undefined,
    JSON.stringify(finished),
  );
  // The user only belongs to partner, whose App token would reach every partner repo.
  const connected = (await run.status(projectId)).installations;
  assertStep(
    "the accounts that already have the App and the user administers are connected",
    connected.length === 2 &&
      !connected.some((i) => i.installationId === MEMBER_INSTALLATION),
    JSON.stringify(connected),
  );
  await run.refused("github:finish", { state: state, code: USER.code });

  // Nothing new to connect: the sign-in goes on to the App's install page, which never loops.
  const again = (await asAdmin("github:begin", {})) as { url: string };
  const more = (await asAdmin("github:finish", {
    state: new URL(again.url).searchParams.get("state") ?? "",
    code: USER.code,
  })) as { installUrl?: string };
  const install = new URL(more.installUrl ?? "https://invalid");
  assertStep(
    "a sign-in with no new account opens the App's install page",
    install.pathname === `/apps/${context.github.slug}/installations/new` &&
      (install.searchParams.get("state") ?? "").length > 0,
    JSON.stringify(more),
  );
  github.installations.set(NEW_INSTALLATION, {
    id: NEW_INSTALLATION,
    login: "newco",
    type: "Organization",
  });
  const installed = (await asAdmin("github:finish", {
    state: install.searchParams.get("state") ?? "",
    code: USER.code,
    installationId: NEW_INSTALLATION,
  })) as { installUrl?: string };
  const all = (await run.status(projectId)).installations;
  assertStep(
    "an install connects the new account and returns to the dashboard",
    installed.installUrl === undefined &&
      all.some((i) => i.installationId === NEW_INSTALLATION),
    JSON.stringify({ installed: installed, all: all }),
  );
}

// The import list, then where broods/ sits in the picked repo.
async function scan(run: Run, projectId: string): Promise<void> {
  const { context, asAdmin } = run;
  const repos = (await context.measure("list the importable repos", async () =>
    asAdmin("github:listRepos", { projectId: projectId }),
  )) as Array<{ fullName: string }>;
  assertStep(
    "the import list holds the org's repo",
    repos.some((repo) => repo.fullName === "acme/web"),
    JSON.stringify(repos),
  );
  const { roots } = (await asAdmin("github:inspectRepo", {
    projectId: projectId,
    installationId: ORG_INSTALLATION,
    repoId: ORG_REPO,
  })) as { roots: Array<Record<string, string>> };
  assertStep(
    "the scan finds broods/ in apps/agents, installed with bun from the root",
    roots.length === 1 &&
      roots[0]?.rootDirectory === "apps/agents" &&
      roots[0]?.installDirectory === "" &&
      roots[0]?.manager === "bun",
    JSON.stringify(roots),
  );
  await run.refused("github:inspectRepo", {
    projectId: projectId,
    installationId: 999,
    repoId: ORG_REPO,
  });
}

// The link: secrets, the dev branch, and the workflow (a PR on the protected main).
async function link(
  run: Run,
  projectId: string,
  slug: string,
): Promise<Imported> {
  const { context, github, asAdmin } = run;
  // One branch for both stages, or a folder with no broods/, is refused.
  for (const target of [
    {
      rootDirectory: "apps/agents",
      productionBranch: "main",
      developmentBranch: "main",
    },
    { rootDirectory: "apps/missing" },
  ]) {
    await run.refused("github:linkRepo", {
      projectId: projectId,
      target: {
        installationId: ORG_INSTALLATION,
        repoId: ORG_REPO,
        baseUrl: context.edgeUrl,
        ...target,
      },
    });
  }
  // A link that fails on GitHub after minting takes back the Production stage it added.
  await run.refused("github:linkRepo", {
    projectId: projectId,
    target: {
      installationId: ORG_INSTALLATION,
      repoId: ORG_REPO,
      baseUrl: context.edgeUrl,
      rootDirectory: "apps/agents",
      productionBranch: "no-such-branch",
    },
  });
  const stages = (await asAdmin("dashboardReads:stages", {
    projectId: projectId,
  })) as Array<{ kind: string }>;
  assertStep(
    "a failed link leaves no Production stage behind",
    !stages.some((stage) => stage.kind === "production"),
    JSON.stringify(stages.map((stage) => stage.kind)),
  );
  // Those refusals released their claim on the repo, so the real link goes
  // through. Naming main for Production adds that stage to the project.
  const linked = (await context.measure("link the repo", async () =>
    asAdmin("github:linkRepo", {
      projectId: projectId,
      target: {
        installationId: ORG_INSTALLATION,
        repoId: ORG_REPO,
        rootDirectory: "apps/agents",
        baseUrl: context.edgeUrl,
        productionBranch: "main",
      },
    }),
  )) as NonNullable<Status["repo"]>;
  assertStep(
    "the protected main gets the workflow through a PR",
    linked.setupPullRequestUrl === "https://github.com/acme/web/pull/1" &&
      github.filesAt(ORG_REPO, "main")?.has(WORKFLOW_PATH) === false,
    JSON.stringify(linked),
  );
  const workflow = github.filesAt(ORG_REPO, "dev")?.get(WORKFLOW_PATH) ?? "";
  const expected = [
    'branches: ["main", "dev"]',
    'working-directory: "apps/agents"',
    "bunx broods deploy",
    `BROODS_PROJECT: "${slug}"`,
    `BROODS_BASE_URL: "${context.edgeUrl}"`,
  ];
  assertStep(
    "dev gets the workflow directly, the same one the PR carries",
    expected.every((line) => workflow.includes(line)) &&
      github
        .filesAt(ORG_REPO, "broods/deploy-workflow-main")
        ?.get(WORKFLOW_PATH) === workflow,
    workflow,
  );
  const { production, development } = sealedKeys(github, linked, workflow);

  return {
    projectId: projectId,
    slug: slug,
    production: production,
    development: development,
  };
}

// What GitHub Actions runs on a push to dev and to main, then its webhook, then an unlink.
async function deployFromRepo(run: Run, imported: Imported): Promise<void> {
  const { context, github } = run;
  const { slug, production, development } = imported;
  const checkout = join(run.workspace, "acme-web");
  writeFiles(checkout, github.filesAt(ORG_REPO, "dev"));
  const agents = join(checkout, "apps", "agents");
  const dev = deploy(context, agents, slug, "development", development);
  assertStep("dev's key deploys Development", dev.ok, dev.output);
  const manifest = await new BroodsSyncClient({
    baseUrl: context.edgeUrl,
    token: development,
  }).getManifest(slug, "development");
  const names = manifest?.manifest.resources.map((resource) => resource.name);
  assertStep(
    "Development holds the repo's agent",
    names?.includes("imported-agent") === true,
    JSON.stringify(names),
  );
  const crossed = deploy(context, agents, slug, "production", development);
  assertStep("dev's key cannot deploy Production", !crossed.ok, crossed.output);
  const prod = deploy(context, agents, slug, "production", production);
  assertStep("main's key deploys Production", prod.ok, prod.output);

  const hook = `${context.configPlaneUrl}/github/webhook`;
  const wrongSecret = await github.deliver(
    hook,
    "workflow_run",
    workflowRun(2, "success"),
    "wrong-secret",
  );
  const unsigned = await fetch(hook, {
    method: "POST",
    headers: { "X-GitHub-Event": "workflow_run" },
    body: JSON.stringify(workflowRun(2, "success")),
  });
  assertStep(
    "a delivery signed with the wrong secret, or not signed, is refused",
    wrongSecret === 401 && unsigned.status === 401,
    `${wrongSecret} ${unsigned.status}`,
  );
  const signed = await github.deliver(
    hook,
    "workflow_run",
    workflowRun(2, "success"),
  );
  assertStep("a signed workflow_run is accepted", signed === 204, `${signed}`);
  // An older run's event arriving late must not replace the newer result.
  await github.deliver(hook, "workflow_run", workflowRun(1, null));
  const deploys = (await run.status(imported.projectId)).deploys;
  assertStep(
    "the dashboard shows dev's latest run",
    deploys.length === 1 &&
      deploys[0]?.branch === "dev" &&
      deploys[0]?.conclusion === "success",
    JSON.stringify(deploys),
  );
  // A late in-progress event for that finished attempt changes nothing; a rerun does.
  await github.deliver(hook, "workflow_run", workflowRun(2, null));
  const late = (await run.status(imported.projectId)).deploys[0];
  await github.deliver(hook, "workflow_run", workflowRun(2, null, 2));
  const rerun = (await run.status(imported.projectId)).deploys[0];
  assertStep(
    "a late event keeps the finished result, a rerun shows as deploying",
    late?.conclusion === "success" && rerun?.status === "in_progress",
    JSON.stringify({ late: late, rerun: rerun }),
  );

  await dockEdits(run, imported.projectId);

  // A failed run carries the error its log printed, as a hosted build would show it.
  await github.deliver(hook, "workflow_run", workflowRun(3, "failure"));
  const failed = (await run.status(imported.projectId)).deploys[0];
  assertStep(
    "a failed run records the error its log printed",
    failed?.error === "Error: defineMcp needs a url or a handler",
    JSON.stringify(failed),
  );

  const target = {
    installationId: ORG_INSTALLATION,
    repoId: ORG_REPO,
    rootDirectory: "apps/agents",
    baseUrl: context.edgeUrl,
  };
  // A second project cannot take over the repo's one workflow and its keys.
  const other = await newProject(run, "gh-dupe");
  await run.refused("github:linkRepo", {
    projectId: other.projectId,
    target: target,
  });
  await run.asAdmin("github:unlinkRepo", { projectId: imported.projectId });
  const revoked = deploy(context, agents, slug, "development", development);
  const after = await run.status(imported.projectId);
  assertStep(
    "unlinking revokes the keys and clears the link and its runs",
    !revoked.ok && after.repo === undefined && after.deploys.length === 0,
    revoked.output,
  );

  await linkFromCli(run);
}

// The dock's Apply: each edit is one commit on dev, and a null content deletes the file.
async function dockEdits(run: Run, projectId: string): Promise<void> {
  const { github } = run;
  const stages = (await run.asAdmin("dashboardReads:stages", {
    projectId: projectId,
  })) as Array<{ _id: string; kind: string }>;
  const stageId = stages.find((stage) => stage.kind === "development")?._id;
  const apply = async (
    files: Array<{ content: string | null; path: string }>,
  ): Promise<void> => {
    const read = (await run.asAdmin("agentDock:repoFiles", {
      projectId: projectId,
      stageId: stageId,
    })) as { baseSha: string };
    await run.asAdmin("agentDock:commitChange", {
      baseSha: read.baseSha,
      branch: "dev",
      files: files,
      fullName: "acme/web",
      message: "Dock edit",
      projectId: projectId,
      stageId: stageId,
    });
  };
  const notes = "apps/agents/broods/notes.ts";
  const tools = "apps/agents/broods/tools.ts";
  await apply([{ content: "export {};\n", path: notes }]);
  const before = github.repos.get(ORG_REPO)?.branches.get("dev");
  await apply([
    { content: null, path: notes },
    { content: "export {};\n", path: tools },
  ]);
  const files = github.filesAt(ORG_REPO, "dev");
  assertStep(
    "a dock edit deletes a file and writes another in one commit",
    files?.has(notes) === false &&
      files.has(tools) &&
      github.repos.get(ORG_REPO)?.branches.get("dev") !== before,
    JSON.stringify([...(files?.keys() ?? [])]),
  );
}

// `broods github link` with no branches and no Production stage: main deploys Development.
async function linkFromCli(run: Run): Promise<void> {
  const { context, github } = run;
  const { slug } = await newProject(run, "gh-cli");
  const cli = new BroodsSyncClient({
    baseUrl: context.edgeUrl,
    token: await cliLogin(run.context),
  });
  const repos = await cli.githubRepos(slug);
  assertStep(
    "broods github repos lists the org's repo through the edge",
    repos.some((entry) => entry.fullName === "acme/web"),
    JSON.stringify(repos),
  );
  const linked = await context.measure("broods github link", async () =>
    cli.githubLink(slug, { repo: "acme/web", baseUrl: context.edgeUrl }),
  );
  const repo = github.repos.get(ORG_REPO);
  const workflow =
    github
      .filesAt(ORG_REPO, "broods/deploy-workflow-main")
      ?.get(WORKFLOW_PATH) ?? "";
  assertStep(
    "a CLI link to a project with no Production finds the one broods/ and deploys main to Development",
    linked.productionBranch === undefined &&
      linked.developmentBranch === "main" &&
      linked.rootDirectory === "apps/agents" &&
      workflow.includes('branches: ["main"]') &&
      workflow.includes("BROODS_STAGE: ${{ 'development' }}"),
    workflow,
  );
  assertStep(
    "the relink leaves only main in the Development environment",
    deployBranches(repo, "broods-development") === "main",
    deployBranches(repo, "broods-development"),
  );
  // Linking the same repo again remaps it in place: new keys, the old one revoked.
  const firstKey = repo?.secrets.get("broods-development/BROODS_TOKEN") ?? "";
  const remapped = await cli.githubLink(slug, {
    repo: "acme/web",
    baseUrl: context.edgeUrl,
    productionBranch: "main",
    developmentBranch: "dev",
  });
  const oldKey = await new BroodsSyncClient({
    baseUrl: context.edgeUrl,
    token: firstKey,
  })
    .getManifest(slug, "development")
    .then(
      () => "accepted",
      (error: unknown) => String(error),
    );
  assertStep(
    "linking the linked repo again moves its branches and revokes the old key",
    remapped.productionBranch === "main" &&
      remapped.developmentBranch === "dev" &&
      deployBranches(repo, "broods-development") === "dev" &&
      repo?.secrets.get("broods-development/BROODS_TOKEN") !== firstKey &&
      oldKey !== "accepted",
    oldKey,
  );
  // Dropping dev from the mapping rewrites its workflow, so a push there deploys nothing.
  await cli.githubLink(slug, {
    repo: "acme/web",
    baseUrl: context.edgeUrl,
    productionBranch: "main",
    developmentBranch: "staging",
  });
  const devWorkflow = github.filesAt(ORG_REPO, "dev")?.get(WORKFLOW_PATH) ?? "";
  assertStep(
    "a branch the remap dropped no longer runs the deploy",
    devWorkflow.includes('branches: ["main", "staging"]') &&
      !devWorkflow.includes("== 'dev'"),
    devWorkflow,
  );
  const status = await cli.githubStatus(slug);
  await cli.githubUnlink(slug);
  assertStep(
    "broods github status shows the link, and unlink clears it",
    status.repo?.developmentBranch === "staging" &&
      (await cli.githubStatus(slug)).repo === undefined,
    JSON.stringify(status.repo),
  );
}

// A new repo under the user's account, created with their token; answers its project.
async function createRepo(run: Run): Promise<string> {
  const { context, github, asAdmin } = run;
  const { projectId, slug } = await newProject(run, "gh-new");
  const name = `agents-${context.runId}`;
  const begun = (await asAdmin("github:begin", {
    createRepo: {
      projectId: projectId,
      owner: USER.login,
      name: name,
      private: true,
      baseUrl: context.edgeUrl,
    },
  })) as { url: string };
  const url = new URL(begun.url);
  assertStep(
    "creating a repo signs the user in first",
    url.pathname === "/login/oauth/authorize" &&
      url.searchParams.get("client_id") === context.github.clientId,
    begun.url,
  );
  const finished = (await context.measure("create the repo", async () =>
    asAdmin("github:finish", {
      state: url.searchParams.get("state") ?? "",
      code: USER.code,
    }),
  )) as { projectId?: string };
  const created = [...github.repos.values()].find(
    (repo) => repo.fullName === `${USER.login}/${name}`,
  );
  assertStep(
    "the repo is created and given to the user's installation",
    finished.projectId === projectId &&
      created?.installationId === USER_INSTALLATION,
    JSON.stringify({
      finished: finished,
      installation: created?.installationId,
    }),
  );
  const main = github.filesAt(created.id, "main");
  const files = [...(main?.keys() ?? [])].sort();
  assertStep(
    "main holds the starter broods/ and the workflow, with no dev branch since there is no Production",
    ["README.md", "broods/index.ts", WORKFLOW_PATH].every((file) =>
      files.includes(file),
    ) && github.filesAt(created.id, "dev") === null,
    JSON.stringify(files),
  );
  const status = await run.status(projectId);
  assertStep(
    "without environments the keys fall back to repo secrets, set before the workflow lands",
    created.secrets.size === 1 &&
      // The starter commit carries no workflow, so only the pushes after it run one.
      created.secretsAtPush.slice(1).every((count) => count === 1) &&
      status.repo?.protectedSecrets === false &&
      !(main?.get(WORKFLOW_PATH) ?? "").includes("environment:"),
    JSON.stringify({ pushes: created.secretsAtPush, status: status }),
  );
  assertStep(
    "the project is linked to the new repo",
    status.repo?.fullName === `${USER.login}/${name}` &&
      status.repo.developmentBranch === "main" &&
      status.repo.productionBranch === undefined,
    JSON.stringify(status),
  );
  const checkout = join(run.workspace, name);
  writeFiles(checkout, main);
  const token = created.secrets.get("BROODS_DEVELOPMENT_TOKEN") ?? "";
  const first = deploy(context, checkout, slug, "development", token);
  assertStep("the starter deploys green", first.ok, first.output);

  return projectId;
}

// Uninstalling from GitHub unlinks that account's repos and forgets it.
async function uninstall(run: Run, projectId: string): Promise<void> {
  const { context, github } = run;
  assertStep(
    "the new repo's project is linked through the user's installation",
    (await run.status(projectId)).repo !== undefined,
    "unlinked",
  );
  await github.deliver(
    `${context.configPlaneUrl}/github/webhook`,
    "installation",
    { action: "deleted", installation: { id: USER_INSTALLATION } },
  );
  const after = await run.status(projectId);
  assertStep(
    "uninstalling the App unlinks its repos and forgets the account",
    after.repo === undefined &&
      !after.installations.some(
        (i) => i.installationId === USER_INSTALLATION,
      ) &&
      after.installations.some((i) => i.installationId === ORG_INSTALLATION),
    JSON.stringify(after),
  );
}

function agentSource(name: string): string {
  return [
    `import { defineAgent } from ${JSON.stringify(SDK)};`,
    "",
    "export const agent = defineAgent({",
    `  name: ${JSON.stringify(name)},`,
    '  model: { provider: "anthropic", modelId: "claude-haiku-5-5" },',
    '  agent: { system: "Reply OK." },',
    "});",
    "",
  ].join("\n");
}

// The step the workflow runs: `broods deploy --stage <stage> --prune` with that stage's secret.
function deploy(
  context: VerifyContext,
  cwd: string,
  project: string,
  stage: string,
  token: string,
): { ok: boolean; output: string } {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("BROODS_")),
  );
  const result = spawnSync(
    "bun",
    [CLI, "deploy", "--stage", stage, "--prune"],
    {
      cwd: cwd,
      encoding: "utf8",
      env: {
        ...env,
        BROODS_BASE_URL: context.edgeUrl,
        BROODS_PROJECT: project,
        BROODS_TOKEN: token,
        NO_COLOR: "1",
      },
    },
  );

  return {
    ok: result.status === 0,
    output: `${result.stdout}${result.stderr}`.slice(-600),
  };
}

// The branches an environment lets deploy, joined.
function deployBranches(
  repo: FakeRepo | undefined,
  environment: string,
): string {
  return [...(repo?.environments?.get(environment)?.values() ?? [])].join();
}

// The Broods GitHub App env Convex reads, pointed at the fake this case serves.
// One line per var in the env file, so the PEM's newlines go in escaped.
function githubAppEnv(context: VerifyContext): Record<string, string> {
  const github = `http://host.docker.internal:${context.github.port}`;

  return {
    GITHUB_ACTIONS_RUNNERS: "true",
    GITHUB_API_URL: github,
    GITHUB_APP_CLIENT_ID: context.github.clientId,
    GITHUB_APP_CLIENT_SECRET: context.github.clientSecret,
    GITHUB_APP_ID: context.github.appId,
    GITHUB_APP_PRIVATE_KEY: context.github.privateKey.replace(/\n/g, "\\n"),
    GITHUB_APP_SLUG: context.github.slug,
    GITHUB_APP_WEBHOOK_SECRET: context.github.webhookSecret,
    GITHUB_WEB_URL: github,
  };
}

async function newProject(
  run: Run,
  prefix: string,
): Promise<{ projectId: string; slug: string }> {
  const projectId = String(
    await run.asAdmin("project:create", {
      name: `${prefix}-${run.context.runId}`,
    }),
  );
  const project = (await run.asAdmin("dashboardReads:projectById", {
    projectId: projectId,
  })) as {
    slug: string;
  };

  return { projectId: projectId, slug: project.slug };
}

// The keys Broods sealed for acme/web, after checking each sits in its branch's environment.
function sealedKeys(
  github: FakeGitHub,
  linked: NonNullable<Status["repo"]>,
  workflow: string,
): { production: string; development: string } {
  const repo = github.repos.get(ORG_REPO);
  const production = repo?.secrets.get("broods-production/BROODS_TOKEN") ?? "";
  const development =
    repo?.secrets.get("broods-development/BROODS_TOKEN") ?? "";
  assertStep(
    "each stage's key sits in an environment only its branch may use",
    production.startsWith("bpdk_") &&
      development.startsWith("bpdk_") &&
      production !== development &&
      repo?.secrets.size === 2 &&
      deployBranches(repo, "broods-production") === "main" &&
      deployBranches(repo, "broods-development") === "dev" &&
      linked.protectedSecrets &&
      workflow.includes("BROODS_TOKEN: ${{ secrets.BROODS_TOKEN }}"),
    JSON.stringify([...(repo?.secrets.keys() ?? [])]),
  );

  return { production: production, development: development };
}

async function setAppEnv(run: Run, env: Record<string, string>): Promise<void> {
  const file = join(run.workspace, "github.env");
  writeFileSync(
    file,
    Object.entries(env)
      .map(([name, value]) => `${name}=${value}`)
      .join("\n"),
    { mode: 0o600 },
  );
  const cli = await run.context.convexAsync([
    "env",
    "set",
    "--from-file",
    file,
    "--force",
  ]);
  assertStep(
    "the fake GitHub App is configured",
    cli.ok,
    cli.output.slice(-300),
  );
}

function workflowRun(
  id: number,
  conclusion: string | null,
  attempt = 1,
): unknown {
  return {
    action: conclusion ? "completed" : "in_progress",
    installation: { id: ORG_INSTALLATION },
    repository: { id: ORG_REPO, full_name: "acme/web" },
    workflow_run: {
      id: id,
      run_attempt: attempt,
      path: WORKFLOW_PATH,
      head_branch: "dev",
      head_sha: "abc123",
      status: conclusion ? "completed" : "in_progress",
      conclusion: conclusion,
      html_url: `https://github.com/acme/web/actions/runs/${id}`,
    },
  };
}

function writeFiles(root: string, files: Map<string, string> | null): void {
  for (const [path, content] of files ?? []) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}
