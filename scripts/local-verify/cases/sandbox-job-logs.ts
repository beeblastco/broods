import { existsSync } from "node:fs";
import { join } from "node:path";

import { configScopedKey } from "../../../apps/core/src/harness/sandbox/utils.ts";
import { isolatedWorkspaceNamespace } from "../../../apps/core/src/shared/workspaces.ts";
import type { ObservabilityLogEntry } from "../../../packages/broods/src/observability-contracts.ts";
import { fetchObservabilityLogs } from "../../../packages/broods/src/observability-client.ts";
import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import { sealObservabilityTicket } from "../../../packages/convex/model/observabilityTicket.ts";
import { workspaceNamespace } from "../../../packages/convex/model/workspaceRules.ts";
import { fakeModelAsks } from "../fake-model.ts";
import {
  RESOURCES,
  startFakeWorkdir,
  type FakeWorkdir,
} from "../fake-workdir.ts";
import {
  API_SCOPE_MARKER,
  assertStep,
  convexResult,
  mountsUnder,
  pollUntil,
  runToTerminal,
  type VerifyContext,
} from "../harness.ts";

const SECRET = "sk-verify-job-log-secret";

interface JobRow {
  error?: string;
  handback?: string;
  resultId: string;
  status: string;
}

interface MachineRow {
  sandboxConfigId?: string;
  specs: { memoryMb: number; vcpu: number };
  specsVerified?: boolean;
}

// Core follows a background job in a mounted workspace, on a sandbox that cannot call back. What
// readers of the logs see needs a Loki: `up` with OTEL_EXPORTER_OTLP_ENDPOINT at its /otlp, and
// LOKI_URL at the same one for both `up` and `verify`.
export async function sandboxJobLogs(context: VerifyContext): Promise<void> {
  const workdir = startFakeWorkdir(
    context.workdirPort,
    context.fileSystem.bin,
    () => mountsUnder(workdir.root),
  );
  workdir.offline = true;
  try {
    await jobLogs(context, workdir);
  } finally {
    workdir.stop();
  }
}

