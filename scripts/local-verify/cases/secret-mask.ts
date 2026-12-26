import type { AsyncStatus } from "../../../packages/broods/src/types.ts";
import {
  API_SCOPE_MARKER,
  MODEL_KEY_HINT,
  assertStep,
  connectMachine,
  convexResult,
  runToTerminal,
  type ConversationEvents,
  type VerifyContext,
} from "../harness.ts";

const COMMAND = 'echo "$API_TOKEN $AWS_REGION"';
const MASKED = "[redacted] eu-central-1";
const TOKEN = "fixture-value-7f3kQ9";

export async function secretMask(context: VerifyContext): Promise<void> {
  if (!context.hasModelKey) {
    console.log(`  skip a printed envVars secret (${MODEL_KEY_HINT})`);
    return;
  }
  const name = `mask-${context.runId}`;
  const machine = await connectMachine(context, {
    computer: false,
    envVars: { API_TOKEN: TOKEN, AWS_REGION: "eu-central-1" },
    name: name,
  });
  try {
    const { accountId } = await context.account.getAccount();
    const { agentId } = await context.account.createAgent({
      name: name,
      config: {
        ...context.model,
        agent: {
          system:
            "Use the bash tool to run exactly the command the user gives, once, then reply with exactly its output and nothing else.",
        },
        sandboxes: [machine.sandboxId],
      },
    });
    const status = await context.measure(
      "bash prints a secret",
      (): Promise<AsyncStatus> =>
        runToTerminal(context, {
          agentId: agentId,
          conversationKey: name,
          eventId: `${name}-run`,
          text: COMMAND,
        }),
    );
    const reply = JSON.stringify(status.response ?? "");
    assertStep(
      "a printed envVars secret is masked in the reply",
      status.status === "completed" &&
        reply.includes(MASKED) &&
        !reply.includes(TOKEN),
      `${JSON.stringify(status)}\n${machine.output()}`,
    );
    const history = JSON.stringify(
      convexResult<ConversationEvents>(
        context,
        "runtime:listConversationEvents",
        {
          conversationKey: `acct:${accountId}:agent:${agentId}${API_SCOPE_MARKER}${name}`,
        },
        "read the conversation",
      ).page,
    );
    assertStep(
      "the stored tool result is masked too",
      history.includes("tool-result") &&
        history.includes(MASKED) &&
        !history.includes(TOKEN),
      history,
    );
  } finally {
    await machine.stop();
  }
}
