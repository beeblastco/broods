import type { StageUsage } from "../../../packages/broods/src/account.ts";
import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import {
  OK_AGENT,
  assertStep,
  pollUntil,
  runToTerminal,
  type VerifyContext,
} from "../harness.ts";
import { callTool } from "./mcp-tasks.ts";

// The stack has no NATS or Tempo; usage carries the same stage scope as a run's trace and logs.
export async function directRunStage(context: VerifyContext): Promise<void> {
  const project = `direct-stage-${context.runId}`;
  const synced = await new BroodsSyncClient({
    baseUrl: context.edgeUrl,
    token: context.accountSecret,
  }).putManifest(
    {
      version: 1,
      project: project,
      stage: "development",
      resources: [
        {
          kind: "agent",
          name: "chat",
          config: { ...context.model, agent: OK_AGENT },
        },
      ],
    },
    true,
  );
  const agentId = synced.ids.agents.chat ?? "";
  await runToTerminal(context, {
    agentId: agentId,
    conversationKey: project,
    eventId: project,
    text: "Say OK.",
  });
  await callTool(context, agentId, "Say OK.");
  const usage = await pollUntil(
    { initialIntervalMs: 200, maxIntervalMs: 1_000, timeoutMs: 120_000 },
    async (): Promise<StageUsage | null> => {
      const read = await context.account.readUsage(
        { project: project, stage: "development" },
        "1d",
      );

      return read?.totals.invocations === 2 ? read : null;
    },
  );
  assertStep(
    "an account key's run and an MCP run both land on the agent's stage",
    usage !== null,
    "the stage's usage never counted two runs",
  );
}