async function jobLogs(
  context: VerifyContext,
  workdir: FakeWorkdir,
): Promise<void> {
  const release = join(workdir.root, "release-job");
  const hasLoki = Boolean(process.env.LOKI_URL);
  if (!hasLoki) console.log("  skip reading the shipped lines (set LOKI_URL)");
  const project = `job-logs-${context.runId}`;
  const sync = new BroodsSyncClient({
    baseUrl: context.edgeUrl,
    token: context.accountSecret,
  });
  await sync.setEnv(project, "development", "JOB_TOKEN", SECRET);
  const deploy = (root: string): ReturnType<typeof sync.putManifest> =>
    sync.putManifest(
      {
        version: 1,
        project: project,
        stage: "development",
        resources: [
          {
            kind: "sandbox",
            name: "box",
            config: {
              provider: "sandbox",
              persistent: true,
              permissionMode: "bypass",
              network: { mode: "deny-all" },
              envVars: { JOB_TOKEN: "${JOB_TOKEN}" },
              options: { workspaceRoot: join(workdir.root, root) },
            },
          },
          { kind: "workspace", name: "files", config: {} },
          {
            kind: "agent",
            name: "builder",
            config: {
              ...context.fakeModel,
              agent: { system: "Run what you are given." },
              sandboxes: ["box"],
              workspaces: [
                { name: "files", workspaceId: "files", sandbox: "box" },
              ],
            },
          },
        ],
      },
      true,
    );
  const deployed = await deploy("made");
  const agentId = deployed.ids.agents.builder ?? "";
  const { deployment } = deployed;
  const read = async (stage: string): Promise<ObservabilityLogEntry[]> => {
    const ticket = await sealObservabilityTicket(
      {
        accountId: deployment?.accountId ?? "",
        endpointId: deployment?.endpointId ?? "",
        projectSlug: deployment?.projectSlug ?? project,
        stageSlug: stage,
        expiresAt: Date.now() + 60_000,
      },
      context.stageTicketSecret,
    );

    return await fetchObservabilityLogs(
      {
        baseUrl: context.edgeUrl,
        credential: async (): Promise<string> => ticket,
        project: deployment?.projectSlug ?? project,
        stage: stage,
      },
      { limit: 200, allSandboxes: true },
    );
  };

  const { accountId } = await context.account.getAccount();
  const conversation = `acct:${accountId}:agent:${agentId}${API_SCOPE_MARKER}`;
  const bash = async (
    name: string,
    input: { command: string; background?: boolean },
  ): Promise<JobRow | undefined> => {
    await runToTerminal(context, {
      agentId: agentId,
      conversationKey: `${project}-${name}`,
      eventId: `${project}-${name}`,
      text: fakeModelAsks("bash", input),
    });
    const rows = convexResult(
      context,
      "runtime:listPendingAsyncToolResults",
      {
        conversationKey: `${conversation}${project}-${name}`,
        toolName: "bash",
      },
      "find the job's row",
    ) as JobRow[];

    return rows[0];
  };
  const settledRow = async (resultId: string): Promise<JobRow | null> =>
    await pollUntil(
      { initialIntervalMs: 500, maxIntervalMs: 1_000, timeoutMs: 90_000 },
      async (): Promise<JobRow | null> => {
        const row = convexResult(
          context,
          "runtime:getAsyncToolResult",
          { resultId: resultId },
          "read the job's row",
        ) as JobRow | null;

        return row && row.status !== "processing" && row.handback === "stored"
          ? row
          : null;
      },
    );

  // The machine keeps the folder it was made with, wherever a changed config would look.
  await bash("make", { command: "echo made > made.txt" });
  const machine = await pollUntil(
    { initialIntervalMs: 250, maxIntervalMs: 500, timeoutMs: 10_000 },
    async (): Promise<MachineRow | null> => {
      const machines = convexResult(
        context,
        "sandbox/instances:listForAccount",
        { accountId: accountId },
        "read the machine's row",
      ) as MachineRow[];

      return (
        machines.find(
          (one) => one.sandboxConfigId === deployed.ids.sandboxes.box,
        ) ?? null
      );
    },
  );
  assertStep(
    "a machine with no size set is billed at the size its host gave",
    machine?.specsVerified === true &&
      machine.specs.vcpu === Number.parseFloat(RESOURCES.cpu) &&
      machine.specs.memoryMb === RESOURCES.memory_mb,
    JSON.stringify(machine),
  );
  await deploy("moved");
  const command = [
    "echo kept > kept.txt",
    "echo first line",
    "sleep 4",
    'echo "token $JOB_TOKEN"',
    `until [ -e ${release} ]; do sleep 0.2; done`,
    "echo last line",
    "exit 3",
  ].join("; ");
  const job = await bash("job", {
    command: command,
    background: true,
  });
  assertStep(
    "the turn ended with its job still running",
    job?.status === "processing",
    JSON.stringify(job),
  );

  const texts = (rows: ObservabilityLogEntry[]): string[] =>
    rows.map((row) => row.message);
  if (hasLoki) {
    const live = await context.measure(
      "first output line readable while the job runs",
      () =>
        pollUntil(
          { initialIntervalMs: 250, maxIntervalMs: 500, timeoutMs: 10_000 },
          async (): Promise<string[] | null> => {
            const rows = texts(await read("development"));

            return rows.includes("first line") ? rows : null;
          },
        ),
    );
    assertStep(
      "a job's output is readable before it ends",
      live !== null && !live.includes("last line"),
      JSON.stringify(live),
    );
  }

  setStates(workdir, "stopped");
  const checked = await pollUntil(
    { initialIntervalMs: 250, maxIntervalMs: 500, timeoutMs: 30_000 },
    async (): Promise<true | null> => (workdir.pausedChecks > 0 ? true : null),
  );
  // A resume would follow the check at once.
  await Bun.sleep(1_000);
  assertStep(
    "watching a paused machine does not wake it",
    checked === true && workdir.resumes === 0,
    JSON.stringify({ checked: checked, resumes: workdir.resumes }),
  );
  setStates(workdir, "running");
  await Bun.write(release, "");

  const settled = await context.measure("job settled with no network", () =>
    settledRow(job!.resultId),
  );
  assertStep(
    "a job that cannot call back still reports to its conversation",
    settled?.status === "failed" &&
      settled.error?.includes("exited with code 3") === true &&
      settled.error.includes("last line") &&
      !settled.error.includes(SECRET),
    JSON.stringify(settled),
  );
  await releasedWhileFollowed(
    context,
    workdir,
    {
      sandboxId: deployed.ids.sandboxes.box ?? "",
      workspaceId: deployed.ids.workspaces.files ?? "",
    },
    bash,
    settledRow,
  );
  if (!hasLoki) return;

  const all = await pollUntil(
    { initialIntervalMs: 500, maxIntervalMs: 1_000, timeoutMs: 20_000 },
    async (): Promise<ObservabilityLogEntry[] | null> => {
      const rows = await read("development");

      return texts(rows).includes("exit 3") ? rows : null;
    },
  );
  const messages = texts(all ?? []);
  assertStep(
    "every line is kept once, in order, with the exit code last",
    messages.length === 4 &&
      messages[0] === "first line" &&
      messages[1]?.startsWith("token ") === true &&
      messages[2] === "last line" &&
      messages[3] === "exit 3",
    JSON.stringify(messages),
  );
  assertStep(
    "a secret the job printed is hidden in the logs and in the result",
    !JSON.stringify(all).includes(SECRET) &&
      !JSON.stringify(settled).includes(SECRET),
    JSON.stringify({ all: all, settled: settled }),
  );
  assertStep(
    "another stage reads none of it",
    (await read("production")).length === 0,
    "production returned sandbox lines",
  );
}

