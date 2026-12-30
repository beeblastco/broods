import { HarnessAgent, type HarnessAgentAdapter } from "@ai-sdk/harness/agent";
import {
  createBroodsSandbox,
  type BroodsSandboxDriverCreateResult,
  type BroodsSandboxDriverSession,
  type BroodsSandboxProcess,
} from "@broods/ai-sdk-sandbox";
import type { ModelMessage } from "ai";
import { beforeEach, expect, it, mock, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fakeModel,
  type MessagesRequest,
} from "../../../scripts/local-verify/fake-model.ts";
import {
  harnessSteersMidTurn,
  type AiSdkHarnessType,
} from "../src/harness/ai-sdk-harness/adapters/index.ts";
import { createConfiguredClaudeCode } from "../src/harness/ai-sdk-harness/adapters/claude-code.ts";
import { createConfiguredPi } from "../src/harness/ai-sdk-harness/adapters/pi.ts";
import type { HarnessStepCallbacks } from "../src/harness/ai-sdk-harness/runtime.ts";
import {
  openAiSdkHarnessSession,
  streamHarnessTurn,
} from "../src/harness/ai-sdk-harness/session.ts";
import type {
  AgentLoopStream,
  AgentReplyHooks,
} from "../src/harness/harness.ts";
import type { AgentLifecycleEvent } from "../src/harness/lifecycle.ts";
import * as toolExecute from "../src/harness/tool-execute.ts";
import * as log from "../src/shared/log.ts";
import * as webhook from "../src/shared/webhook.ts";

interface HarnessStreamCall {
  abortSignal?: AbortSignal;
  messages?: ModelMessage[];
}

interface HarnessTurnOptions {
  appended?: unknown[];
  startedBy?: unknown[];
  steeredBy?: unknown[];
  appendIngressEvents?: (events: unknown) => Promise<[]>;
  messages?: ModelMessage[];
  onErrorText?: AgentReplyHooks["onErrorText"];
}

interface HarnessV1Turn {
  abortSignal: AbortSignal;
  emit: (event: object) => void;
}

const V1_TYPES = new Set<AiSdkHarnessType>(["deepagents", "opencode"]);

const streamCalls: HarnessStreamCall[] = [];
let callbacks: HarnessStepCallbacks | undefined;
let openApprovals: string[] = [];
const steeredTexts: string[] = [];
let steerFailure: Error | null = null;
let parkFailure: Error | null = null;
let parkTurn: (() => Promise<unknown>) | undefined;
let streamResult: unknown;
let streamTurn: (() => Promise<unknown>) | undefined;

await mock.module("../src/harness/ai-sdk-harness/index.ts", () => ({
  createConfiguredHarnessAgent: (options: {
    callbacks: HarnessStepCallbacks;
  }): unknown => {
    callbacks = options.callbacks;

    return {
      agent: {
        cancel: async (): Promise<void> => {},
        steer: async (steer: { prompt: string }): Promise<void> =>
          recordSteer(steer.prompt),
        stream: async (options: HarnessStreamCall): Promise<never> => {
          streamCalls.push(options);
          if (streamTurn) return (await streamTurn()) as never;
          if (streamResult) return streamResult as never;
          throw new Error("stop after the stream call");
        },
      },
    };
  },
  harnessSteersMidTurn: harnessSteersMidTurn,
  openAiSdkHarnessSession: async (options: { type: AiSdkHarnessType }) => ({
    nativeSession: V1_TYPES.has(options.type)
      ? {
          destroy: async (): Promise<void> => {},
          experimental_steerTurn: recordSteer,
        }
      : { runId: "run-1" },
    openApprovals: openApprovals,
    sandboxSession: { destroy: async (): Promise<void> => {} },
  }),
  parkAiSdkHarnessSession: async () => {
    if (parkFailure) throw parkFailure;
    await parkTurn?.();
  },
  streamHarnessTurn: streamHarnessTurn,
}));

beforeEach((): void => {
  streamCalls.length = 0;
  steeredTexts.length = 0;
  openApprovals = [];
  steerFailure = null;
  parkFailure = null;
  parkTurn = undefined;
  streamResult = undefined;
  streamTurn = undefined;
});

