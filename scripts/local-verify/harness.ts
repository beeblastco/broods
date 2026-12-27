import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import type { BroodsAccountClient } from "../../packages/broods/src/account.ts";
import { runMachineDaemon } from "../../packages/broods/src/cli/machine.ts";
import type { BroodsClient } from "../../packages/broods/src/client.ts";
import type { AsyncStatus } from "../../packages/broods/src/types.ts";
import type { internal } from "../../packages/convex/_generated/api.js";
import { FAKE_MODEL_KEY } from "./fake-model.ts";
import type { LimitedEdge } from "./limited-edge.ts";
import {
  SELF_HOST_ADMIN,
  SELF_HOST_ISSUER,
} from "../../packages/convex/model/selfHostAuth.ts";

const ANTHROPIC_SMOKE_MODEL = "claude-haiku-5-5";
const MACHINE_CONNECT_TIMEOUT_MS = 15_000;
const RUN_POLL_INTERVAL_MS = 200;
const RUN_POLL_TIMEOUT_MS = 120_000;

/** The fake GitHub App the local stack's Convex is configured with. */
export const LOCAL_GITHUB_APP = {
  appId: "1",
  slug: "broods-local",
  clientId: "local-github-client",
  clientSecret: "local-github-client-secret",
} as const;

/** The prompt for a case that only needs the run to answer. */
export const OK_AGENT = { system: "Reply with the single word OK." } as const;

export const MODEL_KEY_HINT = "set ANTHROPIC_API_KEY for the full run";

// Ends the `acct:<account>:agent:<agent>` scope every runtime key carries.
export const API_SCOPE_MARKER = ":api:";

export const SELF_HOST_IDENTITY = JSON.stringify({
  subject: SELF_HOST_ADMIN.subject,
  issuer: SELF_HOST_ISSUER,
  tokenIdentifier: `${SELF_HOST_ISSUER}|${SELF_HOST_ADMIN.subject}`,
  email: SELF_HOST_ADMIN.email,
});

export interface SmokeModel {
  model: { modelId: string; provider: "anthropic"; reasoning: "medium" };
  provider: { anthropic: { apiKey: string } };
}

export interface MachineConnection {
  output: () => string;
  sandboxId: string;
  stop: () => Promise<void>;
}

/** The `file-system` a stand-in for a sandbox runs: its `--all` stays under the root it names. */
export function sandboxFileSystemEnv(fileSystemBin: string): {
  FILE_SYSTEM_REAL: string;
  PATH: string;
} {
  return {
    FILE_SYSTEM_REAL: fileSystemBin,
    PATH: `${join(import.meta.dir, "bin")}:${process.env.PATH}`,
  };
}

export type VerifyCase = (context: VerifyContext) => Promise<void>;

/** What a Convex function reference returns, read off the generated API. */
type ConvexReturn<F> = F extends { _returnType: infer R } ? R : never;

/** A run's polling row, as `runtime:getAsyncAgentResult` returns it. */
export type AsyncAgentRow = ConvexReturn<
  typeof internal.runtime.getAsyncAgentResult
>;

/** A conversation's stored events, as `runtime:listConversationEvents` returns them. */
export type ConversationEvents = ConvexReturn<
  typeof internal.runtime.listConversationEvents
>;

/** Core's log line for a subagent turn it starts. */
export interface SubagentStartedLog {
  agentId: string;
  conversationKey: string;
  message: string;
  parentEventId: string;
  resuming: boolean;
  taskId: string;
}

