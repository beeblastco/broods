// Real Pi harness turns in process: Pi through core's adapter and session code, a host-process
// sandbox, the local stack's fake Anthropic model, and the real Convex functions on convex-test.
// The bridge adapters (claude-code, codex, opencode, deepagents) need their CLI in a sandbox.

import { HarnessAgent, type HarnessAgentAdapter } from "@ai-sdk/harness/agent";
import type { Experimental_SandboxProcess } from "@ai-sdk/provider-utils";
import {
  createBroodsSandbox,
  type BroodsSandboxCommandOptions,
  type BroodsSandboxDriverSession,
} from "@broods/ai-sdk-sandbox";
import type { FunctionReference } from "convex/server";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { muteCoreLogs } from "../../../bench/fixtures/mute-core-logs.ts";
import {
  createRuntimeTest,
  seedAccount,
  type RuntimeTest,
} from "../../../packages/convex/bench/harness.bench.ts";
import {
  fakeModel,
  type MessagesRequest,
} from "../../../scripts/local-verify/fake-model.ts";
import { percentile } from "../../../scripts/local-verify/percentile.ts";
import { createConfiguredPi } from "../src/harness/ai-sdk-harness/adapters/pi.ts";
import {
  openAiSdkHarnessSession,
  parkAiSdkHarnessSession,
  streamHarnessTurn,
} from "../src/harness/ai-sdk-harness/session.ts";
import { SandboxGoneError } from "../src/harness/sandbox/utils.ts";
import { Session } from "../src/harness/session.ts";
import { internal } from "../src/shared/convex/client.ts";
import {
  runtime,
  runtimeActions,
  runtimeMutations,
  runtimeQueries,
} from "../src/shared/convex/runtime.ts";
import type { AgentConfig } from "../src/shared/domain/agent-config.ts";

// This turn calls a tool, so Pi runs a command in the sandbox.
const BASH_AT = 3;
const LEASE_TTL_MS = 24 * 60 * 60 * 1_000;
const MODEL_ID = "claude-haiku-4-5";
// This turn resumes on a released machine: the next sandbox is new and empty.
const RELEASE_AT = 8;
const TURNS = Number(process.env.HARNESS_PERF_TURNS ?? 60);
const USER_TEXT =
  "Summarize what changed in the payments service since the last turn. ".repeat(
    96,
  );

interface TurnMetrics {
  calls: Record<string, number>;
  openMs: number;
  promptMessages: number;
  saveError?: string;
  saveMs: number;
  sealedBytes: number;
  turn: number;
}

process.env.STAGE_TICKET_SECRET ??= "harness-perf";
muteCoreLogs();
const promptMessages: number[] = [];
const model = Bun.serve({
  port: 0,
  fetch: async (request: Request): Promise<Response> => {
    const body = (await request.json()) as MessagesRequest;
    promptMessages.push(body.messages.length);

    return fakeModel(body);
  },
});
const root = await mkdtemp(join(tmpdir(), "harness-turns-"));
try {
  const results = await runConversation();
  console.log(report(results));
  const failures = turnFailures(results);
  for (const failure of failures) console.error(`fail: ${failure}`);
  process.exitCode = failures.length > 0 ? 1 : 0;
} finally {
  await model.stop(true);
  await rm(root, { recursive: true, force: true });
}

