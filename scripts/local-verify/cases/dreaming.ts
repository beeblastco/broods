import type { WorkspaceConfig } from "../../../packages/broods/src/contracts.ts";
import type { Dream } from "../../../packages/broods/src/types.ts";
import { fakeModelAnswers } from "../fake-model.ts";
import {
  OK_AGENT,
  assertStep,
  runToTerminal,
  type VerifyContext,
} from "../harness.ts";
import { ensureBucket } from "../s3.ts";

const INDEX = "# Memory Index\n- [Returns](returns.md) — 14 days\n";
const OLD_MEMORY = "Returns take 14 days.";

const SETTLE_TIMEOUT_MS = 60_000;

// The switch, that only new chats start a dream, that Convex and core settle its row between them,
// and that a dream and its undo change the memory of a workspace on the file server.
export async function dreaming(context: VerifyContext): Promise<void> {
  const key = `dreaming-${context.runId}`;
  const { agentId } = await context.account.createAgent({
    name: key,
    config: { ...context.model, agent: OK_AGENT, dreaming: true },
  });
  const agent = await context.account.getAgent(agentId);
  assertStep(
    "the agent keeps dreaming: true",
    agent?.config?.dreaming === true,
    JSON.stringify(agent),
  );
  assertStep(
    "an agent with no chats does not dream",
    !(await context.account.startDream(agentId)) &&
      (await context.account.listDreams(agentId)).length === 0,
    "a dream started",
  );
  await runToTerminal(context, {
    agentId: agentId,
    conversationKey: key,
    eventId: key,
    text: "Say OK.",
  });
  assertStep(
    "a new chat starts a dream",
    await context.account.startDream(agentId),
    "no dream started",
  );
  const dream = await context.measure("dream settles", () =>
    settledDream(context, agentId),
  );
  assertStep(
    "without a workspace the dream says what is missing",
    dream.status === "failed" &&
      (dream.error ?? "").includes("workspace") &&
      !dream.canUndo,
    JSON.stringify(dream),
  );
  const refused = await context.account
    .undoDream(agentId, dream.dreamId)
    .then((): null => null)
    .catch((error: unknown): string => String(error));
  assertStep(
    "a dream that changed nothing cannot be undone",
    refused?.includes("409") === true,
    String(refused),
  );
  await correctsMemory(context, "managed", { provider: "s3" });
  const bucket = key.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  await ensureBucket(context.s3, bucket);
  await context.account.setEnvVar("DREAM_KEY_ID", context.s3.accessKeyId);
  await context.account.setEnvVar("DREAM_SECRET", context.s3.secretAccessKey);
  await correctsMemory(context, "own-bucket", {
    provider: "s3",
    bucket: bucket,
    prefix: "agents/",
    endpoint: context.s3.endpoint,
    auth: {
      type: "keys",
      accessKeyId: "${DREAM_KEY_ID}",
      secretAccessKey: "${DREAM_SECRET}",
    },
  });
}

// The chat's text carries the edits the fake model answers the dream with.
async function correctsMemory(
  context: VerifyContext,
  label: string,
  storage: WorkspaceConfig["storage"],
): Promise<void> {
  const { account } = context;
  const key = `dreaming-${label}-${context.runId}`;
  const { workspaceId } = await account.createWorkspace({
    name: key,
    config: { storage: storage },
  });
  const read = async (file: string): Promise<string | null> => {
    const url = await account
      .getWorkspaceFileUrl(workspaceId, `memory/${file}`)
      .catch((): null => null);
    const response = url ? await fetch(url) : null;

    return response?.ok ? await response.text() : null;
  };
  try {
    for (const [file, text] of [
      ["MEMORY.md", INDEX],
      ["returns.md", OLD_MEMORY],
    ] as const)
      await account.uploadWorkspaceFile(workspaceId, {
        path: `memory/${file}`,
        contentBase64: Buffer.from(text).toString("base64"),
      });
    const { sandboxId } = await account.createSandbox({
      name: key,
      config: { provider: "worker", permissionMode: "bypass" },
    });
    const { agentId } = await account.createAgent({
      name: key,
      config: {
        ...context.fakeModel,
        workspaces: [
          { name: "notes", workspaceId: workspaceId, sandbox: sandboxId },
        ],
      },
    });
    const edit = { description: "30 days", type: "project", note: "30 days." };
    await runToTerminal(context, {
      agentId: agentId,
      conversationKey: key,
      eventId: key,
      text: fakeModelAnswers(
        JSON.stringify({
          subject: "Returns",
          save: [
            {
              ...edit,
              file: "returns.md",
              title: "Returns",
              content: "Returns take 30 days.",
            },
            { ...edit, title: "Refunds", content: "Refunds take 30 days." },
          ],
        }),
      ),
    });
    await account.startDream(agentId);
    const dream = await settledDream(context, agentId);
    const [fixed, learned, index] = [
      await read("returns.md"),
      await read("refunds.md"),
      await read("MEMORY.md"),
    ];
    assertStep(
      `a dream fixes one memory and adds another in a ${label} workspace`,
      dream.status === "completed" &&
        dream.canUndo &&
        fixed?.includes("Returns take 30 days.") === true &&
        learned?.includes("Refunds take 30 days.") === true &&
        index?.includes("[Returns](returns.md) — 30 days") === true &&
        index.includes("[Refunds](refunds.md) — 30 days"),
      JSON.stringify({ dream: dream, fixed: fixed, index: index }),
    );
    await account.undoDream(agentId, dream.dreamId);
    const undone = [
      await read("returns.md"),
      await read("refunds.md"),
      await read("MEMORY.md"),
    ];
    assertStep(
      `undo puts the memory of a ${label} workspace back`,
      undone[0] === OLD_MEMORY && undone[1] === null && undone[2] === INDEX,
      JSON.stringify(undone),
    );
  } finally {
    await account.deleteWorkspace(workspaceId, { purge: true });
  }
}

async function settledDream(
  context: VerifyContext,
  agentId: string,
): Promise<Dream> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const [dream] = await context.account.listDreams(agentId);
    if (dream && dream.status !== "running") return dream;
    await Bun.sleep(500);
  }
  throw new Error("the dream never settled");
}