it.each(["claude-code", "codex", "opencode"] as const)(
  "steers a running %s turn at its next step",
  async (type) => {
    let queued = false;
    const appended: unknown[] = [];
    const applySteeringIngress = mock(async () => {
      if (!queued) return null;
      queued = false;

      return {
        events: [{ role: "user", content: "focus on the tests" }],
        contributingEventIds: ["steer-1"],
        appliedMode: "steer",
      };
    });
    await runHarnessTurn(type, applySteeringIngress, { appended: appended });

    queued = true;
    await startStep();

    expect(applySteeringIngress).toHaveBeenLastCalledWith({ textOnly: true });
    expect(steeredTexts).toEqual(["focus on the tests"]);
    expect(appended).toEqual([
      [{ role: "user", content: "focus on the tests" }],
    ]);
  },
);

it("asks the run who drives it after a steer, before or during a turn", async () => {
  const sender = [{ kind: "user", id: "U2", channel: "slack" }];
  let queued = true;
  const startedBy: unknown[] = [];
  const steeredBy: unknown[] = [];
  await runHarnessTurn(
    "claude-code",
    async (): Promise<unknown> => {
      if (!queued) return null;
      queued = false;

      return {
        events: [{ role: "user", content: "focus" }],
        contributingEventIds: ["steer-1"],
        appliedMode: "steer",
        principalChain: sender,
      };
    },
    { startedBy: startedBy, steeredBy: steeredBy },
  );
  expect(steeredBy).toStrictEqual([sender]);
  expect(startedBy).toStrictEqual([sender]);

  queued = true;
  await startStep();

  expect(steeredBy).toStrictEqual([sender, sender]);
  expect(startedBy).toStrictEqual([sender, sender]);
});

it("leaves steering queued for the next turn on an adapter that cannot take it", async () => {
  const applySteeringIngress = mock(async () => null);
  await runHarnessTurn("deepagents", applySteeringIngress);
  const callsBeforeTurn = applySteeringIngress.mock.calls.length;

  await startStep();

  expect(applySteeringIngress).toHaveBeenCalledTimes(callsBeforeTurn);
  expect(steeredTexts).toEqual([]);
});

it("fails the run when a claimed steer cannot be saved", async () => {
  let queued = false;
  await runHarnessTurn(
    "opencode",
    async () =>
      queued
        ? {
            events: [{ role: "user", content: "focus" }],
            contributingEventIds: ["steer-1"],
            appliedMode: "steer",
          }
        : null,
    {
      appendIngressEvents: async (): Promise<never> => {
        throw new Error("convex down");
      },
    },
  );

  queued = true;
  await startStep();

  expect(streamCalls[0]?.abortSignal?.aborted).toBe(true);
  expect(steeredTexts).toEqual([]);
});

it("fails the run but keeps a steer the turn did not take", async () => {
  let queued = false;
  const appended: unknown[] = [];
  await runHarnessTurn(
    "opencode",
    async () =>
      queued
        ? {
            events: [{ role: "user", content: "focus" }],
            contributingEventIds: ["steer-1"],
            appliedMode: "steer",
          }
        : null,
    { appended: appended },
  );

  queued = true;
  steerFailure = new Error("no running turn to steer");
  await startStep();

  expect(streamCalls[0]?.abortSignal?.aborted).toBe(true);
  expect(appended).toEqual([[{ role: "user", content: "focus" }]]);
});

it.each([
  ["pi", ["text", "text", "text", "image"]],
  ["codex", ["image", "text", "text", "text"]],
] as const)(
  "hands %s a picture natively, in the order it takes, and other files as a note",
  async (type, order): Promise<void> => {
    await runHarnessTurn(type, async () => null, {
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              image: new Uint8Array([1]),
              mediaType: "image/png",
            },
            { type: "text", text: "what is this?" },
            {
              type: "file",
              data: new Uint8Array([2]),
              mediaType: "application/pdf",
              filename: "brief.pdf",
            },
          ],
        },
      ],
    });

    const content = streamCalls[0]?.messages?.at(-1)?.content;
    expect(
      Array.isArray(content) && content.map((part): string => part.type),
    ).toEqual([...order]);
    expect(
      Array.isArray(content) &&
        content.flatMap((part): string[] =>
          part.type === "text" ? [part.text] : [],
        ),
    ).toEqual([
      "what is this?",
      expect.stringContaining(
        "[brief.pdf (application/pdf) was not shown to you",
      ),
      expect.any(String),
    ]);
  },
);

