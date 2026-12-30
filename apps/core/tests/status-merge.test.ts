import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { convexToJson, jsonToConvex, type Value } from "convex/values";
import {
  recordAsyncAgentResult,
  type AsyncAgentOutcome,
} from "../src/harness/async-agent-result.ts";
import { turnSettlement } from "../src/harness/continuation.ts";
import {
  outcomeSettlement,
  settleIngress,
  takeNextIngress,
} from "../src/harness/ingress.ts";
import {
  hashAccountSecret,
  type AccountRecord,
} from "../src/shared/domain/accounts.ts";
import {
  resetStorageForTests,
  setStorageForTests,
  type Storage,
} from "../src/shared/storage.ts";
import { runtime } from "../src/shared/convex/runtime.ts";
import { coreRequest, responseJson } from "./helpers/http.ts";

const { handler } = await import("../src/harness/handler.ts");

const ACCOUNT: AccountRecord = {
  accountId: "acct_1",
  username: "tester",
  secretHash: hashAccountSecret("bask_known-secret"),
  status: "active",
  createdAt: "2026-06-01T00:00:00.000Z",
  updatedAt: "2026-06-01T00:00:00.000Z",
};
const RUN_ID = `run_${"a".repeat(32)}`;
const SCOPED_EVENT_ID = "acct:acct_1:agent:agent_1:api:one";
const SCOPED_CONVERSATION_KEY = "acct:acct_1:agent:agent_1:api:conversation-1";
const OWNER = {
  conversationKey: SCOPED_CONVERSATION_KEY,
  ownerEventId: SCOPED_EVENT_ID,
  ownerGeneration: 1,
};
const APPROVALS = [
  {
    approvalId: "approval-1",
    toolCallId: "call-1",
    toolName: "bash",
    input: { shell: "true" },
  },
];

interface StoredRun {
  result: unknown;
  row: Record<string, unknown>;
}

const originalQuery = runtime.query.bind(runtime);
const originalMutate = runtime.mutate.bind(runtime);
const writes: Record<string, unknown>[] = [];
let ingressRow: Record<string, unknown> | null;
let asyncRow: Record<string, unknown> | null;
let joinedRow: Record<string, unknown> | null = null;

beforeEach(() => {
  setStorageForTests({
    accounts: {
      getById: async (accountId: string) =>
        accountId === ACCOUNT.accountId ? ACCOUNT : null,
      getBySecretHash: async (secretHash: string) =>
        secretHash === ACCOUNT.secretHash ? ACCOUNT : null,
    },
    agentDeployments: {
      getByApiKeyHash: async () => null,
    },
  } as unknown as Storage);
  runtime.query = (async (name: string) => {
    if (name === "getIngressStatus") return ingressRow;
    if (name === "getIngressStatusWithResult") {
      return ingressRow ? { ingress: ingressRow, asyncResult: asyncRow } : null;
    }
    if (name === "getIngressStatusByEventId") return joinedRow;
    if (name === "getAsyncAgentResult") return asyncRow;

    return null;
  }) as never;
});

afterEach(() => {
  resetStorageForTests();
  runtime.query = originalQuery;
  runtime.mutate = originalMutate;
  writes.length = 0;
});

function statusRequest(): Promise<Response> {
  return handler(
    coreRequest("GET", `/v1/runs/${RUN_ID}`, {
      authorization: "Bearer bask_known-secret",
    }),
  );
}

function ingress(overrides: Record<string, unknown> = {}): {
  eventId: string;
  runId: string;
  agentId: string;
  conversationKey: string;
  requestedMode: string;
  status: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
} {
  return {
    eventId: SCOPED_EVENT_ID,
    runId: RUN_ID,
    agentId: "agent_1",
    conversationKey: SCOPED_CONVERSATION_KEY,
    requestedMode: "reject",
    status: "completed",
    createdAt: 1,
    updatedAt: 2,
    expiresAt: 3,
    ...overrides,
  };
}

