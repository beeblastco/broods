import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
  mock,
  spyOn,
} from "bun:test";
import { context as otelContextApi } from "@opentelemetry/api";
import * as asyncToolResult from "../src/harness/async-tool-result.ts";
import type { AsyncToolResultRecord } from "../src/harness/async-tool-result.ts";
import * as continuation from "../src/harness/continuation.ts";
import * as harness from "../src/harness/harness.ts";
import * as ingress from "../src/harness/ingress.ts";
import type { ConversationIngressEvent } from "../src/harness/session.ts";
import type { ChannelInboundEvent } from "../src/harness/integrations.ts";
import {
  flushUsage,
  resetPlanLimitsForTests,
} from "../src/harness/plan-limits.ts";
import * as questions from "../src/harness/questions.ts";
import type { PendingQuestionInput } from "../src/harness/questions.ts";
import * as sessions from "../src/harness/session.ts";
import { Session } from "../src/harness/session.ts";
import { createTools } from "../src/harness/tools/index.ts";
import { runtime } from "../src/shared/convex/runtime.ts";
import type { RequestContext } from "../src/shared/http.ts";
import type { PrincipalLink } from "../src/shared/domain/principal.ts";
import {
  getObservabilityContext,
  runWithObservabilityScope,
  type ObservabilityContext,
} from "../src/shared/otel.ts";
import { getStorage, resetStorageForTests } from "../src/shared/storage.ts";
import { fillerLease } from "./helpers/filler-lease.ts";
import { coreRequest } from "./helpers/http.ts";

const {
  continueAfterAsyncToolSettlement,
  dispatchAppliedIngress,
  handleChannelRequest,
  handler,
  loadReentryTarget,
} = await import("../src/harness/handler.ts");
const { dispatchInProcessWorker, drainInProcessWorkers, workerQueueFull } =
  await import("../src/harness/worker-queue.ts");
const QUEUED_LEASE_RENEW_INTERVAL_MS = 5 * 60 * 1000;
const WORKER_SLOTS = 8;
const MAX_PENDING_WORKER_RUNS = 1000;

/** Lets settled renewals run their continuations; fake timers also fake Bun.sleep. */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

interface HeldRuns {
  started: string[];
  dispatch: (id: string, account: string) => void;
  release: (id: string) => Promise<void>;
  yieldSlot: (id: string) => Promise<void>;
  finish: () => Promise<void>;
}

const pods: HeldRuns[] = [];

/** Runs that hold their slot until released, each on its account's own conversation. */
function heldRuns(): HeldRuns {
  const started: string[] = [];
  const live = new Map<string, { end: () => void; context: RequestContext }>();
  const lease = (id: string, account: string): ingress.LiveOwner => ({
    conversationKey: `acct:${account}:agent:a:api:${id}`,
    ownerEventId: id,
    ownerGeneration: 1,
  });
  const release = async (id: string): Promise<void> => {
    live.get(id)?.end();
    live.delete(id);
    await flushMicrotasks();
  };

  const pod: HeldRuns = {
    started: started,
    dispatch: (id, account): void => {
      dispatchInProcessWorker(
        "test-worker",
        (context): Promise<void> => {
          started.push(id);

          return new Promise<void>((resolve): void => {
            live.set(id, { end: resolve, context: context });
          });
        },
        lease(id, account),
      );
    },
    release: release,
    yieldSlot: (id): Promise<void> =>
      live.get(id)!.context.yieldSlot!(undefined),
    finish: async (): Promise<void> => {
      while (live.size > 0) await release([...live.keys()][0]!);
      await drainInProcessWorkers();
    },
  };
  pods.push(pod);

  return pod;
}

