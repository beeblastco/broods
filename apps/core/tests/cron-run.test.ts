import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import type { ModelMessage } from "ai";
import type { AsyncToolResultRecord } from "../src/harness/async-tool-result.ts";
import { runtime } from "../src/shared/convex/runtime.ts";
import type { ConversationDispatchTarget } from "../src/harness/ingress.ts";
import type { AgentRecord } from "../src/shared/domain/agents.ts";
import type { ChannelRecord } from "../src/shared/domain/channel-record.ts";
import type { CronRecord, CronRunRecord } from "../src/shared/domain/cron.ts";
import type { SandboxConfigRecord } from "../src/shared/domain/sandbox-config.ts";
import {
  getStorage,
  resetStorageForTests,
  setStorageForTests,
  type Storage,
} from "../src/shared/storage.ts";
import { fillerLease } from "./helpers/filler-lease.ts";

const { handler } = await import("../src/harness/handler.ts");

const AGENT: AgentRecord = {
  accountId: "acct_1",
  agentId: "agent_1",
  name: "scheduler",
  config: {
    model: { provider: "openai", modelId: "gpt-5.5" },
    channels: { slack: { botToken: "current-token" } },
  },
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
};
const CHANNEL_RECORD: ChannelRecord = {
  accountId: "acct_1",
  channelRecordId: "rec_1",
  platform: "slack",
  externalId: "C1",
  name: "general",
  config: { agentBindings: [], denyTools: ["bash"] },
  status: "active",
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
};
const CHANNEL_TARGET: ConversationDispatchTarget = {
  channelName: "slack",
  source: { teamId: "T1", channelId: "C1" },
};

const originalQuery = runtime.query.bind(runtime);
const originalMutate = runtime.mutate.bind(runtime);
const originalPublicBaseUrl = process.env.PUBLIC_BASE_URL;

let channelTarget: ConversationDispatchTarget | null;
let conversationKey: string | undefined;
let scheduleExpression: string;
let admitted: Record<string, unknown>[];
let failures: string[];
let removed: string[];
let policyServer: ReturnType<typeof Bun.serve> | undefined;
let previousOpaUrl: string | undefined;

beforeEach(() => {
  delete process.env.PUBLIC_BASE_URL;
  channelTarget = null;
  conversationKey = undefined;
  scheduleExpression = "cron(0 9 * * ? *)";
  admitted = [];
  failures = [];
  removed = [];
  setStorageForTests({
    agents: {
      getById: async function (accountId: string, agentId: string) {
        return accountId === AGENT.accountId && agentId === AGENT.agentId
          ? AGENT
          : null;
      },
    },
    agentDeployments: {
      getByAgentId: async function () {
        return null;
      },
    },
    channelRecords: {
      getById: async function (_accountId: string, channelRecordId: string) {
        return channelRecordId === CHANNEL_RECORD.channelRecordId
          ? CHANNEL_RECORD
          : null;
      },
    },
    crons: {
      getById: async function (): Promise<CronRecord> {
        return cron();
      },
      markFailed: async function (): Promise<void> {},
      createRun: async function (): Promise<CronRunRecord> {
        return {
          accountId: "acct_1",
          cronId: "cron_1",
          runId: "run_1",
          eventId: "evt_1",
          conversationKey: conversationKey ?? "",
          status: "started",
          startedAt: "2026-08-14T09:00:00.000Z",
        };
      },
      failRun: async function (
        _accountId: string,
        _cronId: string,
        _runId: string,
        error: string,
      ): Promise<void> {
        failures.push(error);
      },
      remove: async function (
        _accountId: string,
        cronId: string,
      ): Promise<boolean> {
        removed.push(cronId);

        return true;
      },
    },
  } as unknown as Storage);
  runtime.query = async function (name: string) {
    return name === "getConversationTarget" ? channelTarget : null;
  } as never;
  // Admitting as "queued" stops before the async worker, leaving the envelope to assert on.
  runtime.mutate = async function (name: string, args: unknown) {
    if (name === "acceptIngress") {
      admitted.push(args as Record<string, unknown>);
    }

    return { outcome: "queued" };
  } as never;
});

afterEach(() => {
  if (originalPublicBaseUrl === undefined) delete process.env.PUBLIC_BASE_URL;
  else process.env.PUBLIC_BASE_URL = originalPublicBaseUrl;
  resetStorageForTests();
  runtime.query = originalQuery;
  runtime.mutate = originalMutate;
});

