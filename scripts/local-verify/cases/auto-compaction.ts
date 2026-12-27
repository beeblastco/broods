import type { Doc } from "../../../packages/convex/_generated/dataModel";
import type { AgentSessionAutoCompactionConfig } from "../../../apps/core/src/shared/domain/agent-config.ts";
import type { CreateAgentResult } from "../../../packages/broods/src/account.ts";
import type { AgentRunResult } from "../../../packages/broods/src/client.ts";
import {
  OK_AGENT,
  MODEL_KEY_HINT,
  assertStep,
  pollUntil,
  type VerifyContext,
} from "../harness.ts";

const COMPACTED_REPLY = /^Context compacted\. \d+ message\(s\) summarized\.$/;

export async function autoCompaction(context: VerifyContext): Promise<void> {
  if (!context.hasModelKey) {
    console.log(`  skip auto-compaction (${MODEL_KEY_HINT})`);
    return;
  }
  const reply = async (
    name: string,
    autoCompaction?: AgentSessionAutoCompactionConfig,
  ): Promise<string> => {
    const key = `${name}-${context.runId}`;
    const { agentId } = await context.measure(
      `create ${name} agent`,
      (): Promise<CreateAgentResult> =>
        context.account.createAgent({
          name: key,
          config: {
            ...context.model,
            agent: autoCompaction?.idle
              ? { system: "Keep replies brief." }
              : OK_AGENT,
            ...(autoCompaction
              ? { session: { autoCompaction: autoCompaction } }
              : {}),
          },
        }),
    );
    const run = (eventId: string, input: string): Promise<string> =>
      context.client
        .run({
          agentId: agentId,
          conversationKey: key,
          eventId: `${key}-${eventId}`,
          input: input,
        })
        .then(
          (result: AgentRunResult): string => result.text,
          (err: unknown): string => String(err),
        );
    if (autoCompaction?.idle) {
      const history = "sample data ".repeat(10_000);
      await run("turn", history + "Reply only OK.");
      const first = await usageFor(context, key, 2);
      const turn = first.find((row) => row.stepCount > 0);
      const summary = first.find((row) => row.stepCount === 0);
      assertStep(
        "idle summary read most of the previous input from cache",
        !!turn &&
          !!summary &&
          summary.status === "completed" &&
          summary.cachedInputTokens >= turn.inputTokens * 0.9,
        JSON.stringify(first),
      );
      await run("follow-up", "Reply only OK.");
      const rows = await usageFor(context, key, 3);
      const next = rows.find(
        (row) => row.stepCount > 0 && row.taskId !== turn.taskId,
      );
      assertStep(
        "the next turn used a shorter prompt and wrote less than half the old input",
        !!next &&
          next.status === "completed" &&
          next.inputTokens < turn.inputTokens / 2 &&
          next.cacheWriteTokens < turn.inputTokens / 2 &&
          rows.filter((row) => row.stepCount === 0).length === 1,
        JSON.stringify(rows),
      );

      return "verified";
    }
    await context.measure(`${name} turn`, (): Promise<string> =>
      run("turn", "Say OK."),
    );

    return context.measure(`${name} /compact`, (): Promise<string> =>
      run("compact", "/compact"),
    );
  };

  const compacted = await reply("auto-compacting", {
    enabled: true,
    maxContextLength: 1,
  });
  await reply("idle-compacting", {
    idle: { minContextLength: 15_000 },
  });
  const kept = await reply("not-compacting", {
    enabled: false,
    maxContextLength: 1,
  });
  const defaultThreshold = await reply("default-auto-compacting");
  assertStep(
    "a turn past the threshold compacted itself once it finished",
    compacted === "Nothing to compact yet.",
    compacted,
  );
  assertStep(
    "a turn with auto-compaction off kept its history",
    COMPACTED_REPLY.test(kept),
    kept,
  );
  assertStep(
    "a short turn stays below the default threshold",
    COMPACTED_REPLY.test(defaultThreshold),
    defaultThreshold,
  );
}

async function usageFor(
  context: VerifyContext,
  key: string,
  count: number,
): Promise<Doc<"taskUsage">[]> {
  const result = await pollUntil(
    { initialIntervalMs: 1000, maxIntervalMs: 4000, timeoutMs: 120_000 },
    async (): Promise<Doc<"taskUsage">[] | null> => {
      const data = context.convex([
        "data",
        "taskUsage",
        "--order",
        "desc",
        "--limit",
        "200",
        "--format",
        "jsonArray",
      ]);
      assertStep("taskUsage is readable", data.ok, data.output.slice(-300));
      const rows: Doc<"taskUsage">[] = JSON.parse(
        data.output.slice(data.output.search(/^\[/m)),
      );
      const matching = rows.filter((row) => row.conversationKey.endsWith(key));

      return matching.length >= count ? matching : null;
    },
  );
  assertStep("usage arrived for the idle conversation", result !== null, key);

  return result;
}
