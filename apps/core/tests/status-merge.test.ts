import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { convexToJson, jsonToConvex, type Value } from "convex/values";
import {
  recordAsyncAgentResult,
  type AsyncAgentOutcome,
} from "../src/harness/async-agent-result.ts";
import { outcomeSettlement } from "../src/harness/ingress.ts";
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
const APPROVALS = [
  {
    approvalId: "approval-1",
    toolCallId: "call-1",
    toolName: "bash",
    input: { shell: "true" },
  },
];

const originalQuery = runtime.query.bind(runtime);
const originalMutate = runtime.mutate.bind(runtime);
let ingressRow: Record<string, unknown> | null;
let asyncRow: Record<string, unknown> | null;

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
    if (name === "getAsyncAgentResult") return asyncRow;

    return null;
  }) as never;
});

afterEach(() => {
  resetStorageForTests();
  runtime.query = originalQuery;
  runtime.mutate = originalMutate;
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

  it("serves an approval input with keys Convex refuses as the model wrote it", async () => {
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
    const writes: Record<string, unknown>[] = [];
    runtime.mutate = (async (_name: string, args: Value) => {
      writes.push(jsonToConvex(convexToJson(args)) as Record<string, unknown>);

      return null;
    }) as never;
    await recordAsyncAgentResult(SCOPED_EVENT_ID, outcome);
    ingressRow = ingress({
      result: jsonToConvex(
        convexToJson(outcomeSettlement(outcome).result as Value),
      ),
    });
    asyncRow = {
      ...writes[0],
      conversationKey: SCOPED_CONVERSATION_KEY,
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-06-01T00:00:01.000Z",
      expiresAt: 1780000000,
    };

    const payload = await responseJson(await statusRequest());
    expect(JSON.stringify(writes[0])).toContain('"~%24eq":1');
    expect(payload).toMatchObject({
      approvals: approvals,
      result: outcome,
    });
  });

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
