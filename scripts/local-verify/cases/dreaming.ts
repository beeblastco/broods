import type { Dream } from "../../../packages/broods/src/types.ts";
import {
  OK_AGENT,
  assertStep,
  runToTerminal,
  type VerifyContext,
} from "../harness.ts";

const SETTLE_TIMEOUT_MS = 60_000;

// The local stack has no bucket, so core's tests prove the memory edits; this proves the switch,
// that only new chats start a dream, and that Convex and core settle its row between them.
export async function dreaming(context: VerifyContext): Promise<void> {
  const key = `dreaming-${context.runId}`;
  const { agentId } = await context.account.createAgent({
    name: key,
    config: { ...context.model, agent: OK_AGENT, dreaming: true },
  });
  const agent = await context.account.getAgent(agentId);
  assertStep(
    "the agent keeps dreaming: true",
    agent?.config?.dreaming === true,
    JSON.stringify(agent),
  );
  assertStep(
    "an agent with no chats does not dream",
    !(await context.account.startDream(agentId)) &&
      (await context.account.listDreams(agentId)).length === 0,
    "a dream started",
  );
  await runToTerminal(context, {
    agentId: agentId,
    conversationKey: key,
    eventId: key,
    text: "Say OK.",
  });
  assertStep(
    "a new chat starts a dream",
    await context.account.startDream(agentId),
    "no dream started",
  );
  const dream = await context.measure("dream settles", () =>
    settledDream(context, agentId),
  );
  assertStep(
    "without a workspace the dream says what is missing",
    dream.status === "failed" &&
      (dream.error ?? "").includes("workspace") &&
      !dream.canUndo,
    JSON.stringify(dream),
  );
  const refused = await context.account
    .undoDream(agentId, dream.dreamId)
    .then((): null => null)
    .catch((error: unknown): string => String(error));
  assertStep(
    "a dream that changed nothing cannot be undone",
    refused?.includes("409") === true,
    String(refused),
  );
}

async function settledDream(
  context: VerifyContext,
  agentId: string,
): Promise<Dream> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const [dream] = await context.account.listDreams(agentId);
    if (dream && dream.status !== "running") return dream;
    await Bun.sleep(500);
  }
  throw new Error("the dream never settled");
}
