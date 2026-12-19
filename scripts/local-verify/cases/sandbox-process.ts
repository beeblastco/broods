import type { SandboxProcessEvent } from "../../../packages/broods/src/account.ts";
import {
  assertStep,
  connectMachine,
  convexResult,
  pollUntil,
  type VerifyContext,
} from "../harness.ts";
import { broodsMcpTools } from "../mcp-client.ts";

// A long-lived process on a persistent reservation: stdin, disconnect, reattach at a cursor,
// kill, and its own env, on the SDK and MCP.
export async function sandboxProcess(context: VerifyContext): Promise<void> {
  const name = `process-${context.runId}`;
  const machine = await connectMachine(context, {
    computer: false,
    name: name,
  });
  const account = context.account;
  const sandboxId = machine.sandboxId;
  const reservationKey = `process-${context.runId}`;
  try {
    const { accountId } = await account.getAccount();
    const reserved = {
      accountId: accountId,
      provider: "machine",
      reservationKey: reservationKey,
      externalId: sandboxId,
    };
    convexResult(
      context,
      "runtime:claimSandboxReservation",
      reserved,
      "the reservation is claimed",
    );
    convexResult(
      context,
      "sandbox/instances:upsert",
      {
        ...reserved,
        name: name,
        sandboxConfigId: sandboxId,
        specs: { vcpu: 1, memoryMb: 1024 },
      },
      "the instance row is written",
    );

    const { processId } = await context.measure("start cat", () =>
      account.startSandboxProcess(sandboxId, reservationKey, "cat"),
    );
    const first = account.attachSandboxProcess(
      sandboxId,
      reservationKey,
      processId,
    );
    await account.writeSandboxProcessStdin(
      sandboxId,
      reservationKey,
      processId,
      "hello\n",
    );
    const echoed = await context.measure("attach reads stdin back", () =>
      nextOutput(first),
    );
    // Leaving the loop is the disconnect; the process keeps running.
    await first.return(undefined);
    const saved = echoed?.type === "output" ? echoed.cursor : -1;
    await account.writeSandboxProcessStdin(
      sandboxId,
      reservationKey,
      processId,
      "world\n",
    );
    const reattached = account.attachSandboxProcess(
      sandboxId,
      reservationKey,
      processId,
      { cursor: saved },
    );
    const resumed = await nextOutput(reattached);
    const killed = await account.killSandboxProcess(
      sandboxId,
      reservationKey,
      processId,
    );
    const rest = await drain(reattached);
    const replay = await drain(
      account.attachSandboxProcess(sandboxId, reservationKey, processId),
    );
    const state = await account.readSandboxProcess(
      sandboxId,
      reservationKey,
      processId,
    );
    assertStep(
      "cat echoes hello, a reattach at the saved cursor reads on without hello, a kill exits it",
      echoed?.type === "output" &&
        echoed.data === "hello\n" &&
        saved === 6 &&
        resumed?.type === "output" &&
        resumed.data === "world\n" &&
        rest.output === "" &&
        rest.last?.type === "exit" &&
        killed.state === "exited" &&
        state?.state === "exited",
      JSON.stringify({
        echoed: echoed,
        resumed: resumed,
        rest: rest,
        killed: killed,
        state: state,
      }),
    );
    assertStep(
      "reading from cursor 0 gives hello exactly once",
      replay.output === "hello\nworld\n" && replay.last?.type === "exit",
      JSON.stringify(replay),
    );

    const env = await account.startSandboxProcess(
      sandboxId,
      reservationKey,
      'printf %s "$GREETING"',
      { env: { GREETING: "from env" } },
    );
    const printed = await pollUntil(
      { initialIntervalMs: 100, maxIntervalMs: 500, timeoutMs: 10_000 },
      async () => {
        const read = await account.readSandboxProcess(
          sandboxId,
          reservationKey,
          env.processId,
        );

        return read?.state === "exited" ? read : null;
      },
    );
    assertStep(
      "a process gets its own env over the sandbox's",
      printed?.output === "from env" && printed.exitCode === 0,
      JSON.stringify(printed),
    );

    await mcpProcess(context, sandboxId, reservationKey);
  } finally {
    await machine.stop();
  }
}

async function mcpProcess(
  context: VerifyContext,
  sandboxId: string,
  reservationKey: string,
): Promise<void> {
  const tools = await broodsMcpTools(context);
  const target = { sandboxId: sandboxId, reservationKey: reservationKey };
  try {
    const started = await tools.call("sandbox-action", {
      ...target,
      action: "process-start",
      code: "cat",
    });
    const { processId } = JSON.parse(started.text) as { processId: string };
    await tools.call("sandbox-action", {
      ...target,
      action: "process-stdin",
      processId: processId,
      content: "mcp\n",
      close: true,
    });
    const read = await pollUntil(
      { initialIntervalMs: 100, maxIntervalMs: 500, timeoutMs: 10_000 },
      async () => {
        const result = await tools.call("sandbox-action", {
          ...target,
          action: "process-read",
          processId: processId,
        });
        const parsed = JSON.parse(result.text) as {
          state: string;
          output: string;
          exitCode: number | null;
        };

        return parsed.state === "exited" ? parsed : null;
      },
    );
    const killed = await tools.call("sandbox-action", {
      ...target,
      action: "process-kill",
      processId: processId,
    });
    assertStep(
      "MCP starts cat, closes its stdin and reads the echo back",
      !started.isError &&
        read?.output === "mcp\n" &&
        read.exitCode === 0 &&
        !killed.isError,
      `${started.text} ${JSON.stringify(read)} ${killed.text}`,
    );
  } finally {
    await tools.close();
  }
}

async function nextOutput(
  events: AsyncGenerator<SandboxProcessEvent>,
): Promise<SandboxProcessEvent | undefined> {
  for (;;) {
    const next = await events.next();
    if (next.done) return undefined;
    if (next.value.type !== "started") return next.value;
  }
}

async function drain(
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
