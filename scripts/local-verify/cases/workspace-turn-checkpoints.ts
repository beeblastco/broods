import type { AsyncStatus } from "../../../packages/broods/src/types.ts";
import {
  MODEL_KEY_HINT,
  assertStep,
  runToTerminal,
  type VerifyContext,
} from "../harness.ts";

const BEFORE = "before run 1\n";
const BETWEEN = "changed between the runs\n";
const TOOL_CHECKPOINT = "from-the-tool";
const TURN = /^turn-\d{8}-\d{6}-[0-9a-f]{6}$/;

// BR-31: with checkpoints.eachTurn a run checkpoints its workspace before its first pass, and
// with checkpoints.tool the agent takes one itself. The turn checkpoints come before the model
// call, so a run with no model key still takes them.
export async function workspaceTurnCheckpoints(
  context: VerifyContext,
): Promise<void> {
  const key = `turn-checkpoints-${context.runId}`;
  const account = context.account;
  const { workspaceId } = await account.createWorkspace({
    name: key,
    config: {
      storage: { provider: "s3" },
      checkpoints: { tool: true, eachTurn: true },
    },
  });
  const stored = await account.getWorkspace(workspaceId);
  const write = (text: string): Promise<unknown> =>
    account.uploadWorkspaceFile(workspaceId, {
      path: "notes.txt",
      contentBase64: btoa(text),
    });
  const read = async (): Promise<string | null> => {
    const url = await account
      .getWorkspaceFileUrl(workspaceId, "notes.txt")
      .catch((): null => null);
    const response = url ? await fetch(url) : null;

    return response?.ok ? await response.text() : null;
  };
  // Only a workspace the run can write is checkpointed, which a sandbox makes it.
  const { sandboxId } = await account.createSandbox({
    name: key,
    config: { provider: "worker", permissionMode: "bypass" },
  });
  const { agentId } = await account.createAgent({
    name: key,
    config: {
      ...context.model,
      agent: {
        system: `When asked, call workspace_checkpoint with name ${TOOL_CHECKPOINT}, then reply OK.`,
      },
      workspaces: [
        { name: "notes", workspaceId: workspaceId, sandbox: sandboxId },
      ],
    },
  });
  const run = (index: number, text: string): Promise<AsyncStatus> =>
    context.measure(`turn checkpoint run ${index}`, () =>
      runToTerminal(context, {
        agentId: agentId,
        conversationKey: key,
        eventId: `${key}-${index}`,
        text: text,
      }),
    );
  const turnCheckpoints = async (): Promise<string[]> =>
    (await account.listWorkspaceCheckpoints(workspaceId)).checkpoints
      .map((entry) => entry.name)
      .filter((name) => TURN.test(name))
      .reverse();

  await write(BEFORE);
  await run(1, "Say OK.");
  await write(BETWEEN);
  await run(2, "Say OK.");
  const turns = await turnCheckpoints();
  const restored = turns[0]
    ? await account.restoreWorkspaceCheckpoint(workspaceId, turns[0])
    : null;
  const after = await read();
  assertStep(
    "two runs with checkpoints.eachTurn leave two turn checkpoints, and restoring the first gives the files from before run 1",
    stored?.config.checkpoints?.eachTurn === true &&
      turns.length === 2 &&
      restored?.restored === turns[0] &&
      after === BEFORE,
    JSON.stringify({ stored: stored?.config, turns: turns, after: after }),
  );

  if (!context.hasModelKey) {
    console.log(`  skip the checkpoint tool call (${MODEL_KEY_HINT})`);
    await account.deleteWorkspace(workspaceId, { purge: true });

    return;
  }
  const status = await run(3, "Take a checkpoint now.");
  const names = (
    await account.listWorkspaceCheckpoints(workspaceId)
  ).checkpoints.map((entry) => entry.name);
  assertStep(
    "a workspace_checkpoint call from the run shows in the checkpoint list",
    status.status === "completed" && names.includes(TOOL_CHECKPOINT),
    JSON.stringify({ status: status.status, names: names }),
  );
  await account.deleteWorkspace(workspaceId, { purge: true });
}