// The job writes to its workspace until the release stops it.
async function releasedWhileFollowed(
  context: VerifyContext,
  workdir: FakeWorkdir,
  ids: { sandboxId: string; workspaceId: string },
  bash: (
    name: string,
    input: { command: string; background?: boolean },
  ) => Promise<JobRow | undefined>,
  settledRow: (resultId: string) => Promise<JobRow | null>,
): Promise<void> {
  const { accountId } = await context.account.getAccount();
  const folder = isolatedWorkspaceNamespace(
    await workspaceNamespace(accountId, ids.workspaceId),
    undefined,
  );
  const mount = join(workdir.root, "made", folder);
  const job = await bash("held", {
    command: "exec 3> held.txt; echo late >&3; echo going; sleep 600",
    background: true,
  });
  await pollUntil(
    { initialIntervalMs: 100, maxIntervalMs: 500, timeoutMs: 10_000 },
    async (): Promise<true | null> =>
      existsSync(join(mount, "held.txt")) ? true : null,
  );
  const response = await fetch(
    `${context.edgeUrl}/v1/sandboxes/${ids.sandboxId}/terminate`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${context.accountSecret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        reservationKey: configScopedKey(folder, ids.sandboxId),
      }),
    },
  );
  const left = mountsUnder(workdir.root);
  const files = (await context.account.listWorkspaceFiles(ids.workspaceId))
    .map((file) => file.path)
    .sort();
  const held = await context.account.readWorkspaceFile(
    ids.workspaceId,
    "held.txt",
  );
  const text = await held?.text();
  assertStep(
    "a release with a followed job in the workspace saves what it wrote, leaves no mount, and no log lies among the files",
    response.status === 200 &&
      left.length === 0 &&
      text === "late\n" &&
      files.join() === "held.txt,kept.txt,made.txt",
    JSON.stringify({
      status: response.status,
      left: left,
      text: text,
      files: files,
    }),
  );
  const ended = await settledRow(job!.resultId);
  assertStep(
    "the job it stopped is reported as failed",
    ended?.status === "failed",
    JSON.stringify(ended),
  );
}

function setStates(workdir: FakeWorkdir, state: string): void {
  for (const sandbox of workdir.sandboxes.values()) sandbox.state = state;
}
