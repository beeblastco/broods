import {
  HarnessCapabilityUnsupportedError,
  type HarnessAgent,
  type HarnessAgentNonDurableCheckpoint,
  type HarnessAgentResumeSessionState,
  type HarnessAgentSession,
} from "@ai-sdk/harness/agent";
import type { HarnessV1NetworkSandboxSession } from "@ai-sdk/harness";
import type {
  JSONValue,
  ModelMessage,
  StepResult,
  ToolApprovalResponse,
  ToolModelMessage,
  ToolSet,
} from "ai";
import {
  formatSandboxStatus,
  occupySandbox,
  sandboxNeighbours,
  type SandboxUsage,
} from "../sandbox/live-status.ts";
import { configuredSandboxSpecs, SandboxGoneError } from "../sandbox/utils.ts";
import type {
  ConversationIngressEvent,
  Session,
  StoredHarnessSession,
  TurnContextSnapshot,
} from "../session.ts";
import { extractText } from "../../shared/channels.ts";
import type { AgentConfig } from "../../shared/domain/agent-config.ts";
import { toErrorMessage } from "../../shared/errors.ts";
import { logInfo, logWarn } from "../../shared/log.ts";
import { ISOLATED_SANDBOX_RELEASE_SECONDS } from "../../shared/sandbox.ts";
import type { SandboxRunMetadata } from "../../shared/sandbox-sizes.ts";
import type { ResolvedAgentSandbox } from "../../shared/workspaces.ts";
import type { HookDispatcher } from "../hook-dispatcher.ts";
import {
  harnessSessionParking,
  harnessSharesSandbox,
  type AiSdkHarnessType,
} from "./adapters/index.ts";
import { shrinkPromptImages } from "./prompt-images.ts";
import type {
  AiSdkHarnessRuntime,
  createConfiguredHarnessAgent,
  HarnessStepCallbacks,
} from "./runtime.ts";

const APPROVAL_FIRST_TEXT =
  "An approval is still waiting. Approve or deny it first and then send your message again. If you cannot, send /compact to give it up.";
const APPROVAL_SUPERSEDED_REASON =
  "The user did not approve this and sent a new message instead.";
const HARNESS_CANCEL_RETRY_MS = 100;
// A stopped turn gets this long to record its end. Past it neither harness saves a checkpoint.
const HARNESS_CANCEL_TIMEOUT_MS = 10_000;
const HARNESS_LEASE_RENEWAL_FAILURE_LIMIT = 3;
const NOTHING_WAITS_TEXT =
  "Nothing is waiting for an answer any more. Send a message to continue.";
// The SDK continues a waiting turn only with every tool the turn began with.
const TOOL_MISSING = /cannot continue turn because tool .* is no longer/;
const TOOL_MISSING_TEXT =
  "A tool this conversation was using is not available. Send a message to start over. If the tool comes back, you can also send your answer again.";
const TURN_LOST_TEXT =
  "The last turn was ended and cannot go on. Your files are still there, but the agent may not remember that turn. Send any message to continue; your last one is included.";
const WRONG_ANSWER_TEXT =
  "Your answer does not match the approval that is waiting. Approve or deny that one.";
export const MID_TURN_STEERING_UNSUPPORTED = new Set<AiSdkHarnessType>();

export interface HarnessReservationOptions {
  agentReservationKey: string | undefined;
  conversationKey: string;
  isolated: boolean;
  stored: StoredHarnessSession | null;
  type: AiSdkHarnessType;
}

export interface OpenAiSdkHarnessSessionOptions {
  abortSignal: AbortSignal;
  agent: HarnessAgent;
  /** The machine of this turn, as `HarnessTurn.machine` names it. */
  machine: string;
  sandbox: AiSdkHarnessRuntime["sandbox"];
  stored: StoredHarnessSession | null;
  /** Throws when another run took the conversation while the machine was opening. */
  throwIfLost?: () => void;
  type: AiSdkHarnessType;
}