describe("in-process worker dispatch", () => {
  // A failed expectation must not leave its runs on the slots the next test needs.
  afterEach(async (): Promise<void> => {
    for (const pod of pods.splice(0)) await pod.finish();
  });

  it("caps concurrency at the worker limit and drains the FIFO queue", async () => {
    const releases: (() => void)[] = [];
    const started: number[] = [];
    let active = 0;
    let peakActive = 0;

    const run =
      (id: number): (() => Promise<void>) =>
      async () => {
        started.push(id);
        active += 1;
        peakActive = Math.max(peakActive, active);
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        active -= 1;
      };

    const waitForStarted = async (count: number): Promise<void> => {
      for (let i = 0; i < 200 && started.length < count; i += 1) {
        await Bun.sleep(1);
      }
    };

    for (let i = 0; i < 10; i += 1) {
      dispatchInProcessWorker("test-worker", run(i), fillerLease(i));
    }
    await waitForStarted(8);
    expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);

    releases.shift()!();
    await waitForStarted(9);
    expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);

    while (releases.length > 0) {
      releases.shift()!();
      await waitForStarted(Math.min(10, started.length + 1));
    }
    await drainInProcessWorkers();
    expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(peakActive).toBeLessThanOrEqual(8);
  });

  it("renews a queued run's lease until a slot starts it, and only then", async () => {
    const mutate = spyOn(runtime, "mutate").mockResolvedValue("renewed");
    const releases: (() => void)[] = [];
    const lease = {
      conversationKey: "acct:a:agent:b:api:c",
      ownerEventId: "event-9",
      ownerGeneration: 3,
    };
    jest.useFakeTimers();
    try {
      for (let i = 0; i < 8; i += 1) {
        dispatchInProcessWorker(
          "test-worker",
          (): Promise<void> =>
            new Promise<void>((resolve) => {
              releases.push(resolve);
            }),
          fillerLease(i),
        );
      }
      dispatchInProcessWorker(
        "test-worker",
        async (): Promise<void> => {},
        lease,
      );
      jest.advanceTimersByTime(QUEUED_LEASE_RENEW_INTERVAL_MS - 1);
      expect(mutate).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(mutate.mock.calls).toEqual([
        ["renewIngressOwner", { ...lease, leaseTtlMs: 15 * 60 * 1000 }],
      ]);

      for (const release of releases) release();
      await drainInProcessWorkers();
      jest.advanceTimersByTime(QUEUED_LEASE_RENEW_INTERVAL_MS * 2);
      expect(mutate).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
      mutate.mockRestore();
    }
  });

  it("stops renewing a queued lease that came back stale", async () => {
    const mutate = spyOn(runtime, "mutate").mockResolvedValue("stale");
    const releases: (() => void)[] = [];
    const lease = {
      conversationKey: "acct:a:agent:b:api:c",
      ownerEventId: "event-9",
      ownerGeneration: 3,
    };
    jest.useFakeTimers();
    try {
      for (let i = 0; i < 8; i += 1) {
        dispatchInProcessWorker(
          "test-worker",
          (): Promise<void> =>
            new Promise<void>((resolve) => {
              releases.push(resolve);
            }),
          fillerLease(i),
        );
      }
      dispatchInProcessWorker(
        "test-worker",
        async (): Promise<void> => {},
        lease,
      );
      jest.advanceTimersByTime(QUEUED_LEASE_RENEW_INTERVAL_MS);
      await flushMicrotasks();
      jest.advanceTimersByTime(QUEUED_LEASE_RENEW_INTERVAL_MS * 2);
      await flushMicrotasks();

      expect(mutate).toHaveBeenCalledTimes(1);
      for (const release of releases) release();
      await drainInProcessWorkers();
    } finally {
      jest.useRealTimers();
      mutate.mockRestore();
    }
  });

  it("renews a full queue's leases a few at a time", async () => {
    const pending: ((value: "renewed") => void)[] = [];
    const mutate = spyOn(runtime, "mutate").mockImplementation(
      <T>(): Promise<T> =>
        new Promise<T>((resolve) => {
          pending.push((value) => resolve(value as T));
        }),
    );
    const releases: (() => void)[] = [];
    jest.useFakeTimers();
    try {
      for (let i = 0; i < 8; i += 1) {
        dispatchInProcessWorker(
          "test-worker",
          (): Promise<void> =>
            new Promise<void>((resolve) => {
              releases.push(resolve);
            }),
          fillerLease(i),
        );
      }
      for (let i = 0; i < 20; i += 1) {
        dispatchInProcessWorker("test-worker", async (): Promise<void> => {}, {
          conversationKey: `acct:a:agent:b:api:${i}`,
          ownerEventId: `event-${i}`,
          ownerGeneration: 1,
        });
      }
      jest.advanceTimersByTime(QUEUED_LEASE_RENEW_INTERVAL_MS);
      expect(mutate).toHaveBeenCalledTimes(16);

      jest.advanceTimersByTime(QUEUED_LEASE_RENEW_INTERVAL_MS);
      expect(mutate).toHaveBeenCalledTimes(16);

      for (const resolve of pending.splice(0)) resolve("renewed");
      await flushMicrotasks();
      expect(mutate).toHaveBeenCalledTimes(20);
      for (const resolve of pending.splice(0)) resolve("renewed");
      await flushMicrotasks();

      for (const release of releases) release();
      await drainInProcessWorkers();
    } finally {
      jest.useRealTimers();
      mutate.mockRestore();
    }
  });

  it("aborts an overrunning run when it reclaims the slot", async () => {
    const releases: (() => void)[] = [];
    let signal: AbortSignal | undefined;
    jest.useFakeTimers();
    try {
      dispatchInProcessWorker(
        "test-worker",
        (context): Promise<void> =>
          new Promise<void>((resolve) => {
            signal = context.abortSignal;
            releases.push(resolve);
          }),
      );
      jest.advanceTimersByTime(10 * 60 * 1000);
      expect(signal?.aborted).toBe(false);
      jest.advanceTimersByTime(5_000);
      expect(signal?.aborted).toBe(true);
      expect((signal?.reason as Error).message).toBe(
        "I ran out of time on this turn.",
      );
      await drainInProcessWorkers();
    } finally {
      jest.useRealTimers();
      for (const release of releases) release();
    }
  });

  it("hands a yielding run's slot to the queued run and resumes it next", async (): Promise<void> => {
    const releases: (() => void)[] = [];
    const started: string[] = [];
    const blocked = (): Promise<void> =>
      new Promise<void>((resolve): void => {
        releases.push(resolve);
      });
    let firstDeadline = 0;
    let resumedDeadline = 0;
    dispatchInProcessWorker(
      "test-worker",
      async (context): Promise<void> => {
        started.push("yielder");
        firstDeadline = context.deadlineMs;
        await blocked();
        await context.yieldSlot!(undefined);
        resumedDeadline = context.deadlineMs;
      },
      fillerLease(0),
    );
    for (let i = 0; i < 7; i += 1) {
      dispatchInProcessWorker(
        "test-worker",
        async (): Promise<void> => {
          started.push(`busy-${i}`);
          await blocked();
        },
        fillerLease(i + 1),
      );
    }
    dispatchInProcessWorker("test-worker", async (): Promise<void> => {
      started.push("queued");
      await blocked();
    });
    await flushMicrotasks();
    expect(started).not.toContain("queued");

    await Bun.sleep(2);
    releases.shift()!();
    await flushMicrotasks();
    expect(started).toContain("queued");
    expect(resumedDeadline).toBe(0);

    releases.shift()!();
    await flushMicrotasks();
    expect(resumedDeadline).toBeGreaterThan(firstDeadline);

    while (releases.length > 0) releases.shift()!();
    await drainInProcessWorkers();
  });

  it("keeps the last slot free for another account", async (): Promise<void> => {
    const pod = heldRuns();
    for (let i = 0; i < WORKER_SLOTS; i += 1) pod.dispatch(`busy-${i}`, "busy");
    expect(pod.started).toHaveLength(WORKER_SLOTS - 1);

    pod.dispatch("other", "other");
    expect(pod.started.at(-1)).toBe("other");
    await pod.release("other");
    expect(pod.started).not.toContain("busy-7");

    await pod.release("busy-0");
    expect(pod.started.at(-1)).toBe("busy-7");
  });

  it("gives a freed slot to a waiting account before the one that fills the pod", async (): Promise<void> => {
    const pod = heldRuns();
    for (let i = 0; i < 12; i += 1) pod.dispatch(`busy-${i}`, "busy");
    for (let i = 0; i < 3; i += 1) pod.dispatch(`other-${i}`, "other");
    expect(pod.started.slice(WORKER_SLOTS - 1)).toEqual(["other-0"]);

    for (let i = 0; i < 3; i += 1) await pod.release(`busy-${i}`);
    expect(pod.started.slice(WORKER_SLOTS)).toEqual([
      "other-1",
      "other-2",
      "busy-7",
    ]);
  });

  it("starts a waiting run of the busy account while others keep arriving", async (): Promise<void> => {
    const pod = heldRuns();
    for (let i = 0; i < WORKER_SLOTS; i += 1) pod.dispatch(`busy-${i}`, "busy");
    pod.dispatch("first", "first");
    for (let i = 0; i < WORKER_SLOTS - 2; i += 1) {
      pod.dispatch(`new-${i}`, `account-${i}`);
      await pod.release(`busy-${i}`);
    }
    expect(pod.started).not.toContain("busy-7");

    pod.dispatch("late", "late");
    await pod.release("busy-6");
    expect(pod.started.at(-1)).toBe("busy-7");
  });

  it("resumes a yielded run after the other accounts that wait", async (): Promise<void> => {
    const pod = heldRuns();
    for (let i = 0; i < WORKER_SLOTS; i += 1) pod.dispatch(`busy-${i}`, "busy");
    pod.dispatch("first", "first");
    const resumed = pod.yieldSlot("busy-0");
    await flushMicrotasks();
    expect(pod.started.at(-1)).toBe("busy-7");

    pod.dispatch("other", "other");
    await pod.release("busy-1");
    expect(pod.started.at(-1)).toBe("other");

    await pod.release("other");
    await resumed;
  });

  it("logs and swallows worker failures like a fire-and-forget invoke", async () => {
    dispatchInProcessWorker("test-worker", async () => {
      throw new Error("worker exploded");
    });
    await drainInProcessWorkers();
  });
});