it("reports a harness-v2 tool call when it starts, not when its step ends", async () => {
  const parts = Promise.withResolvers<void>();
  const toolCall = {
    type: "tool-call",
    toolCallId: "call-1",
    toolName: "bash",
    input: { command: "ls" },
    providerExecuted: true,
  };
  streamResult = {
    consumeStream: async (): Promise<void> => {},
    fullStream: (async function* (): AsyncGenerator<unknown> {
      yield toolCall;
      await parts.promise;
    })(),
    steps: new Promise<never>(() => {}),
  };
  const sent: string[] = [];
  const fire = spyOn(webhook, "fireWebhook").mockImplementation(
    async (_target, event): Promise<void> => {
      const { type } = event as AgentLifecycleEvent;
      if (type.startsWith("tool.")) sent.push(type);
    },
  );
  try {
    await startHarnessTurn("codex", async () => null);
    await Bun.sleep(1);

    expect(sent).toEqual(["tool.call.started"]);

    // The SDK's own callbacks come together, after the step.
    await callbacks?.onToolExecutionStart?.({ toolCall: toolCall } as never);
    await callbacks?.onToolExecutionEnd?.({
      toolCall: toolCall,
      toolExecutionMs: 5,
      toolOutput: { ...toolCall, type: "tool-result", output: "ok" },
    } as never);

    expect(sent).toEqual(["tool.call.started", "tool.call.finished"]);
  } finally {
    parts.resolve();
    fire.mockRestore();
  }
});

it("ends a finished turn as an error, and logs it, when its session was not saved", async () => {
  parkFailure = new Error("deepagents session s1 was not saved: ENOSPC");
  streamResult = {
    consumeStream: async (): Promise<void> => {},
    fullStream: (async function* (): AsyncGenerator<unknown> {})(),
    text: Promise.resolve("the answer"),
  };
  const errors: string[] = [];
  const logged = spyOn(log, "logError");
  try {
    const turn = (await startHarnessTurn("deepagents", async () => null, {
      onErrorText: async (text): Promise<void> => void errors.push(text),
    })) as { consumeStream: () => Promise<void> };
    await turn.consumeStream();

    expect(errors).toEqual([parkFailure.message]);
    expect(logged.mock.calls.map(([message]) => message)).toContain(
      "Harness checkpoint not saved; the next turn resumes from the last saved one",
    );
  } finally {
    logged.mockRestore();
  }
});

it("only warns when the session of a turn that was stopped is not saved", async () => {
  parkFailure = new Error("The stopped harness turn did not end in time");
  streamResult = {
    consumeStream: async (): Promise<void> => {},
    fullStream: (async function* (): AsyncGenerator<unknown> {})(),
  };
  const errors = spyOn(log, "logError");
  const warnings = spyOn(log, "logWarn");
  try {
    const turn = (await startHarnessTurn(
      "claude-code",
      async () => null,
    )) as AgentLoopStream;
    await turn.ensureFinalized(false);

    const unsaved = expect.stringContaining("Harness checkpoint not saved");
    expect(warnings).toHaveBeenCalledWith(unsaved, expect.anything());
    expect(errors).not.toHaveBeenCalledWith(unsaved, expect.anything());
  } finally {
    errors.mockRestore();
    warnings.mockRestore();
  }
});

