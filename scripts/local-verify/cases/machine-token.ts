import { hostname } from "node:os";

import type { AsyncStatus } from "../../../packages/broods/src/types.ts";
import {
  MODEL_KEY_HINT,
  assertStep,
  connectMachine,
  pollUntil,
  runToTerminal,
  type VerifyContext,
} from "../harness.ts";

const REVOKE_TIMEOUT_MS = 15_000;

// A computer registered on the account with no project, connected on its own token.
export async function machineToken(context: VerifyContext): Promise<void> {
  const name = `machine-token-${context.runId}`;
  let token = "";
  const machine = await connectMachine(context, {
    computer: false,
    credential: async (sandboxId: string): Promise<string> => {
      token ||= (await context.account.issueMachineToken(sandboxId)).token;

      return token;
    },
    name: name,
  });
  try {
    const rest = await fetch(`${context.edgeUrl}/v1/agents`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assertStep(
      "a machine token is refused on the REST API",
      token.startsWith("bmac_") && rest.status === 401,
      `${rest.status} ${await rest.text()}`,
    );
    const listed = await context.account.listMachines();
    assertStep(
      "the computer is listed with an empty allow list",
      listed.some(
        (entry): boolean =>
          entry.sandboxId === machine.sandboxId &&
          entry.allowedAgents.length === 0,
      ),
      JSON.stringify(listed),
    );
    if (context.hasModelKey) await agentsOnThisMachine(context, name, machine);
    else console.log(`  skip agents on this machine (${MODEL_KEY_HINT})`);

    await context.account.revokeMachineToken(machine.sandboxId);
    const exited = await pollUntil(
      {
        initialIntervalMs: 100,
        maxIntervalMs: 500,
        timeoutMs: REVOKE_TIMEOUT_MS,
      },
      async (): Promise<true | null> =>
        machine.output().includes("daemon exited") ? true : null,
    );
    assertStep(
      "revoking the token closes the socket and the daemon stops for good",
      exited === true && !machine.output().includes("reconnecting"),
      machine.output(),
    );
  } finally {
    await machine.stop();
  }
}

async function agentsOnThisMachine(
  context: VerifyContext,
  name: string,
  machine: { output: () => string; sandboxId: string },
): Promise<void> {
  const config = {
    ...context.model,
    agent: {
      system:
        "Use the bash tool to run `hostname`, then reply with exactly its output and nothing else.",
    },
    sandboxes: [machine.sandboxId],
  };
  const allowed = await context.account.createAgent({
    name: `${name}-allowed`,
    config: config,
  });
  const refused = await context.account.createAgent({
    name: `${name}-refused`,
    config: config,
  });
  await context.account.setMachineAgents(machine.sandboxId, [allowed.agentId]);
  const run = (agentId: string, key: string): Promise<AsyncStatus> =>
    runToTerminal(context, {
      agentId: agentId,
      conversationKey: key,
      eventId: `${key}-run`,
      text: "Run hostname.",
    });

  const refusedStatus = await run(refused.agentId, `${name}-refused`);
  assertStep(
    "an agent off the allow list runs nothing on the computer",
    !machine.output().includes("$ ") &&
      !JSON.stringify(refusedStatus.response ?? "").includes(hostname()),
    `${JSON.stringify(refusedStatus)}\n${machine.output()}`,
  );
  const allowedStatus = await run(allowed.agentId, `${name}-allowed`);
  assertStep(
    "an agent on the allow list runs bash on the computer",
    allowedStatus.status === "completed" &&
      machine.output().includes("$ ") &&
      JSON.stringify(allowedStatus.response ?? "").includes(hostname()),
    `${JSON.stringify(allowedStatus)}\n${machine.output()}`,
  );
}