describe("handleScheduledCron", () => {
  it("checks a project schedule with its overrides before queuing the exact limits", async (): Promise<void> => {
    const overrides = {
      model: { modelId: "small" },
      tools: { activeTools: ["read"] },
    };
    const requests = enforcePolicy({
      allowed: true,
      matchedRuleIds: ["scheduled"],
    });
    try {
      getStorage().crons.getById = async (): Promise<CronRecord> => ({
        ...cron(),
        managedBy: "cli",
        ...overrides,
      });
      await expect(invokeCron()).rejects.toThrow(
        "Cron conversation is already processing another turn",
      );
      expect(requests[0]).toMatchObject({
        input: {
          action: "agent.invoke",
          trigger: "cron",
          cronName: cron().name,
          cronManagedBy: "cli",
          delivery: "direct",
          override: { ...overrides, hasModel: true, hasTools: true },
        },
      });
      expect(admitted[0]?.configRef).toEqual(overrides);
    } finally {
      await stopPolicy();
    }
  });
  it("refuses a scheduled override before admission when no allow rule matches", async (): Promise<void> => {
    enforcePolicy({ allowed: false, matchedRuleIds: [] });
    getStorage().crons.getById = async (): Promise<CronRecord> => ({
      ...cron(),
      tools: { activeTools: ["read"] },
      model: { modelId: "small" },
    });
    const failures: string[] = [];
    getStorage().crons.markFailed = async (
      _accountId: string,
      _cronId: string,
      error: string,
    ): Promise<void> => {
      failures.push(error);
    };
    await expect(invokeCron()).rejects.toThrow("refused by an agent policy");
    expect(failures).toEqual([
      "Scheduled invocation was refused by an agent policy",
    ]);
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    try {
      const response = await handler({
        method: "POST",
        path: "/v1/cron-runs",
        search: "",
        query: new URLSearchParams(),
        headers: { authorization: "Bearer service-secret" },
        body: JSON.stringify({
          kind: "cron",
          accountId: "acct_1",
          cronId: "cron_1",
          manual: true,
        }),
        clientIp: "",
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        error: { code: "invocation_denied" },
      });
    } finally {
      delete process.env.SERVICE_AUTH_SECRET;
      await stopPolicy();
    }
    expect(admitted).toHaveLength(0);
  });

  it("resumes the channel session named by the cron and replies there", async () => {
    channelTarget = CHANNEL_TARGET;
    conversationKey = "slack:T1:C1";

    await expect(invokeCron()).rejects.toThrow(
      "Cron conversation is already processing another turn",
    );
    expect(admitted).toHaveLength(1);
    expect(admitted[0]?.conversationKey).toBe(
      "acct:acct_1:agent:agent_1:slack:T1:C1",
    );
    expect(admitted[0]?.delivery).toEqual({
      kind: "channel",
      channel: "slack",
      source: CHANNEL_TARGET.source,
    });
    expect(admitted[0]?.configRef).toEqual({
      channel: { channelName: "slack" },
    });
    expect(admitted[0]).not.toHaveProperty("agentConfig");
    expect(failures).toEqual([
      "Cron conversation is already processing another turn",
    ]);
  });

  it("answers 400 to an on-demand run whose limits the agent cannot take", async (): Promise<void> => {
    getStorage().agents.getById = async (): Promise<AgentRecord> => ({
      ...AGENT,
      config: {
        ...AGENT.config,
        harness: { type: "codex", permissionMode: "allow-all" },
        sandboxes: ["sandbox_1"],
      },
    });
    getStorage().crons.getById = async (): Promise<CronRecord> => ({
      ...cron(),
      tools: { requireHook: ["read"] },
    });
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    try {
      const response = await handler({
        method: "POST",
        path: "/v1/cron-runs",
        search: "",
        query: new URLSearchParams(),
        headers: { authorization: "Bearer service-secret" },
        body: JSON.stringify({
          kind: "cron",
          accountId: "acct_1",
          cronId: "cron_1",
          manual: true,
        }),
        clientIp: "",
      });

      expect(response.status).toBe(400);
      expect(admitted).toHaveLength(0);
    } finally {
      delete process.env.SERVICE_AUTH_SECRET;
    }
  });

  it("skips an on-demand dispatch once the job became one-time", async (): Promise<void> => {
    scheduleExpression = "at(2027-01-01T09:00:00)";
    await invokeCron({ manual: true });
    expect(admitted).toHaveLength(0);
    expect(removed).toHaveLength(0);
  });

  it("runs a paused timer only on explicit dispatch", async (): Promise<void> => {
    getStorage().crons.getById = async (): Promise<CronRecord> => ({
      ...cron(),
      status: "paused",
    });
    await invokeCron();
    expect(admitted).toHaveLength(0);
    await expect(invokeCron({ manual: true })).rejects.toThrow(
      "Cron conversation is already processing another turn",
    );
    expect(admitted).toHaveLength(1);
  });

  it("admits a run under the same id its own status URL names", async () => {
    conversationKey = "nightly-maintenance";

    await expect(invokeCron()).rejects.toThrow(
      "Cron conversation is already processing another turn",
    );

    const candidate = admitted[0];
    const delivery = candidate?.delivery as {
      kind: string;
      statusUrl?: string;
    };
    expect(delivery.kind).toBe("async");
    expect(candidate?.runId).toMatch(/^run_[0-9a-f]{32}$/);
    expect(delivery.statusUrl).toBe(`/v1/runs/${String(candidate?.runId)}`);
  });

  it("runs an inherited job apart from the chat it copies", async (): Promise<void> => {
    runtime.query = async function (
      name: string,
      args: { conversationKey: string },
    ) {
      return name === "getConversationTarget" &&
        args.conversationKey.endsWith("slack:T1:C1")
        ? CHANNEL_TARGET
        : null;
    } as never;
    conversationKey = "slack:T1:C1";
    getStorage().crons.getById = async (): Promise<CronRecord> => ({
      ...cron(),
      context: "inherited",
    });

    for (let run = 0; run < 2; run += 1) {
      await expect(invokeCron()).rejects.toThrow(
        "Cron conversation is already processing another turn",
      );
    }

    const keys = admitted.map(
      (candidate): unknown => candidate.conversationKey,
    );
    expect(keys[0]).toMatch(/^acct:acct_1:agent:agent_1:api:cron:cron_1-/);
    expect(new Set(keys).size).toBe(2);
    expect(admitted[0]?.delivery).toMatchObject({ kind: "async" });
    expect(JSON.stringify(admitted[0]?.events)).toContain(
      "copy of conversation slack:T1:C1",
    );
  });

  it("copies a channel the agent has only listened to", async (): Promise<void> => {
    runtime.query = async function (
      name: string,
      args: { conversationKey: string },
    ) {
      return name === "listConversationEvents"
        ? {
            page: args.conversationKey.includes(":api:") ? [] : [{}],
            isDone: true,
            continueCursor: null,
          }
        : null;
    } as never;
    conversationKey = "slack:T1:C1";
    getStorage().crons.getById = async (): Promise<CronRecord> => ({
      ...cron(),
      context: "inherited",
    });

    await expect(invokeCron()).rejects.toThrow(
      "Cron conversation is already processing another turn",
    );
    expect(admitted[0]?.conversationKey).toMatch(/:api:cron:cron_1-/);
  });

  it.each([
    ["the chat does not exist", {}, "Conversation not found: slack:T1:C1"],
    [
      "the agent runs on a harness",
      {
        harness: {
          type: "codex" as const,
          permissionMode: "allow-all" as const,
        },
      },
      "does not work on a harness agent",
    ],
  ])(
    "fails an inherited run when %s",
    async (_when, config, message): Promise<void> => {
      conversationKey = "slack:T1:C1";
      const query = runtime.query.bind(runtime);
      runtime.query = async function (name: string, args: unknown) {
        return name === "listConversationEvents"
          ? { page: [], isDone: true, continueCursor: null }
          : query(name as never, args as never);
      } as never;
      getStorage().agents.getById = async (): Promise<AgentRecord> => ({
        ...AGENT,
        config: { ...AGENT.config, ...config },
      });
      getStorage().crons.getById = async (): Promise<CronRecord> => ({
        ...cron(),
        context: "inherited",
      });

      process.env.SERVICE_AUTH_SECRET = "service-secret";
      try {
        const response = await handler({
          method: "POST",
          path: "/v1/cron-runs",
          search: "",
          query: new URLSearchParams(),
          headers: { authorization: "Bearer service-secret" },
          body: JSON.stringify({
            kind: "cron",
            accountId: "acct_1",
            cronId: "cron_1",
            manual: true,
          }),
          clientIp: "",
        });

        expect(response.status).toBe(400);
        expect(await response.text()).toContain(message);
        expect(admitted).toHaveLength(0);
      } finally {
        delete process.env.SERVICE_AUTH_SECRET;
      }
    },
  );

  it("keeps a cron with no live session on its own direct conversation", async () => {
    conversationKey = "nightly-maintenance";

    await expect(invokeCron()).rejects.toThrow(
      "Cron conversation is already processing another turn",
    );
    expect(admitted[0]?.conversationKey).toBe(
      "acct:acct_1:agent:agent_1:api:nightly-maintenance",
    );
    expect(admitted[0]?.delivery).toMatchObject({ kind: "async" });
    expect(removed).toEqual([]);
  });

  it("retires a one-time job whose run could not even start", async () => {
    scheduleExpression = "at(2027-01-01T09:00:00)";

    await expect(invokeCron()).rejects.toThrow(
      "Cron conversation is already processing another turn",
    );
    expect(removed).toEqual(["cron_1"]);
  });

  it("settles an owned run whose worker the full queue refused", async (): Promise<void> => {
    const { dispatchInProcessWorker, drainInProcessWorkers } =
      await import("../src/harness/worker-queue.ts");
    const releases: (() => void)[] = [];
    for (let index = 0; index < 1008; index += 1) {
      dispatchInProcessWorker(
        "busy",
        (): Promise<void> =>
          index < 8
            ? new Promise<void>((resolve): void => {
                releases.push(resolve);
              })
            : Promise.resolve(),
        fillerLease(index),
      );
    }
    const mutations: [string, Record<string, unknown>][] = [];
    runtime.mutate = async function (
      name: string,
      args: Record<string, unknown>,
    ) {
      mutations.push([name, args]);
      if (name === "acceptIngress") {
        return { outcome: "owner", ownerGeneration: 1 };
      }

      return name === "createAsyncAgentResult" ? true : null;
    } as never;
    try {
      await expect(invokeCron()).rejects.toThrow(
        "In-process worker queue is full",
      );
    } finally {
      for (const release of releases.splice(0)) release();
      await drainInProcessWorkers();
    }

    expect(failures).toEqual(["In-process worker queue is full"]);
    expect(mutations.map(([name]): string => name)).toContain(
      "updateAsyncAgentResult",
    );
    expect(
      mutations.find(([name]): boolean => name === "settleIngress")?.[1],
    ).toMatchObject({ status: "failed", ownerGeneration: 1 });
  });

  it("releases an owned conversation when marking the cron run failed also fails", async (): Promise<void> => {
    getStorage().crons.failRun = async function (): Promise<void> {
      throw new Error("cron store unavailable");
    };
    const mutations: [string, Record<string, unknown>][] = [];
    runtime.mutate = async function (
      name: string,
      args: Record<string, unknown>,
    ) {
      mutations.push([name, args]);
      if (name === "acceptIngress") {
        return { outcome: "owner", ownerGeneration: 1 };
      }
      if (name === "createAsyncAgentResult") {
        throw new Error("result store unavailable");
      }

      return null;
    } as never;

    await expect(invokeCron()).rejects.toThrow("result store unavailable");
    expect(
      mutations.find(([name]): boolean => name === "settleIngress")?.[1],
    ).toMatchObject({ status: "failed", ownerGeneration: 1 });
  });

  it("frames the stored instructions with the schedule that fired", async () => {
    await expect(
      invokeCron({ scheduledTime: "2026-08-14T09:00:00Z" }),
    ).rejects.toThrow("Cron conversation is already processing another turn");

    const [event] = admitted[0]?.events as ModelMessage[];
    expect(event?.role).toBe("user");
    expect(event?.content).toContain(
      '<scheduled-task name="daily-standup" schedule="cron(0 9 * * ? *)">',
    );
    expect(event?.content).toContain(
      "The scheduler started this run at 2026-08-14T09:00:00.000Z",
    );
    expect(event?.content).toContain(
      "A scheduled run has no scheduling tools at all",
    );
    expect(event?.content).toContain("Post the standup summary.");
  });
});