it("stops a harness-v1 turn whose reader goes away, and does not suspend it", async () => {
  const calls: string[] = [];
  const state = {
    harnessId: "stand-in",
    specificationVersion: "harness-v1",
    data: {},
  };
  const agent = new HarnessAgent<HarnessAgentAdapter>({
    harness: {
      specificationVersion: "harness-v1",
      harnessId: "stand-in",
      builtinTools: {},
      doStart: async ({ sessionId }: { sessionId: string }) => ({
        sessionId: sessionId,
        isResume: false,
        doPromptTurn: async ({ abortSignal, emit }: HarnessV1Turn) => {
          const done = Promise.withResolvers<void>();
          abortSignal.addEventListener("abort", (): void =>
            done.reject(abortSignal.reason),
          );
          emit({ type: "stream-start" });
          emit({ type: "text-start", id: "text-1" });
          emit({ type: "text-delta", id: "text-1", delta: "half" });

          return { done: done.promise };
        },
        doStop: async () => {
          calls.push("stop");

          return { ...state, type: "resume-session" };
        },
        doSuspendTurn: async () => {
          calls.push("suspend");

          return { ...state, type: "continue-turn" };
        },
      }),
    } as never,
  });
  const session = await agent.createSession({
    sessionId: "session-1",
    sandboxSession: {
      id: "machine-1",
      defaultWorkingDirectory: "/workspace",
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      restricted: (): object => ({}),
    } as never,
  });
  streamTurn = async (): Promise<unknown> =>
    agent.stream({
      session: session,
      prompt: "hello",
      abortSignal: streamCalls[0]?.abortSignal,
    });
  parkTurn = async (): Promise<unknown> =>
    "stop" in session ? session.stop() : undefined;

  const stream = (await startHarnessTurn(
    "deepagents",
    async () => null,
  )) as AgentLoopStream;
  const { readAgentFullStream } = await import("../src/harness/harness.ts");
  for await (const part of readAgentFullStream(stream)) {
    if (part.type === "text-delta") break;
  }

  expect(calls).toEqual(["stop"]);
});

it("keeps the approval a user gave when a steer is queued behind it", async () => {
  const answer = {
    type: "tool-approval-response",
    approvalId: "approval-1",
    approved: true,
  } as const;
  let queued = true;
  openApprovals = ["approval-1", "approval-2"];

  await runHarnessTurn(
    "claude-code",
    async (): Promise<unknown> => {
      if (!queued) return null;
      queued = false;

      return {
        events: [{ role: "user", content: "and run the tests" }],
        contributingEventIds: ["steer-1"],
        appliedMode: "steer",
      };
    },
    {
      messages: [
        { role: "user", content: "deploy" },
        { role: "assistant", content: "May I?" },
        { role: "tool", content: [answer] },
      ],
    },
  );

  expect(JSON.stringify(steeredTexts)).toContain("and run the tests");
  expect(streamCalls[0]?.messages).toEqual([
    {
      role: "tool",
      content: [
        answer,
        expect.objectContaining({ approvalId: "approval-2", approved: false }),
      ],
    },
  ]);
});

it.each([
  ["codex", 0],
  ["opencode", 1],
] as const)(
  "reserves a computer turn before a call only where the harness reports it first: %s",
  async (type, reserved) => {
    const reserve = mock((): void => {});
    const serialize = spyOn(
      toolExecute,
      "serializeToolCalls",
    ).mockImplementation((tools) => ({ tools: tools, reserve: reserve }));
    try {
      await runHarnessTurn(type, async () => null);
      await callbacks?.onToolExecutionStart?.({
        toolCall: { toolCallId: "call-1", toolName: "computer", input: {} },
      } as never);

      // A harness-v2 call with bad input never runs, so nothing would end its turn.
      expect(reserve).toHaveBeenCalledTimes(reserved);
    } finally {
      serialize.mockRestore();
    }
  },
);

async function recordSteer(text: string): Promise<void> {
  if (steerFailure) throw steerFailure;
  steeredTexts.push(text);
}

async function startStep(): Promise<void> {
  await callbacks?.onStepStart?.({ stepNumber: 1, messages: [] } as never);
}

