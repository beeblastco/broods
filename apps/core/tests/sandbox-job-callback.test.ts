import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as asyncToolResult from "../src/harness/async-tool-result.ts";
import type { AsyncToolResultRecord } from "../src/harness/async-tool-result.ts";
import { hasLiveOwner, takeNextIngress } from "../src/harness/ingress.ts";
import * as sandboxes from "../src/harness/sandbox/index.ts";
import type { SandboxExecutor } from "../src/harness/sandbox/types.ts";
import { runtime } from "../src/shared/convex/runtime.ts";
import { getStorage, resetStorageForTests } from "../src/shared/storage.ts";
import * as workspaces from "../src/shared/workspaces.ts";
import { coreRequest } from "./helpers/http.ts";

const { asyncToolRowRuntime, handler } =
  await import("../src/harness/handler.ts");

const WORKSPACE_NAMESPACE = "acct_1/ws_1";

function jobRow(namespace: string): AsyncToolResultRecord {
  return {
    resultId: "async_job_1",
    parentEventId:
      "acct:acct_1:agent:agent_1:api:conversation-1:async-bg:async_job_1",
    conversationKey: "acct:acct_1:agent:agent_1:api:conversation-1",
    toolName: "bash",
    toolCallId: "call_1",
    input: { kind: "sandbox_job", namespace: namespace, jobId: "job_1" },
    status: "processing",
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
    expiresAt: Date.now() + 60_000,
  };
}

// Answers the callback for a job in `namespace`; returns the executor's jobFinished calls.
async function completeJob(namespace: string): Promise<unknown[][]> {
  const row = jobRow(namespace);
  spyOn(asyncToolResult, "getAsyncToolResult").mockResolvedValue(row);
  spyOn(asyncToolResult, "verifyAsyncToolCompletionToken").mockResolvedValue(
    true,
  );
  // A stored handback skips the conversation resume this test is not about.
  spyOn(asyncToolResult, "settleAsyncToolResultFromCallback").mockResolvedValue(
    { ...row, status: "completed", handback: "stored" },
  );
  spyOn(getStorage().agents, "getById").mockResolvedValue({
    accountId: "acct_1",
    agentId: "agent_1",
    name: "agent",
    config: {},
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
  });
  spyOn(workspaces, "resolveAgentRuntime").mockResolvedValue({
    sandboxes: [],
    workspaces: [
      {
        name: "notes",
        workspaceId: "ws_1",
        namespace: WORKSPACE_NAMESPACE,
        sandbox: { provider: "daytona", persistent: true },
      },
    ],
  } as unknown as Awaited<ReturnType<typeof workspaces.resolveAgentRuntime>>);
  const jobFinished = mock(async (): Promise<void> => {});
  spyOn(sandboxes, "createSandboxExecutor").mockReturnValue({
    run: async () => {
      throw new Error("not used");
    },
    jobFinished: jobFinished,
  } as SandboxExecutor);

  const response = await handler(
    coreRequest(
      "POST",
      "/v1/sandbox-jobs/async_job_1/complete",
      { "x-job-token": "job-token" },
      { status: "completed", response: { exitCode: 0, logs: "done" } },
    ),
  );
  expect(response.status).toBeLessThan(300);
  await Bun.sleep(0);

  return jobFinished.mock.calls;
}

afterEach((): void => {
  mock.restore();
  resetStorageForTests();
});

describe("sandbox job callback", () => {
  it("tells the job's sandbox its job finished, for a conversation folder too", async (): Promise<void> => {
    expect(await completeJob(`${WORKSPACE_NAMESPACE}/u/conv_1`)).toEqual([
      [{ jobId: "job_1", namespace: `${WORKSPACE_NAMESPACE}/u/conv_1` }],
    ]);
  });

  it("leaves a sandbox of another workspace alone", async (): Promise<void> => {
    expect(await completeJob("acct_1/ws_10")).toEqual([]);
  });

  it("rebuilds a channel run's secrets with the channel's own", async (): Promise<void> => {
    spyOn(getStorage().agents, "getById").mockResolvedValue({
      accountId: "acct_1",
      agentId: "agent_1",
      name: "agent",
      config: { channels: { slack: { botToken: "xoxb-channel-secret" } } },
      createdAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
    });
    spyOn(runtime, "query").mockResolvedValue({
      channelName: "slack",
      source: {},
    });
    const row = jobRow(WORKSPACE_NAMESPACE);
    const secrets = async (
      delivery: AsyncToolResultRecord["delivery"],
    ): Promise<string[]> =>
      (await asyncToolRowRuntime({ ...row, delivery: delivery })).secretValues;

    expect(
      await secrets({ kind: "channel", channelName: "slack", source: {} }),
    ).toContain("xoxb-channel-secret");
    expect(await secrets({ kind: "async" })).toEqual([]);
  });
});

it("a run is over once a later one owns its conversation", async (): Promise<void> => {
  spyOn(runtime, "mutate").mockResolvedValue({
    eventId: "event_2",
    ownerGeneration: 2,
  } as unknown as Awaited<ReturnType<typeof runtime.mutate>>);
  await takeNextIngress({
    conversationKey: "conversation_1",
    ownerEventId: "event_1",
    ownerGeneration: 1,
  });

  expect(hasLiveOwner("conversation_1")).toBe(true);
  expect(hasLiveOwner("conversation_1", 2)).toBe(true);
  expect(hasLiveOwner("conversation_1", 1)).toBe(false);
});