export interface OpenedHarnessSession {
  nativeSession: HarnessAgentSession;
  openApprovals: string[];
  sandboxSession: HarnessV1NetworkSandboxSession;
}

export interface StreamHarnessTurnOptions {
  abortSignal: AbortSignal;
  agent: HarnessAgent;
  /** Approval answers this turn brings, also when a newer message follows them. */
  approvalAnswers: ToolApprovalResponse[];
  messages: ModelMessage[];
  nativeSession: HarnessAgentSession;
  /** Approvals the resumed turn still waits for. */
  openApprovals: string[];
}

export interface HarnessTurnStream {
  stream: Awaited<ReturnType<HarnessAgent["stream"]>>;
  openApprovals: () => string[];
  /** Waits for a stopped turn to end; false when it did not end in time or must not be saved. */
  settled: () => Promise<boolean>;
}

export interface HarnessTurn extends OpenedHarnessSession {
  dispose: () => Promise<void>;
  environment: string;
  /** Provider and reservation: another adapter version, sandbox config or provider is another. */
  machine: string;
  reservationKey: string;
  runtime: AiSdkHarnessRuntime;
  stopLeaseMonitor: () => void;
}

export interface PrepareHarnessTurnOptions {
  abortController: AbortController;
  agentConfig: AgentConfig;
  agentReservationKey: string | undefined;
  applySteering: () => Promise<void>;
  callbacks: HarnessStepCallbacks;
  configuredApprovals: ReadonlyMap<string, true>;
  createAgent: typeof createConfiguredHarnessAgent;
  isolated: boolean;
  metadata: SandboxRunMetadata;
  /** The caller runs the release when the run finalizes, also when setup throws. */
  onOccupied: (release: () => void) => void;
  openSession: typeof openAiSdkHarnessSession;
  sandbox: ResolvedAgentSandbox | undefined;
  session: Session;
  stopMessage: string;
  tools: ToolSet;
  turnContext: TurnContextSnapshot;
}

export interface ParkAiSdkHarnessSessionOptions extends OpenedHarnessSession {
  agent: HarnessAgent;
  broodsSession: Session;
  machine: string;
  reservationKey: string;
  settled: boolean;
  type: AiSdkHarnessType;
}

export function harnessReservationKey(
  options: HarnessReservationOptions,
): string {
  if (options.stored) {
    return options.stored.reservationKey ?? options.conversationKey;
  }
  if (options.isolated || !harnessSharesSandbox(options.type)) {
    return options.conversationKey;
  }

  return options.agentReservationKey ?? options.conversationKey;
}

export async function openAiSdkHarnessSession(
  options: OpenAiSdkHarnessSessionOptions,
): Promise<OpenedHarnessSession> {
  const stored = options.stored;
  if (stored && stored.harnessType !== options.type) {
    throw new Error(
      `Conversation is already bound to the ${stored.harnessType} harness; clear it before switching to ${options.type}`,
    );
  }

  const { createSession, providerId, resumeSession } = options.sandbox;
  // A row an older adapter saved has only the state its harness-v1 session left.
  const resumeFrom =
    harnessSessionParking(options.type) === "checkpoint"
      ? stored?.checkpoint?.state
      : stored?.resumeState;
  // A session that lost its turn keeps its id: the SDK names the folder with the files after it.
  const fresh = {
    sessionId:
      stored && resumeFrom === null ? stored.sessionId : crypto.randomUUID(),
  };
  if (!stored || !resumeFrom) {
    return startHarnessSession(options, createSession, fresh);
  }
  if (!resumeSession) {
    throw new HarnessCapabilityUnsupportedError({
      message: `Sandbox provider '${providerId}' does not support resume.`,
      harnessId: options.agent.harnessId,
    });
  }
  const resumed = {
    sessionId: stored.sessionId,
    resumeFrom: resumeFrom,
  };
  // The agent's sandbox changed since. This machine may be there from before, without the session.
  const moved = stored.machine !== options.machine;
  if (!moved) {
    try {
      return await startHarnessSession(options, resumeSession, resumed);
    } catch (error) {
      // Never its text: a hook that fails with "No such file" would cost the user the conversation.
      if (!(error instanceof SandboxGoneError)) throw error;
    }
  }
  // Pi's history is in its checkpoint, so only its machine is new; the others keep it there.
  const keepsHistory = options.type === "pi";
  const why = moved
    ? "Harness session ran on another machine"
    : "Harness machine was released";
  logWarn(
    keepsHistory
      ? `${why}; resuming the session on this turn's machine`
      : `${why}; starting a fresh session`,
    { sessionId: stored.sessionId, reservationKey: stored.reservationKey },
  );

  return startHarnessSession(
    options,
    createSession,
    keepsHistory ? resumed : fresh,
  );
}