describe("background job continuation", () => {
  it("resumes a channel session on its record-narrowed config", async () => {
    const job: AsyncToolResultRecord = {
      resultId: "job_1",
      parentEventId: "acct:acct_1:agent:agent_1:evt_1",
      conversationKey: "acct:acct_1:agent:agent_1:slack:T1:C1",
      toolName: "bash",
      toolCallId: "call_1",
      input: {},
      status: "processing",
      createdAt: "2026-08-14T09:00:00.000Z",
      updatedAt: "2026-08-14T09:00:00.000Z",
      delivery: {
        kind: "channel",
        channelName: "slack",
        source: CHANNEL_TARGET.source,
      },
      expiresAt: 0,
    };
    const answers: Record<string, unknown> = {
      getAsyncToolResult: job,
      getAsyncToolToken: true,
      getConversationTarget: {
        ...CHANNEL_TARGET,
        channelRecordId: CHANNEL_RECORD.channelRecordId,
      },
    };
    runtime.query = async function (name: string) {
      return answers[name] ?? null;
    } as never;
    runtime.mutate = async function (name: string, args: unknown) {
      if (name === "updateAsyncToolResult") {
        return { ...job, status: "completed", response: "done" };
      }
      admitted.push(args as Record<string, unknown>);

      return { outcome: "queued" };
    } as never;

    const response = await handler({
      method: "POST",
      path: "/v1/sandbox-jobs/job_1/complete",
      search: "",
      query: new URLSearchParams(),
      headers: { "x-job-token": "token" },
      body: JSON.stringify({ status: "completed", response: "done" }),
      clientIp: "127.0.0.1",
    });

    expect(response.status).toBe(202);
    expect(admitted[0]?.configRef).toEqual({
      channel: {
        channelName: "slack",
        channelRecordId: CHANNEL_RECORD.channelRecordId,
      },
    });
    expect(admitted[0]).not.toHaveProperty("agentConfig");
  });

  it("stores a job's output scrubbed of its sandbox's env values", async () => {
    setStorageForTests({
      agents: {
        getById: async function (): Promise<AgentRecord> {
          return { ...AGENT, config: { ...AGENT.config, sandboxes: ["sb_1"] } };
        },
      },
      agentDeployments: {
        getByAgentId: async function () {
          return null;
        },
      },
      sandboxConfigs: {
        getById: async function (): Promise<SandboxConfigRecord> {
          return {
            accountId: "acct_1",
            sandboxId: "sb_1",
            name: "box",
            config: {
              provider: "lambda",
              envVars: { DATABASE_URL: "postgres://sandbox-env-value" },
            },
            createdAt: "2026-08-01T00:00:00.000Z",
            updatedAt: "2026-08-01T00:00:00.000Z",
          };
        },
      },
    } as unknown as Storage);
    const job: AsyncToolResultRecord = {
      resultId: "job_2",
      parentEventId: "acct:acct_1:agent:agent_1:evt_2",
      conversationKey: "acct:acct_1:agent:agent_1:api:c1",
      toolName: "bash",
      toolCallId: "call_2",
      input: {},
      status: "processing",
      createdAt: "2026-08-14T09:00:00.000Z",
      updatedAt: "2026-08-14T09:00:00.000Z",
      expiresAt: 0,
    };
    const answers: Record<string, unknown> = {
      getAsyncToolResult: job,
      getAsyncToolToken: true,
    };
    runtime.query = async function (name: string) {
      return answers[name] ?? null;
    } as never;
    const settles: Record<string, unknown>[] = [];
    runtime.mutate = async function (name: string, args: unknown) {
      if (name === "updateAsyncToolResult") {
        settles.push(args as Record<string, unknown>);

        return { ...job, status: "completed", response: "done" };
      }

      return { outcome: "queued" };
    } as never;

    await handler({
      method: "POST",
      path: "/v1/sandbox-jobs/job_2/complete",
      search: "",
      query: new URLSearchParams(),
      headers: { "x-job-token": "token" },
      body: JSON.stringify({
        status: "completed",
        response: {
          stdout: "connected to postgres://sandbox-env-value",
          nextPageToken: "page-2",
        },
      }),
      clientIp: "127.0.0.1",
    });

    expect(settles[0]?.response).toEqual({
      stdout: "connected to [redacted]",
      nextPageToken: "page-2",
    });
  });
});

