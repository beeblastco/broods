import {
  escapedKeys,
  restoredKeys,
} from "../../../apps/core/src/shared/convex/keys.ts";
import { assertStep, convexResult, type VerifyContext } from "../harness.ts";

// `$` operators three deep, and result keys Convex refuses or `escapedKeys` must rename.
const INPUT = {
  filter: { $and: [{ $or: [{ status: { $in: ["open"] } }] }] },
};
const OUTPUT = {
  [String.fromCharCode(0xd800)]: 1,
  "�": 2,
  "~": 3,
  [`$${"k".repeat(1_100)}`]: 4,
};

interface History {
  page: { cursor: string; event: { message: unknown } }[];
}

// Core stores a step whose tool call or result holds keys Convex refuses with those keys
// escaped (`apps/core/src/shared/convex/keys.ts`). This writes such a step to the real backend.
export async function refusedKeys(context: VerifyContext): Promise<void> {
  const { accountId } = await context.account.getAccount();
  const conversationKey = `acct:${accountId}:agent:refused-keys:api:${context.runId}`;
  const message = toolStep(INPUT, OUTPUT);
  const append = (
    cursor: string,
    event: unknown,
  ): { ok: boolean; output: string } =>
    context.convex([
      "run",
      "runtime:appendConversationEvent",
      JSON.stringify({
        conversationKey: conversationKey,
        events: [{ cursor: cursor, event: event }],
      }),
    ]);

  const raw = append("0001", { message: toolStep(INPUT, 1) });
  assertStep(
    "Convex refuses a `$` key as the model wrote it",
    !raw.ok && raw.output.includes("reserved"),
    raw.output.slice(-300),
  );
  const escaped = append("0002", {
    message: escapedKeys(message),
    escapedKeys: true,
  });
  assertStep(
    "Convex stores the escaped step",
    escaped.ok,
    escaped.output.slice(-300),
  );
  const history = convexResult<History>(
    context,
    "runtime:listConversationEvents",
    { conversationKey: conversationKey },
    "read the escaped step",
  );
  const restored = restoredKeys(history.page[0]?.event.message);
  assertStep(
    "the step reads back as the model wrote it",
    history.page.length === 1 && Bun.deepEquals(restored, message),
    JSON.stringify(history.page),
  );

  // Core's cut counts a tool result's value from level 7 of its row (TOOL_RESULT_DEPTH).
  const fits = append("0003", { message: toolStep({}, nested(10)) });
  assertStep(
    "Convex stores a tool result nested 10 levels",
    fits.ok,
    fits.output.slice(-300),
  );
  const deep = append("0004", { message: toolStep({}, nested(11)) });
  assertStep(
    "Convex refuses a tool result nested 11 levels for its depth",
    !deep.ok && /nest|depth/i.test(deep.output),
    deep.output.slice(-300),
  );
}

function nested(levels: number): unknown {
  let value: unknown = 1;
  for (let level = 0; level < levels; level += 1) value = { a: value };

  return value;
}

function toolStep(input: unknown, output: unknown): unknown {
  return {
    role: "assistant",
    content: [
      {
        type: "tool-call",
        toolCallId: "call-1",
        toolName: "kb__search",
        input: input,
      },
      {
        type: "tool-result",
        toolCallId: "call-1",
        toolName: "kb__search",
        output: { type: "json", value: output },
      },
    ],
  };
}