export async function parkAiSdkHarnessSession(
  options: ParkAiSdkHarnessSessionOptions,
): Promise<void> {
  const { nativeSession, sandboxSession } = options;
  const bound = {
    harnessType: options.type,
    sessionId: nativeSession.sessionId,
    reservationKey: options.reservationKey,
    machine: options.machine,
  };
  if ("runId" in nativeSession) {
    await Promise.resolve(sandboxSession.stop()).catch(() => {});
    if (!options.settled) {
      throw new Error("The stopped harness turn did not end in time");
    }
    await options.broodsSession.saveHarnessSession({
      ...bound,
      checkpoint: {
        openApprovals: options.openApprovals,
        state: await options.agent.exportCheckpoint({
          session: nativeSession,
        }),
      },
    });

    return;
  }
  if (!options.settled) {
    await forgetEndedTurn(options.broodsSession, bound).catch(() => {});
    await Promise.resolve(sandboxSession.stop()).catch(() => {});
    throw new Error("The stopped harness turn did not end in time");
  }
  const unfinished = nativeSession.hasUnfinishedTurn();
  const resumeState = await nativeSession
    .stop()
    .catch(async (error: unknown): Promise<never> => {
      if (!unfinished) {
        await forgetEndedTurn(options.broodsSession, bound).catch(() => {});
      }
      throw error;
    })
    .finally(() => Promise.resolve(sandboxSession.stop()).catch(() => {}));
  // The save is owner-fenced: a stale run's write is refused there.
  await options.broodsSession.saveHarnessSession({
    ...bound,
    resumeState: resumeState,
  });
}

