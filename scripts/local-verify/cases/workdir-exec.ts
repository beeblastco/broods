import { randomUUID } from "node:crypto";
import { startFakeWorkdir } from "../fake-workdir.ts";
import {
  assertStep,
  convexResult,
  mountsUnder,
  type VerifyContext,
} from "../harness.ts";

const FOLDER = "fs-0123456789abcdef0123456789abcdef01234567";

// An account's exec on a sandbox whose host lost the machine, with and without a workspace.
export async function workdirExec(context: VerifyContext): Promise<void> {
  if (process.env.WORKDIR_URL) {
    console.log("  skip account exec on workdir (unset WORKDIR_URL)");
    return;
  }
  const host = startFakeWorkdir(
    context.workdirPort,
    context.fileSystem.bin,
    () => mountsUnder(host.root),
  );
  try {
    await execOnEnded(context);
  } finally {
    host.stop();
  }
}

async function execOnEnded(context: VerifyContext): Promise<void> {
  const { sandboxId } = await context.account.createSandbox({
    name: `workdir-exec-${context.runId}`,
    config: {
      provider: "sandbox",
      persistent: true,
      network: { mode: "deny-all" },
    },
  });
  const { accountId } = await context.account.getAccount();
  const reserve = (reservationKey: string): string => {
    const machine = {
      accountId: accountId,
      provider: "sandbox",
      reservationKey: reservationKey,
      externalId: `ended-${randomUUID().slice(0, 8)}`,
    };
    convexResult(
      context,
      "runtime:claimSandboxReservation",
      machine,
      "reserve a machine the host no longer has",
    );
    convexResult(
      context,
      "sandbox/instances:upsert",
      {
        ...machine,
        name: "ended",
        sandboxConfigId: sandboxId,
        specs: { vcpu: 1, memoryMb: 1024 },
      },
      "show it on the dashboard's list",
    );

    return machine.externalId;
  };
  const reserved = (reservationKey: string): unknown =>
    convexResult(
      context,
      "runtime:getSandboxReservation",
      { provider: "sandbox", reservationKey: reservationKey },
      "read the reservation",
    );
  const exec = async (reservationKey: string): Promise<string> => {
    const response = await fetch(
      `${context.edgeUrl}/v1/sandboxes/${sandboxId}/exec`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${context.accountSecret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          reservationKey: reservationKey,
          code: "echo kept > a.txt && cat a.txt",
        }),
      },
    );

    return `${response.status} ${await response.text()}`;
  };

  const ofWorkspace = `${FOLDER}@${sandboxId}`;
  const ended = reserve(ofWorkspace);
  const refused = [await exec(ofWorkspace), await exec(ofWorkspace)];
  assertStep(
    "exec on a workspace's ended sandbox answers 409, says when it starts again, and starts none",
    refused.every(
      (answer) =>
        answer.startsWith("409") && answer.includes("agent's next use"),
    ) && reserved(ofWorkspace) === ended,
    refused.join("\n"),
  );

  const scratch = `scratch-${context.runId}`;
  const replaced = reserve(scratch);
  const ran = await exec(scratch);
  assertStep(
    "exec on an ended sandbox of no workspace starts a new one and runs there",
    ran.startsWith("200") &&
      ran.includes("kept") &&
      reserved(scratch) !== replaced,
    ran,
  );
}
