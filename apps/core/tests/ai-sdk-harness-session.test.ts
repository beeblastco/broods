import { HarnessAgent, type HarnessAgentAdapter } from "@ai-sdk/harness/agent";
import { describe, expect, it, jest, mock, spyOn } from "bun:test";
import { jsonSchema, tool, type ModelMessage, type ToolSet } from "ai";
import type { AiSdkHarnessRuntime } from "../src/harness/ai-sdk-harness/runtime.ts";
import {
  harnessReservationKey,
  openAiSdkHarnessSession,
  parkAiSdkHarnessSession,
  prepareHarnessTurn,
  streamHarnessTurn,
  type HarnessTurnStream,
  type OpenedHarnessSession,
  type PrepareHarnessTurnOptions,
} from "../src/harness/ai-sdk-harness/session.ts";
import type { HarnessCheckpoint } from "../src/harness/harness-checkpoint.ts";
import { sandboxNeighbours } from "../src/harness/sandbox/live-status.ts";
import { SandboxGoneError } from "../src/harness/sandbox/utils.ts";
import {
  Session,
  type StoredHarnessSession,
  type TurnContextSnapshot,
} from "../src/harness/session.ts";
import { runtime } from "../src/shared/convex/runtime.ts";

const RESUME_STATE = {
  type: "resume-session",
  harnessId: "opencode",
  specificationVersion: "harness-v1",
  data: { threadId: "thread-1" },
} as const;
const CHECKPOINT: HarnessCheckpoint = {
  openApprovals: ["approval-1"],
  state: { runId: "run-1", data: "log" } as never,
};

