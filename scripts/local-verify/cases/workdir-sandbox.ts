import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { configScopedKey } from "../../../apps/core/src/harness/sandbox/utils.ts";
import {
  agentSandboxReservationKey,
  isolatedWorkspaceNamespace,
} from "../../../apps/core/src/shared/workspaces.ts";
import type { SandboxConfig } from "../../../packages/broods/src/contracts.ts";
import { workspaceNamespace } from "../../../packages/convex/model/workspaceRules.ts";
import { fakeModelAsks } from "../fake-model.ts";
import { startFakeWorkdir, type FakeWorkdir } from "../fake-workdir.ts";
import {
  assertStep,
  mountsUnder,
  pollUntil,
  runToTerminal,
  unmountWorkspace,
  type VerifyContext,
} from "../harness.ts";
import { adminClient } from "./workspace-sharing.ts";

type Verb = "exec" | "snapshot" | "suspend" | "resume" | "terminate";

// A persistent sandbox from its first command to its release, with and without a workspace, through
// every way in. The scripts and `file-system` run for real; only the machine and the model are
// stand-ins.
export async function workdirSandbox(context: VerifyContext): Promise<void> {
  const host = startFakeWorkdir(
    context.workdirPort,
    context.fileSystem.bin,
    () => mountsUnder(host.root),
  );
  try {
    await withoutWorkspace(context, host);
    await withWorkspace(context, host);
    await withEndedSandbox(context, host);
    await withoutFileSystem(context, host);
  } finally {
    host.stop();
  }
}

async function withoutWorkspace(
  context: VerifyContext,
  host: FakeWorkdir,
): Promise<void> {
  const name = `workdir-plain-${context.runId}`;
  const sandbox = await context.account.createSandbox({
    name: name,
    config: sandboxConfig(join(host.root, "plain")),
  });
  const { agentId } = await context.account.createAgent({
    name: name,
    config: {
      ...context.fakeModel,
      sandboxes: [sandbox.sandboxId],
    },
  });
  const { accountId } = await context.account.getAccount();
  const key = agentSandboxReservationKey(accountId, agentId, sandbox.sandboxId);
  const act = action(context, sandbox.sandboxId, key);
  await bash(context, agentId, { command: "echo from-the-agent > ~/kept.txt" });
  const read = await act("exec", { code: "cat ~/kept.txt" });
  const hook = join(host.root, "plain", key, "hook.txt");
  assertStep(
    "an agent runs bash in a persistent sandbox without a workspace, after its hook, and exec finds the same machine",
    read.includes("from-the-agent") && existsSync(hook),
    JSON.stringify({ read: read, ran: host.ran }),
  );

  const captured = await act("snapshot", { name: `${name}-snap` });
  await act("suspend");
  await act("resume");
  const after = await act("exec", { code: "cat ~/kept.txt" });
  const ended = await act("terminate");
  assertStep(
    "it is captured, paused, resumed and released",
    captured.startsWith("200") &&
      after.includes("from-the-agent") &&
      ended.startsWith("200") &&
      states(host).join() === "deleted",
    JSON.stringify({ captured: captured, after: after, ended: ended }),
  );
}