// A fake stream has none of the SDK's own fields, so only its real result shows core breaking one.
it("passes a real harness-v2 answer through to its reader", async () => {
  const model = Bun.serve({
    port: 0,
    fetch: async (request: Request): Promise<Response> =>
      fakeModel((await request.json()) as MessagesRequest),
  });
  const directory = await mkdtemp(join(tmpdir(), "harness-agent-"));
  try {
    const { adapter, agentSettings } = createConfiguredPi({
      harness: { type: "pi" },
      model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
      provider: {
        anthropic: {
          apiKey: "sk-ant-test",
          base_url: `http://127.0.0.1:${model.port}`,
        },
      },
    });
    const agent = new HarnessAgent<HarnessAgentAdapter>({
      ...agentSettings,
      harness: adapter,
      model: "claude-haiku-5-5",
      getSandboxSession: async (): Promise<never> => {
        throw new Error("the test opens its own sandbox");
      },
      tools: {},
    });
    const sandbox = createBroodsSandbox({
      driver: {
        createSession: async (): Promise<BroodsSandboxDriverCreateResult> => ({
          session: idleSandbox(directory),
          isFirstCreate: true,
        }),
      },
    });
    const { nativeSession } = await openAiSdkHarnessSession({
      abortSignal: new AbortController().signal,
      agent: agent,
      machine: "sandbox:machine",
      sandbox: sandbox,
      stored: null,
      type: "pi",
    });
    streamTurn = async (): Promise<unknown> =>
      agent.stream({ session: nativeSession as never, prompt: "hello" });

    const stream = (await startHarnessTurn(
      "pi",
      async () => null,
    )) as AgentLoopStream;
    const { readAgentFullStream } = await import("../src/harness/harness.ts");
    let text = "";
    for await (const part of readAgentFullStream(stream)) {
      if (part.type === "text-delta") text += part.text;
    }

    expect(text).toBe("OK");
    expect(stream.failureText()).toBeNull();
  } finally {
    await model.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
});

// The adapter pipes the process's stdout; an error nobody listens to there ends all of core.
it("kills the process and fails only its turn when a Claude Code machine drops the output", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-agent-"));
  const kill = mock(async (): Promise<void> => {});
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown): void => void uncaught.push(error);
  process.on("uncaughtException", onUncaught);
  try {
    const { adapter, agentSettings } = createConfiguredClaudeCode({
      harness: { type: "claude-code" },
      model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
      provider: { anthropic: { apiKey: "sk-ant-test" } },
    });
    const agent = new HarnessAgent<HarnessAgentAdapter>({
      ...agentSettings,
      harness: adapter,
      model: "claude-haiku-5-5",
      getSandboxSession: async (): Promise<never> => {
        throw new Error("the test opens its own sandbox");
      },
      tools: {},
    });
    const { nativeSession } = await openAiSdkHarnessSession({
      abortSignal: new AbortController().signal,
      agent: agent,
      sandbox: createBroodsSandbox({
        driver: {
          createSession:
            async (): Promise<BroodsSandboxDriverCreateResult> => ({
              session: {
                ...idleSandbox(directory),
                // The adapter reads the machine's home folder from this output.
                runCommand: async (): Promise<{
                  exitCode: number;
                  stdout: string;
                  stderr: string;
                }> => ({ exitCode: 0, stdout: directory, stderr: "" }),
                spawnCommand: async (): Promise<BroodsSandboxProcess> =>
                  droppedProcess(kill),
              },
              isFirstCreate: true,
            }),
        },
        harnessV2: { sandboxId: "dropped" },
      }),
      machine: "sandbox:machine",
      stored: null,
      type: "claude-code",
    });
    streamTurn = async (): Promise<unknown> =>
      agent.stream({ session: nativeSession as never, prompt: "hello" });

    const stream = (await startHarnessTurn(
      "claude-code",
      async () => null,
    )) as AgentLoopStream;
    const { readAgentFullStream } = await import("../src/harness/harness.ts");
    const errors: string[] = [];
    for await (const part of readAgentFullStream(stream)) {
      if (part.type === "error") errors.push(String(part.error));
    }

    expect(kill).toHaveBeenCalledTimes(1);
    expect(errors.join()).toContain("sandbox is stopping");
    expect(uncaught).toEqual([]);
    expect(stream.didFail()).toBe(true);
  } finally {
    process.off("uncaughtException", onUncaught);
    await rm(directory, { recursive: true, force: true });
  }
});