describe("openAiSdkHarnessSession", () => {
  it("resumes the native session from the Broods checkpoint on the resumed machine", async () => {
    const machine = { stop: mock(async (): Promise<void> => {}) };
    const createSession = mock(async () => ({ sessionId: "native-session" }));
    const resumeSandbox = mock(async () => machine);
    const abortController = new AbortController();

    const opened = await openAiSdkHarnessSession({
      abortSignal: abortController.signal,
      machine: "workdir:machine",
      agent: { createSession: createSession } as never,
      sandbox: { resumeSession: resumeSandbox } as never,
      stored: {
        harnessType: "codex",
        sessionId: "native-session",
        checkpoint: CHECKPOINT,
        machine: "workdir:machine",
      },
      type: "codex",
    });

    expect(resumeSandbox).toHaveBeenCalledWith({
      sessionId: "native-session",
      abortSignal: abortController.signal,
    });
    expect(createSession).toHaveBeenCalledWith({
      sessionId: "native-session",
      resumeFrom: CHECKPOINT.state,
      sandboxSession: machine,
      abortSignal: abortController.signal,
    });
    expect(opened.sandboxSession).toBe(machine as never);
    expect(opened.openApprovals).toEqual(["approval-1"]);
    expect(machine.stop).not.toHaveBeenCalled();
  });

  it("touches neither the machine nor its bridge once another run owns the conversation", async () => {
    const machine = { stop: mock(async (): Promise<void> => {}) };
    const createSession = mock(async () => ({}));

    const opened = openAiSdkHarnessSession({
      abortSignal: new AbortController().signal,
      machine: "workdir:machine",
      agent: { createSession: createSession } as never,
      sandbox: { createSession: async () => machine } as never,
      stored: null,
      throwIfLost: (): never => {
        throw new Error("lost");
      },
      type: "opencode",
    });

    await expect(opened).rejects.toThrow("lost");
    expect(createSession).not.toHaveBeenCalled();
    expect(machine.stop).not.toHaveBeenCalled();
  });

  it("resumes a harness-v1 session from its resume state", async () => {
    const createSession = mock(async () => ({ sessionId: "native-session" }));

    await openAiSdkHarnessSession({
      abortSignal: new AbortController().signal,
      machine: "workdir:machine",
      agent: { createSession: createSession } as never,
      sandbox: { resumeSession: async () => ({}) } as never,
      stored: {
        harnessType: "opencode",
        sessionId: "native-session",
        resumeState: RESUME_STATE,
        machine: "workdir:machine",
      },
      type: "opencode",
    });

    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ resumeFrom: RESUME_STATE }),
    );
  });

  it("starts again under the same id when the stored session lost its turn", async () => {
    const createSession = mock(async () => ({ sessionId: "native-session" }));

    await openAiSdkHarnessSession({
      abortSignal: new AbortController().signal,
      machine: "workdir:machine",
      agent: { createSession: createSession } as never,
      sandbox: { createSession: async () => ({}) } as never,
      stored: {
        harnessType: "deepagents",
        sessionId: "native-session",
        resumeState: null,
        machine: "workdir:machine",
      },
      type: "deepagents",
    });

    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "native-session" }),
    );
    expect(createSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ resumeFrom: expect.anything() }),
    );
  });

  // A core without this field ran the session on a machine under another key.
  it("starts fresh from a row that names no machine, though this turn's machine is there", async () => {
    const createSession = mock(async () => ({ sessionId: "fresh" }));
    const resumeSandbox = mock(async () => ({}));

    await openAiSdkHarnessSession({
      abortSignal: new AbortController().signal,
      machine: "workdir:machine",
      agent: { createSession: createSession } as never,
      sandbox: {
        createSession: async () => ({}),
        resumeSession: resumeSandbox,
      } as never,
      stored: {
        harnessType: "codex",
        sessionId: "native-session",
        checkpoint: CHECKPOINT,
      },
      type: "codex",
    });

    expect(resumeSandbox).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ resumeFrom: expect.anything() }),
    );
  });

  it("starts fresh from a row an older adapter version saved", async () => {
    const createSession = mock(async () => ({ sessionId: "fresh" }));

    await openAiSdkHarnessSession({
      abortSignal: new AbortController().signal,
      machine: "workdir:machine",
      agent: { createSession: createSession } as never,
      sandbox: { createSession: async () => ({}) } as never,
      stored: {
        harnessType: "codex",
        sessionId: "native-session",
        resumeState: RESUME_STATE,
      },
      type: "codex",
    });

    expect(createSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ resumeFrom: expect.anything() }),
    );
  });

  it("resumes the stored Pi session on a fresh machine when its own was released", async () => {
    const fresh = { id: "fresh-machine" };
    const createSandbox = mock(async () => fresh);
    const createSession = mock(async () => ({ sessionId: "pi-session" }));

    const opened = await openAiSdkHarnessSession({
      abortSignal: new AbortController().signal,
      machine: "workdir:machine",
      agent: { createSession: createSession } as never,
      sandbox: {
        createSession: createSandbox,
        resumeSession: async (): Promise<never> => {
          throw new SandboxGoneError("no reserved MicroVM");
        },
      } as never,
      stored: {
        harnessType: "pi",
        sessionId: "pi-session",
        checkpoint: CHECKPOINT,
        machine: "workdir:machine",
      },
      type: "pi",
    });

    expect(createSandbox).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "pi-session" }),
    );
    expect(createSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionId: "pi-session",
        resumeFrom: CHECKPOINT.state,
        sandboxSession: fresh,
      }),
    );
    expect(opened.openApprovals).toEqual(["approval-1"]);
  });

  it("starts fresh on a new machine when the stored session's machine was released", async () => {
    const fresh = { id: "fresh-machine" };
    const createSession = mock(async () => ({ sessionId: "fresh" }));
    const createSandbox = mock(async () => fresh);
    const abortController = new AbortController();

    const opened = await openAiSdkHarnessSession({
      abortSignal: abortController.signal,
      machine: "workdir:machine",
      agent: { createSession: createSession } as never,
      sandbox: {
        createSession: createSandbox,
        resumeSession: async (): Promise<never> => {
          throw new SandboxGoneError("no reserved workdir sandbox");
        },
      } as never,
      stored: {
        harnessType: "codex",
        sessionId: "native-session",
        checkpoint: CHECKPOINT,
        machine: "workdir:machine",
      },
      type: "codex",
    });

    expect(opened.nativeSession).toMatchObject({ sessionId: "fresh" });
    expect(opened.openApprovals).toEqual([]);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith({
      sessionId: expect.any(String),
      sandboxSession: fresh,
      abortSignal: abortController.signal,
    });
    expect(createSandbox).toHaveBeenCalledTimes(1);
  });

  it.each(["codex", "claude-code", "opencode", "pi"] as const)(
    "%s goes on after its agent moves to another sandbox config and back",
    async (type): Promise<void> => {
      const v2 = type !== "opencode";
      // Each machine knows the sessions that ran on it, and no other.
      const machines = new Map<string, Set<string>>();
      let stored: StoredHarnessSession | null = null;
      const turn = async (machine: string): Promise<string> => {
        const open = async () => ({ id: machine, stop: async () => {} });
        const opened = await openAiSdkHarnessSession({
          abortSignal: new AbortController().signal,
          agent: {
            createSession: async (start: {
              sessionId: string;
              resumeFrom?: object;
            }) => {
              const known = machines.get(machine)!;
              if (start.resumeFrom && type !== "pi")
                if (!known.has(start.sessionId))
                  throw new Error("no rollout found for thread id");
              known.add(start.sessionId);

              return {
                sessionId: start.sessionId,
                ...(v2 ? { runId: "run-1" } : {}),
                hasUnfinishedTurn: (): boolean => false,
                stop: async () => RESUME_STATE,
              };
            },
          } as never,
          machine: machine,
          sandbox: {
            createSession: async () => {
              if (!machines.has(machine)) machines.set(machine, new Set());

              return await open();
            },
            resumeSession: async () => {
              if (!machines.has(machine)) throw new SandboxGoneError("none");

              return await open();
            },
          } as never,
          stored: stored,
          type: type,
        });
        await parkAiSdkHarnessSession({
          ...opened,
          agent: { exportCheckpoint: async () => CHECKPOINT.state } as never,
          broodsSession: {
            saveHarnessSession: async (state: StoredHarnessSession) => {
              stored = state;
            },
          } as never,
          machine: machine,
          reservationKey: "conversation",
          settled: true,
          type: type,
        });

        return opened.nativeSession.sessionId;
      };

      const first = await turn("a");
      expect(await turn("a")).toBe(first);
      const moved = await turn("b");
      const back = await turn("a");
      // Pi's history is in its checkpoint and moves along; the others start again.
      if (type === "pi") expect([moved, back]).toEqual([first, first]);
      else expect(new Set([first, moved, back]).size).toBe(3);
      expect(await turn("a")).toBe(back);
    },
  );

  it("stops the resumed machine when the native session fails to resume on it", async () => {
    const machine = { stop: mock(async (): Promise<void> => {}) };
    const createSandbox = mock(async () => machine);

    await expect(
      openAiSdkHarnessSession({
        abortSignal: new AbortController().signal,
        machine: "workdir:machine",
        agent: {
          createSession: async (): Promise<never> => {
            throw new Error("resume state rejected");
          },
        } as never,
        sandbox: {
          createSession: createSandbox,
          resumeSession: async () => machine,
        } as never,
        stored: {
          harnessType: "codex",
          sessionId: "native-session",
          checkpoint: CHECKPOINT,
          machine: "workdir:machine",
        },
        type: "codex",
      }),
    ).rejects.toThrow("resume state rejected");
    expect(machine.stop).toHaveBeenCalledTimes(1);
    expect(createSandbox).not.toHaveBeenCalled();
  });

  it("stops the machine it opened when the native session fails to start", async () => {
    const machine = { stop: mock(async (): Promise<void> => {}) };

    await expect(
      openAiSdkHarnessSession({
        abortSignal: new AbortController().signal,
        machine: "workdir:machine",
        agent: {
          createSession: async (): Promise<never> => {
            throw new Error("bootstrap failed");
          },
        } as never,
        sandbox: { createSession: async () => machine } as never,
        stored: null,
        type: "codex",
      }),
    ).rejects.toThrow("bootstrap failed");
    expect(machine.stop).toHaveBeenCalledTimes(1);
  });

  it("refuses to bind a conversation to another adapter", async () => {
    const createSession = mock(async () => ({ sessionId: "unused" }));
    await expect(
      openAiSdkHarnessSession({
        abortSignal: new AbortController().signal,
        machine: "workdir:machine",
        agent: { createSession: createSession } as never,
        sandbox: {} as never,
        stored: {
          harnessType: "pi",
          sessionId: "native-session",
        },
        type: "codex",
      }),
    ).rejects.toThrow(
      "Conversation is already bound to the pi harness; clear it before switching to codex",
    );
    expect(createSession).not.toHaveBeenCalled();
  });
});

