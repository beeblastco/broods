import { randomBytes } from "node:crypto";
import { assertStep, convexResult, type VerifyContext } from "../harness.ts";

// Small enough for one command-line argument on Linux, which holds 128 KiB.
const SEALED_BYTES = 64 * 1_024;
const TTL_MS = 60_000;

// A harness-v2 session parks as sealed bytes in Convex storage, one file per conversation.
export async function harnessCheckpoint(context: VerifyContext): Promise<void> {
  const { accountId } = await context.account.getAccount();
  const agentId = "harness-checkpoint";
  const conversationKey = `acct:${accountId}:agent:${agentId}:api:${context.runId}`;
  const eventId = `${agentId}-${context.runId}`;
  const { ownerGeneration } = convexResult<{ ownerGeneration: number }>(
    context,
    "runtimeIngress:accept",
    {
      accountId: accountId,
      agentId: agentId,
      conversationKey: conversationKey,
      eventId: eventId,
      runId: `run_${eventId}`,
      idempotencyKey: eventId,
      payloadDigest: eventId,
      events: [{ role: "user", content: "start" }],
      delivery: {
        kind: "http",
        publicEventId: eventId,
        publicConversationKey: conversationKey,
      },
      requestedMode: "followup",
      sizeBytes: 16,
      leaseTtlMs: TTL_MS,
      envelopeTtlMs: TTL_MS,
      statusTtlMs: TTL_MS,
      maxQueuedCount: 10,
      maxQueuedBytes: 1_000_000,
    },
    "a turn owns the conversation",
  );
  const save = (sealed: string): { checkpointId: string; machine?: string } => {
    convexResult(
      context,
      "harnessCheckpoints:save",
      {
        conversationKey: conversationKey,
        ownerEventId: eventId,
        ownerGeneration: ownerGeneration,
        harnessType: "pi",
        sessionId: "session-1",
        machine: "sandbox:machine-1",
        sealed: { $bytes: sealed },
      },
      "a harness turn saves its checkpoint",
    );

    return convexResult<{ checkpointId: string; machine?: string }>(
      context,
      "runtime:getHarnessSession",
      { conversationKey: conversationKey },
      "the session row names the checkpoint",
    );
  };
  const load = (checkpointId: string): string =>
    JSON.stringify(
      convexResult(
        context,
        "harnessCheckpoints:load",
        { checkpointId: checkpointId },
        "load a checkpoint",
      ),
    );

  const sealed = randomBytes(SEALED_BYTES).toString("base64");
  const { checkpointId: first } = save(
    randomBytes(SEALED_BYTES).toString("base64"),
  );
  const { checkpointId: second, machine } = save(sealed);
  assertStep(
    "the next turn reads which machine holds the session's files",
    machine === "sandbox:machine-1",
    machine ?? "none",
  );
  assertStep(
    "the next turn loads the bytes the last one saved",
    load(second).includes(sealed),
    second,
  );
  assertStep(
    "a save deletes the checkpoint it replaces",
    load(first) === "null",
    first,
  );
  convexResult(
    context,
    "runtime:clearConversation",
    { conversationKey: conversationKey },
    "clear the conversation",
  );
  assertStep(
    "clearing the conversation deletes its checkpoint",
    load(second) === "null",
    second,
  );
}