describe("status route ingress/async merge", () => {
  it("surfaces awaiting_approval and approvals top-level over a settled envelope", async () => {
    ingressRow = ingress({
      result: { status: "awaiting_approval", approvals: APPROVALS },
    });
    asyncRow = {
      eventId: SCOPED_EVENT_ID,
      conversationKey: SCOPED_CONVERSATION_KEY,
      status: "awaiting_approval",
      approvals: APPROVALS,
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-06-01T00:00:01.000Z",
      expiresAt: 1780000000,
    };

    const response = await statusRequest();
    expect(response.status).toBe(200);
    const payload = await responseJson(response);
    expect(payload).toMatchObject({
      status: "awaiting_approval",
      approvals: APPROVALS,
      conversationKey: "conversation-1",
    });
  });

  it.each<[string, (outcome: AsyncAgentOutcome) => Promise<StoredRun>]>([
    [
      "the run's settle",
      async (outcome) => {
        await settleIngress({
          conversationKey: SCOPED_CONVERSATION_KEY,
          ownerEventId: SCOPED_EVENT_ID,
          ownerGeneration: 1,
          ...outcomeSettlement(outcome),
          asyncResult: { eventIds: [SCOPED_EVENT_ID], outcome: outcome },
        });
        const settled = writes[0] as {
          result: unknown;
          asyncResult: { outcome: Record<string, unknown> };
        };

        return { result: settled.result, row: settled.asyncResult.outcome };
      },
    ],
    [
      "the fallback row",
      async (outcome) => {
        await takeNextIngress(OWNER, outcomeSettlement(outcome));
        await recordAsyncAgentResult(SCOPED_EVENT_ID, outcome);
        const settled = writes[0] as { settle: { result: unknown } };

        return { result: settled.settle.result, row: writes[1] ?? {} };
      },
    ],
  ])(
    "serves an approval input with keys Convex refuses, written by %s, as the model wrote it",
    async (_, write) => {
      const approvals = [
        {
          approvalId: "approval-1",
          toolCallId: "call-1",
          toolName: "kb__search",
          input: { filters: { $eq: 1 }, "~tag": 1 },
        },
      ];
      const outcome: AsyncAgentOutcome = {
        status: "awaiting_approval",
        approvals: approvals,
      };
      runtime.mutate = (async (_name: string, args: Value) => {
        writes.push(wire(args) as Record<string, unknown>);

        return null;
      }) as never;
      const stored = await write(outcome);
      ingressRow = ingress({ result: stored.result });
      asyncRow = {
        ...stored.row,
        eventId: SCOPED_EVENT_ID,
        conversationKey: SCOPED_CONVERSATION_KEY,
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-06-01T00:00:01.000Z",
        expiresAt: 1780000000,
      };

      const payload = await responseJson(await statusRequest());
      expect(JSON.stringify(stored)).toContain('{"~":"[\\"$eq\\"]","~0":1}');
      expect(payload).toMatchObject({
        approvals: structuredClone(approvals),
        result: structuredClone(outcome),
      });
    },
  );

  it.each([
    ["an escaped shape inside", { data: { "~": '["a"]', "~0": 1 } }],
    ["a refused key at its root", { $eq: 1 }],
  ])(
    "serves a completed response that reads as paused, with %s, as it was written",
    async (_, fields) => {
      const response = { status: "awaiting_approval", ...fields };
      runtime.mutate = (async (_name: string, args: Value) => {
        writes.push(wire(args) as Record<string, unknown>);

        return null;
      }) as never;
      // Async and subagent runs settle by outcomeSettlement, direct runs by turnSettlement.
      for (const settlement of [
        outcomeSettlement({ status: "completed", response: response }),
        turnSettlement({
          didFail: false,
          failureText: null,
          finalResponse: response,
          approvals: [],
          questions: [],
        }),
      ]) {
        writes.length = 0;
        await settleIngress({ ...OWNER, ...settlement });
        ingressRow = ingress({ result: writes[0]?.result });

        const payload = await responseJson(await statusRequest());
        expect(payload).toMatchObject({ result: structuredClone(response) });
      }
    },
  );

  it("keeps polling alive while detached async tools are still running", async () => {
    ingressRow = ingress({
      result: { status: "waiting_for_async_tools" },
    });
    asyncRow = {
      eventId: SCOPED_EVENT_ID,
      conversationKey: SCOPED_CONVERSATION_KEY,
      status: "processing",
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-06-01T00:00:01.000Z",
      expiresAt: 1780000000,
    };

    const payload = await responseJson(await statusRequest());
    expect(payload).toMatchObject({ status: "processing" });
  });

  it("returns the completed response once the async record settles", async () => {
    ingressRow = ingress();
    asyncRow = {
      eventId: SCOPED_EVENT_ID,
      conversationKey: SCOPED_CONVERSATION_KEY,
      status: "completed",
      response: { answer: "done" },
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-06-01T00:00:01.000Z",
      expiresAt: 1780000000,
    };

    const payload = await responseJson(await statusRequest());
    expect(payload).toMatchObject({
      status: "completed",
      response: { answer: "done" },
    });
  });

  it("reports a dead run's expired envelope over the row it left processing", async () => {
    ingressRow = ingress({ status: "expired" });
    asyncRow = {
      eventId: SCOPED_EVENT_ID,
      conversationKey: SCOPED_CONVERSATION_KEY,
      status: "processing",
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-06-01T00:00:01.000Z",
      expiresAt: 1780000000,
    };

    const payload = await responseJson(await statusRequest());
    expect(payload).toMatchObject({ status: "expired" });
  });

  it("serves pure ingress statuses unchanged when no async record exists", async () => {
    ingressRow = ingress({ status: "queued" });
    asyncRow = null;

    const payload = await responseJson(await statusRequest());
    expect(payload).toMatchObject({
      status: "queued",
      requestedMode: "reject",
    });
  });

  it("names the agent the stored run belongs to", async () => {
    ingressRow = ingress({ agentId: "agent_child" });
    asyncRow = null;

    const payload = await responseJson(await statusRequest());
    expect(payload).toMatchObject({ agentId: "agent_child" });
  });

  it("returns 404 when the run id resolves to nothing", async () => {
    ingressRow = null;
    asyncRow = null;

    const response = await statusRequest();
    expect(response.status).toBe(404);
  });
});

