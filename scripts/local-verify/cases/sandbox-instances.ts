import { createHash } from "node:crypto";

import { broodsCli } from "../cli.ts";
import {
  assertStep,
  connectMachine,
  convexResult,
  pollUntil,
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

    await fileTransfer(context, machine.sandboxId, reservationKey);
    await machineRefusals(context, machine.sandboxId, reservationKey);
    await expiredReservationTerminated(context, {
      ...reserved,
      name: name,
      sandboxConfigId: machine.sandboxId,
    });
  } finally {
    await machine.stop();
  }
}

// 5 MiB of random bytes in through the files route and out again, checked by the sandbox too.
async function fileTransfer(
  context: VerifyContext,
  sandboxId: string,
  reservationKey: string,
): Promise<void> {
  const dir = `/tmp/broods-verify-files-${context.runId}`;
  const bytes = crypto.getRandomValues(new Uint8Array(5 * 1024 * 1024));
  try {
    const uploaded = await context.measure("upload 5 MiB into a sandbox", () =>
      context.account.uploadSandboxFile(
        sandboxId,
        reservationKey,
        `${dir}/f`,
        bytes,
      ),
    );
    const summed = await context.account.execSandbox(
      sandboxId,
      reservationKey,
      `sha256sum ${dir}/f 2>/dev/null || shasum -a 256 ${dir}/f`,
    );
    const downloaded = await context.measure(
      "download 5 MiB from a sandbox",
      () =>
        context.account.downloadSandboxFile(
          sandboxId,
          reservationKey,
          `${dir}/f`,
        ),
    );
    const expected = createHash("sha256").update(bytes).digest("hex");
    assertStep(
      "a 5 MiB upload lands whole (sha256sum in the sandbox matches) and downloads byte for byte",
      uploaded.bytes === bytes.byteLength &&
        summed.stdout.startsWith(expected) &&
        downloaded !== null &&
        Buffer.compare(Buffer.from(downloaded), Buffer.from(bytes)) === 0,
      `${JSON.stringify(uploaded)} ${summed.stdout} ${downloaded?.byteLength}`,
    );
    const cliUp = await broodsCli(
      context,
      [
        "sandbox",
        "upload",
        sandboxId,
        "-",
        `${dir}/cli.txt`,
        "--key",
        reservationKey,
      ],
      "from the cli\n",
    );
    const cliDown = await broodsCli(context, [
      "sandbox",
      "download",
      sandboxId,
      `${dir}/cli.txt`,
      "--key",
      reservationKey,
    ]);
    assertStep(
      "broods sandbox upload from stdin and download to stdout round trip a file",
      cliUp.status === 0 &&
        cliDown.status === 0 &&
        cliDown.stdout === "from the cli\n",
      `${cliUp.stdout}${cliUp.stderr} | ${cliDown.stdout}${cliDown.stderr}`,
    );
    const missing = await context.account.downloadSandboxFile(
      sandboxId,
      reservationKey,
      `${dir}/absent`,
    );
    const relative = await context.account
      .uploadSandboxFile(sandboxId, reservationKey, "relative/f", "x")
      .then(
        (): string => "written",
        (error: unknown): string => String(error),
      );
    assertStep(
      "a missing file downloads as null and a relative path is refused",
      missing === null && relative.includes("absolute path"),
      `${missing === null ? "null" : `${missing.byteLength} bytes`} ${relative}`,
    );
  } finally {
    await context.account.execSandbox(
      sandboxId,
      reservationKey,
      `rm -rf ${dir}`,
    );
  }
}

// The verbs a machine cannot do say so; the idle countdown restarts on any provider.
async function machineRefusals(
  context: VerifyContext,
  sandboxId: string,
  reservationKey: string,
): Promise<void> {
  const refused = async (call: () => Promise<unknown>): Promise<string> =>
    await call().then(
      (): string => "accepted",
      (error: unknown): string => String(error),
    );
  const stop = await refused(() =>
    context.account.stopSandbox(sandboxId, reservationKey),
  );
  const fork = await refused(() =>
    context.account.forkSandbox(sandboxId, reservationKey),
  );
  const network = await refused(() =>
    context.account.applySandboxNetwork(sandboxId, reservationKey),
  );
  assertStep(
    "stop, fork and a live network update answer 409 naming what the machine provider lacks",
    stop.includes("409") &&
      stop.includes("provider machine does not support stop") &&
      fork.includes("provider machine does not support fork") &&
      network.includes(
        "provider machine does not support a live network update",
      ),
    `${stop} | ${fork} | ${network}`,
  );
  const reset = await context.account.resetSandboxTimeout(
    sandboxId,
    reservationKey,
  );
  const cliReset = await broodsCli(context, [
    "sandbox",
    "timeout",
    sandboxId,
    "--key",
    reservationKey,
  ]);
  const cliStop = await broodsCli(context, [
    "sandbox",
    "stop",
    sandboxId,
    "--key",
    reservationKey,
  ]);
  assertStep(
    "a timeout reset answers the idle window that now runs, over the SDK and broods sandbox timeout; broods sandbox stop fails on a machine",
    reset.idleTimeoutSeconds > 0 &&
      cliReset.status === 0 &&
      (JSON.parse(cliReset.stdout) as { idleTimeoutSeconds: number })
        .idleTimeoutSeconds > 0 &&
      cliStop.status !== 0 &&
      cliStop.stderr.includes("does not support stop"),
    `${JSON.stringify(reset)} | ${cliReset.stdout}${cliReset.stderr} | ${cliStop.stderr}`,
  );
  console.log(
    "  skip stop/start (daytona, vercel), fork (sandbox, daytona) and a live network update (daytona, vercel) on a real provider: none runs on the local stack",
  );
}

// An expired reservation is terminated by the sandbox sweep and leaves the instance list, as
// `lifecycle.onTimeout: "terminate"` sets one to expire once idle.
async function expiredReservationTerminated(
  context: VerifyContext,
  instance: {
    accountId: string;
    provider: string;
    externalId: string;
    name: string;
    sandboxConfigId: string;
  },
): Promise<void> {
  const reservationKey = `idle-${context.runId}`;
  convexResult(
    context,
    "runtime:claimSandboxReservation",
    {
      accountId: instance.accountId,
      provider: instance.provider,
      reservationKey: reservationKey,
      externalId: instance.externalId,
      ttlSeconds: 1,
    },
    "a reservation that expires as soon as Convex allows (60 s) is claimed",
  );
  convexResult(
    context,
    "sandbox/instances:upsert",
    {
      accountId: instance.accountId,
      provider: instance.provider,
      reservationKey: reservationKey,
      externalId: instance.externalId,
      name: instance.name,
      sandboxConfigId: instance.sandboxConfigId,
      specs: { vcpu: 1, memoryMb: 1024 },
    },
    "its instance row is written",
  );
  const gone = await context.measure(
    "sweep terminates an idle reservation",
    () =>
      pollUntil(
        { initialIntervalMs: 1_000, maxIntervalMs: 5_000, timeoutMs: 120_000 },
        async (): Promise<true | null> => {
          const listed = await context.account.listSandboxInstances({
            sandboxId: instance.sandboxConfigId,
          });

          return listed.some((row) => row.reservationKey === reservationKey)
            ? null
            : true;
        },
      ),
  );
  assertStep(
    "the sandbox sweep terminates an expired reservation and drops its instance row",
    gone === true,
    reservationKey,
  );
}