async function runHarnessTurn(
  type: AiSdkHarnessType,
  applySteeringIngress: () => Promise<unknown>,
  options: HarnessTurnOptions = {},
): Promise<void> {
  await expect(
    startHarnessTurn(type, applySteeringIngress, options),
  ).rejects.toThrow("stop after the stream call");
}

async function startHarnessTurn(
  type: AiSdkHarnessType,
  applySteeringIngress: () => Promise<unknown>,
  options: HarnessTurnOptions = {},
): Promise<unknown> {
  const appended = options.appended ?? [];
  const appendIngressEvents =
    options.appendIngressEvents ??
    (async (events: unknown): Promise<[]> => {
      appended.push(events);

      return [];
    });
  const messages = options.messages ?? [{ role: "user", content: "hello" }];
  process.env.FILESYSTEM_BUCKET_NAME = "filesystem-bucket";
  const { runAgentLoop } = await import("../src/harness/harness.ts");

  return await runAgentLoop(
    {
      accountId: "acct_test",
      agentId: "agent_test",
      conversationKey: "direct:conversation",
      eventId: "direct-event",
      filesystemNamespace: () => "fs-test",
      policyContext: () => ({}),
      resolvedWorkspaces: () => [],
      sandboxes: () => [{ sandbox: { provider: "lambda" } }],
      environmentText: () => "<environment>",
      persistModelMessages: async () => {},
      flushPendingStoredEvents: async () => {},
      applySteeringIngress: applySteeringIngress,
      // Echoes the sender back, so a test sees hooks get what the session decided.
      steeredBy: (steer: { principalChain?: unknown }): unknown => {
        options.steeredBy?.push(steer.principalChain);

        return steer.principalChain;
      },
      appendIngressEvents: appendIngressEvents,
      loadHarnessSession: async () => null,
      loadHarnessSkills: async () => [],
      renewConversationLease: async () => ({ renewed: true }),
      loadRefreshedSystemPromptParts: async () => ({
        systemContextSnapshot: { cursor: null, messages: [] },
        system: [],
      }),
    } as never,
    {
      messages: messages,
      system: [],
      ephemeralSystem: [],
      systemContextSnapshot: { cursor: null, messages: [] },
    },
    {
      provider: { openai: { apiKey: "openai-key" } },
      model: { provider: "openai", modelId: "gpt-test" },
      harness: { type: type },
      hooks: {
        webhooks: [
          { enabled: true, url: "https://hooks.example.com", secret: "s" },
        ],
      },
    },
    options.onErrorText
      ? ({ onErrorText: options.onErrorText } as AgentReplyHooks)
      : undefined,
    {
      hooks: {
        hasHooksFor: (): boolean => false,
        runMutation: async (): Promise<undefined> => undefined,
        setStartedBy: (chain): void => {
          options.startedBy?.push(chain);
        },
      },
    },
  );
}

// A process on a machine that stops answering once it runs.
function droppedProcess(kill: () => Promise<void>): BroodsSandboxProcess {
  const dropped = new Error("[409 conflict] conflict: sandbox is stopping");

  return {
    stdin: new WritableStream<Uint8Array>(),
    stdout: new ReadableStream<Uint8Array>({
      pull: async (controller): Promise<void> => {
        await Bun.sleep(20);
        controller.error(dropped);
      },
    }),
    stderr: new ReadableStream<Uint8Array>({
      start: (controller): void => controller.close(),
    }),
    wait: async (): Promise<never> => {
      await Bun.sleep(40);
      throw dropped;
    },
    kill: kill,
  };
}

// A machine that runs nothing: a plain answer needs no command.
function idleSandbox(directory: string): BroodsSandboxDriverSession {
  return {
    id: "idle",
    description: "Idle test sandbox",
    defaultWorkingDirectory: directory,
    ports: [],
    runCommand: async (): Promise<{
      exitCode: number;
      stdout: string;
      stderr: string;
    }> => ({ exitCode: 0, stdout: "", stderr: "" }),
    spawnCommand: async (): Promise<never> => {
      throw new Error("the test runs no process");
    },
    readFile: async (): Promise<Uint8Array> => new Uint8Array(),
    writeFile: async (): Promise<void> => {},
    stop: async (): Promise<void> => {},
  };
}