export async function prepareHarnessTurn(
  options: PrepareHarnessTurnOptions,
): Promise<HarnessTurn> {
  const { agentConfig, session, turnContext } = options;
  if (!agentConfig.harness) {
    throw new Error("a native harness turn needs config.harness");
  }
  const harnessType = agentConfig.harness.type;
  // No step boundary carries the turn's input on this path: store it now.
  await session.flushPendingStoredEvents();
  const stored = await session.loadHarnessSession();
  // A waiting harness-v1 turn takes only its answer. What is queued stays for a turn of its own.
  if (!stored?.resumeState?.continueFrom) await options.applySteering();
  const reservationKey = harnessReservationKey({
    agentReservationKey: options.agentReservationKey,
    conversationKey: session.conversationKey,
    isolated: options.isolated,
    stored: stored,
    type: harnessType,
  });
  const shared = reservationKey !== session.conversationKey;
  const sandbox = requireHarnessSandbox(options.sandbox);
  const compute = sandbox.sandbox;
  let usage: SandboxUsage | undefined;
  const runtime = options.createAgent({
    agentConfig: agentConfig,
    callbacks: options.callbacks,
    compute:
      shared || !compute.controlPlane
        ? compute
        : {
            ...compute,
            controlPlane: {
              ...compute.controlPlane,
              releaseAfterIdleSeconds: ISOLATED_SANDBOX_RELEASE_SECONDS,
            },
          },
    id: session.agentId,
    instructions: turnContext.system
      .map((message) => message.content)
      .join("\n\n"),
    metadata: options.metadata,
    onUsage: (reported): void => {
      usage = reported;
    },
    reservationKey: reservationKey,
    shared: shared,
    skills: await session.loadHarnessSkills(),
    toolApproval:
      options.configuredApprovals.size > 0
        ? Object.fromEntries(
            [...options.configuredApprovals.keys()].map((name) => [
              name,
              "user-approval" as const,
            ]),
          )
        : undefined,
    tools: options.tools,
  });
  const machine = `${compute.provider}:${runtime.reservationKey}`;
  const isNewMessage = turnContext.messages.at(-1)?.role === "user";
  const waiting = (
    stored?.resumeState?.continueFrom?.pendingToolApprovals ?? []
  ).map((approval) => approval.approvalId);
  // Harness-v1 takes no message while an approval waits. The machine is not opened for it.
  // One nobody can answer any more ends below, as a cut off turn.
  if (
    isNewMessage &&
    stored?.machine === machine &&
    waiting.some((id) => turnContext.openApprovalIds?.includes(id))
  ) {
    throw new Error(APPROVAL_FIRST_TEXT);
  }
  options.onOccupied(
    occupySandbox(runtime.reservationKey, session.eventId, {
      agentId: session.agentId,
      conversationKey: session.conversationKey,
    }),
  );
  // Opening can outlast the lease, so renewal starts first. A lease lost mid-open aborts once
  // the open settles: cancelling it would leave a booting machine with no session to destroy.
  let opened = false;
  let lostDuringOpen: { reason: unknown; toAnotherRun: boolean } | undefined;
  const stopLeaseMonitor = startHarnessLeaseMonitor(
    session,
    options.abortController.signal,
    options.stopMessage,
    (reason: unknown, toAnotherRun: boolean): void => {
      if (opened) {
        options.abortController.abort(reason);
      } else {
        lostDuringOpen = { reason: reason, toAnotherRun: toAnotherRun };
      }
    },
  );
  const harnessSession = await options
    .openSession({
      abortSignal: options.abortController.signal,
      agent: runtime.agent,
      machine: machine,
      sandbox: runtime.sandbox,
      stored: stored,
      throwIfLost: (): void => {
        if (lostDuringOpen?.toAnotherRun) throw lostDuringOpen.reason;
      },
      type: harnessType,
    })
    .catch((error: unknown): never => {
      stopLeaseMonitor();
      throw error;
    });
  opened = true;
  if (lostDuringOpen) {
    options.abortController.abort(lostDuringOpen.reason);
  }
  const dispose = async (): Promise<void> => {
    stopLeaseMonitor();
    // The row of another machine stays: a turn can still wait there.
    if (!stored || stored.machine !== machine) {
      await destroyHarnessSession(harnessSession, stored !== null);

      return;
    }
    const { nativeSession, sandboxSession } = harnessSession;
    try {
      // The row of a harness-v2 session still says where its last turn ended.
      if ("runId" in nativeSession) await sandboxSession.stop();
      else
        await parkAiSdkHarnessSession({
          ...harnessSession,
          agent: runtime.agent,
          broodsSession: session,
          machine: machine,
          reservationKey: reservationKey,
          settled: true,
          type: harnessType,
        });
    } catch (error) {
      logWarn("Harness session not parked after a turn that did not start", {
        conversationKey: session.conversationKey,
        error: toErrorMessage(error),
      });
    }
  };
  const { nativeSession } = harnessSession;
  if (
    stored &&
    isNewMessage &&
    !("runId" in nativeSession) &&
    nativeSession.hasUnfinishedTurn()
  ) {
    stopLeaseMonitor();
    // The turn and its bridge stay behind, and the next launch on the machine ends them.
    await nativeSession.detach().catch(() => {});
    // A run that lost the conversation is refused here, before it stops the machine.
    await session.saveHarnessSession(withoutTurn(stored));
    await Promise.resolve(harnessSession.sandboxSession.stop()).catch(() => {});
    throw new Error(TURN_LOST_TEXT);
  }
  if (
    turnContext.messages.at(-1)?.role === "tool" &&
    !("runId" in nativeSession)
  ) {
    const unfinished = nativeSession.hasUnfinishedTurn();
    const asked = approvalIds(turnContext.messages, "tool-approval-request");
    const answered = approvalIds(
      turnContext.messages.slice(-1),
      "tool-approval-response",
    );
    // The SDK skips an id that does not wait, and then reads on until the deadline.
    if (
      !unfinished ||
      answered.length === 0 ||
      new Set(answered).size !== answered.length ||
      answered.some((id) => !waiting.includes(id) || !asked.includes(id))
    ) {
      await dispose();
      throw new Error(
        unfinished &&
          waiting.some(
            (id) =>
              asked.includes(id) || turnContext.openApprovalIds?.includes(id),
          )
          ? WRONG_ANSWER_TEXT
          : NOTHING_WAITS_TEXT,
      );
    }
    const missing = waiting.filter((id) => !answered.includes(id));
    if (missing.length > 0) {
      await dispose();
      throw new Error(
        `Answer all pending approvals together. Missing IDs: ${missing.join(", ")}`,
      );
    }
  }
  let environment: string;
  try {
    environment = session.environmentText(
      formatSandboxStatus({
        name: sandbox.name,
        provider: compute.provider,
        specs: configuredSandboxSpecs(compute),
        state: "running",
        shared: shared,
        usage: usage,
        neighbours: sandboxNeighbours(runtime.reservationKey, session.eventId),
      }),
    );
  } catch (error) {
    await dispose();
    throw error;
  }

  return {
    ...harnessSession,
    dispose: dispose,
    environment: environment,
    machine: machine,
    reservationKey: reservationKey,
    runtime: runtime,
    stopLeaseMonitor: stopLeaseMonitor,
  };
}

