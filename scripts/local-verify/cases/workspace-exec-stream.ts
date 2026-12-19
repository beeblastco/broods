import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { SandboxProcessEvent } from "../../../packages/broods/src/account.ts";
import {
  assertStep,
  connectMachine,
  mountsUnder,
  unmountWorkspace,
  type VerifyContext,
} from "../harness.ts";

const MACHINE_MOUNTS = join(homedir(), ".broods", "workspaces");
const EXEC_ROOT = join(process.env.TMPDIR ?? "/tmp", "broods-exec");

// A workspace exec with `stream: true`: stdin in, output out as it comes, the writes saved,
// and a kill that still saves and unmounts.
export async function workspaceExecStream(
  context: VerifyContext,
): Promise<void> {
  const name = `exec-stream-${context.runId}`;
  const { workspaceId } = await context.account.createWorkspace({
    name: name,
  });
  const before = new Set(mountsUnder(MACHINE_MOUNTS));
  const path = process.env.PATH;
  // The daemon runs in this process, so its shell finds `byeol` where the stack's binary is.
  process.env.PATH = `${dirname(context.byeol.bin)}:${path}`;
  const machine = await connectMachine(context, {
    computer: false,
    name: name,
  });
  const sandbox = { sandbox: machine.sandboxId };
  try {
    const echo = await context.measure("streaming exec starts", () =>
      context.account.execWorkspaceStream(
        workspaceId,
        'cat; echo "$NOTE" > note.txt',
        { ...sandbox, env: { NOTE: "saved" } },
      ),
    );
    await echo.sendInput("hello\n");
    await echo.closeStdin();
    const echoed = await collect(echo.events);
    const note = await context.account.readWorkspaceFile(
      workspaceId,
      "note.txt",
    );
    assertStep(
      "a streaming exec echoes stdin, exits 0 and saves its write",
      echoed.output === "hello\n" &&
        echoed.last?.type === "exit" &&
        echoed.last.exitCode === 0 &&
        (await note?.text()) === "saved\n",
      JSON.stringify(echoed),
    );

    const sleeper = await context.account.execWorkspaceStream(
      workspaceId,
      "echo started > killed.txt; echo ready; sleep 600",
      sandbox,
    );
    // Killed once it has run its write, well inside the provider's own timeout.
    const ready = await sleeper.events.next();
    await sleeper.kill();
    const killed = await collect(sleeper.events);
    const kept = await context.account.readWorkspaceFile(
      workspaceId,
      "killed.txt",
    );
    assertStep(
      "a kill ends the stream, keeps the write made before it and leaves no mount",
      ready.value?.type === "output" &&
        killed.last?.type === "exit" &&
        killed.last.exitCode !== 0 &&
        (await kept?.text()) === "started\n" &&
        mountsUnder(EXEC_ROOT).length === 0,
      JSON.stringify({
        ready: ready.value,
        killed: killed,
        mounts: mountsUnder(EXEC_ROOT),
      }),
    );
  } finally {
    process.env.PATH = path;
    await machine.stop();
    for (const mount of mountsUnder(MACHINE_MOUNTS))
      if (!before.has(mount)) unmountWorkspace(mount);
  }
}

async function collect(
  events: AsyncGenerator<SandboxProcessEvent>,
): Promise<{ output: string; last?: SandboxProcessEvent }> {
  let output = "";
  let last: SandboxProcessEvent | undefined;
  for await (const event of events) {
    if (event.type === "output") output += event.data;
    last = event;
  }

  return last ? { output: output, last: last } : { output: output };
}
