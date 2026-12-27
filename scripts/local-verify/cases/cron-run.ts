import type { CreateAgentResult } from "../../../packages/broods/src/account.ts";
import {
  API_SCOPE_MARKER,
  MODEL_KEY_HINT,
  OK_AGENT,
  assertStep,
  convexResult,
  runToTerminal,
  type ConversationEvents,
  type VerifyContext,
} from "../harness.ts";

const SETTLE_TIMEOUT_MS = 60_000;

// A fired job's run row names its envelope, which the dead-run sweep and an approval's turn read.
export async function cronRun(context: VerifyContext): Promise<void> {
  const key = `cron-${context.runId}`;
  const { accountId } = await context.account.getAccount();
  const { agentId } = await context.measure(
    "create cron agent",
    (): Promise<CreateAgentResult> =>
      context.account.createAgent({
        name: key,
        config: { ...context.model, agent: OK_AGENT },
      }),
  );
  const cron = await context.account.createCron({
    name: key,
    agentId: agentId,
    events: [{ role: "user", content: "Say OK." }],
    scheduleExpression: "rate(1 day)",
    status: "paused",
  });
  const status = await context.measure("fire cron run", () =>
    fireToTerminal(context, cron.cronId),
  );
  const expected = context.hasModelKey ? "completed" : "failed";
  assertStep("the cron run settles", status === expected, String(status));

  const [run] = convexResult<
    {
      conversationKey: string;
      eventId: string;
      ingressConversationKey?: string;
      ingressEventId?: string;
    }[]
  >(
    context,
    "agent/crons:listRuns",
    { accountId: accountId, cronId: cron.cronId },
    "agent/crons:listRuns answers",
  );
  assertStep(
    "the run row names its envelope by scoped id, not the public one",
    Boolean(
      run?.ingressEventId &&
      run.ingressEventId !== run.eventId &&
      run.ingressConversationKey &&
      run.ingressConversationKey !== run.conversationKey,
    ),
    JSON.stringify(run),
  );
  await context.account.deleteCron(cron.cronId);
}

// The code word is only in the chat, so an answer that has it proves the job read the copy.
export async function cronInheritedContext(
  context: VerifyContext,
): Promise<void> {
  const key = `cron-inherited-${context.runId}`;
  const codeWord = `pelican-${context.runId}`;
  const { accountId } = await context.account.getAccount();
  const { agentId } = await context.account.createAgent({
    name: key,
    config: {
      ...context.model,
      agent: { system: "Answer in one short line." },
    },
  });
  await runToTerminal(context, {
    agentId: agentId,
    conversationKey: key,
    eventId: `${key}-chat`,
    text: `Remember this code word: ${codeWord}. Reply OK.`,
  });
  const chatKey = `acct:${accountId}:agent:${agentId}${API_SCOPE_MARKER}${key}`;
  const readChat = (): ConversationEvents["page"] =>
    convexResult<ConversationEvents>(
      context,
      "runtime:listConversationEvents",
      { conversationKey: chatKey },
      "runtime:listConversationEvents answers",
    ).page;
  const before = readChat();

  let refusal = "";
  const job = {
    name: key,
    agentId: agentId,
    input: "What is the code word? Reply with only the code word.",
    scheduleExpression: "rate(1 day)",
    context: "inherited" as const,
    status: "paused" as const,
  };
  try {
    await context.account.createCron(job);
  } catch (error) {
    refusal = String(error);
  }
  assertStep(
    "an inherited job without a conversation is refused",
    refusal.includes("needs a conversationKey"),
    refusal || "accepted",
  );

  const cron = await context.account.createCron({
    ...job,
    conversationKey: key,
  });
  assertStep(
    "the job reports its context",
    (await context.account.getCron(cron.cronId))?.context === "inherited",
    JSON.stringify(cron),
  );
  const status = await context.measure("fire inherited run", () =>
    fireToTerminal(context, cron.cronId),
  );
  const [run] = await context.account.listCronRuns(cron.cronId);
  assertStep(
    context.hasModelKey
      ? "the inherited run answers from the chat"
      : `the inherited run started and found the chat (${MODEL_KEY_HINT})`,
    context.hasModelKey
      ? status === "completed" && JSON.stringify(run?.result).includes(codeWord)
      : status === "failed" && !run?.error?.includes("not found"),
    JSON.stringify(run),
  );
  assertStep(
    "the run has its own conversation and the chat did not change",
    run?.conversationKey.startsWith(`cron:${cron.cronId}-`) === true &&
      JSON.stringify(readChat()) === JSON.stringify(before),
    JSON.stringify(run),
  );
  await context.account.deleteCron(cron.cronId);
}

async function fireToTerminal(
  context: VerifyContext,
  cronId: string,
): Promise<string | undefined> {
  await context.account.runCron(cronId);
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  let status: string | undefined;
  while (Date.now() < deadline) {
    status = (await context.account.getCron(cronId))?.lastStatus;
    if (status === "completed" || status === "failed") break;
    await Bun.sleep(500);
  }

  return status;
}
