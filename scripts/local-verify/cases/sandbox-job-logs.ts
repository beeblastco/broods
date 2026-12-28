import type { ObservabilityLogEntry } from "../../../packages/broods/src/observability-contracts.ts";
import { fetchObservabilityLogs } from "../../../packages/broods/src/observability-client.ts";
import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import { sealObservabilityTicket } from "../../../packages/convex/model/observabilityTicket.ts";
import {
  RESOURCES,
  serveFakeWorkdir,
  type FakeWorkdir,
} from "../fake-workdir.ts";
import {
  API_SCOPE_MARKER,
  assertStep,
  convexResult,
  pollUntil,
  runToTerminal,
  type VerifyContext,
} from "../harness.ts";

const RELEASE = "/tmp/release-job";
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

// `up --perf` with WORKDIR_URL on a free loopback port, OTEL_EXPORTER_OTLP_ENDPOINT at a Loki's
// /otlp and LOKI_URL at the same Loki; any ANTHROPIC_API_KEY, the model is faked in process.
export async function sandboxJobLogs(context: VerifyContext): Promise<void> {
  const workdirUrl = process.env.WORKDIR_URL;
  if (!workdirUrl || !process.env.LOKI_URL || !context.hasModelKey) {
    console.log(
      "  skip background job logs (set WORKDIR_URL, LOKI_URL and up --perf)",
    );
    return;
  }
  const workdir = serveFakeWorkdir(Number(new URL(workdirUrl).port));
  try {
    await jobLogs(context, workdir);
  } finally {
    await workdir.stop();
  }
}

async function jobLogs(
  context: VerifyContext,
  workdir: FakeWorkdir,
): Promise<void> {
  const project = `job-logs-${context.runId}`;
  const sync = new BroodsSyncClient({
    baseUrl: context.edgeUrl,
    token: context.accountSecret,
  });
  await sync.setEnv(project, "development", "JOB_TOKEN", SECRET);
  const deployed = await sync.putManifest(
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
          },
        },
        { kind: "workspace", name: "files", config: {} },
        {
          kind: "agent",
          name: "builder",
          config: {
            ...context.model,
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

  const command = [
    "echo first line",
    "sleep 4",
    'echo "token $JOB_TOKEN"',
    `until [ -e ${RELEASE} ]; do sleep 0.2; done`,
    "echo last line",
    "exit 3",
  ].join("; ");
  const started = await runToTerminal(context, {
    agentId: agentId,
    conversationKey: project,
    eventId: `${project}-start`,
    text: `BACKGROUND_BASH:${Buffer.from(command).toString("base64")}`,
  });
  const { accountId } = await context.account.getAccount();
  const [job] = convexResult(
    context,
    "runtime:listPendingAsyncToolResults",
    {
      conversationKey: `acct:${accountId}:agent:${agentId}${API_SCOPE_MARKER}${project}`,
      toolName: "bash",
    },
    "find the job's row",
  ) as JobRow[];
  assertStep(
    "the turn ended with its job still running",
    job?.status === "processing",
    JSON.stringify({ started: started, job: job }),
  );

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

  const texts = (rows: ObservabilityLogEntry[]): string[] =>
    rows.map((row) => row.message);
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

  await workdir.pauseAll();
  const checked = await pollUntil(
    { initialIntervalMs: 250, maxIntervalMs: 500, timeoutMs: 30_000 },
    async (): Promise<true | null> =>
      workdir.pausedChecks() > 0 ? true : null,
  );
  // A resume would follow the check at once.
  await Bun.sleep(1_000);
  assertStep(
    "watching a paused machine does not wake it",
    checked === true && workdir.resumes() === 0,
    JSON.stringify({ checked: checked, resumes: workdir.resumes() }),
  );
  await workdir.resumeAll();
  await workdir.release(RELEASE);

  const settled = await context.measure("job settled with no network", () =>
    pollUntil(
      { initialIntervalMs: 500, maxIntervalMs: 1_000, timeoutMs: 90_000 },
      async (): Promise<JobRow | null> => {
        const row = convexResult(
          context,
          "runtime:getAsyncToolResult",
          { resultId: job.resultId },
          "read the job's row",
        ) as JobRow | null;

        return row && row.status !== "processing" && row.handback === "stored"
          ? row
          : null;
      },
    ),
  );
  assertStep(
    "a job that cannot call back still reports to its conversation",
    settled?.status === "failed" &&
      settled.error?.includes("exited with code 3") === true,
    JSON.stringify(settled),
  );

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