export interface VerifyContext {
  account: BroodsAccountClient;
  accountSecret: string;
  /** The stack's file server, which holds every workspace. */
  fileSystem: {
    adminSecret: string;
    bin: string;
    mountAddress: string;
    tokenSecret: string;
    url: string;
  };
  client: BroodsClient;
  /** The stack's MinIO: own buckets, and `legacyBucket` that the cutover import reads. */
  s3: {
    endpoint: string;
    accessKeyId: string;
    secretAccessKey: string;
    legacyBucket: string;
  };
  configPlaneUrl: string;
  convex: (args: readonly string[]) => { ok: boolean; output: string };
  /** `convex` without blocking, for a case that serves a fake the backend calls. */
  convexAsync: (
    args: readonly string[],
  ) => Promise<{ ok: boolean; output: string }>;
  coreLogPath: string;
  edgeUrl: string;
  /** The fake GitHub's port and the App credentials Convex holds for it. */
  github: typeof LOCAL_GITHUB_APP & {
    port: number;
    /** PKCS#1 PEM; the fake checks the App's JWTs against its public half. */
    privateKey: string;
    webhookSecret: string;
  };
  /** The model a case scripts with `fakeModelAsks`, on every stack and for no money. */
  fakeModel: SmokeModel;
  hasModelKey: boolean;
  measure: <T>(step: string, fn: () => Promise<T>) => Promise<T>;
  model: SmokeModel;
  runId: string;
  // Valid only on requests that skip the edge.
  serviceSecret: string;
  /** The edge with the per-address limits a cluster has; the case stops it. */
  startLimitedEdge: () => Promise<LimitedEdge>;
  stageTicketSecret: string;
  /** Where core looks for its workdir and MicroVM hosts: a case serves the fake one there. */
  workdirPort: number;
}

export class VerifyFailure extends Error {
  constructor(
    readonly step: string,
    readonly detail: string,
  ) {
    super(`${step}: ${detail}`);
  }
}

export function assertStep(
  step: string,
  ok: boolean,
  detail: string,
): asserts ok {
  if (!ok) throw new VerifyFailure(step, detail);
  console.log(`  ok  ${step}`);
}

// The daemon runs in process on the account key: the `broods machine` CLI needs a login.
export async function connectMachine(
  context: VerifyContext,
  options: {
    computer: boolean;
    name: string;
    /** Returns what the daemon connects with; the account key when left out. */
    credential?: (sandboxId: string) => Promise<string>;
    envVars?: Record<string, string>;
    /** A `.mcp.json` whose stdio servers the daemon serves. */
    mcpFile?: string;
    /** A machine sandbox that already exists under `name`; one is made when left out. */
    sandboxId?: string;
    timeout?: number;
  },
): Promise<MachineConnection> {
  const sandboxId =
    options.sandboxId ??
    (
      await context.account.createSandbox({
        name: options.name,
        config: {
          provider: "machine",
          permissionMode: "bypass",
          network: { mode: "allow-all" },
          ...(options.envVars ? { envVars: options.envVars } : {}),
          ...(options.timeout ? { timeout: options.timeout } : {}),
        },
      })
    ).sandboxId;
  let output = "";
  const controller = new AbortController();
  const daemon = runMachineDaemon({
    baseUrl: context.edgeUrl,
    computer: options.computer,
    credential: async (): Promise<string> =>
      (await options.credential?.(sandboxId)) ?? context.accountSecret,
    cwd: process.cwd(),
    log: (line: string): void => {
      output += `${line}\n`;
    },
    ...(options.mcpFile ? { mcpFile: options.mcpFile } : {}),
    sandbox: options.name,
    signal: controller.signal,
  }).catch((error: unknown): void => {
    output += `daemon exited: ${String(error)}\n`;
  });
  const stop = async (): Promise<void> => {
    controller.abort();
    await daemon;
  };
  const connected = await context.measure(
    "machine connect",
    (): Promise<true | null> =>
      pollUntil(
        {
          initialIntervalMs: 100,
          maxIntervalMs: 500,
          timeoutMs: MACHINE_CONNECT_TIMEOUT_MS,
        },
        async (): Promise<true | null> =>
          output.includes(`connected as ${options.name}`) ? true : null,
      ),
  );
  if (connected !== true) await stop();
  assertStep(
    "machine daemon connected through the gateway",
    connected === true,
    output,
  );

  return {
    output: (): string => output,
    sandboxId: sandboxId,
    stop: stop,
  };
}

export function lastJsonLine<T>(
  path: string,
  matches: (record: T) => boolean,
): T | null {
  if (!existsSync(path)) return null;
  const lines = readFileSync(path, "utf8").split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] as string;
    if (!line) continue;
    try {
      const record = JSON.parse(line) as T;
      if (matches(record)) return record;
    } catch {
      continue;
    }
  }

  return null;
}