async function withWorkspace(
  context: VerifyContext,
  host: FakeWorkdir,
): Promise<void> {
  const name = `workdir-ws-${context.runId}`;
  const root = join(host.root, "made");
  const sandbox = await context.account.createSandbox({
    name: name,
    config: sandboxConfig(root),
  });
  const { workspaceId } = await context.account.createWorkspace({ name: name });
  const { agentId } = await context.account.createAgent({
    name: name,
    config: {
      ...context.fakeModel,
      sandboxes: [sandbox.sandboxId],
      workspaces: [{ name: "shared", workspaceId: workspaceId }],
    },
  });
  const { accountId } = await context.account.getAccount();
  const folder = isolatedWorkspaceNamespace(
    await workspaceNamespace(accountId, workspaceId),
    undefined,
  );
  const act = action(
    context,
    sandbox.sandboxId,
    configScopedKey(folder, sandbox.sandboxId),
  );
  const saved = (path: string): Promise<string | null> =>
    adminClient(context.fileSystem).read(folder, path);
  await bash(context, agentId, { command: "echo from-the-agent > a.txt" });
  await bash(context, agentId, {
    command: "echo from-a-job > job.txt",
    background: true,
  });
  const job = await pollUntil(
    { initialIntervalMs: 100, maxIntervalMs: 500, timeoutMs: 10_000 },
    async (): Promise<string | null> => (await saved("job.txt")) || null,
  );
  const listed = await act("exec", { code: "pwd; cat a.txt hook.txt" });
  assertStep(
    "with a workspace the agent, its job, its hook and exec all run in the workspace",
    job === "from-a-job\n" &&
      listed.includes(`${root}/${folder}\\nfrom-the-agent\\n${root}/${folder}`),
    JSON.stringify({ job: job, listed: listed, ran: host.ran }),
  );

  const shut = await context.account.createSandbox({
    name: `${name}-shut`,
    config: {
      ...sandboxConfig(join(host.root, "shut")),
      network: { mode: "deny-all" },
    },
  });
  const other = await context.account.createAgent({
    name: `${name}-shut`,
    config: {
      ...context.fakeModel,
      sandboxes: [shut.sandboxId],
      workspaces: [{ name: "shared", workspaceId: workspaceId }],
    },
  });
  const machines = states(host).length;
  await bash(context, other.agentId, { command: "cat a.txt > b.txt" });
  const actOnShut = action(
    context,
    shut.sandboxId,
    configScopedKey(folder, shut.sandboxId),
  );
  const seen = await actOnShut("exec", { code: "cat b.txt" });
  const crossed = await act("exec", { code: "cat b.txt" });
  const shutEnded = await actOnShut("terminate");
  assertStep(
    "a second persistent sandbox on the workspace gets a machine of its own, with the same files",
    states(host).length === machines + 1 &&
      seen.includes("from-the-agent") &&
      crossed.includes("from-the-agent") &&
      shutEnded.startsWith("200"),
    JSON.stringify({ seen: seen, crossed: crossed, states: states(host) }),
  );

  // The sandbox keeps the folder it was made with, wherever a changed config would look.
  await context.account.updateSandbox(sandbox.sandboxId, {
    config: sandboxConfig(join(host.root, "moved")),
  });
  await act("exec", { code: "echo late > late.txt" });
  const captured = await act("snapshot", { name: `${name}-snap` });
  const unmounted = await act("exec", { code: "touch beside.txt" });
  await bash(context, agentId, { command: "echo last > last.txt" });
  const [mount = ""] = mountsUnder(host.root);
  // Its host pauses an idle one by itself, which saves nothing first.
  for (const machine of host.sandboxes.values())
    if (machine.state === "running") machine.state = "stopped";
  const ended = await act("terminate");
  assertStep(
    "after its config's workspaceRoot changed, a snapshot and the release of the paused sandbox still save and take down the mount it has",
    captured.startsWith("200") &&
      unmounted.startsWith("500") &&
      mount === `${root}/${folder}` &&
      ended.startsWith("200") &&
      mountsUnder(host.root).length === 0 &&
      (await saved("late.txt")) === "late\n" &&
      (await saved("last.txt")) === "last\n" &&
      states(host).join() === "deleted,deleted,deleted",
    JSON.stringify({
      captured: captured,
      unmounted: unmounted,
      mount: mount,
      ended: ended,
    }),
  );
}