async function runConversation(): Promise<TurnMetrics[]> {
  const test = createRuntimeTest();
  const accountId = await seedAccount(test);
  const conversationKey = `acct:${accountId}:agent:perf:api:pi`;
  const eventId = "evt_pi";
  const admitted = (await test.mutation(internal.runtimeIngress.accept, {
    accountId: accountId as never,
    agentId: "perf",
    conversationKey: conversationKey,
    eventId: eventId,
    runId: `run_${eventId}`,
    idempotencyKey: eventId,
    payloadDigest: eventId,
    events: [{ role: "user", content: "start" }],
    delivery: {
      kind: "http",
      publicEventId: eventId,
      publicConversationKey: conversationKey,
    },
    requestedMode: "followup",
    sizeBytes: 16,
    leaseTtlMs: LEASE_TTL_MS,
    envelopeTtlMs: LEASE_TTL_MS,
    statusTtlMs: LEASE_TTL_MS,
    maxQueuedCount: 10,
    maxQueuedBytes: 1_000_000,
  })) as { ownerGeneration?: number };
  const calls: Record<string, number> = {};
  const sealed = { bytes: 0 };
  routeRuntimeTo(test, calls, sealed);
  const broodsSession = new Session({
    eventId: eventId,
    conversationKey: conversationKey,
    accountId: accountId,
    agentId: "perf",
    ownerGeneration: admitted.ownerGeneration,
  });
  const results: TurnMetrics[] = [];
  for (let turn = 1; turn <= TURNS; turn += 1) {
    const sandboxRoot = join(
      root,
      `sandbox-${turn < RELEASE_AT ? "first" : "second"}`,
    );
    await mkdir(sandboxRoot, { recursive: true });
    for (const name of Object.keys(calls)) delete calls[name];
    sealed.bytes = 0;
    const openedAt = performance.now();
    const stored = await broodsSession.loadHarnessSession();
    const sandbox = hostSandbox(sandboxRoot, turn === RELEASE_AT);
    const { adapter, agentSettings } = createConfiguredPi(agentConfig());
    const agent = new HarnessAgent<HarnessAgentAdapter>({
      ...agentSettings,
      harness: adapter,
      id: "perf",
      model: MODEL_ID,
      builtinToolApprovalPolicy: { status: "approved" },
      getSandboxSession: async (): Promise<never> => {
        throw new Error("The perf run opens its own sandbox");
      },
      tools: {},
    });
    const opened = await openAiSdkHarnessSession({
      abortSignal: new AbortController().signal,
      agent: agent,
      machine: "perf",
      sandbox: sandbox,
      stored: stored,
      type: "pi",
    });
    const openMs = performance.now() - openedAt;
    const { openApprovals, settled, stream } = await streamHarnessTurn({
      abortSignal: new AbortController().signal,
      agent: agent,
      approvalAnswers: [],
      messages: [
        {
          role: "user",
          content: `${turn === BASH_AT ? "RUN_BASH" : `Turn ${turn}.`} ${USER_TEXT}`,
        },
      ],
      nativeSession: opened.nativeSession,
      openApprovals: opened.openApprovals,
    });
    await stream.consumeStream();
    const parkedAt = performance.now();
    const saveError = await parkAiSdkHarnessSession({
      ...opened,
      agent: agent,
      broodsSession: broodsSession,
      isStored: true,
      machine: "perf",
      reservationKey: "perf",
      openApprovals: openApprovals(),
      settled: await settled(),
      successful: true,
      type: "pi",
    }).then(
      (): undefined => undefined,
      (error: unknown): string =>
        error instanceof Error ? error.message : String(error),
    );
    results.push({
      calls: { ...calls },
      openMs: openMs,
      promptMessages: promptMessages.at(-1) ?? 0,
      saveError: saveError,
      saveMs: performance.now() - parkedAt,
      sealedBytes: sealed.bytes,
      turn: turn,
    });
    if (saveError) break;
  }

  return results;
}

function agentConfig(): AgentConfig {
  return {
    harness: { type: "pi" },
    model: { provider: "anthropic", modelId: MODEL_ID },
    provider: {
      anthropic: {
        apiKey: "sk-ant-perf",
        base_url: `http://127.0.0.1:${model.port}`,
      },
    },
  };
}

