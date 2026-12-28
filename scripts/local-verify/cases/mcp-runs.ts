import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import {
  assertStep,
  cliLogin,
  convexResult,
  MODEL_KEY_HINT,
  OK_AGENT,
  SELF_HOST_IDENTITY,
  type VerifyContext,
} from "../harness.ts";
import { type McpAnswer, startMcp } from "../mcp-stdio.ts";

const MAX_CONTINUE_POLLS = 3;
const STILL_WORKING_RUN_ID = /with runId "(run_[0-9a-f]{32})"/;

/** `broods mcp` on a login runs an agent of its stage, reads the run again and stops it. */
export async function mcpRuns(context: VerifyContext): Promise<void> {
  const asAdmin = (fn: string, args: Record<string, unknown>): unknown =>
    convexResult(
      context,
      fn,
      args,
      `${fn} answers the admin`,
      SELF_HOST_IDENTITY,
    );
  asAdmin("user:ensureSynced", {});
  const previous = asAdmin("dashboardReads:activeOrg", {}) as {
    _id: string;
  } | null;
  const project = `mcp-runs-${context.runId}`;
  const orgId = String(asAdmin("org/orgs:create", { name: project }));
  const cwd = mkdtempSync(join(tmpdir(), "broods-mcp-runs-"));
  let stopMcp: (() => void) | undefined;
  try {
    asAdmin("org/orgs:setActive", { orgId: orgId });
    asAdmin("org/lifecycle:provision", { orgId: orgId });
    asAdmin("project:create", { name: project });
    const token = await cliLogin(context);
    const sync = new BroodsSyncClient({
      baseUrl: context.edgeUrl,
      token: token,
    });
    const synced = await sync.putManifest(
      {
        version: 1,
        project: project,
        stage: "development",
        resources: [
          {
            kind: "agent",
            name: "helper",
            config: { ...context.model, agent: OK_AGENT },
          },
        ],
      },
      true,
    );
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !name.startsWith("BROODS_"),
      ),
    );
    const { call, stop } = startMcp(cwd, {
      ...env,
      BROODS_BASE_URL: context.edgeUrl,
      BROODS_PROJECT: project,
      BROODS_STAGE: "development",
      BROODS_TOKEN: token,
    });
    stopMcp = stop;

    const asked = await context.measure(
      "agent-run ask over broods mcp",
      async (): Promise<McpAnswer> =>
        await waitUntilSettled(
          call,
          await call("agent-run", {
            action: "ask",
            agent: "helper",
            prompt: "Say OK.",
          }),
        ),
    );
    assertStep(
      context.hasModelKey
        ? "agent-run ask on a login answers with the agent's words"
        : `agent-run ask on a login reaches the model (${MODEL_KEY_HINT})`,
      context.hasModelKey
        ? asked.ok && asked.text.includes("OK")
        : !asked.ok && /api.?key|authentication|401/i.test(asked.text),
      asked.text,
    );

    const ticket = await sync.mintStageSession(project, "development");
    const started = await fetch(`${context.edgeUrl}/v1/runs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ticket.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        agentId: synced.ids.agents.helper,
        eventId: project,
        conversationKey: project,
        background: true,
        events: [{ role: "user", content: "Say OK." }],
      }),
    });
    const { runId } = (await started.json()) as { runId: string };
    const finished = await waitUntilSettled(
      call,
      await call("agent-run", {
        action: "continue",
        runId: runId,
      }),
      runId,
    );
    assertStep(
      "agent-run continue waits for a run to its end",
      finished.ok === context.hasModelKey &&
        !finished.text.includes("Still working"),
      finished.text,
    );
    const scopedEventId = `acct:${synced.deployment?.accountId}:agent:${synced.ids.agents.helper}:api:${project}`;
    for (const target of [
      { runId: runId },
      { agent: synced.ids.agents.helper, eventId: scopedEventId },
    ]) {
      const stopped = await call("agent-run", { action: "stop", ...target });
      assertStep(
        `agent-run stop by ${Object.keys(target).at(-1)} says a finished run was not stopped`,
        stopped.ok &&
          stopped.text.includes(runId) &&
          stopped.text.includes('"stopping":false'),
        stopped.text,
      );
    }
    const unknown = await call("agent-run", {
      action: "stop",
      runId: `run_${"0".repeat(32)}`,
    });
    assertStep(
      "agent-run stop refuses a run that does not exist",
      !unknown.ok,
      unknown.text,
    );
  } finally {
    stopMcp?.();
    rmSync(cwd, { recursive: true, force: true });
    if (previous) asAdmin("org/orgs:setActive", { orgId: previous._id });
    asAdmin("org/orgs:remove", { orgId: orgId });
  }
}

async function waitUntilSettled(
  call: (name: string, args: Record<string, unknown>) => Promise<McpAnswer>,
  initial: McpAnswer,
  knownRunId?: string,
): Promise<McpAnswer> {
  let answer = initial;
  let runId = knownRunId;
  for (
    let poll = 0;
    poll < MAX_CONTINUE_POLLS &&
    answer.ok &&
    answer.text.includes("Still working");
    poll += 1
  ) {
    runId = answer.text.match(STILL_WORKING_RUN_ID)?.[1] ?? runId;
    if (!runId) break;
    answer = await call("agent-run", { action: "continue", runId: runId });
  }

  return answer;
}