export async function pollUntil<T>(
  options: {
    initialIntervalMs: number;
    maxIntervalMs: number;
    timeoutMs: number;
  },
  attempt: () => Promise<T | null>,
): Promise<T | null> {
  const deadline = Date.now() + options.timeoutMs;
  let interval = options.initialIntervalMs;
  while (Date.now() < deadline) {
    const result = await attempt();
    if (result !== null) return result;
    await Bun.sleep(Math.min(interval, Math.max(deadline - Date.now(), 0)));
    interval = Math.min(interval * 2, options.maxIntervalMs);
  }

  return null;
}

export async function probeHttp(url: string): Promise<number | null> {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(3_000),
    });

    return response.status;
  } catch {
    return null;
  }
}

export async function persistentSandboxKeepsFile(
  context: VerifyContext,
  input: { key: string; label: string; path: string; sandboxId: string },
): Promise<void> {
  const { agentId } = await context.account.createAgent({
    name: input.key,
    config: {
      ...context.model,
      agent: {
        system:
          "Use the bash tool to run exactly the command the user gives, then reply with exactly its output and nothing else.",
      },
      sandboxes: [input.sandboxId],
    },
  });
  const turn = (text: string, step: string): Promise<AsyncStatus> =>
    context.measure(step, (): Promise<AsyncStatus> =>
      runToTerminal(context, {
        agentId: agentId,
        conversationKey: input.key,
        eventId: `${input.key}-${step}`,
        text: text,
      }),
    );
  const marker = `${input.label}-${context.runId}`;
  // No prompt holds the reversed marker, so the model cannot pass without reading the file.
  const reversed = marker.split("").reverse().join("");
  const wrote = await turn(
    `Run: echo ${marker} > ${input.path}`,
    `${input.label} write`,
  );
  const read = await turn(`Run: rev ${input.path}`, `${input.label} read`);
  assertStep(
    `a persistent ${input.label} sandbox keeps a file between turns`,
    wrote.status === "completed" &&
      read.status === "completed" &&
      JSON.stringify(read.response ?? "").includes(reversed),
    `${JSON.stringify(wrote)}\n${JSON.stringify(read)}`,
  );
}

export async function runToTerminal(
  context: VerifyContext,
  run: {
    agentId: string;
    conversationKey: string;
    eventId: string;
    text: string;
  },
): Promise<AsyncStatus> {
  const accepted = await context.client.runAsync({
    agentId: run.agentId,
    conversationKey: run.conversationKey,
    eventId: run.eventId,
    input: run.text,
  });

  return accepted.wait({
    intervalMs: RUN_POLL_INTERVAL_MS,
    timeoutMs: RUN_POLL_TIMEOUT_MS,
  });
}

export function smokeModel(): Pick<
  VerifyContext,
  "fakeModel" | "hasModelKey" | "model"
> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const on = (key: string): SmokeModel => ({
    model: {
      provider: "anthropic",
      modelId: ANTHROPIC_SMOKE_MODEL,
      reasoning: "medium",
    },
    provider: { anthropic: { apiKey: key } },
  });

  return {
    fakeModel: on(FAKE_MODEL_KEY),
    hasModelKey: Boolean(apiKey),
    model: on(apiKey || "none"),
  };
}

export function convexResult<T = unknown>(
  context: VerifyContext,
  fn: string,
  args: Record<string, unknown>,
  step: string,
  identity?: string,
): T {
  const cli = context.convex([
    "run",
    ...(identity ? ["--identity", identity] : []),
    fn,
    JSON.stringify(args),
  ]);
  assertStep(step, cli.ok, cli.output.slice(-300));

  return convexOutputJson(cli.output) as T;
}

/** `convex run` as the self-hosted admin, the way the dashboard calls it signed in. */
export function adminRun(fn: string, args: Record<string, unknown>): string[] {
  return ["run", "--identity", SELF_HOST_IDENTITY, fn, JSON.stringify(args)];
}