// A released machine fails its resume once; core's fallback then creates a fresh one.
function hostSandbox(
  sandboxRoot: string,
  released: boolean,
): ReturnType<typeof createBroodsSandbox> {
  const spawn = (
    options: BroodsSandboxCommandOptions,
  ): Experimental_SandboxProcess & { exited: Promise<number> } => {
    const child = Bun.spawn(["/bin/sh", "-c", options.command], {
      cwd: options.workingDirectory ?? sandboxRoot,
      env: { ...process.env, ...options.env },
      stdout: "pipe",
      stderr: "pipe",
    });

    return {
      pid: child.pid,
      stdout: child.stdout,
      stderr: child.stderr,
      exited: child.exited,
      wait: async (): Promise<{ exitCode: number }> => ({
        exitCode: await child.exited,
      }),
      kill: async (): Promise<void> => child.kill(),
    };
  };
  const session: BroodsSandboxDriverSession = {
    id: "host",
    description: "Host process sandbox for harness perf",
    defaultWorkingDirectory: sandboxRoot,
    ports: [],
    runCommand: async (
      options,
    ): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
      const child = spawn(options);
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);

      return { exitCode: exitCode, stdout: stdout, stderr: stderr };
    },
    spawnCommand: async (options): Promise<Experimental_SandboxProcess> =>
      spawn(options),
    readFile: async (options): Promise<Uint8Array> =>
      new Uint8Array(
        await readFile(options.path).catch(() => new Uint8Array()),
      ),
    writeFile: async (options): Promise<void> => {
      await mkdir(dirname(options.path), { recursive: true });
      await writeFile(options.path, options.content);
    },
    stop: async (): Promise<void> => {},
  };

  return createBroodsSandbox({
    driver: {
      createSession: async () => ({ session: session, isFirstCreate: true }),
      resumeSession: async (): Promise<BroodsSandboxDriverSession> => {
        if (released) throw new SandboxGoneError("machine released");

        return session;
      },
    },
  });
}

function report(results: TurnMetrics[]): string {
  const checkpoints = [
    ...new Set([1, 2, BASH_AT, RELEASE_AT, 10, 20, 21, 40, 41, TURNS]),
  ].filter((turn) => turn <= results.length);
  const row = (turn: number): string => {
    const result = results[turn - 1]!;
    const calls = Object.entries(result.calls)
      .map(([name, count]): string => `${name} ${count}`)
      .join(", ");

    return `| ${turn} | ${result.sealedBytes} | ${calls} | ${result.openMs.toFixed(1)} | ${result.saveMs.toFixed(1)} | ${result.promptMessages} | ${result.saveError ?? "saved"} |`;
  };
  const spread = (values: number[]): string =>
    `p50 ${percentile(values, 0.5).toFixed(1)} ms, p95 ${percentile(values, 0.95).toFixed(1)} ms`;

  return [
    `### Pi harness turns (${process.platform}-${process.arch}, real Pi ${TURNS} turns, fake model, Convex in memory)`,
    "",
    "| turn | sealed checkpoint bytes | Convex calls this turn | resume ms | save ms | messages sent to model | save |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...checkpoints.map(row),
    "",
    `turn ${RELEASE_AT} resumes on a released machine (a new, empty sandbox).`,
    `resume after turn 1: ${spread(results.slice(1).map((result) => result.openMs))}; save: ${spread(results.map((result) => result.saveMs))}`,
  ].join("\n");
}

// Core's Session calls Convex through `runtime`; here every call lands on convex-test and counts.
function routeRuntimeTo(
  test: RuntimeTest,
  calls: Record<string, number>,
  sealed: { bytes: number },
): void {
  const count = (name: string): void => {
    calls[name] = (calls[name] ?? 0) + 1;
  };
  runtime.action = async (name, args) => {
    count(name);
    if ("sealed" in args) sealed.bytes = args.sealed.byteLength;

    return test.action(
      runtimeActions[name] as FunctionReference<"action", "internal">,
      args,
    );
  };
  runtime.query = async (name, args) => {
    count(name);

    return test.query(
      runtimeQueries[name] as FunctionReference<"query", "internal">,
      args,
    );
  };
  runtime.mutate = async (name, args) => {
    count(name);

    return test.mutation(
      runtimeMutations[name] as FunctionReference<"mutation", "internal">,
      args,
    );
  };
}

function turnFailures(results: TurnMetrics[]): string[] {
  const failures: string[] = [];
  if (results.length !== TURNS) {
    failures.push(`stopped at turn ${results.length}`);
  }
  for (const result of results) {
    if (result.saveError) {
      failures.push(`turn ${result.turn}: ${result.saveError}`);
    }
    // The tool turn adds its call and result to the history.
    const history = 2 * result.turn - 1 + (result.turn >= BASH_AT ? 2 : 0);
    if (result.promptMessages !== history) {
      failures.push(
        `turn ${result.turn}: Pi sent ${result.promptMessages} messages, history holds ${history}`,
      );
    }
    if (result.sealedBytes === 0) {
      failures.push(`turn ${result.turn}: the checkpoint was too big to save`);
    }
  }

  return failures;
}