export async function steerHarnessTurn(
  session: Session,
  agent: HarnessAgent,
  harnessSession: HarnessAgentSession,
  type: AiSdkHarnessType,
  hooks: HookDispatcher,
): Promise<void> {
  const steering = await session.applySteeringIngress({ textOnly: true });
  if (!steering) {
    return;
  }
  // Anyone but the run's requester steering it ends hooks' trust in who drives it.
  hooks.setStartedBy(session.steeredBy(steering));
  const events = steering.events as ConversationIngressEvent[];
  const text = events
    .flatMap((event): string[] =>
      event.role === "user" ? [extractText(event.content).trim()] : [],
    )
    .filter(Boolean)
    .join("\n\n");
  // Saved before the hand-over, so a retry of a run whose hand-over failed still reads it.
  await session.appendIngressEvents(events);
  if (text) {
    const steered: Promise<unknown> =
      "runId" in harnessSession
        ? agent.steer({ session: harnessSession, prompt: text })
        : harnessSession.experimental_steerTurn(text);
    await steered.catch((error: unknown): never => {
      if (error instanceof HarnessCapabilityUnsupportedError) {
        MID_TURN_STEERING_UNSUPPORTED.add(type);
      }
      throw error;
    });
  }
  logInfo("Steering ingress applied during HarnessAgent turn", {
    eventId: session.eventId,
    conversationKey: session.conversationKey,
    steeringEventCount: steering.contributingEventIds.length,
  });
}