/** A `broods login` token for the admin's active org, collected by verifier as the CLI does. */
export async function cliLogin(context: VerifyContext): Promise<string> {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const asAdmin = async (
    fn: string,
    args: Record<string, unknown>,
  ): Promise<unknown> => {
    const cli = await context.convexAsync(adminRun(fn, args));
    assertStep(`${fn} answers the admin`, cli.ok, cli.output.slice(-300));

    return convexOutputJson(cli.output);
  };
  const org = (await asAdmin("dashboardReads:activeOrg", {})) as {
    _id: string;
  };
  await asAdmin("cli/auth:approveLogin", {
    codeChallenge: challenge,
    orgId: org._id,
  });
  const response = await fetch(`${context.edgeUrl}/v1/account/auth/exchange`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code_verifier: verifier }),
  });
  const body = (await response.json()) as { token?: string };
  assertStep(
    "the admin logs the CLI in",
    Boolean(body.token),
    String(response.status),
  );

  return body.token ?? "";
}

/** The result `convex run` printed: JSON after any log lines, nothing for null. */
export function convexOutputJson(output: string): unknown {
  const start = output.search(/^[[{"\dn]/m);

  return start < 0 ? null : JSON.parse(output.slice(start));
}

/**
 * A child's result reached its parent exactly once: the child's row is in
 * `status` and stored with its parent, and the parent's conversation holds one
 * injected message for the task, so no late resume or sweep repeats it.
 */
export function assertHandedBackOnce(
  context: VerifyContext,
  child: SubagentStartedLog,
  parentKey: string,
  status: "completed" | "awaiting_input",
): void {
  const row = childResultRow(context, child);
  assertStep(
    `the child's ${status} row is stored with its parent`,
    row?.status === status && row.handback === "stored",
    JSON.stringify(row),
  );
  const history = convexResult<ConversationEvents>(
    context,
    "runtime:listConversationEvents",
    {
      conversationKey: `${scopeOf(child.parentEventId)}${API_SCOPE_MARKER}${parentKey}`,
    },
    "read the parent's conversation",
  );
  const injected = history.page.filter((entry): boolean => {
    const text = JSON.stringify(entry.event);

    return (
      text.includes(`taskId: ${child.taskId}`) &&
      text.includes(`status: ${status}`)
    );
  });
  assertStep(
    `the parent's conversation holds the child's ${status} once`,
    injected.length === 1,
    JSON.stringify(injected),
  );
}

/** A child turn's polling row, read by its task id. */
export function childResultRow(
  context: VerifyContext,
  child: SubagentStartedLog,
): AsyncAgentRow {
  return convexResult<AsyncAgentRow>(
    context,
    "runtime:getAsyncAgentResult",
    {
      eventId: `${scopeOf(child.conversationKey)}${API_SCOPE_MARKER}${child.taskId}`,
    },
    "read the child's result row",
  );
}

/** `acct:<account>:agent:<agent>`, the scope a scoped key or event id carries. */
export function scopeOf(scopedKey: string): string {
  return scopedKey.slice(0, scopedKey.indexOf(API_SCOPE_MARKER));
}

/**
 * The last child core started for the parent turn whose event id ends in
 * `:<eventKey>`, among those `matches` keeps.
 */
export function startedChildLog(
  context: VerifyContext,
  eventKey: string,
  matches: (record: SubagentStartedLog) => boolean = (): boolean => true,
): SubagentStartedLog | null {
  return lastJsonLine<SubagentStartedLog>(
    context.coreLogPath,
    (record: SubagentStartedLog): boolean =>
      record.message === "Subagent task started" &&
      record.parentEventId.endsWith(`:${eventKey}`) &&
      matches(record),
  );
}

// Waits for the mount's daemon to exit before deleting its folder and files, so a late cache
// write does not leave them behind. Never deletes under a live mount.
/** FUSE and other mounts under `root`, as `mount` lists them. */
export function mountsUnder(root: string): string[] {
  return spawnSync("mount", [], { encoding: "utf8" })
    .stdout.split("\n")
    .map((line) => line.split(" on ")[1]?.split(" type ")[0] ?? "")
    .filter((mount) => mount.startsWith(`${root}/`));
}

export function unmountWorkspace(mountPath: string): void {
  const state = join(dirname(mountPath), `.${basename(mountPath)}.file-system`);
  spawnSync("fusermount3", ["-u", mountPath]);
  // The mount holds this lock until everything is sent and it is gone.
  spawnSync("flock", ["-w", "5", join(state, "alive"), "true"]);
  if (spawnSync("mountpoint", ["-q", mountPath]).status === 0) return;
  for (const path of [mountPath, state])
    rmSync(path, { recursive: true, force: true });
}