describe("queued envelope without a config ref", () => {
  it("is settled failed instead of running on another turn's config", async () => {
    const { dispatchAppliedIngress } =
      await import("../src/harness/handler.ts");
    const writes: { name: string; args: Record<string, unknown> }[] = [];
    runtime.mutate = async function (name: string, args: unknown) {
      writes.push({ name: name, args: args as Record<string, unknown> });

      return null;
    } as never;

    await expect(
      dispatchAppliedIngress(
        {
          accountId: "acct_1",
          agentId: "agent_1",
          conversationKey: "acct:acct_1:agent:agent_1:api:c1",
          publicConversationKey: "c1",
        },
        {
          eventId: "evt_old_pod",
          events: [{ role: "user", content: "queued before the rollout" }],
          delivery: {
            kind: "async",
            publicEventId: "evt_old_pod",
            publicConversationKey: "c1",
            statusUrl: "/v1/runs/run_old",
          },
          requestedMode: "followup",
          appliedMode: "followup",
          appliedToEventId: "evt_old_pod",
          contributingEventIds: ["evt_old_pod"],
          ownerGeneration: 2,
        },
      ),
    ).rejects.toThrow("Queued turn was admitted before config refs; retry");

    expect(
      writes.find((write) => write.args.status === "failed")?.args,
    ).toMatchObject({
      ownerEventId: "evt_old_pod",
      ownerGeneration: 2,
      status: "failed",
      error: "Queued turn was admitted before config refs; retry",
    });
  });
});