describe("streamed runs", (): void => {
  let agentLoop: ReturnType<typeof spyOn<typeof harness, "runAgentLoop">>;
  let settle: ReturnType<typeof spyOn<typeof ingress, "settleIngress">>;
  let modelPasses: number;
  let prepared: number;
  let releases: (() => void)[];

  beforeEach((): void => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    modelPasses = 0;
    prepared = 0;
    releases = [];
    const storage = getStorage();
    spyOn(storage.accounts, "getById").mockResolvedValue({
      accountId: "acct_1",
      username: "ada",
      secretHash: "hash",
      status: "active",
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
    });
    spyOn(storage.agentDeployments, "getByAgentId").mockResolvedValue(null);
    spyOn(storage.agents, "getById").mockResolvedValue({
      accountId: "acct_1",
      agentId: "agent_1",
      name: "agent",
      config: {},
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
    });
    spyOn(storage.budgets, "get").mockResolvedValue(null);
    spyOn(runtime, "mutate").mockResolvedValue(null);
    spyOn(runtime, "query").mockResolvedValue(null);
    spyOn(ingress, "acceptIngress").mockResolvedValue({
      outcome: "owner",
      ownerGeneration: 1,
    });
    settle = spyOn(ingress, "settleIngress").mockResolvedValue(1);
    spyOn(Session.prototype, "assertCurrentOwner").mockResolvedValue();
    spyOn(Session.prototype, "createTurnContext").mockImplementation(
      async (): ReturnType<Session["createTurnContext"]> => {
        prepared += 1;

        return {
          messages: [{ role: "user", content: "hi" }],
          system: [],
          ephemeralSystem: [],
          systemContextSnapshot: { cursor: null, messages: [] },
        };
      },
    );
    agentLoop = spyOn(harness, "runAgentLoop").mockImplementation(
      async (): Promise<never> => {
        modelPasses += 1;
        throw new Error("model pass reached");
      },
    );
    for (let slot = 0; slot < WORKER_SLOTS; slot += 1) {
      dispatchInProcessWorker(
        "busy",
        (): Promise<void> =>
          new Promise<void>((resolve): void => {
            releases.push(resolve);
          }),
        fillerLease(slot),
      );
    }
  });

  afterEach(async (): Promise<void> => {
    for (const release of releases) release();
    await drainInProcessWorkers();
    mock.restore();
    resetStorageForTests();
    resetPlanLimitsForTests();
    delete process.env.SERVICE_AUTH_SECRET;
  });

  function streamedRun(index: number, background = false): Promise<Response> {
    return handler(
      coreRequest(
        "POST",
        "/v1/runs",
        {
          authorization: "Bearer service-secret",
          "x-account-id": "acct_1",
        },
        {
          agentId: "agent_1",
          eventId: `event-${index}`,
          conversationKey: `conversation-${index}`,
          events: [{ role: "user", content: "hi" }],
          ...(background ? { background: true } : {}),
        },
      ),
    );
  }

  function fillWorkerQueue(leave = 0): void {
    for (let index = leave; index < MAX_PENDING_WORKER_RUNS; index += 1) {
      dispatchInProcessWorker("queued", async (): Promise<void> => {});
    }
  }

  function stubSessionMessage(): void {
    spyOn(ingress, "prepareSessionMessage").mockResolvedValue({
      candidate: {
        accountId: "acct_1",
        agentId: "agent_1",
        eventId: "acct:acct_1:agent:agent_1:message-1",
        runId: "run_message_1",
        conversationKey: "acct:acct_1:agent:agent_1:slack:C2",
        events: [{ role: "user", content: "from the other run" }],
        requestedMode: "followup",
        idempotencyKey: "message-1",
        configRef: { channel: { channelName: "slack" } },
        delivery: { kind: "channel", channel: "slack" },
      },
      agentConfig: {},
      publicEventId: "message-1",
      publicConversationKey: "C2",
    });
  }

  async function drainWorkerQueue(): Promise<void> {
    for (const release of releases.splice(0)) release();
    await drainInProcessWorkers();
  }

  function settles(): unknown[] {
    return settle.mock.calls.map(([settlement]): unknown => settlement);
  }

  it("waits for a worker slot like every other run, streaming meanwhile", async (): Promise<void> => {
    const responses = await Promise.all([streamedRun(1), streamedRun(2)]);
    await Bun.sleep(20);

    expect(responses.map((response): number => response.status)).toEqual([
      200, 200,
    ]);
    expect(modelPasses).toBe(0);
    expect(prepared).toBe(0);

    for (const release of releases.splice(0)) release();
    const bodies = await Promise.all(
      responses.map((response): Promise<string> => response.text()),
    );
    expect(modelPasses).toBe(2);
    for (const body of bodies) expect(body).toContain("model pass reached");
  });

  it("offers ask_questions to a plain HTTP run, answered by status polling", async (): Promise<void> => {
    const response = await streamedRun(1);
    await drainWorkerQueue();
    await response.text();

    const [session] = agentLoop.mock.calls[0]!;
    const tools = await createTools(
      {
        conversationKey: session.conversationKey,
        session: session,
        modelProviderName: "anthropic",
        modelProvider: undefined,
      },
      {},
    );
    expect(Object.keys(tools)).toEqual(["ask_questions"]);
  });

  it("runs a queued envelope as whoever sent it, trusting hooks no more than it was told", async (): Promise<void> => {
    const sender: PrincipalLink[] = [
      { kind: "user", id: "user_01", channel: "mcp" },
      { kind: "api", keyKind: "account" },
      { kind: "agent", agentId: "agent_0" },
    ];
    spyOn(ingress, "acceptIngress").mockResolvedValue({
      outcome: "queued",
      recovered: {
        eventId: "acct:acct_1:agent:agent_1:queued",
        events: [{ role: "user", content: "queued earlier" }],
        delivery: {
          kind: "async",
          publicEventId: "queued",
          publicConversationKey: "conversation-9",
          statusUrl: "/v1/runs/run_queued",
        },
        requestedMode: "followup",
        appliedMode: "followup",
        appliedToEventId: "acct:acct_1:agent:agent_1:queued",
        contributingEventIds: ["acct:acct_1:agent:agent_1:queued"],
        ownerGeneration: 2,
        configRef: {},
        principalChain: sender,
        startedByUnknown: true,
      },
    });

    const response = await streamedRun(1);
    await drainWorkerQueue();
    await response.text();

    const [session] = agentLoop.mock.calls[0]!;
    expect(session.principal?.chain).toEqual(sender);
    expect(session.startedBy).toBeUndefined();
  });

  it("does not let a queued envelope that names no sender borrow its reply target's", async (): Promise<void> => {
    spyOn(ingress, "acceptIngress").mockResolvedValue({
      outcome: "queued",
      recovered: {
        eventId: "acct:acct_1:agent:agent_1:queued",
        events: [{ role: "user", content: "queued before the deploy" }],
        delivery: {
          kind: "channel",
          channel: "slack",
          identity: { userId: "U1" },
          source: { channelId: "C1" },
        },
        requestedMode: "followup",
        appliedMode: "followup",
        appliedToEventId: "acct:acct_1:agent:agent_1:queued",
        contributingEventIds: ["acct:acct_1:agent:agent_1:queued"],
        ownerGeneration: 2,
        configRef: {},
      },
    });

    const response = await streamedRun(1);
    await drainWorkerQueue();
    await response.text();

    const [session] = agentLoop.mock.calls[0]!;
    // The ledger still names the delivery's user; hooks trust nobody.
    expect(session.principal?.chain).toEqual([
      { kind: "user", id: "U1", channel: "slack" },
    ]);
    expect(session.startedBy).toBeUndefined();
  });

  it("runs an envelope recovered without a stage on its agent's stage, or fails it", async (): Promise<void> => {
    const stage = {
      endpointId: "stage-1",
      projectSlug: "shop",
      stageSlug: "production",
    };
    const lookup = spyOn(
      getStorage().agentDeployments,
      "getByAgentId",
    ).mockResolvedValue({
      ...stage,
      accountId: "acct_1",
      projectId: "project_1",
      stageId: "stage_1",
    });
    const recover = (): Promise<void> =>
      dispatchAppliedIngress(
        {
          accountId: "acct_1",
          agentId: "agent_1",
          conversationKey: "acct:acct_1:agent:agent_1:api:c1",
          publicConversationKey: "c1",
        },
        {
          eventId: "acct:acct_1:agent:agent_1:queued",
          events: [{ role: "user", content: "queued before a restart" }],
          delivery: {
            kind: "async",
            publicEventId: "queued",
            publicConversationKey: "c1",
            statusUrl: "/v1/runs/run_queued",
          },
          requestedMode: "followup",
          appliedMode: "followup",
          appliedToEventId: "acct:acct_1:agent:agent_1:queued",
          contributingEventIds: ["acct:acct_1:agent:agent_1:queued"],
          ownerGeneration: 2,
          configRef: {},
        },
      );

    await recover();
    await drainWorkerQueue();
    expect(agentLoop.mock.calls[0]?.[0]).toMatchObject(stage);

    settle.mockClear();
    lookup.mockRejectedValue(new Error("no answer from storage"));
    await expect(recover()).rejects.toThrow("no answer from storage");
    expect(settles()).toMatchObject([
      { status: "failed", error: "no answer from storage" },
    ]);
    expect(agentLoop).toHaveBeenCalledTimes(1);
  });

  it("starts a session message's run in the sending run's project and stage", async (): Promise<void> => {
    const response = await streamedRun(1);
    await drainWorkerQueue();
    await response.text();
    const [session, , , , options] = agentLoop.mock.calls[0]!;
    const scope = {
      endpointId: "stage-1",
      projectSlug: "shop",
      stageSlug: "development",
    };
    Object.assign(session, scope);
    stubSessionMessage();

    await options?.dispatchSessionMessage?.({
      conversationKey: "C2",
      message: "hi",
    });
    await drainWorkerQueue();

    expect(agentLoop.mock.calls[1]?.[0]).toMatchObject(scope);
  });

  it("tells a session message's run not to trust its sender once someone else steered the sending run", async (): Promise<void> => {
    const response = await streamedRun(1);
    await drainWorkerQueue();
    await response.text();
    const [session, , , , options] = agentLoop.mock.calls[0]!;
    stubSessionMessage();
    const admit = spyOn(ingress, "acceptIngress").mockResolvedValue({
      outcome: "queued",
    });

    await options?.dispatchSessionMessage?.({
      conversationKey: "C2",
      message: "hi",
    });
    session.steeredBy({
      principalChain: [{ kind: "user", id: "U9", channel: "slack" }],
    });
    await options?.dispatchSessionMessage?.({
      conversationKey: "C2",
      message: "hi",
    });

    // The spy also saw the sending run's own admission, first.
    const [trusted, untrusted] = admit.mock.calls
      .slice(-2)
      .map(([candidate]) => candidate);
    expect(trusted?.principalChain).toEqual([
      ...session.principal!.chain!,
      { kind: "agent", agentId: "agent_1" },
    ]);
    expect(trusted?.startedByUnknown).toBeUndefined();
    expect(untrusted?.principalChain).toEqual(trusted?.principalChain);
    expect(untrusted?.startedByUnknown).toBe(true);
  });

  it("starts nothing for a client that left while it waited", async (): Promise<void> => {
    const response = await streamedRun(1);
    await response.body!.cancel();

    for (const release of releases.splice(0)) release();
    await drainInProcessWorkers();
    expect(modelPasses).toBe(0);
    expect(prepared).toBe(0);
    expect(settles()).toEqual([
      expect.objectContaining({ status: "failed", ownerGeneration: 1 }),
    ]);
  });

  it("answers a full queue with 503 and records nothing, so a retry with the same eventId starts a new run", async (): Promise<void> => {
    // Like Convex: an eventId already recorded replays as that run.
    const recorded = new Set<string>();
    spyOn(ingress, "acceptIngress").mockImplementation(
      async (candidate): Promise<ingress.IngressAdmission> => {
        if (recorded.has(candidate.eventId)) {
          return {
            outcome: "duplicate",
            eventId: candidate.eventId,
            runId: candidate.runId,
            status: "failed",
          };
        }
        recorded.add(candidate.eventId);

        return { outcome: "owner", ownerGeneration: 1 };
      },
    );
    fillWorkerQueue();

    const response = await streamedRun(1);

    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
    expect(await response.text()).toBe(
      `data: {"type":"error","error":"In-process worker queue is full","code":"service_unavailable","errorType":"overloaded_error"}\n\n`,
    );
    const recordedBy503 = recorded.size;
    const settledBy503 = settles().length;

    await drainWorkerQueue();
    const retry = await streamedRun(1);

    expect(retry.status).toBe(200);
    expect(retry.headers.get("content-type")).toBe("text/event-stream");
    expect(await retry.text()).toContain("model pass reached");
    expect(modelPasses).toBe(1);
    expect(recordedBy503).toBe(0);
    expect(settledBy503).toBe(0);
  });

  it("does not count a run the full queue turned away against the plan", async (): Promise<void> => {
    // One run a minute: a 503 that kept its count would refuse the retry.
    spyOn(getStorage().budgets, "get").mockResolvedValue({
      enforced: true,
      plan: "free",
      month: "2026-10",
      usedPercent: 0,
      shares: { sandboxHours: 0, hostedMcpHours: 0, storageGb: 0, egressGb: 0 },
      runsPerMinute: 1,
      warned: false,
    });
    fillWorkerQueue();

    expect((await streamedRun(1)).status).toBe(503);

    await drainWorkerQueue();
    const retry = await streamedRun(1);

    expect(retry.status).toBe(200);
    expect(await retry.text()).toContain("model pass reached");
  });

  it("queues a streamed run that passed the door even when the queue filled behind it", async (): Promise<void> => {
    spyOn(ingress, "acceptIngress").mockImplementation(
      async (): Promise<ingress.IngressAdmission> => {
        fillWorkerQueue(1);

        return { outcome: "owner", ownerGeneration: 1 };
      },
    );

    const response = await streamedRun(1);

    expect(response.status).toBe(200);
    expect(settles()).toEqual([]);
    await drainWorkerQueue();
    expect(await response.text()).toContain("model pass reached");
  });

  it("queues a background run that passed the door even when the queue filled behind it", async (): Promise<void> => {
    process.env.PUBLIC_BASE_URL = "https://api.example.test";
    spyOn(runtime, "mutate").mockResolvedValue(true);
    spyOn(ingress, "acceptIngress").mockImplementation(
      async (): Promise<ingress.IngressAdmission> => {
        fillWorkerQueue(1);

        return { outcome: "owner", ownerGeneration: 1 };
      },
    );
    try {
      const response = await streamedRun(1, true);

      expect(response.status).toBe(202);
      expect(settles()).toEqual([]);
      await drainWorkerQueue();
      expect(modelPasses).toBe(1);
    } finally {
      delete process.env.PUBLIC_BASE_URL;
    }
  });

  it("fails a streamed run whose place a recovered envelope took, instead of leaving it owned", async (): Promise<void> => {
    spyOn(ingress, "loadAppliedIngressConfig").mockResolvedValue({});
    spyOn(ingress, "acceptIngress").mockImplementation(
      async (): Promise<ingress.IngressAdmission> => {
        fillWorkerQueue(1);

        return {
          outcome: "owner",
          ownerGeneration: 1,
          recovered: {
            eventId: "recovered-event",
            events: [{ role: "user", content: "earlier" }],
            delivery: {
              kind: "async",
              publicEventId: "recovered-event",
              publicConversationKey: "conversation-1",
              statusUrl: "/v1/runs/recovered",
            },
            requestedMode: "followup",
            appliedMode: "followup",
            appliedToEventId: "recovered-event",
            contributingEventIds: ["recovered-event"],
            ownerGeneration: 2,
            configRef: {},
          },
        };
      },
    );

    const response = await streamedRun(1);

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("In-process worker queue is full");
    expect(settles()).toEqual([
      expect.objectContaining({ status: "failed", ownerGeneration: 1 }),
    ]);
  });

  it("fails a WebSocket run on a core without WebSocket instead of leaving it owned", async (): Promise<void> => {
    const response = await handler(
      coreRequest(
        "POST",
        "/v1/runs",
        {
          authorization: "Bearer service-secret",
          "x-account-id": "acct_1",
        },
        {
          agentId: "agent_1",
          eventId: "event-1",
          conversationKey: "conversation-1",
          connectionId: "connection-1",
          events: [{ role: "user", content: "hi" }],
        },
      ),
    );
    await drainWorkerQueue();

    expect(response.status).toBe(202);
    expect(settles()).toEqual([
      expect.objectContaining({ status: "failed", ownerGeneration: 1 }),
    ]);
  });

  it("admits only as many concurrent requests as the queue has places", async (): Promise<void> => {
    spyOn(ingress, "acceptIngress").mockImplementation(
      async (): Promise<ingress.IngressAdmission> => {
        await Bun.sleep(5);

        return { outcome: "owner", ownerGeneration: 1 };
      },
    );
    fillWorkerQueue(2);

    const responses = await Promise.all(
      [1, 2, 3, 4, 5].map((index): Promise<Response> => streamedRun(index)),
    );

    expect(
      responses
        .map((response): number => response.status)
        .sort((a, b): number => a - b),
    ).toEqual([200, 200, 503, 503, 503]);
    expect(ingress.acceptIngress).toHaveBeenCalledTimes(2);
    expect(settles()).toEqual([]);
    expect(workerQueueFull()).toBe(true);
    await drainWorkerQueue();
    expect(modelPasses).toBe(2);
  });

  it("turns a background run away the same way when the queue is full", async (): Promise<void> => {
    process.env.PUBLIC_BASE_URL = "https://api.example.test";
    try {
      fillWorkerQueue();

      const response = await streamedRun(1, true);

      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("5");
      expect(await response.json()).toMatchObject({
        error: {
          message: "In-process worker queue is full",
          code: "service_unavailable",
        },
      });
      expect(ingress.acceptIngress).not.toHaveBeenCalled();
      expect(settles()).toEqual([]);
    } finally {
      delete process.env.PUBLIC_BASE_URL;
    }
  });

  it("answers an account out of budget with 402, not 503, while the queue is full", async (): Promise<void> => {
    spyOn(getStorage().budgets, "get").mockResolvedValue({
      enforced: true,
      plan: "free",
      month: "2026-10",
      usedPercent: 100,
      shares: { sandboxHours: 0, hostedMcpHours: 0, storageGb: 0, egressGb: 0 },
      runsPerMinute: 60,
      warned: false,
    });
    fillWorkerQueue();

    const response = await streamedRun(1);

    expect(response.status).toBe(402);
    expect(await response.json()).toMatchObject({
      error: { code: "budget_exhausted" },
    });
    expect(ingress.acceptIngress).not.toHaveBeenCalled();
  });

  it("answers an account past its runs per minute with 429, not 503, while the queue is full", async (): Promise<void> => {
    process.env.PUBLIC_BASE_URL = "https://api.example.test";
    spyOn(runtime, "mutate").mockResolvedValue(true);
    spyOn(getStorage().budgets, "get").mockResolvedValue({
      enforced: true,
      plan: "free",
      month: "2026-10",
      usedPercent: 0,
      shares: { sandboxHours: 0, hostedMcpHours: 0, storageGb: 0, egressGb: 0 },
      runsPerMinute: 1,
      warned: false,
    });
    try {
      expect((await streamedRun(1, true)).status).toBe(202);
      fillWorkerQueue(1);

      const response = await streamedRun(2, true);

      expect(response.status).toBe(429);
      expect(await response.json()).toMatchObject({
        error: { code: "plan_limit_exceeded" },
      });
      expect(ingress.acceptIngress).toHaveBeenCalledTimes(1);
    } finally {
      delete process.env.PUBLIC_BASE_URL;
    }
  });

  it("gives back the per-minute run count of a retry that started no run", async (): Promise<void> => {
    process.env.PUBLIC_BASE_URL = "https://api.example.test";
    spyOn(getStorage().budgets, "get").mockResolvedValue({
      enforced: true,
      plan: "free",
      month: "2026-10",
      usedPercent: 0,
      shares: { sandboxHours: 0, hostedMcpHours: 0, storageGb: 0, egressGb: 0 },
      runsPerMinute: 1,
      warned: false,
    });
    spyOn(ingress, "acceptIngress").mockResolvedValue({
      outcome: "duplicate",
      eventId: "event-1",
      runId: "run-1",
      status: "processing",
    });
    try {
      const statuses = [
        (await streamedRun(1)).status,
        (await streamedRun(1, true)).status,
      ];

      expect(statuses).not.toContain(429);
    } finally {
      delete process.env.PUBLIC_BASE_URL;
    }
  });

  it("names the agent's channels only to a job with no conversation of its own", async (): Promise<void> => {
    const storage = getStorage();
    spyOn(storage.agents, "getById").mockResolvedValue({
      accountId: "acct_1",
      agentId: "agent_1",
      name: "agent",
      config: { channels: { slack: { botToken: "secret" } } },
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
    });
    spyOn(storage.agentDeployments, "getByAgentId").mockResolvedValue(null);
    spyOn(storage.crons, "createRun").mockResolvedValue({
      accountId: "acct_1",
      cronId: "cron_1",
      runId: "run_1",
      eventId: "evt_1",
      conversationKey: "cron:cron_1",
      status: "started",
      startedAt: "2026-10-01T09:00:00.000Z",
    });
    spyOn(storage.crons, "failRun").mockResolvedValue();
    const getCron = spyOn(storage.crons, "getById");
    const channelsOf = async (
      start: () => Promise<Response>,
    ): Promise<unknown> => {
      agentLoop.mockClear();
      const response = await start();
      await drainWorkerQueue();
      await response.text();

      return agentLoop.mock.calls[0]![2].channels;
    };
    const fire = (conversationKey?: string): Promise<unknown> => {
      getCron.mockResolvedValue({
        accountId: "acct_1",
        cronId: "cron_1",
        name: "nightly",
        agentId: "agent_1",
        events: [{ role: "user", content: "run" }],
        scheduleExpression: "cron(0 9 * * ? *)",
        status: "active",
        createdAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-01T00:00:00.000Z",
        ...(conversationKey ? { conversationKey: conversationKey } : {}),
      });

      return channelsOf((): Promise<Response> =>
        handler(
          coreRequest(
            "POST",
            "/v1/cron-runs",
            { authorization: "Bearer service-secret" },
            { kind: "cron", accountId: "acct_1", cronId: "cron_1" },
          ),
        ),
      );
    };

    expect(await fire()).toEqual({ slack: {} });
    expect(await fire("visitor-1")).toBeUndefined();
    expect(await fire("cron:other")).toBeUndefined();
    const resumed = async (key: string): Promise<unknown> =>
      (
        await loadReentryTarget(
          "acct_1",
          "agent_1",
          `acct:acct_1:agent:agent_1:api:${key}`,
        )
      )?.agentConfig.channels;
    expect(await resumed("cron:cron_1")).toEqual({ slack: {} });
    expect(await resumed("visitor-1")).toBeUndefined();
    expect(
      await channelsOf((): Promise<Response> => streamedRun(1)),
    ).toBeUndefined();
  });

  it("gives back the per-minute run count of a cron fire that failed to start", async (): Promise<void> => {
    const storage = getStorage();
    spyOn(storage.budgets, "get").mockResolvedValue({
      enforced: true,
      plan: "free",
      month: "2026-10",
      usedPercent: 0,
      shares: { sandboxHours: 0, hostedMcpHours: 0, storageGb: 0, egressGb: 0 },
      runsPerMinute: 1,
      warned: false,
    });
    spyOn(storage.crons, "getById").mockResolvedValue({
      accountId: "acct_1",
      cronId: "cron_1",
      name: "nightly",
      agentId: "agent_1",
      events: [{ role: "user", content: "run" }],
      scheduleExpression: "cron(0 9 * * ? *)",
      status: "active",
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
    });
    // The run never opens: its agent is gone.
    spyOn(storage.agents, "getById").mockResolvedValue(null);
    spyOn(storage.crons, "markFailed").mockResolvedValue();
    const fire = (): Promise<Response> =>
      handler(
        coreRequest(
          "POST",
          "/v1/cron-runs",
          { authorization: "Bearer service-secret" },
          { kind: "cron", accountId: "acct_1", cronId: "cron_1" },
        ),
      ).catch((): Response => new Response(null, { status: 500 }));

    const statuses = [(await fire()).status, (await fire()).status];

    expect(statuses).toEqual([500, 500]);
  });

  it("answers 202 when some answers landed and another was already answered", async (): Promise<void> => {
    const question = (resultId: string): AsyncToolResultRecord => ({
      resultId: resultId,
      parentEventId: `acct:acct_1:agent:agent_1:api:conversation-1:async-question:${resultId}`,
      conversationKey: "acct:acct_1:agent:agent_1:api:conversation-1",
      toolName: "ask_questions",
      toolCallId: `call_${resultId}`,
      input: {
        questions: [{ id: "q", header: "Q", question: "Which?", options: [] }],
        blocking: false,
        answerBy: new Date(Date.now() + 60_000).toISOString(),
      },
      status: "processing",
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
      expiresAt: Date.now() + 60_000,
    });
    spyOn(asyncToolResult, "getAsyncToolResult").mockImplementation(
      async (resultId): Promise<AsyncToolResultRecord> => question(resultId),
    );
    spyOn(getStorage().agentDeployments, "getByAgentId").mockResolvedValue(
      null,
    );
    // A was still open; someone answered B a moment earlier, until `bOpen`.
    let bOpen = false;
    spyOn(
      asyncToolResult,
      "settleAsyncToolResultFromCallback",
    ).mockImplementation(
      async ({ resultId }): Promise<AsyncToolResultRecord | null> =>
        resultId === "async_tool_a" || bOpen
          ? { ...question(resultId), status: "completed" }
          : null,
    );

    const answer = async (): Promise<Response> =>
      handler(
        coreRequest(
          "POST",
          "/v1/runs",
          { authorization: "Bearer service-secret", "x-account-id": "acct_1" },
          {
            agentId: "agent_1",
            eventId: "answer-1",
            conversationKey: "conversation-1",
            answers: [
              { statusId: "async_tool_a", answers: { q: ["yes"] } },
              { statusId: "async_tool_b", answers: { q: ["no"] } },
            ],
          },
        ),
      );
    process.env.PUBLIC_BASE_URL = "https://api.example.test";
    try {
      const admit = spyOn(ingress, "acceptIngress").mockResolvedValue({
        outcome: "owner",
        runId: "run_resumed",
        ownerGeneration: 1,
      });
      const admitted = await answer();
      // A full queue admits nothing, so there is no run to name.
      admit.mockResolvedValue({ outcome: "capacity" });
      const refused = await answer();

      expect(admit).toHaveBeenCalledTimes(2);
      expect(admitted.status).toBe(202);
      expect(await admitted.json()).toMatchObject({
        status: "accepted",
        resultId: "async_tool_a",
        runId: "run_resumed",
        statusUrl: "https://api.example.test/v1/runs/run_resumed",
        alreadyAnswered: ["async_tool_b"],
      });
      expect(refused.status).toBe(202);
      const refusedBody = (await refused.json()) as Record<string, unknown>;
      expect(refusedBody).toMatchObject({ status: "accepted", invoked: false });
      expect(refusedBody).not.toHaveProperty("runId");
      expect(refusedBody).not.toHaveProperty("statusUrl");

      // Both open: A starts a turn, then B's resume finds the queue full.
      bOpen = true;
      admit.mockResolvedValueOnce({
        outcome: "owner",
        runId: "run_resumed",
        ownerGeneration: 1,
      });
      const mixed = await answer();

      expect(await mixed.json()).toMatchObject({
        status: "accepted",
        resultId: "async_tool_b",
        runId: "run_resumed",
        statusUrl: "https://api.example.test/v1/runs/run_resumed",
      });
    } finally {
      delete process.env.PUBLIC_BASE_URL;
    }
  });

  it("resumes an answer as whoever answered it, and other results as whoever launched them", async (): Promise<void> => {
    const launcher: PrincipalLink[] = [
      { kind: "user", id: "user_launch", channel: "mcp" },
      { kind: "api", keyKind: "account" },
    ];
    const row = (
      resultId: string,
      toolName: string,
      principalChain?: PrincipalLink[],
    ): AsyncToolResultRecord => ({
      resultId: resultId,
      parentEventId: `acct:acct_1:agent:agent_1:api:conversation-1:async-bg:${resultId}`,
      conversationKey: "acct:acct_1:agent:agent_1:api:conversation-1",
      toolName: toolName,
      toolCallId: `call_${resultId}`,
      input: {
        questions: [{ id: "q", header: "Q", question: "Which?", options: [] }],
        blocking: false,
        answerBy: new Date(Date.now() + 60_000).toISOString(),
      },
      status: "completed",
      delivery: { kind: "async" },
      ...(principalChain ? { principalChain: principalChain } : {}),
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
      expiresAt: Date.now() + 60_000,
    });
    spyOn(asyncToolResult, "getAsyncToolResult").mockImplementation(
      async (resultId): Promise<AsyncToolResultRecord> => ({
        ...row(resultId, "ask_questions", launcher),
        status: "processing",
      }),
    );
    spyOn(
      asyncToolResult,
      "settleAsyncToolResultFromCallback",
    ).mockImplementation(async ({ resultId }): Promise<AsyncToolResultRecord> =>
      row(resultId, "ask_questions", launcher),
    );
    spyOn(getStorage().agentDeployments, "getByAgentId").mockResolvedValue(
      null,
    );
    spyOn(ingress, "getIngressStatusByEventId").mockResolvedValue(null);
    const admit = spyOn(ingress, "acceptIngress").mockResolvedValue({
      outcome: "queued",
    });

    await handler(
      coreRequest(
        "POST",
        "/v1/runs",
        { authorization: "Bearer service-secret", "x-account-id": "acct_1" },
        {
          agentId: "agent_1",
          eventId: "answer-1",
          conversationKey: "conversation-1",
          answers: [{ statusId: "async_tool_a", answers: { q: ["yes"] } }],
        },
      ),
    );
    await continueAfterAsyncToolSettlement(
      row("async_tool_bg", "bash", launcher),
    );
    await continueAfterAsyncToolSettlement(row("async_tool_old", "bash"));
    // A recovery sweep resumes an answered question without the answer's request.
    await continueAfterAsyncToolSettlement(
      row("async_tool_swept", "ask_questions", launcher),
    );

    const [answered, background, unknown, swept] = admit.mock.calls.map(
      ([candidate]) => candidate,
    );
    expect(answered?.principalChain).toEqual([
      { kind: "api", keyKind: "account" },
    ]);
    expect(answered?.startedByUnknown).toBeUndefined();
    expect(background?.principalChain).toEqual(launcher);
    expect(unknown?.principalChain).toBeUndefined();
    expect(unknown?.startedByUnknown).toBe(true);
    expect(swept?.principalChain).toBeUndefined();
    expect(swept?.startedByUnknown).toBe(true);
  });

  it("gives back the per-minute run count of an answer request that resumed nothing", async (): Promise<void> => {
    spyOn(getStorage().budgets, "get").mockResolvedValue({
      enforced: true,
      plan: "free",
      month: "2026-10",
      usedPercent: 0,
      shares: { sandboxHours: 0, hostedMcpHours: 0, storageGb: 0, egressGb: 0 },
      runsPerMinute: 1,
      warned: false,
    });
    spyOn(asyncToolResult, "getAsyncToolResult").mockImplementation(
      async (resultId): Promise<AsyncToolResultRecord | null> =>
        resultId === "async_tool_gone"
          ? null
          : {
              resultId: resultId,
              parentEventId: `acct:acct_1:agent:agent_1:api:conversation-1:async-question:${resultId}`,
              conversationKey: "acct:acct_1:agent:agent_1:api:conversation-1",
              toolName: "ask_questions",
              toolCallId: "call_1",
              input: {
                questions: [
                  { id: "q", header: "Q", question: "Which?", options: [] },
                ],
                blocking: false,
                answerBy: new Date(Date.now() + 60_000).toISOString(),
              },
              status: "processing",
              createdAt: "2026-10-01T00:00:00.000Z",
              updatedAt: "2026-10-01T00:00:00.000Z",
              expiresAt: Date.now() + 60_000,
            },
    );
    // Someone else answered the open one first.
    spyOn(
      asyncToolResult,
      "settleAsyncToolResultFromCallback",
    ).mockResolvedValue(null);
    const answer = async (statusId: string): Promise<number> =>
      (
        await handler(
          coreRequest(
            "POST",
            "/v1/runs",
            {
              authorization: "Bearer service-secret",
              "x-account-id": "acct_1",
            },
            {
              agentId: "agent_1",
              eventId: `answer-${statusId}`,
              conversationKey: "conversation-1",
              answers: [{ statusId: statusId, answers: { q: ["yes"] } }],
            },
          ),
        )
      ).status;

    const statuses = [
      await answer("async_tool_a"),
      await answer("async_tool_gone"),
      await answer("async_tool_a"),
    ];

    expect(statuses).toEqual([409, 404, 409]);
  });

  it("gives back the per-minute run count of a continue or an event list that starts nothing", async (): Promise<void> => {
    spyOn(getStorage().budgets, "get").mockResolvedValue({
      enforced: true,
      plan: "free",
      month: "2026-10",
      usedPercent: 0,
      shares: { sandboxHours: 0, hostedMcpHours: 0, storageGb: 0, egressGb: 0 },
      runsPerMinute: 1,
      warned: false,
    });
    spyOn(ingress, "acceptIngress").mockResolvedValue({
      outcome: "duplicate",
      eventId: "event-1",
      runId: "run-1",
      status: "processing",
    });
    spyOn(getStorage().agentDeployments, "getByAgentId").mockResolvedValue(
      null,
    );
    const send = async (body: Record<string, unknown>): Promise<number> =>
      (
        await handler(
          coreRequest(
            "POST",
            "/v1/runs",
            {
              authorization: "Bearer service-secret",
              "x-account-id": "acct_1",
            },
            { agentId: "agent_1", conversationKey: "conversation-1", ...body },
          ),
        )
      ).status;
    const assistantOnly = [{ role: "assistant", content: "noted" }];

    const statuses = [
      await send({ eventId: "continue-1", continue: true }),
      await send({ eventId: "continue-2", continue: true }),
      await send({ eventId: "sse-1", events: assistantOnly }),
      await send({ eventId: "bg-1", events: assistantOnly, background: true }),
      await send({ eventId: "continue-3", continue: true }),
    ];

    expect(statuses).not.toContain(429);
  });

  describe("channel messages", (): void => {
    let sent: string[];

    beforeEach((): void => {
      sent = [];
      // No open ask_questions prompt, so the message is a turn.
      spyOn(runtime, "query").mockResolvedValue([]);
    });

    function channelMessage(index: number): ChannelInboundEvent {
      return {
        accountId: "acct_1",
        agentId: "agent_1",
        eventId: `channel-event-${index}`,
        conversationKey: `acct:acct_1:agent:agent_1:tg:${index}`,
        content: "hi",
        events: [{ role: "user", content: "hi" }],
        channelName: "telegram",
        source: { chatId: index },
        channel: {
          sendText: async (text): Promise<void> => {
            sent.push(text);
          },
          sendTyping: async (): Promise<void> => {},
          reactToMessage: async (): Promise<void> => {},
        },
      };
    }

    it("turns a message away on a full queue before the plan counts it or ingress records it", async (): Promise<void> => {
      // One run a minute: a turned-away message that kept its count would refuse redelivery.
      spyOn(getStorage().budgets, "get").mockResolvedValue({
        enforced: true,
        plan: "free",
        month: "2026-10",
        usedPercent: 0,
        shares: {
          sandboxHours: 0,
          hostedMcpHours: 0,
          storageGb: 0,
          egressGb: 0,
        },
        runsPerMinute: 1,
        warned: false,
      });
      fillWorkerQueue();

      const turnedAway = await handleChannelRequest(channelMessage(1)).then(
        (): string => "admitted",
        (err: unknown): string => String(err),
      );

      expect(turnedAway).toBe("Error: In-process worker queue is full");
      await drainWorkerQueue();

      expect(ingress.acceptIngress).not.toHaveBeenCalled();
      expect(settles()).toEqual([]);
      expect(sent).toEqual([]);

      await handleChannelRequest(channelMessage(1));
      await drainInProcessWorkers();

      expect(ingress.acceptIngress).toHaveBeenCalledTimes(1);
      expect(sent).not.toContainEqual(
        expect.stringContaining("Rate limit reached"),
      );
    });

    it("still runs a command that starts no run, such as /stop, while the queue is full", async (): Promise<void> => {
      spyOn(runtime, "mutate").mockResolvedValue(true);
      fillWorkerQueue();

      await handleChannelRequest({
        ...channelMessage(1),
        content: "/help",
        events: [{ role: "user", content: "/help" }],
        commandToken: "/help",
      });

      expect(sent).toEqual([expect.stringContaining("/stop")]);
      expect(ingress.acceptIngress).not.toHaveBeenCalled();
    });

    it("tells an account out of budget its refusal, not the full queue", async (): Promise<void> => {
      spyOn(getStorage().budgets, "get").mockResolvedValue({
        enforced: true,
        plan: "free",
        month: "2026-10",
        usedPercent: 100,
        shares: {
          sandboxHours: 0,
          hostedMcpHours: 0,
          storageGb: 0,
          egressGb: 0,
        },
        runsPerMinute: 60,
        warned: false,
      });
      fillWorkerQueue();

      await handleChannelRequest(channelMessage(1));

      expect(sent).toEqual([expect.stringContaining("monthly resource caps")]);
      expect(ingress.acceptIngress).not.toHaveBeenCalled();
    });

    it("refuses an answer to an open question once the budget is used, before it resumes the run", async (): Promise<void> => {
      spyOn(getStorage().budgets, "get").mockResolvedValue({
        enforced: true,
        plan: "free",
        month: "2026-10",
        usedPercent: 100,
        shares: {
          sandboxHours: 0,
          hostedMcpHours: 0,
          storageGb: 0,
          egressGb: 0,
        },
        runsPerMinute: 60,
        warned: false,
      });
      const mutate = spyOn(runtime, "mutate").mockResolvedValue(null);
      const message = channelMessage(1);
      const pending: PendingQuestionInput = {
        questions: [
          { id: "q", header: "Stage", question: "Which stage?", options: [] },
        ],
        blocking: false,
        answerBy: new Date(Date.now() + 60_000).toISOString(),
      };
      spyOn(questions, "listOpenQuestions").mockResolvedValue([
        {
          pending: pending,
          record: {
            resultId: "async_tool_1",
            parentEventId: `${message.eventId}:async-question:async_tool_1`,
            conversationKey: message.conversationKey,
            toolName: "ask_questions",
            toolCallId: "call_1",
            input: pending,
            status: "processing",
            createdAt: "2026-10-01T00:00:00.000Z",
            updatedAt: "2026-10-01T00:00:00.000Z",
            expiresAt: Date.now() + 60_000,
          },
        },
      ]);

      await handleChannelRequest(message);

      expect(sent).toEqual([expect.stringContaining("monthly resource caps")]);
      expect(mutate).not.toHaveBeenCalledWith(
        "updateAsyncToolResult",
        expect.anything(),
      );
    });

    it("gives back the per-minute run count of a channel answer that resumed nothing", async (): Promise<void> => {
      spyOn(getStorage().budgets, "get").mockResolvedValue({
        enforced: true,
        plan: "free",
        month: "2026-10",
        usedPercent: 0,
        shares: {
          sandboxHours: 0,
          hostedMcpHours: 0,
          storageGb: 0,
          egressGb: 0,
        },
        runsPerMinute: 1,
        warned: false,
      });
      const message = channelMessage(1);
      const pending: PendingQuestionInput = {
        questions: [
          { id: "q", header: "Stage", question: "Which stage?", options: [] },
        ],
        blocking: false,
        answerBy: new Date(Date.now() + 60_000).toISOString(),
      };
      const record: AsyncToolResultRecord = {
        resultId: "async_tool_1",
        parentEventId: `${message.conversationKey}:async-question:async_tool_1`,
        conversationKey: message.conversationKey,
        toolName: "ask_questions",
        toolCallId: "call_1",
        input: pending,
        status: "processing",
        createdAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-01T00:00:00.000Z",
        expiresAt: Date.now() + 60_000,
      };
      spyOn(questions, "listOpenQuestions").mockResolvedValue([
        { pending: pending, record: record },
      ]);
      // The live run already read the answer, so there is nothing to resume.
      spyOn(
        asyncToolResult,
        "settleAsyncToolResultFromCallback",
      ).mockResolvedValue({
        ...record,
        status: "completed",
        handback: "stored",
      });

      await handleChannelRequest(message);
      await handleChannelRequest({ ...message, eventId: "channel-event-2" });

      expect(sent).not.toContainEqual(
        expect.stringContaining("Rate limit reached"),
      );
    });

    describe("trace ids", (): void => {
      const intake: ObservabilityContext = {
        accountId: "acct_1",
        project: "support",
        stage: "development",
        endpointId: "ep_1",
        agentId: "agent_1",
        conversationKey: "acct:acct_1:agent:agent_1:tg:1",
        traceId: "6bd69e2b2e13d333ac4ce563174ee7be",
        otelContext: otelContextApi.active(),
        secretValues: [],
      };
      const usage = { ingressGb: 1 };
      let failed: { log?: string; error: string; run?: string }[];
      let record: ReturnType<typeof spyOn>;

      beforeEach((): void => {
        const events: ConversationIngressEvent[] = [
          { role: "user", content: "hi" },
        ];
        spyOn(sessions, "ingestChannelAttachments").mockResolvedValue({
          inbound: { accountId: "acct_1", agentId: "agent_1", bytes: 1e9 },
          events: events,
          turnEvents: events,
        });
        spyOn(Session.prototype, "takeNextIngress").mockResolvedValue(null);
        record = spyOn(getStorage().budgets, "record").mockResolvedValue(
          undefined,
        );
        failed = [];
        spyOn(harness, "recordFailedTurn").mockImplementation(
          (session, _startedAt, error): void => {
            failed.push({
              log: getObservabilityContext()?.traceId,
              error: error instanceof Error ? error.message : String(error),
              run: session.intakeTraceId,
            });
          },
        );
      });

      async function receive(
        message: ChannelInboundEvent = {
          ...channelMessage(1),
          endpointId: intake.endpointId,
        },
      ): Promise<void> {
        await runWithObservabilityScope(
          (): Promise<void> => handleChannelRequest(message),
          intake,
        );
      }

      function stubCaptionedPhoto(): ConversationIngressEvent[] {
        const caption: ConversationIngressEvent[] = [
          { role: "user", content: "/compact" },
        ];
        spyOn(sessions, "ingestChannelAttachments").mockResolvedValue({
          inbound: { accountId: "acct_1", agentId: "agent_1", bytes: 1e9 },
          events: caption,
          turnEvents: [
            {
              role: "user",
              content: [
                { type: "text", text: "/compact" },
                { type: "image", image: "aGk=", mediaType: "image/png" },
              ],
            },
          ],
        });

        return caption;
      }

      it("links an upload's bytes to the run its message starts", async (): Promise<void> => {
        const runTraceIds: (string | undefined)[] = [];
        spyOn(
          continuation,
          "runAgentLoopUntilSubagentsIdle",
        ).mockImplementation(async (session) => {
          runTraceIds.push(session.intakeTraceId);

          return { didFail: false, failureText: null, questions: [] };
        });

        await receive();
        await drainWorkerQueue();
        await flushUsage();

        expect(runTraceIds).toEqual([intake.traceId]);
        expect(record.mock.calls).toEqual([
          [
            "acct_1",
            usage,
            {
              agentId: "agent_1",
              contributions: [
                {
                  traces: [{ traceId: intake.traceId, endpointId: "ep_1" }],
                  usage: usage,
                },
              ],
            },
            [],
          ],
        ]);
      });

      it("links a photo captioned with a command, since the photo makes it a run", async (): Promise<void> => {
        const caption = stubCaptionedPhoto();
        const run = spyOn(
          continuation,
          "runAgentLoopUntilSubagentsIdle",
        ).mockResolvedValue({
          didFail: false,
          failureText: null,
          questions: [],
        });

        await receive({
          ...channelMessage(1),
          endpointId: intake.endpointId,
          content: "/compact",
          events: caption,
        });
        await drainWorkerQueue();
        await flushUsage();

        expect(run).toHaveBeenCalledTimes(1);
        expect(record.mock.calls[0]?.[2]).toMatchObject({
          contributions: [{ traces: [{ traceId: intake.traceId }] }],
        });
      });

      it("does not say a queued photo captioned with a command will run as one", async (): Promise<void> => {
        spyOn(ingress, "acceptIngress").mockResolvedValue({
          outcome: "queued",
        });
        const caption = stubCaptionedPhoto();
        const message = {
          ...channelMessage(1),
          content: "/compact",
          events: caption,
        };

        await receive(message);
        expect(sent).toEqual([]);

        spyOn(sessions, "ingestChannelAttachments").mockResolvedValue({
          events: caption,
          turnEvents: caption,
        });
        await receive(message);
        expect(sent).toEqual([
          "/compact queued. It runs when the current turn finishes.",
        ]);
      });

      it("counts an upload no run of its own will show, without a link", async (): Promise<void> => {
        const accept = spyOn(ingress, "acceptIngress");
        accept.mockResolvedValue({ outcome: "queued" });
        await receive();
        await flushUsage();
        accept.mockRejectedValue(new Error("database down"));
        await receive().catch((): void => {});
        await flushUsage();
        // No deployment: the trace id in scope is the receiving agent's, not this message's.
        accept.mockResolvedValue({ outcome: "owner", ownerGeneration: 1 });
        await receive(channelMessage(1));
        await flushUsage();

        expect(record.mock.calls).toEqual(
          Array.from({ length: 3 }, () => [
            "acct_1",
            usage,
            { agentId: "agent_1" },
            [],
          ]),
        );
      });

      it("records a failed run for a turn that fails before its run opens", async (): Promise<void> => {
        spyOn(continuation, "runAgentLoopUntilSubagentsIdle").mockRejectedValue(
          new Error("no provider key"),
        );

        await receive();
        await drainWorkerQueue();

        expect(failed).toEqual([
          {
            log: intake.traceId,
            error: "no provider key",
            run: intake.traceId,
          },
        ]);
      });

      it("gives a queued turn a trace id of its own, shared by its logs and its run", async (): Promise<void> => {
        spyOn(ingress, "loadAppliedIngressConfig").mockResolvedValue({});
        spyOn(Session.prototype, "takeNextIngress")
          .mockResolvedValueOnce({
            eventId: "channel-event-2",
            ownerGeneration: 2,
            events: [{ role: "user", content: "again" }],
            delivery: { kind: "channel", channel: "telegram", source: {} },
            requestedMode: "followup",
            appliedMode: "followup",
            appliedToEventId: "channel-event-2",
            contributingEventIds: ["channel-event-2"],
          })
          .mockResolvedValue(null);
        spyOn(
          continuation,
          "runAgentLoopUntilSubagentsIdle",
        ).mockImplementation(async (session) => {
          if (session.eventId === "channel-event-2") throw new Error("second");

          return { didFail: false, failureText: null, questions: [] };
        });

        await receive();
        await drainWorkerQueue();

        expect(failed).toHaveLength(1);
        const { log, run } = failed[0]!;
        expect(run).toMatch(/^[0-9a-f]{32}$/);
        expect(run).not.toBe(intake.traceId);
        expect(log).toBe(run);
      });
    });

    it("stops a model that keeps choosing approval-gated tools after two re-runs", async (): Promise<void> => {
      spyOn(Session.prototype, "persistModelMessages").mockResolvedValue([]);
      const taken = spyOn(
        Session.prototype,
        "takeNextIngress",
      ).mockResolvedValue(null);
      let passes = 0;
      spyOn(continuation, "runAgentLoopUntilSubagentsIdle").mockImplementation(
        async (_session, _turn, _config, _context, reply) => {
          passes += 1;
          // Ends the base's unbounded loop so the test can fail instead of hang.
          if (passes > 10) throw new Error("runaway approval loop");
          await reply.onApprovalRequired?.([
            { approvalId: "a", toolCallId: "c", toolName: "bash", input: {} },
          ]);

          return { didFail: false, failureText: null, questions: [] };
        },
      );

      await handleChannelRequest(channelMessage(1));
      await drainWorkerQueue();

      expect(passes).toBe(3);
      expect(sent).toEqual([expect.stringContaining("need approval")]);
      expect(taken.mock.calls).toEqual([
        [
          expect.objectContaining({
            status: "failed",
            error: expect.stringContaining("need approval"),
          }),
        ],
      ]);
    });
  });
});