describe("harnessReservationKey", () => {
  const base = {
    agentReservationKey: "agent-machine",
    conversationKey: "conversation",
    isolated: false,
    stored: null,
  };

  it("shares the agent's machine for a new Pi conversation", () => {
    expect(harnessReservationKey({ ...base, type: "pi" })).toBe(
      "agent-machine",
    );
  });

  it("gives an isolated task its own machine", () => {
    expect(harnessReservationKey({ ...base, isolated: true, type: "pi" })).toBe(
      "conversation",
    );
  });

  it("keeps bridge adapters on one machine per conversation", () => {
    expect(harnessReservationKey({ ...base, type: "codex" })).toBe(
      "conversation",
    );
  });

  it("resumes on the machine the conversation started on", () => {
    const stored = {
      harnessType: "pi" as const,
      sessionId: "s",
    };

    expect(
      harnessReservationKey({
        ...base,
        stored: { ...stored, reservationKey: "agent-machine" },
        isolated: true,
        type: "pi",
      }),
    ).toBe("agent-machine");
    expect(harnessReservationKey({ ...base, stored: stored, type: "pi" })).toBe(
      "conversation",
    );
  });
});

describe("prepareHarnessTurn", () => {
  it("stores the input, loads the stored session, then applies steering", async () => {
    const calls: string[] = [];
    const turn = await prepareHarnessTurn(turnOptions({ calls: calls }));
    await turn.dispose();

    expect(calls).toEqual(["flush", "load", "steering", "createAgent"]);
    expect(turn.machine).toBe("lambda:machine-key");
  });

  it("stops its own lease monitor and destroys the session and its machine", async () => {
    const destroy = mock(async (): Promise<void> => {});
    const destroyMachine = mock(async (): Promise<void> => {});
    const setTimer = spyOn(globalThis, "setInterval");
    const clearTimer = spyOn(globalThis, "clearInterval");
    try {
      const turn = await prepareHarnessTurn(
        turnOptions({
          openSession: async (): Promise<OpenedHarnessSession> =>
            ({
              nativeSession: { destroy: destroy },
              sandboxSession: { destroy: destroyMachine },
            }) as never,
        }),
      );
      const monitor = setTimer.mock.results.at(-1)?.value;
      await turn.dispose();

      expect(destroy).toHaveBeenCalledTimes(1);
      expect(destroyMachine).toHaveBeenCalledTimes(1);
      expect(clearTimer).toHaveBeenCalledWith(monitor);
    } finally {
      setTimer.mockRestore();
      clearTimer.mockRestore();
    }
  });

  it.each(["opencode", "codex"] as const)(
    "keeps the machine of a stored %s conversation when the turn does not start",
    async (type) => {
      const { machine, options, save } = storedTurn(type);
      const turn = await prepareHarnessTurn(options);
      const log = spyOn(process.stdout, "write").mockReturnValue(true);
      await turn.dispose();
      const logged = log.mock.calls.length;
      log.mockRestore();

      expect(logged).toBe(0);
      expect(machine.destroy).not.toHaveBeenCalled();
      expect(machine.stop).toHaveBeenCalledTimes(1);
      expect(save.mock.calls.map(([row]) => row)).toMatchObject(
        type === "opencode" ? [{ resumeState: RESUME_STATE }] : [],
      );
    },
  );

  it("hides no failure of the turn when the stored session cannot be parked", async () => {
    const { machine, options } = storedTurn("opencode");
    options.session.saveHarnessSession = async (): Promise<never> => {
      throw new Error("stale owner");
    };
    const turn = await prepareHarnessTurn(options);
    await turn.dispose();

    expect(machine.destroy).not.toHaveBeenCalled();
  });

  const request = {
    role: "assistant" as const,
    content: [
      {
        type: "tool-approval-request" as const,
        approvalId: "approval-1",
        toolCallId: "call-1",
      },
    ],
  };
  const answer = {
    role: "tool" as const,
    content: [
      {
        type: "tool-approval-response" as const,
        approvalId: "approval-1",
        approved: true,
      },
    ],
  };

  const message = { role: "user" as const, content: "and?" };

  const waitingState = {
    ...RESUME_STATE,
    data: { ...RESUME_STATE.data, bridge: { port: 4321 } },
    continueFrom: { pendingToolApprovals: [{ approvalId: "approval-1" }] },
  } as never;

  it("refuses a new message while a harness-v1 approval can be answered, and still takes the answer", async () => {
    const { native, open, options, save } = storedTurn(
      "opencode",
      waitingState,
    );
    options.turnContext.openApprovalIds = ["approval-1"];
    options.turnContext.messages = [message];
    await expect(prepareHarnessTurn(options)).rejects.toThrow(
      "An approval is still waiting.",
    );
    expect(open).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();

    options.turnContext.messages = [request, message, answer];
    const turn = await prepareHarnessTurn(options);
    turn.stopLeaseMonitor();
    expect(open).toHaveBeenCalledTimes(1);
    expect(native.destroy).not.toHaveBeenCalled();
  });

  it("takes a new message on another machine, where no approval waits", async () => {
    const { native, open, options } = storedTurn("opencode", waitingState);
    options.turnContext.openApprovalIds = ["approval-1"];
    options.turnContext.messages = [message];
    options.createAgent = () =>
      ({ agent: {}, reservationKey: "other-key" }) as never;
    native.hasUnfinishedTurn = (): boolean => false;

    const turn = await prepareHarnessTurn(options);
    turn.stopLeaseMonitor();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a cut off turn", RESUME_STATE, undefined],
    ["an approval answered or gone from the history", waitingState, []],
    ["an approval while another is open", waitingState, ["approval-2"]],
  ])(
    "ends %s at the next harness-v1 message and keeps the files",
    async (_name, resumeState, openApprovalIds) => {
      const { machine, native, options, save } = storedTurn(
        "opencode",
        resumeState,
      );
      options.turnContext.messages = [{ role: "user", content: "go on" }];
      options.turnContext.openApprovalIds = openApprovalIds;

      await expect(prepareHarnessTurn(options)).rejects.toThrow(
        "The last turn was ended and cannot go on.",
      );
      expect(native.destroy).not.toHaveBeenCalled();
      expect(machine.stop).toHaveBeenCalledTimes(1);
      expect(machine.destroy).not.toHaveBeenCalled();
      expect(save.mock.calls.map(([row]) => row.resumeState)).toEqual([
        RESUME_STATE,
      ]);
    },
  );

  it.each([
    ["an answer starts a waiting", waitingState, [request, answer], "started"],
    [
      "a message meets a waiting",
      waitingState,
      [message],
      "An approval is still waiting.",
    ],
    [
      "a message follows an ended",
      { ...RESUME_STATE, continueFrom: undefined },
      [message],
      "started",
    ],
  ])(
    "takes steering in only when nothing waits: %s harness-v1 turn",
    async (_what, resumeState, messages, outcome) => {
      const { native, options } = storedTurn("opencode", resumeState);
      native.hasUnfinishedTurn = (): boolean => resumeState === waitingState;
      const steering = mock(async (): Promise<void> => {});
      options.applySteering = steering;
      options.turnContext.messages = messages;
      options.turnContext.openApprovalIds = ["approval-1"];

      const ended = await prepareHarnessTurn(options).then((turn): string => {
        turn.stopLeaseMonitor();

        return "started";
      }, String);
      expect(ended).toContain(outcome);
      expect(steering).toHaveBeenCalledTimes(
        resumeState === waitingState ? 0 : 1,
      );
    },
  );

  it.each([
    ["the session has no unfinished turn", false, [request, answer]],
    ["the history no longer asks for it", true, [answer]],
  ])(
    "says that nothing waits for a harness-v1 answer when %s",
    async (_why, unfinished, messages) => {
      const { machine, native, options } = storedTurn("opencode", waitingState);
      native.hasUnfinishedTurn = (): boolean => unfinished;
      options.turnContext.messages = messages;

      await expect(prepareHarnessTurn(options)).rejects.toThrow(
        "Nothing is waiting for an answer any more.",
      );
      expect(machine.stop).toHaveBeenCalledTimes(1);
      expect(machine.destroy).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["no id", []],
    ["a duplicate id", ["approval-1", "approval-1"]],
    ["an unknown id", ["unknown"]],
    ["an unknown id beside the right one", ["approval-1", "unknown"]],
    ["an older, answered id", ["approval-0"]],
    [
      "an older, answered id beside the right one",
      ["approval-1", "approval-0"],
    ],
  ])(
    "refuses an answer with %s, and still takes the right one after it",
    async (_what, ids) => {
      const history: ModelMessage[] = [
        message,
        asks("0"),
        answers(["approval-0"]),
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call-0",
              toolName: "bash",
              output: { type: "text", value: "done" },
            },
          ],
        },
        asks("1"),
      ];
      const { native, options } = storedTurn("opencode", waitingState);

      history.push(answers(ids));
      options.turnContext = await turnContextOf(history);
      await expect(prepareHarnessTurn(options)).rejects.toThrow(
        "Your answer does not match the approval that is waiting.",
      );
      expect(native.destroy).not.toHaveBeenCalled();

      history.push(answers(["approval-1"]));
      options.turnContext = await turnContextOf(history);
      const turn = await prepareHarnessTurn(options);
      turn.stopLeaseMonitor();
    },
  );

  it.each(["deepagents", "opencode"] as const)(
    "%s keeps both approvals after separate answers and takes a complete retry",
    async (type) => {
      const ids = ["approval-1", "approval-2"];
      const waiting = {
        ...RESUME_STATE,
        harnessId: type,
        continueFrom: {
          pendingToolApprovals: ids.map((id) => ({ approvalId: id })),
        },
      } as never;
      const { options, save, native } = storedTurn(type, waiting);
      const history = [message, asks("1"), asks("2")];
      for (const [id, missing] of [
        [ids[0]!, ids[1]!],
        [ids[1]!, ids[0]!],
      ] as const) {
        history.push(answers([id]));
        options.turnContext = await turnContextOf(history);
        await expect(prepareHarnessTurn(options)).rejects.toThrow(
          `Answer all pending approvals together. Missing IDs: ${missing}`,
        );
        expect(save).toHaveBeenLastCalledWith(
          expect.objectContaining({ resumeState: waiting }),
        );
        expect(native.destroy).not.toHaveBeenCalled();
      }
      expect(options.turnContext.openApprovalIds).toEqual([]);
      history.push(answers(ids));
      options.turnContext = await turnContextOf(history);
      const turn = await prepareHarnessTurn(options);
      turn.stopLeaseMonitor();
    },
  );

  it("replaces the row of a released machine when an answer finds nothing waiting", async () => {
    const { machine, native, options, save } = storedTurn(
      "opencode",
      waitingState,
    );
    // The open found the machine gone and started this session on a new one, under the same key.
    native.sessionId = "fresh-session";
    native.hasUnfinishedTurn = (): boolean => false;
    native.stop = mock(async () => RESUME_STATE);
    options.turnContext.messages = [request, answer];

    await expect(prepareHarnessTurn(options)).rejects.toThrow(
      "Nothing is waiting for an answer any more.",
    );
    expect(save.mock.calls).toMatchObject([
      [
        {
          sessionId: "fresh-session",
          machine: "lambda:machine-key",
          resumeState: RESUME_STATE,
        },
      ],
    ]);
    expect(machine.stop).toHaveBeenCalledTimes(1);
    expect(machine.destroy).not.toHaveBeenCalled();
  });

  it("leaves the row of another machine alone when an answer finds nothing waiting", async () => {
    const { machine, native, options, save } = storedTurn(
      "opencode",
      waitingState,
    );
    options.createAgent = () =>
      ({ agent: {}, reservationKey: "other-key" }) as never;
    native.hasUnfinishedTurn = (): boolean => false;
    options.turnContext.messages = [request, answer];

    await expect(prepareHarnessTurn(options)).rejects.toThrow(
      "Nothing is waiting for an answer any more.",
    );
    expect(save).not.toHaveBeenCalled();
    expect(native.destroy).toHaveBeenCalledTimes(1);
    expect(machine.stop).toHaveBeenCalledTimes(1);
    expect(machine.destroy).not.toHaveBeenCalled();
  });

  it("leaves a cut off turn alone when the run no longer owns the conversation", async () => {
    const { machine, native, options } = storedTurn("opencode");
    options.turnContext.messages = [{ role: "user", content: "go on" }];
    options.session.saveHarnessSession = async (): Promise<never> => {
      throw new Error("stale owner");
    };

    await expect(prepareHarnessTurn(options)).rejects.toThrow("stale owner");
    expect(native.detach).toHaveBeenCalledTimes(1);
    expect(native.destroy).not.toHaveBeenCalled();
    expect(machine.stop).not.toHaveBeenCalled();
  });

  it("renews the lease while the session is still opening", async () => {
    const calls: string[] = [];
    let callsAtOpen: string[] = [];
    jest.useFakeTimers();
    try {
      const turn = await prepareHarnessTurn(
        turnOptions({
          calls: calls,
          openSession: async (): Promise<OpenedHarnessSession> => {
            jest.advanceTimersByTime(1_500);
            callsAtOpen = [...calls];

            return openedSession();
          },
        }),
      );
      await turn.dispose();

      expect(callsAtOpen).toContain("renew");
    } finally {
      jest.useRealTimers();
    }
  });

  it("holds a stop reported during the open until the session exists", async () => {
    const abortController = new AbortController();
    let abortedDuringOpen = true;
    jest.useFakeTimers();
    try {
      const turn = await prepareHarnessTurn(
        turnOptions({
          abortController: abortController,
          openSession: async ({
            throwIfLost,
          }): Promise<OpenedHarnessSession> => {
            expect(throwIfLost).not.toThrow();
            jest.advanceTimersByTime(1_500);
            await Promise.resolve();
            abortedDuringOpen = abortController.signal.aborted;
            // A stop is no other run: the machine still has to be opened and stopped.
            expect(throwIfLost).not.toThrow();

            return openedSession();
          },
          renew: async (): Promise<"stopped"> => "stopped",
        }),
      );
      await turn.dispose();

      expect(abortedDuringOpen).toBe(false);
      expect(abortController.signal.aborted).toBe(true);
      expect(abortController.signal.reason).toHaveProperty(
        "message",
        "stopped",
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it("tells the open that another run took the conversation", async () => {
    jest.useFakeTimers();
    try {
      const turn = prepareHarnessTurn(
        turnOptions({
          openSession: async ({ throwIfLost }): Promise<never> => {
            jest.advanceTimersByTime(1_500);
            await Promise.resolve();
            throwIfLost?.();
            throw new Error("went on");
          },
          renew: async (): Promise<"stale"> => "stale",
        }),
      );

      await expect(turn).rejects.toThrow("Conversation ownership changed");
    } finally {
      jest.useRealTimers();
    }
  });

  it("ignores a renewal that settles after the monitor stopped", async () => {
    const abortController = new AbortController();
    let settle: (renewal: "stale") => void = (): void => {};
    jest.useFakeTimers();
    try {
      const turn = await prepareHarnessTurn(
        turnOptions({
          abortController: abortController,
          renew: (): Promise<"stale"> =>
            new Promise((resolve): void => {
              settle = resolve;
            }),
        }),
      );
      jest.advanceTimersByTime(1_500);
      turn.stopLeaseMonitor();
      settle("stale");
      await Promise.resolve();
      await Promise.resolve();
      await turn.dispose();

      expect(abortController.signal.aborted).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it("stops the lease monitor and leaves the occupancy release to the caller when the session fails to open", async () => {
    const setTimer = spyOn(globalThis, "setInterval");
    const clearTimer = spyOn(globalThis, "clearInterval");
    let release: (() => void) | undefined;
    try {
      const failed = prepareHarnessTurn(
        turnOptions({
          onOccupied: (handed): void => {
            release = handed;
          },
          openSession: async (): Promise<never> => {
            throw new Error("machine down");
          },
        }),
      );

      await expect(failed).rejects.toThrow("machine down");
      await failed.catch((): void => {});
      const monitor = setTimer.mock.results.at(-1)?.value;
      expect(monitor).toBeDefined();
      expect(clearTimer).toHaveBeenCalledWith(monitor);
      expect(sandboxNeighbours("machine-key", "other-event")).toHaveLength(1);
      release?.();
      expect(sandboxNeighbours("machine-key", "other-event")).toEqual([]);
    } finally {
      setTimer.mockRestore();
      clearTimer.mockRestore();
      release?.();
    }
  });

  function openedSession(): OpenedHarnessSession {
    const destroy = async (): Promise<void> => {};

    return {
      nativeSession: { destroy: destroy },
      sandboxSession: { destroy: destroy },
    } as never;
  }

  function asks(id: string): ModelMessage {
    return {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: `call-${id}`,
          toolName: "bash",
          input: {},
        },
        {
          type: "tool-approval-request",
          approvalId: `approval-${id}`,
          toolCallId: `call-${id}`,
        },
      ],
    };
  }

  function answers(ids: string[]): ModelMessage {
    return {
      role: "tool",
      content: ids.map((id) => ({
        type: "tool-approval-response",
        approvalId: id,
        approved: true,
      })),
    };
  }

  // What core itself makes of a stored history.
  async function turnContextOf(
    history: ModelMessage[],
  ): Promise<TurnContextSnapshot> {
    const page = history.map((row, index) => ({
      cursor: new Date(Date.now() - 60_000 + index).toISOString(),
      event: { version: 1, sourceEventId: "event", message: row },
    }));
    const query = spyOn(runtime, "query").mockImplementation((async (
      name: string,
    ) =>
      name === "listConversationEvents"
        ? { page: page, isDone: true, continueCursor: null }
        : null) as typeof runtime.query);
    try {
      return await new Session({
        eventId: "event",
        conversationKey: "conversation",
        accountId: "acct",
        agentId: "agent",
        agentConfig: {
          harness: { type: "opencode" },
          skills: { enabled: false },
        },
        delivery: { kind: "async" },
      }).createTurnContext();
    } finally {
      query.mockRestore();
    }
  }

  // A turn of a conversation whose stored session has an unfinished turn.
  function storedTurn(
    type: "codex" | "deepagents" | "opencode",
    resumeState: StoredHarnessSession["resumeState"] = RESUME_STATE,
  ) {
    const native = {
      sessionId: "native-session",
      ...(type === "codex" ? { runId: "run-1" } : {}),
      destroy: mock(async (): Promise<void> => {}),
      detach: mock(async () => resumeState),
      hasUnfinishedTurn: (): boolean => true,
      stop: mock(async () => resumeState),
    };
    const machine = {
      destroy: mock(async (): Promise<void> => {}),
      stop: mock(async (): Promise<void> => {}),
    };
    const open = mock(
      async (): Promise<OpenedHarnessSession> =>
        ({
          nativeSession: native,
          openApprovals: [],
          sandboxSession: machine,
        }) as never,
    );
    const save = mock(async (_row: StoredHarnessSession): Promise<void> => {});
    const options = turnOptions({
      agentConfig: { harness: { type: type } } as never,
      openSession: open,
    });
    options.session.loadHarnessSession = async () => ({
      harnessType: type,
      sessionId: "native-session",
      resumeState: resumeState,
      machine: "lambda:machine-key",
    });
    options.session.saveHarnessSession = save;

    return {
      machine: machine,
      native: native,
      open: open,
      options: options,
      save: save,
    };
  }

  function turnOptions(
    overrides: Partial<PrepareHarnessTurnOptions> & {
      calls?: string[];
      renew?: () => Promise<"renewed" | "stopped" | "stale">;
    },
  ): PrepareHarnessTurnOptions {
    const {
      calls = [],
      renew = async (): Promise<"renewed"> => "renewed",
      ...options
    } = overrides;

    return {
      abortController: new AbortController(),
      agentConfig: { harness: { type: "codex" } } as never,
      agentReservationKey: undefined,
      applySteering: async (): Promise<void> => {
        calls.push("steering");
      },
      callbacks: {},
      configuredApprovals: new Map(),
      createAgent: (): AiSdkHarnessRuntime => {
        calls.push("createAgent");

        return { agent: {}, reservationKey: "machine-key" } as never;
      },
      isolated: false,
      metadata: { traceId: "trace", taskId: "event" },
      onOccupied: (release): void => release(),
      openSession: async (): Promise<OpenedHarnessSession> => openedSession(),
      sandbox: { name: "default", sandbox: { provider: "lambda" } } as never,
      session: {
        agentId: "agent",
        conversationKey: "conversation",
        eventId: "event",
        environmentText: (): string => "<environment>",
        flushPendingStoredEvents: async (): Promise<void> => {
          calls.push("flush");
        },
        loadHarnessSession: async (): Promise<null> => {
          calls.push("load");

          return null;
        },
        loadHarnessSkills: async (): Promise<never[]> => [],
        renewConversationLease: (): Promise<
          "renewed" | "stopped" | "stale"
        > => {
          calls.push("renew");

          return renew();
        },
      } as never,
      stopMessage: "stopped",
      tools: {},
      turnContext: { messages: [], system: [] } as never,
      ...options,
    };
  }
});

describe("parkAiSdkHarnessSession", () => {
  function parked(overrides: {
    load?: () => Promise<unknown>;
    save?: (state: unknown) => Promise<void>;
    stop?: () => Promise<unknown>;
  }) {
    const native = {
      sessionId: "native-session",
      destroy: mock(async (): Promise<void> => {}),
      hasUnfinishedTurn: (): boolean => false,
      stop: mock(overrides.stop ?? (async () => RESUME_STATE)),
    };
    const machine = {
      destroy: mock(async (): Promise<void> => {}),
      stop: mock(async (): Promise<void> => {}),
    };
    const save = mock(
      overrides.save ?? (async (_state: unknown): Promise<void> => {}),
    );

    return {
      native: native,
      machine: machine,
      save: save,
      park: (turn: { settled?: boolean; type: "deepagents" | "opencode" }) =>
        parkAiSdkHarnessSession({
          agent: {} as never,
          broodsSession: {
            loadHarnessSession: overrides.load ?? (async () => null),
            saveHarnessSession: save,
          } as never,
          nativeSession: native as never,
          openApprovals: [],
          settled: true,
          sandboxSession: machine as never,
          machine: "workdir:machine",
          reservationKey: "acct:a:agent:b:sandbox",
          ...turn,
        }),
    };
  }

  it.each(["deepagents", "opencode"] as const)(
    "stops a %s session and its machine, then saves",
    async (type) => {
      const { native, machine, save, park } = parked({});
      await park({ type: type });

      expect(native.stop).toHaveBeenCalledTimes(1);
      expect(machine.stop).toHaveBeenCalledTimes(1);
      expect(machine.destroy).not.toHaveBeenCalled();
      expect(save).toHaveBeenCalledWith({
        harnessType: type,
        sessionId: "native-session",
        resumeState: RESUME_STATE,
        reservationKey: "acct:a:agent:b:sandbox",
        machine: "workdir:machine",
      });
    },
  );

  it("stops the machine even when the native stop fails", async () => {
    const { machine, save, park } = parked({
      stop: async (): Promise<never> => {
        throw new Error("stop failed");
      },
    });

    await expect(park({ type: "opencode" })).rejects.toThrow("stop failed");
    expect(machine.stop).toHaveBeenCalledTimes(1);
    expect(machine.destroy).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  const ended = {
    harnessType: "deepagents",
    sessionId: "native-session",
    machine: "workdir:machine",
    resumeState: {
      ...RESUME_STATE,
      data: { ...RESUME_STATE.data, bridge: { port: 4321 } },
      continueFrom: { ...RESUME_STATE, type: "continue-turn" },
    },
  };

  it.each([
    ["drops the ended turn from the row", ended, false, true],
    ["keeps a turn that still waits", ended, true, false],
    ["leaves another session", { ...ended, sessionId: "other" }, false, false],
    ["leaves another machine", { ...ended, machine: "other" }, false, false],
  ])("%s when the save fails", async (_what, row, unfinished, dropped) => {
    const { native, save, park } = parked({
      load: async () => row,
      stop: async (): Promise<never> => {
        native.hasUnfinishedTurn = (): boolean => true;
        throw new Error("not saved");
      },
    });
    native.hasUnfinishedTurn = (): boolean => unfinished;

    await expect(park({ type: "deepagents" })).rejects.toThrow("not saved");
    expect(save.mock.calls).toEqual(
      dropped ? [[{ ...ended, resumeState: RESUME_STATE }]] : [],
    );
  });

  it("keeps a parked machine when the owner-fenced save is refused", async () => {
    const { machine, park } = parked({
      save: async (): Promise<never> => {
        throw new Error("stale owner");
      },
    });

    await expect(park({ type: "deepagents" })).rejects.toThrow("stale owner");
    expect(machine.destroy).not.toHaveBeenCalled();
  });

  it.each([
    ["drops an answered turn from the row", ended, true],
    [
      "keeps a saved checkpoint without a waiting turn",
      { ...ended, resumeState: RESUME_STATE },
      false,
    ],
    ["leaves another session", { ...ended, sessionId: "other" }, false],
  ])(
    "abandons an unsettled harness-v1 turn without calling stop and %s",
    async (_what, row, dropped) => {
      const { machine, native, save, park } = parked({
        load: async () => row,
      });

      await expect(
        park({ settled: false, type: "deepagents" }),
      ).rejects.toThrow("did not end in time");
      expect(native.stop).not.toHaveBeenCalled();
      expect(machine.stop).toHaveBeenCalledTimes(1);
      expect(machine.destroy).not.toHaveBeenCalled();
      expect(save.mock.calls).toEqual(
        dropped ? [[{ ...ended, resumeState: RESUME_STATE }]] : [],
      );
    },
  );
});

describe("parkAiSdkHarnessSession on harness-v2", () => {
  it.each([true, false])(
    "saves only a settled turn: %p",
    async (settled): Promise<void> => {
      const stop = mock(async (): Promise<void> => {});
      const save = mock(async (): Promise<void> => {});
      const parked = parkAiSdkHarnessSession({
        agent: { exportCheckpoint: async () => CHECKPOINT.state } as never,
        broodsSession: { saveHarnessSession: save } as never,
        nativeSession: { runId: "run-1", sessionId: "native-session" } as never,
        openApprovals: CHECKPOINT.openApprovals,
        machine: "workdir:machine",
        reservationKey: "acct:a:agent:b:sandbox",
        sandboxSession: { stop: stop } as never,
        settled: settled,
        type: "codex",
      });

      if (settled) {
        await parked;
        expect(save).toHaveBeenCalledWith({
          harnessType: "codex",
          sessionId: "native-session",
          checkpoint: CHECKPOINT,
          reservationKey: "acct:a:agent:b:sandbox",
          machine: "workdir:machine",
        });
      } else {
        await expect(parked).rejects.toThrow("did not end in time");
        expect(save).not.toHaveBeenCalled();
      }
      expect(stop).toHaveBeenCalledTimes(1);
    },
  );
});

describe("streamHarnessTurn on harness-v1", () => {
  it.each([
    [
      "HarnessAgent cannot continue turn because tool 'crm__find' is no longer available.",
      "A tool this conversation was using is not available.",
    ],
    ["bridge down", "bridge down"],
  ])("names a way out only for a missing tool: %s", async (thrown, shown) => {
    const streamed = streamHarnessTurn({
      abortSignal: new AbortController().signal,
      agent: {
        stream: async (): Promise<never> => {
          throw new Error(thrown);
        },
      } as never,
      approvalAnswers: [],
      messages: [],
      nativeSession: {} as never,
      openApprovals: [],
    });

    await expect(streamed).rejects.toThrow(shown);
  });

  it("abandons a stopped turn when a host tool never resolves instead of hanging in stop()", async () => {
    const called = Promise.withResolvers<void>();
    const stopAdapter = mock(async () => RESUME_STATE);
    const suspendAdapter = mock(async () => ({
      type: "continue-turn",
      harnessId: "deepagents",
      specificationVersion: "harness-v1",
      data: { threadId: "thread-1" },
    }));
    const adapter = {
      specificationVersion: "harness-v1",
      harnessId: "deepagents",
      builtinTools: {},
      doStart: async () => ({
        doPromptTurn: async ({
          abortSignal,
          emit,
        }: {
          abortSignal?: AbortSignal;
          emit: (event: object) => void;
        }) => {
          queueMicrotask(() =>
            emit({
              type: "tool-call",
              toolCallId: "call-1",
              toolName: "hang",
              input: "{}",
            }),
          );

          return {
            done: new Promise<void>((_resolve, reject) => {
              abortSignal?.addEventListener("abort", () =>
                reject(abortSignal.reason),
              );
            }),
            submitToolResult: async (): Promise<void> => {},
          };
        },
        doStop: stopAdapter,
        doSuspendTurn: suspendAdapter,
        doDestroy: async (): Promise<void> => {},
      }),
    } as unknown as HarnessAgentAdapter;
    const agent = new HarnessAgent<HarnessAgentAdapter, ToolSet>({
      harness: adapter,
      model: "claude-haiku-5-5",
      tools: {
        hang: tool({
          description: "never resolves",
          inputSchema: jsonSchema<Record<string, never>>({
            type: "object",
            properties: {},
          }),
          execute: async (): Promise<string> => {
            called.resolve();

            return await new Promise<string>(() => {});
          },
        }),
      },
    });
    const machine = {
      id: "sandbox-1",
      ports: [],
      run: async () => ({ exitCode: 0, stdout: "/workspace", stderr: "" }),
      readTextFile: async () => null,
      writeTextFile: async () => {},
      stop: mock(async (): Promise<void> => {}),
    };
    const nativeSession = await agent.createSession({
      sessionId: "native-session",
      sandboxSession: machine as never,
    });
    const abort = new AbortController();
    const turn = await streamHarnessTurn({
      abortSignal: abort.signal,
      agent: agent,
      approvalAnswers: [],
      messages: [{ role: "user", content: "run hang" }],
      nativeSession: nativeSession,
      openApprovals: [],
    });
    await called.promise;
    abort.abort(new Error("stopped by user"));
    const sleep = spyOn(Bun, "sleep").mockResolvedValue(undefined as never);
    try {
      const settled = await turn.settled();
      expect(settled).toBe(false);
      await expect(
        parkAiSdkHarnessSession({
          agent: agent,
          broodsSession: {
            loadHarnessSession: async () => null,
            saveHarnessSession: mock(async (): Promise<void> => {}),
          } as never,
          machine: "workdir:machine",
          nativeSession: nativeSession,
          openApprovals: [],
          reservationKey: "acct:a:agent:b:sandbox",
          sandboxSession: machine as never,
          settled: settled,
          type: "deepagents",
        }),
      ).rejects.toThrow("The stopped harness turn did not end in time");
      expect(stopAdapter).not.toHaveBeenCalled();
      expect(suspendAdapter).not.toHaveBeenCalled();
      expect(machine.stop).toHaveBeenCalledTimes(1);
    } finally {
      sleep.mockRestore();
    }
  });
});

describe("streamHarnessTurn on harness-v2", () => {
  const user = [{ role: "user" as const, content: "never mind" }];
  const step = (type: string, isAutomatic?: boolean): unknown => ({
    content: [
      { type: type, approvalId: "approval-2", isAutomatic: isAutomatic },
    ],
  });

  async function streamed(
    openApprovals: string[],
    steps: Promise<unknown>,
    abortSignal: AbortSignal = new AbortController().signal,
  ): Promise<{ calls: [string, unknown][]; turn: HarnessTurnStream }> {
    const calls: [string, unknown][] = [];
    const record =
      (name: string, result?: unknown) =>
      async (call: { messages?: unknown; prompt?: unknown }) => {
        calls.push([name, call.messages ?? call.prompt]);

        return result;
      };
    const turn = await streamHarnessTurn({
      abortSignal: abortSignal,
      agent: {
        cancel: record("cancel"),
        steer: record("steer"),
        stream: record("stream", { steps: steps }),
      } as never,
      approvalAnswers: [],
      messages: user,
      nativeSession: { runId: "run-1" } as never,
      openApprovals: openApprovals,
    });

    return { calls: calls, turn: turn };
  }

  it("denies the approvals a new message leaves unanswered, and never cancels their turn", async () => {
    const { calls } = await streamed(["approval-1"], Promise.resolve([]));

    expect(calls).toEqual([
      ["steer", user],
      [
        "stream",
        [
          {
            role: "tool",
            content: [
              {
                type: "tool-approval-response",
                approvalId: "approval-1",
                approved: false,
                reason: expect.any(String),
              },
            ],
          },
        ],
      ],
    ]);
  });

  it("cancels a turn a step limit left open", async () => {
    const { calls } = await streamed([], Promise.resolve([]));

    expect(calls).toEqual([
      ["cancel", undefined],
      ["stream", user],
    ]);
  });

  it("reports the approvals the turn waits for, not those already answered", async () => {
    const steps = Promise.resolve([step("tool-approval-request")]);
    const { turn } = await streamed([], steps);
    const automatic = await streamed(
      [],
      Promise.resolve([step("tool-approval-request", true)]),
    );
    await Bun.sleep(0);

    expect(turn.openApprovals()).toEqual(["approval-2"]);
    expect(await turn.settled()).toBe(true);
    expect(automatic.turn.openApprovals()).toEqual([]);
  });

  it("does not settle a turn stopped while it waits for approval", async () => {
    const steps = Promise.resolve([step("tool-approval-request")]);
    const { turn } = await streamed([], steps, AbortSignal.abort());
    await Bun.sleep(0);

    expect(await turn.settled()).toBe(false);
  });

  it("cancels a stopped turn and settles once it ended", async () => {
    const abort = new AbortController();
    const ended = Promise.withResolvers<unknown>();
    const { calls, turn } = await streamed([], ended.promise, abort.signal);
    abort.abort(new Error("stopped"));
    const settled = turn.settled();
    const early = await Promise.race([settled, Bun.sleep(20).then(() => null)]);
    ended.resolve([step("text")]);

    expect(early).toBeNull();
    expect(await settled).toBe(true);
    expect(calls.map(([name]) => name)).toEqual(["cancel", "stream", "cancel"]);
  });
});

describe("Session.saveHarnessSession", () => {
  const state = {
    harnessType: "opencode",
    sessionId: "native-session",
    resumeState: RESUME_STATE,
    reservationKey: "acct:a:agent:b:sandbox",
  } as const;

  async function saved(options: {
    ownerGeneration?: number;
    persist?: boolean;
  }): Promise<unknown[][]> {
    const { Session } = await import("../src/harness/session.ts");
    const { runtime } = await import("../src/shared/convex/runtime.ts");
    const mutate = spyOn(runtime, "mutate").mockResolvedValue(null);
    try {
      await new Session({
        eventId: "event",
        conversationKey: "conversation",
        accountId: "acct",
        agentId: "agent",
        agentConfig: {},
        ...options,
      }).saveHarnessSession(state);
      return mutate.mock.calls;
    } finally {
      mutate.mockRestore();
    }
  }

  it("writes the checkpoint under the run's owner fence", async () => {
    expect(await saved({ ownerGeneration: 3 })).toEqual([
      [
        "saveHarnessSession",
        {
          conversationKey: "conversation",
          ownerEventId: "event",
          ownerGeneration: 3,
          ...state,
        },
      ],
    ]);
  });

  it("refuses a persisted checkpoint with no owner instead of writing it unfenced", async () => {
    expect(await saved({}).catch(String)).toContain(
      "Harness checkpoint needs a conversation owner",
    );
  });

  it("keeps nothing for an ephemeral run", async () => {
    expect(await saved({ persist: false })).toEqual([]);
  });
});