export async function streamHarnessTurn(
  options: StreamHarnessTurnOptions,
): Promise<HarnessTurnStream> {
  const { abortSignal, agent, messages, nativeSession } = options;
  if (!("runId" in nativeSession)) {
    const stream = await agent
      .stream({
        messages: messages,
        session: nativeSession,
        abortSignal: abortSignal,
      })
      .catch((error: unknown): never => {
        throw TOOL_MISSING.test(toErrorMessage(error))
          ? new Error(TOOL_MISSING_TEXT, { cause: error })
          : error;
      });

    let ended = false;
    const end = Promise.resolve(stream.steps).then(
      (): void => {
        ended = true;
      },
      (): void => {
        ended = true;
      },
    );

    return {
      stream: stream,
      openApprovals: (): string[] => [],
      // Until its steps are in, `stop()` would wait forever for a stuck host tool.
      settled: async (): Promise<boolean> => {
        if (!ended)
          await Promise.race([end, Bun.sleep(HARNESS_CANCEL_TIMEOUT_MS)]);

        return ended;
      },
    };
  }
  const prompt = await shrinkPromptImages(messages);
  let input = prompt;
  if (messages.at(-1)?.role === "user") {
    if (options.openApprovals.length > 0) {
      // Never cancel here: Claude Code then runs the waiting call again, without its approval.
      await agent.steer({ session: nativeSession, prompt: prompt });
      input = [answerApprovals(options.openApprovals, options.approvalAnswers)];
    } else {
      // A turn a step limit left open would run on before the new message.
      await agent.cancel({ session: nativeSession }).catch(() => {});
    }
  }
  // A harness-v2 abort signal ends only the stream; the turn itself runs on until cancelled.
  const abandon = new AbortController();
  const stream = await agent.stream({
    messages: input,
    session: nativeSession,
    abortSignal: abandon.signal,
  });
  let ended = false;
  let openApprovals: string[] = [];
  const end = Promise.resolve(stream.steps).then(
    (steps): void => {
      openApprovals = waitingApprovals(steps);
      ended = true;
    },
    (): void => {
      ended = true;
    },
  );
  const cancel = async (): Promise<void> => {
    const deadline = Date.now() + HARNESS_CANCEL_TIMEOUT_MS;
    let cancelled = false;
    while (!ended && Date.now() < deadline) {
      // Refused until the turn has started.
      cancelled ||= await agent.cancel({ session: nativeSession }).then(
        (): boolean => true,
        (): boolean => false,
      );
      await Bun.sleep(HARNESS_CANCEL_RETRY_MS);
    }
    if (!ended) abandon.abort(abortSignal.reason);
  };
  if (abortSignal.aborted) void cancel();
  else {
    abortSignal.addEventListener("abort", (): void => void cancel(), {
      once: true,
    });
  }

  return {
    stream: stream,
    openApprovals: (): string[] => openApprovals,
    // A stopped turn that waits for approval cannot take the denial that would end its call.
    settled: async (): Promise<boolean> => {
      if (!ended)
        await Promise.race([end, Bun.sleep(HARNESS_CANCEL_TIMEOUT_MS)]);

      return (
        ended &&
        !abandon.signal.aborted &&
        !(abortSignal.aborted && openApprovals.length > 0)
      );
    },
  };
}

// An approval nobody answered is refused.
function answerApprovals(
  approvalIds: string[],
  answers: ToolApprovalResponse[],
): ToolModelMessage {
  return {
    role: "tool",
    content: approvalIds.map(
      (approvalId) =>
        answers.find((answer) => answer.approvalId === approvalId) ?? {
          type: "tool-approval-response",
          approvalId: approvalId,
          approved: false,
          reason: APPROVAL_SUPERSEDED_REASON,
        },
    ),
  };
}

// The history keeps the request its last message answers, unless /compact removed it.
function approvalIds(
  messages: ModelMessage[],
  type: "tool-approval-request" | "tool-approval-response",
): string[] {
  return messages.flatMap(({ content }) =>
    typeof content === "string"
      ? []
      : content.flatMap((part) =>
          part.type === type && "approvalId" in part ? [part.approvalId] : [],
        ),
  );
}

