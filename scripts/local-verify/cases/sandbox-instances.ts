import { broodsCli } from "../cli.ts";
import {
  assertStep,
  connectMachine,
  convexResult,
  type VerifyContext,
} from "../harness.ts";
import { broodsMcpTools } from "../mcp-client.ts";

// The dashboard's instance list and command box on the agent interfaces: list, exec, refresh.
export async function sandboxInstances(context: VerifyContext): Promise<void> {
  const name = `instances-${context.runId}`;
  const machine = await connectMachine(context, {
    computer: false,
    name: name,
  });
  try {
    // A run reserves the sandbox; with no model on the stack, the case writes that reservation.
    const { accountId } = await context.account.getAccount();
    const reservationKey = `conversation-${context.runId}`;
    const reserved = {
      accountId: accountId,
      provider: "machine",
      reservationKey: reservationKey,
      externalId: machine.sandboxId,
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
        sandboxConfigId: machine.sandboxId,
        specs: { vcpu: 1, memoryMb: 1024 },
      },
      "the instance row is written",
    );

    const listed = await context.account.listSandboxInstances({
      sandboxId: machine.sandboxId,
    });
    assertStep(
      "the list shows the reservation running",
      listed.length === 1 &&
        listed[0]?.reservationKey === reservationKey &&
        listed[0].status === "running",
      JSON.stringify(listed),
    );

    const sdk = await context.account.execSandbox(
      machine.sandboxId,
      reservationKey,
      "echo ok",
    );
    const cli = await broodsCli(context, [
      "sandbox",
      "exec",
      name,
      "echo ok",
      "--key",
      reservationKey,
      "--output",
      "text",
    ]);
    const tools = await broodsMcpTools(context);
    try {
      const mcp = await tools.call("sandbox-action", {
        action: "exec",
        sandboxId: machine.sandboxId,
        reservationKey: reservationKey,
        code: "echo ok",
      });
      assertStep(
        "SDK exec, broods sandbox exec and MCP exec all print ok",
        sdk.ok &&
          sdk.stdout.trim() === "ok" &&
          cli.status === 0 &&
          cli.stdout.trim() === "ok" &&
          !mcp.isError &&
          (JSON.parse(mcp.text) as { stdout: string }).stdout.trim() === "ok",
        `${JSON.stringify(sdk)} ${cli.stderr} ${mcp.text.slice(0, 300)}`,
      );
    } finally {
      await tools.close();
    }

    const failed = await context.account.execSandbox(
      machine.sandboxId,
      reservationKey,
      "exit 3",
    );
    assertStep(
      "a failing command is ok:false with its exit code, not an error",
      !failed.ok && failed.exitCode === 3,
      JSON.stringify(failed),
    );
  } finally {
    await machine.stop();
  }
}