// The host lost the machine: only the agent's own next use can make one with the workspace in it.
async function withEndedSandbox(
  context: VerifyContext,
  host: FakeWorkdir,
): Promise<void> {
  const name = `workdir-ended-${context.runId}`;
  const root = join(host.root, "ended");
  const sandbox = await context.account.createSandbox({
    name: name,
    config: sandboxConfig(root),
  });
  const { workspaceId } = await context.account.createWorkspace({ name: name });
  const { agentId } = await context.account.createAgent({
    name: name,
    config: {
      ...context.fakeModel,
      sandboxes: [sandbox.sandboxId],
      workspaces: [{ name: "shared", workspaceId: workspaceId }],
    },
  });
  const { accountId } = await context.account.getAccount();
  const folder = isolatedWorkspaceNamespace(
    await workspaceNamespace(accountId, workspaceId),
    undefined,
  );
  const act = action(
    context,
    sandbox.sandboxId,
    configScopedKey(folder, sandbox.sandboxId),
  );
  await bash(context, agentId, { command: "echo first > first.txt" });
  const saved = await act("exec", { code: "sync -f .; cat first.txt" });
  for (const machine of host.sandboxes.values()) machine.state = "deleted";
  unmountWorkspace(`${root}/${folder}`);
  const machines = states(host).length;
  const refused = [
    await act("exec", { code: "echo lost > lost.txt" }),
    await act("exec", { code: "echo lost > lost.txt" }),
  ];
  const made = states(host).length - machines;
  await bash(context, agentId, { command: "echo back > back.txt" });
  const listed = await act("exec", { code: "ls" });
  const ended = await act("terminate");
  assertStep(
    "once a workspace's sandbox ended, exec answers 409 and makes no machine, until the agent's next use starts one with the files",
    saved.includes("first") &&
      refused.every((answer) => answer.startsWith("409")) &&
      made === 0 &&
      listed.includes("back.txt") &&
      listed.includes("first.txt") &&
      ended.startsWith("200"),
    JSON.stringify({ refused: refused, made: made, listed: listed }),
  );
}

// The mount fails, so nothing of the workspace is in the sandbox: a release deletes it.
async function withoutFileSystem(
  context: VerifyContext,
  host: FakeWorkdir,
): Promise<void> {
  const name = `workdir-bare-${context.runId}`;
  const sandbox = await context.account.createSandbox({
    name: name,
    config: sandboxConfig(join(host.root, "bare")),
  });
  const { workspaceId } = await context.account.createWorkspace({ name: name });
  const { agentId } = await context.account.createAgent({
    name: name,
    config: {
      ...context.fakeModel,
      sandboxes: [sandbox.sandboxId],
      workspaces: [{ name: "shared", workspaceId: workspaceId }],
    },
  });
  const { accountId } = await context.account.getAccount();
  const act = action(
    context,
    sandbox.sandboxId,
    configScopedKey(
      isolatedWorkspaceNamespace(
        await workspaceNamespace(accountId, workspaceId),
        undefined,
      ),
      sandbox.sandboxId,
    ),
  );
  host.withoutFileSystem = true;
  await bash(context, agentId, { command: "echo never > never.txt" });
  const before = states(host).at(-1);
  const captured = await act("snapshot", { name: `${name}-snap` });
  const ended = await act("terminate");
  host.withoutFileSystem = false;
  assertStep(
    "a workspace's sandbox whose image has no file-system is captured and really deleted, not forgotten",
    before === "running" &&
      captured.startsWith("200") &&
      ended.startsWith("200") &&
      states(host).at(-1) === "deleted",
    JSON.stringify({
      captured: captured,
      ended: ended,
      states: states(host),
      ran: host.ran.slice(-6),
    }),
  );
}

function action(
  context: VerifyContext,
  sandboxId: string,
  key: string,
): (verb: Verb, body?: Record<string, string>) => Promise<string> {
  return async (verb, body = {}) => {
    const response = await fetch(
      `${context.edgeUrl}/v1/sandboxes/${sandboxId}/${verb}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${context.accountSecret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ...body, reservationKey: key }),
      },
    );

    return `${response.status} ${await response.text()}`;
  };
}

async function bash(
  context: VerifyContext,
  agentId: string,
  input: { command: string; background?: boolean },
): Promise<void> {
  const eventId = crypto.randomUUID();
  const status = await runToTerminal(context, {
    agentId: agentId,
    conversationKey: eventId,
    eventId: eventId,
    text: fakeModelAsks("bash", input),
  });
  assertStep(
    `the agent's turn ends: ${input.command}`,
    status.status === "completed",
    `${JSON.stringify(status)}\n${readFileSync(context.coreLogPath, "utf8").slice(-2_000)}`,
  );
}

function sandboxConfig(workspaceRoot: string): SandboxConfig {
  return {
    provider: "sandbox",
    persistent: true,
    permissionMode: "bypass",
    network: { mode: "allow-all" },
    onCreate: ["pwd > hook.txt"],
    options: { workspaceRoot: workspaceRoot },
  };
}

function states(host: FakeWorkdir): string[] {
  return [...host.sandboxes.values()].map(({ state }) => state);
}
