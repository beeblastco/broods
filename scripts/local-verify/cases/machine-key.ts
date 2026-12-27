import { hostname } from "node:os";

import {
  MACHINE_CLOSE,
  machineSocketUrl,
} from "../../../apps/core/src/shared/machine-socket.ts";
import {
  createMachineKey,
  machineProof,
} from "../../../packages/broods/src/machine-key.ts";
import type { CliManifest } from "../../../packages/broods/src/contracts.ts";
import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import type { AsyncStatus } from "../../../packages/broods/src/types.ts";
import { webSocketSubprotocols } from "../../../packages/broods/src/websocket.ts";
import {
  MODEL_KEY_HINT,
  assertStep,
  connectMachine,
  pollUntil,
  runToTerminal,
  type VerifyContext,
} from "../harness.ts";

const REVOKE_TIMEOUT_MS = 15_000;

// A computer registered on the account with no project, connected on its own key.
export async function machineKey(context: VerifyContext): Promise<void> {
  const name = `machine-key-${context.runId}`;
  const key = await createMachineKey();
  let firstProof = "";
  const machine = await connectMachine(context, {
    computer: false,
    credential: async (sandboxId: string): Promise<string> => {
      if (!firstProof) {
        await context.account.registerMachine(sandboxId, key.publicKey);
      }
      const proof = await machineProof(key);
      firstProof ||= proof;

      return proof;
    },
    name: name,
  });
  try {
    const rest = await fetch(`${context.edgeUrl}/v1/agents`, {
      headers: { Authorization: `Bearer ${await machineProof(key)}` },
    });
    assertStep(
      "a machine proof is refused on the REST API",
      rest.status === 401,
      `${rest.status} ${await rest.text()}`,
    );
    const replayed = await claimCloseCode(context, name, firstProof);
    assertStep(
      "the proof the computer connected with opens nothing a second time",
      replayed === MACHINE_CLOSE.unauthorized.code,
      String(replayed),
    );
    const login = await claimCloseCode(context, name, context.accountSecret);
    assertStep(
      "the account key cannot stand in for the registered computer",
      login === MACHINE_CLOSE.unauthorized.code,
      String(login),
    );
    const again = await context.account
      .registerMachine(machine.sandboxId, (await createMachineKey()).publicKey)
      .then(
        (): string => "registered",
        (error: unknown): string => String(error),
      );
    assertStep(
      "registering a second time is refused and leaves the computer connected",
      again.includes("already registered") &&
        !machine.output().includes("daemon exited"),
      `${again}\n${machine.output()}`,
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
    await listedByProject(context, name, machine.sandboxId);
    if (context.hasModelKey) await agentsOnThisMachine(context, name, machine);
    else console.log(`  skip agents on this machine (${MODEL_KEY_HINT})`);

    await context.account.revokeMachine(machine.sandboxId);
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
      "revoking the computer closes the socket and the daemon stops for good",
      exited === true,
      machine.output(),
    );
  } finally {
    await machine.stop();
  }
}

// Says hello on a new socket with this credential and returns the code core closes it with.
function claimCloseCode(
  context: VerifyContext,
  sandbox: string,
  credential: string,
): Promise<number> {
  const socket = new WebSocket(
    machineSocketUrl(context.edgeUrl),
    webSocketSubprotocols(credential),
  );
  socket.onopen = (): void =>
    socket.send(JSON.stringify({ type: "hello", sandbox: sandbox }));

  return new Promise((resolve): void => {
    socket.onclose = (event: CloseEvent): void => resolve(event.code);
  });
}

// A project lists the computer by name, and a deploy neither moves nor drops it.
async function listedByProject(
  context: VerifyContext,
  name: string,
  sandboxId: string,
): Promise<void> {
  const client = new BroodsSyncClient({
    baseUrl: context.edgeUrl,
    token: context.accountSecret,
  });
  const manifest: CliManifest = {
    version: 1,
    project: name,
    stage: "development",
    resources: [
      {
        kind: "agent",
        name: "helper",
        config: {
          model: context.model.model,
          agent: { system: "You are a helper." },
          sandboxes: [name],
        },
      },
    ],
  };
  await client.putManifest(manifest, true);
  await client.putManifest(manifest, true);
  const remote = await client.getManifest(name, "development");
  const listed = await context.account.listMachines();
  assertStep(
    "a project that lists the computer by name deploys twice, reads it back by name and keeps it registered",
    JSON.stringify(remote?.manifest.resources).includes(
      `"sandboxes":["${name}"]`,
    ) && listed.some((entry): boolean => entry.sandboxId === sandboxId),
    JSON.stringify({ remote: remote?.manifest, listed: listed }),
  );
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
