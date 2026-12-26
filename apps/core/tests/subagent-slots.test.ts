import { afterEach, describe, expect, it, spyOn, type Mock } from "bun:test";
import * as asyncAgentResults from "../src/harness/async-agent-result.ts";
import * as harness from "../src/harness/harness.ts";
import type { AsyncAgentResultRecord } from "../src/harness/async-agent-result.ts";
import { runtime } from "../src/shared/convex/runtime.ts";
import type { SubagentCoordinator as Coordinator } from "../src/harness/subagents.ts";

const CAP = 3;
process.env.MAX_ACCOUNT_SUBAGENTS = String(CAP);
process.env.STAGE_TICKET_SECRET = "stage-secret";
const { SubagentCoordinator, resumeLostSubagentResults } =
  await import("../src/harness/subagents.ts");
const { takeSubagentSlot } = await import("../src/harness/subagent-slots.ts");

interface HeldChildren {
  running: string[];
  most: number;
  /** Lets the child that has run longest answer. */
  finishOldest(): Promise<void>;
}

const spies: Array<Mock<(...args: never[]) => unknown>> = [];

afterEach((): void => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

describe("subagent slots", (): void => {
  it("runs an account's children up to the cap, and the rest in order as slots free", async (): Promise<void> => {
    const held = holdChildren();
    const coordinator = parent("account_1");

    const { tasks } = await dispatch(coordinator, CAP + 2);
    await settled();
    expect(tasks).toHaveLength(CAP + 2);
    expect(held.running).toEqual(["task 0", "task 1", "task 2"]);

    await held.finishOldest();
    expect(held.running).toEqual(["task 1", "task 2", "task 3"]);
    while (held.running.length > 0) await held.finishOldest();

    expect(held.most).toBe(CAP);
    expect(await coordinator.waitForIdle()).toBe("idle");
    expect(statuses(coordinator)).toEqual(Array(CAP + 2).fill("completed"));
  });

  it("refuses a child once four times the cap already wait", async (): Promise<void> => {
    const held = holdChildren();
    const coordinator = parent("account_1");

    await dispatch(coordinator, CAP * 5);
    await dispatch(parent("account_1"), 1, "refused");
    await settled();
    while (held.running.length > 0) await held.finishOldest();

    expect(await coordinator.waitForIdle()).toBe("idle");
    expect(statuses(coordinator)).toEqual(Array(CAP * 5).fill("completed"));
    expect(
      mutate!.mock.calls.map((call) => JSON.stringify(call)),
    ).toContainEqual(expect.stringContaining(`and ${CAP * 4} more wait`));
  });

  it("counts every parent run of an account together, and no other account", async (): Promise<void> => {
    const held = holdChildren();
    const first = parent("account_1");
    const second = parent("account_1");
    const other = parent("account_2");

    await dispatch(first, CAP);
    await dispatch(second, 1, "second");
    await dispatch(other, 1, "other");
    await settled();

    expect(held.running).not.toContain("second 0");
    expect(held.running).toContain("other 0");
    while (held.running.length > 0) await held.finishOldest();
    expect(await second.waitForIdle()).toBe("idle");
  });

  it("lets a parent stop waiting on a child that has no slot yet, and tells it the answer later", async (): Promise<void> => {
    const held = holdChildren();
    const busy = parent("account_1");
    const resumed: string[] = [];
    const waiting = parent("account_1", 20, resumed);
    await dispatch(busy, CAP);
    await dispatch(waiting, 1, "late");

    expect(await waiting.waitForIdle()).toBe("timeout");
    await waiting.drainCompletionsAndDetachToParent();
    expect(resumed).toEqual([]);

    while (held.running.length > 0) await held.finishOldest();
    expect(resumed).toHaveLength(1);
  });

  it("drops a waiting child the parent stops, and its place", async (): Promise<void> => {
    const held = holdChildren();
    const busy = parent("account_1");
    const stopped = parent("account_1");
    const next = parent("account_1");
    await dispatch(busy, CAP);
    await dispatch(stopped, 1, "stopped");
    await dispatch(next, 1, "next");
    await settled();

    stopped.stopChildren();
    expect(await stopped.waitForIdle()).toBe("idle");
    await held.finishOldest();

    expect(held.running).toContain("next 0");
    while (held.running.length > 0) await held.finishOldest();
    expect(held.running).not.toContain("stopped 0");
  });

  it("gives the slot back when a child fails", async (): Promise<void> => {
    const loop = spyOn(harness, "runAgentLoop").mockRejectedValue(
      new Error("model down"),
    );
    spies.push(loop as never);
    mockStore();
    const coordinator = parent("account_1");

    await dispatch(coordinator, CAP * 2);

    expect(await coordinator.waitForIdle()).toBe("idle");
    expect(loop).toHaveBeenCalledTimes(CAP * 2);
  });

  it("keeps the row of a child still waiting from being swept as lost", async (): Promise<void> => {
    const held = holdChildren();
    await dispatch(parent("account_1"), CAP + 1);
    await settled();
    const eventIds = created();
    const dead = "acct:account_1:agent:agent_child:api:subagent~dead";

    expect(eventIds).toHaveLength(CAP + 1);
    expect(await sweptAsLost([...eventIds, dead])).toEqual([dead]);
    while (held.running.length > 0) await held.finishOldest();
  });

  it("gives up the slot of a child stuck past its budget, and lets the sweep report it", async (): Promise<void> => {
    const held = holdChildren();
    const timers = spyOn(globalThis, "setTimeout");
    spies.push(timers as never);
    await dispatch(parent("account_1"), CAP + 1);
    await settled();
    const eventIds = created();
    const longest = Math.max(...timers.mock.calls.map(([, ms]) => ms ?? 0));
    const budgetEnds = timers.mock.calls.filter(([, ms]) => ms === longest);
    expect(budgetEnds).toHaveLength(CAP);

    (budgetEnds[0]![0] as () => void)();
    await settled();

    expect(held.running).toContain(`task ${CAP}`);
    expect(await sweptAsLost(eventIds)).toEqual([eventIds[0]!]);
    while (held.running.length > 0) await held.finishOldest();
  });

  it.each(["stopped", "stale"] as const)(
    "leaves the line when its lease renewal answers %s",
    async (renewal): Promise<void> => {
      const stop = new AbortController().signal;
      const child = { renewConversationLease: async () => renewal };
      const releases = await Promise.all(
        Array.from({ length: CAP }, () =>
          takeSubagentSlot("account_1", child, stop),
        ),
      );
      const intervals = spyOn(globalThis, "setInterval");
      spies.push(intervals as never);
      const waiting = takeSubagentSlot("account_1", child, stop);
      const next = takeSubagentSlot("account_1", child, stop);

      (intervals.mock.calls[0]![0] as () => void)();

      await expect(waiting).rejects.toThrow();
      releases.pop()?.();
      releases.push(await next);
      for (const release of releases) release();
    },
  );
});

let mutate: Mock<typeof runtime.mutate> | undefined;

function mockStore(): void {
  mutate = spyOn(runtime, "mutate").mockResolvedValue(true as never);
  spies.push(
    mutate as never,
    spyOn(runtime, "query").mockResolvedValue(null as never) as never,
  );
}

function created(): string[] {
  return (mutate?.mock.calls ?? [])
    .filter(([name]): boolean => name === "createAsyncAgentResult")
    .map(([, args]): string => (args as { eventId: string }).eventId);
}

// The event ids `resumeLostSubagentResults` fails when it finds these rows still processing.
async function sweptAsLost(eventIds: string[]): Promise<string[]> {
  const record = spyOn(asyncAgentResults, "recordAsyncAgentResult");
  const pages = spyOn(
    asyncAgentResults,
    "listOwedAsyncAgentResults",
  ).mockImplementation(
    async (
      options,
    ): ReturnType<typeof asyncAgentResults.listOwedAsyncAgentResults> => ({
      page:
        options.status === "processing" && options.handback === "pending"
          ? eventIds.map(
              (eventId): AsyncAgentResultRecord =>
                ({ eventId: eventId, status: "processing" }) as never,
            )
          : [],
      cursor: "end",
      isDone: true,
    }),
  );
  spies.push(record as never, pages as never);
  await resumeLostSubagentResults(
    async (): Promise<null> => null,
    async (): Promise<"queued"> => "queued",
  );

  return record.mock.calls.map(([eventId]): string => eventId);
}

// Children whose model turn lasts until the test lets it answer.
function holdChildren(): HeldChildren {
  mockStore();
  const finish: Array<() => void> = [];
  const held: HeldChildren = {
    running: [],
    most: 0,
    finishOldest: async (): Promise<void> => {
      finish.shift()?.();
      held.running.shift();
      await settled();
    },
  };
  spies.push(
    spyOn(harness, "runAgentLoop").mockImplementation((async (
      _session: unknown,
      context: { messages: Array<{ content: Array<{ text: string }> }> },
      _config: unknown,
      handlers: { onFinalText(text: string): Promise<void> },
    ): Promise<unknown> => {
      held.running.push(context.messages.at(-1)?.content[0]?.text ?? "");
      held.most = Math.max(held.most, held.running.length);

      return {
        consumeStream: async (): Promise<void> => {
          await new Promise<void>((resolve): void => void finish.push(resolve));
          await handlers.onFinalText("done");
        },
        didFail: (): boolean => false,
        parentQuestion: (): undefined => undefined,
      };
    }) as never) as never,
  );

  return held;
}

function parent(
  accountId: string,
  waitMs = 60_000,
  resumed: string[] = [],
): Coordinator {
  return new SubagentCoordinator(
    {
      accountId: accountId,
      agentId: "agent_parent",
      eventId: `acct:${accountId}:agent:agent_parent:api:event_parent`,
      conversationKey: `acct:${accountId}:agent:agent_parent:api:conv_1`,
      persistModelMessages: async (): Promise<[]> => [],
      renewConversationLease: async (): Promise<string> => "renewed",
      claimMessageTurn: async (): Promise<boolean> => true,
    } as never,
    { subagent: { enabled: true, mode: "ephemeral" } },
    Date.now() + waitMs,
    {
      lifecycle: { emit: async (): Promise<void> => {} },
      resumeParent: async (_parent, taskId): Promise<"owner"> => {
        resumed.push(taskId);

        return "owner";
      },
    },
  );
}

function dispatch(
  coordinator: Coordinator,
  count: number,
  name = "task",
): ReturnType<Coordinator["dispatch"]> {
  return coordinator.dispatch(
    Array.from({ length: count }, (_, index): { prompt: string } => ({
      prompt: `${name} ${index}`,
    })),
    [],
  );
}

function statuses(coordinator: Coordinator): string[] {
  return coordinator["outbox"].map(
    ({ completion }): string => completion.status,
  );
}

async function settled(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Bun.sleep(1);
}