// A sandbox session handed to createSession() stays ours to stop and destroy.
async function startHarnessSession(
  options: OpenAiSdkHarnessSessionOptions,
  openSandbox: (open: {
    sessionId: string;
    abortSignal: AbortSignal;
  }) => Promise<HarnessV1NetworkSandboxSession>,
  start: {
    sessionId: string;
    resumeFrom?:
      | HarnessAgentNonDurableCheckpoint
      | HarnessAgentResumeSessionState;
  },
): Promise<OpenedHarnessSession> {
  const sandboxSession = await openSandbox({
    sessionId: start.sessionId,
    abortSignal: options.abortSignal,
  });
  // The machine is the new owner's now: neither stop it nor start a bridge on it.
  options.throwIfLost?.();
  try {
    return {
      nativeSession: await options.agent.createSession({
        ...start,
        sandboxSession: sandboxSession,
        abortSignal: options.abortSignal,
      }),
      openApprovals: start.resumeFrom
        ? (options.stored?.checkpoint?.openApprovals ?? [])
        : [],
      sandboxSession: sandboxSession,
    };
  } catch (error) {
    await Promise.resolve(sandboxSession.stop()).catch(() => {});
    throw error;
  }
}

async function destroyHarnessSession(
  session: OpenedHarnessSession,
  keepsMachine: boolean,
): Promise<void> {
  if (!("runId" in session.nativeSession)) {
    await session.nativeSession.destroy().catch(() => {});
  }
  const { sandboxSession } = session;
  await Promise.resolve(
    keepsMachine ? sandboxSession.stop() : sandboxSession.destroy(),
  ).catch(() => {});
}

function requireHarnessSandbox(
  sandbox: ResolvedAgentSandbox | undefined,
): ResolvedAgentSandbox {
  if (!sandbox) {
    throw new Error(
      "config.harness needs a sandbox to run on; list one first in config.sandboxes",
    );
  }

  return sandbox;
}

function startHarnessLeaseMonitor(
  session: Session,
  signal: AbortSignal,
  stopMessage: string,
  onLost: (reason: unknown, toAnotherRun: boolean) => void,
): () => void {
  let checking = false;
  let consecutiveFailures = 0;
  let done = false;
  const stop = (): void => {
    done = true;
    clearInterval(timer);
  };
  const lose = (reason: unknown, toAnotherRun = false): void => {
    if (done) return;
    stop();
    onLost(reason, toAnotherRun);
  };
  const timer = setInterval(async () => {
    if (checking || done || signal.aborted) {
      return;
    }
    checking = true;
    try {
      const renewal = await session.renewConversationLease();
      consecutiveFailures = 0;
      if (renewal === "stopped") {
        lose(new Error(stopMessage));
      } else if (renewal === "stale") {
        lose(
          new Error("Conversation ownership changed during HarnessAgent turn"),
          true,
        );
      }
    } catch (error) {
      consecutiveFailures += 1;
      if (consecutiveFailures >= HARNESS_LEASE_RENEWAL_FAILURE_LIMIT) {
        lose(error);
      }
    } finally {
      checking = false;
    }
  }, 1_000);
  timer.unref();

  return stop;
}

// The stored turn has ended, though its end was not saved: left in, it refuses every new message.
async function forgetEndedTurn(
  session: Session,
  ended: { machine: string; sessionId: string },
): Promise<void> {
  const stored = await session.loadHarnessSession();
  if (
    stored?.resumeState?.continueFrom &&
    stored.sessionId === ended.sessionId &&
    stored.machine === ended.machine
  ) {
    await session.saveHarnessSession(withoutTurn(stored));
  }
}

// The requests the SDK did not answer itself.
function waitingApprovals(steps: StepResult<ToolSet>[]): string[] {
  return steps.flatMap((step) =>
    step.content.flatMap((part): string[] =>
      part.type === "tool-approval-request" && !part.isAutomatic
        ? [part.approvalId]
        : [],
    ),
  );
}

// Without the bridge's address too, the next launch reads the chat from the machine's files.
function withoutTurn(stored: StoredHarnessSession): StoredHarnessSession {
  if (!stored.resumeState) return stored;
  const { continueFrom: _turn, data, ...resumeState } = stored.resumeState;
  const { bridge: _bridge, ...files } = data as Record<string, JSONValue>;

  return { ...stored, resumeState: { ...resumeState, data: files } };
}