describe("settleCronRun", () => {
  it("records the outcome of a run that settled", async () => {
    const { settleCronRun } = await import("../src/harness/handler.ts");
    const completeRun = mock(async function (): Promise<void> {});
    setStorageForTests({
      crons: { completeRun: completeRun },
    } as unknown as Storage);

    await settleCronRun(
      "acct_1",
      { cronId: "cron_1", runId: "run_1" },
      { status: "completed", response: "done" },
    );

    expect(completeRun).toHaveBeenCalledWith(
      "acct_1",
      "cron_1",
      "run_1",
      "done",
    );
  });

  it("leaves a paused run open for the turn that answers it", async () => {
    const { settleCronRun } = await import("../src/harness/handler.ts");
    const failRun = mock(async function (): Promise<void> {});
    setStorageForTests({
      crons: { failRun: failRun },
    } as unknown as Storage);

    await settleCronRun(
      "acct_1",
      { cronId: "cron_1", runId: "run_1" },
      { status: "awaiting_approval", approvals: [] },
    );

    expect(failRun).not.toHaveBeenCalled();
  });
});

function cron(): CronRecord {
  return {
    accountId: "acct_1",
    cronId: "cron_1",
    name: "daily-standup",
    agentId: "agent_1",
    events: [{ role: "user", content: "Post the standup summary." }],
    ...(conversationKey ? { conversationKey: conversationKey } : {}),
    scheduleExpression: scheduleExpression,
    status: "active",
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
}

// Serves one fixed OPA decision under an enforcing policy; returns the inputs OPA saw.
function enforcePolicy(result: {
  allowed: boolean;
  matchedRuleIds: string[];
}): unknown[] {
  const requests: unknown[] = [];
  policyServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request): Promise<Response> => {
      requests.push(await request.json());
      return Response.json({ result: result });
    },
  });
  previousOpaUrl = process.env.OPA_BASE_URL;
  process.env.OPA_BASE_URL = policyServer.url.origin;
  getStorage().agents.getById = async (): Promise<AgentRecord> => ({
    ...AGENT,
    config: { ...AGENT.config, policies: ["policy"] },
  });
  getStorage().agentPolicies = {
    getById: async () => ({
      accountId: AGENT.accountId,
      policyId: "policy",
      name: "policy",
      document: {
        version: 1,
        mode: "enforce",
        rules: [
          { id: "scheduled", actions: ["agent.invoke"], effect: "allow" },
        ],
      },
      status: "active",
      createdAt: AGENT.createdAt,
      updatedAt: AGENT.updatedAt,
    }),
  };

  return requests;
}

function invokeCron(
  overrides: { scheduledTime?: string; manual?: boolean } = {},
): Promise<Response> {
  return handler({
    kind: "cron",
    accountId: "acct_1",
    cronId: "cron_1",
    ...overrides,
  } as Parameters<typeof handler>[0]);
}

async function stopPolicy(): Promise<void> {
  await policyServer?.stop(true);
  policyServer = undefined;
  if (previousOpaUrl === undefined) delete process.env.OPA_BASE_URL;
  else process.env.OPA_BASE_URL = previousOpaUrl;
}
