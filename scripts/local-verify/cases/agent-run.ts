import type { CreateAgentResult } from "../../../packages/broods/src/account.ts";
import type { AsyncStatus } from "../../../packages/broods/src/types.ts";
import {
  OK_AGENT,
  MODEL_KEY_HINT,
  assertStep,
  lastJsonLine,
  runToTerminal,
  type VerifyContext,
} from "../harness.ts";

const PREPARE_BUDGET_MS = 100;

interface ContextPreparedLog {
  durationMs: number;
  eventId: string;
  eventType: string;
  historyMs: number;
  historyRows: number;
  mediaMs: number;
  memoryMs: number;
  runtimeMs: number;
  skillsMs: number;
  subagentsMs: number;
}

export async function agentRun(context: VerifyContext): Promise<void> {
  const key = `smoke-${context.runId}`;
  const { agentId } = await context.measure(
    "create agent",
    (): Promise<CreateAgentResult> =>
      context.account.createAgent({
        name: key,
        config: {
          ...context.model,
          agent: OK_AGENT,
        },
      }),
  );
  const limited = await fetch(context.edgeUrl + "/v1/runs", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + context.accountSecret,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      agentId: agentId,
      eventId: key + "-override",
      conversationKey: key + "-override",
      events: [{ role: "user", content: "Say OK." }],
      tools: { activeTools: [] },
    }),
  });
  assertStep(
    "an account key limits tools on an agent with no policy",
    limited.status === 200,
    await limited.text(),
  );
  const turns = [
    { eventId: key, step: "cold run", text: "Say OK." },
    { eventId: `${key}-warm`, step: "warm run", text: "Say OK again." },
  ];
  for (const turn of turns) {
    const status = await context.measure(turn.step, (): Promise<AsyncStatus> =>
      runToTerminal(context, {
        agentId: agentId,
        conversationKey: key,
        eventId: turn.eventId,
        text: turn.text,
      }),
    );
    assertStep(
      context.hasModelKey
        ? `${turn.step} completed on ${context.model.model.modelId}`
        : `${turn.step} reached a terminal state (${MODEL_KEY_HINT})`,
      context.hasModelKey
        ? status.status === "completed"
        : status.status === "completed" || status.status === "failed",
      JSON.stringify(status),
    );
    assertStep(
      `${turn.step} status names its agent`,
      status.agentId === agentId,
      JSON.stringify(status),
    );
  }

  const answer = await context.client.runAsync({
    agentId: agentId,
    conversationKey: key,
    eventId: key + "-stale",
    events: [
      {
        role: "tool",
        content: [
          {
            type: "tool-approval-response",
            approvalId: "no-longer-pending",
            approved: true,
          },
        ],
      },
    ],
  });
  const denied = await answer.wait();
  assertStep(
    "the agent rejects an approval that is no longer pending",
    denied.status === "failed" &&
      denied.error === "This approval is no longer pending.",
    JSON.stringify(denied),
  );

  const prepared = lastJsonLine<ContextPreparedLog>(
    context.coreLogPath,
    (record: ContextPreparedLog): boolean =>
      record.eventType === "session.context.prepared" &&
      record.eventId.endsWith(`:${key}-warm`),
  );
  assertStep(
    `warm context prepare under ${PREPARE_BUDGET_MS}ms`,
    prepared !== null && prepared.durationMs < PREPARE_BUDGET_MS,
    JSON.stringify(prepared),
  );
  console.log(
    `prepare   ${prepared.durationMs}ms: history ${prepared.historyMs}ms over ${prepared.historyRows} rows, runtime ${prepared.runtimeMs}ms, memory ${prepared.memoryMs}ms, skills ${prepared.skillsMs}ms, subagents ${prepared.subagentsMs}ms, media ${prepared.mediaMs}ms`,
  );
}