describe("stop route", () => {
  async function stopRun(stopped: boolean): Promise<unknown> {
    runtime.mutate = (async (name: string, args: Record<string, unknown>) => {
      writes.push({ name: name, ...args });

      return { stopped: stopped, queuedCount: 0 };
    }) as never;
    const response = await handler(
      coreRequest(
        "POST",
        "/v1/runs/stop",
        { authorization: "Bearer bask_known-secret" },
        JSON.stringify({ runId: RUN_ID }),
      ),
    );
    expect(response.status).toBe(200);

    return await responseJson(response);
  }

  it("stops the conversation only while the named run itself owns it", async () => {
    ingressRow = ingress({ status: "processing" });
    asyncRow = null;

    expect(await stopRun(true)).toEqual({
      runId: RUN_ID,
      stopping: true,
      status: "processing",
    });
    expect(writes).toEqual([
      {
        name: "stopIngressOwner",
        accountId: "acct_1",
        agentId: "agent_1",
        conversationKey: SCOPED_CONVERSATION_KEY,
        expectedOwnerEventId: SCOPED_EVENT_ID,
      },
    ]);
  });

  it("says a run that waits for an answer was not stopped, and waits", async () => {
    ingressRow = ingress({ result: { status: "awaiting_input" } });
    asyncRow = { status: "awaiting_input" };

    expect(await stopRun(false)).toEqual({
      runId: RUN_ID,
      stopping: false,
      status: "awaiting_input",
    });
  });

  it("names the live run that a steered message joined", async () => {
    ingressRow = ingress({
      status: "processing",
      appliedToEventId: "acct:acct_1:agent:agent_1:api:live",
    });
    asyncRow = null;
    joinedRow = ingress({ runId: `run_${"b".repeat(32)}` });

    expect(await stopRun(false)).toEqual({
      runId: RUN_ID,
      stopping: false,
      status: "processing",
      joinedRunId: `run_${"b".repeat(32)}`,
    });
  });
});

function wire(value: unknown): unknown {
  return jsonToConvex(convexToJson(value as Value));
}
