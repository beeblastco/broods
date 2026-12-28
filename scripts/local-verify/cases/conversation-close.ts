import { createHmac } from "node:crypto";

import { isolatedWorkspaceNamespace } from "../../../apps/core/src/shared/workspaces.ts";
import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import { fileSystemDisk } from "../../../packages/convex/model/fileSystem.ts";
import { workspaceNamespace } from "../../../packages/convex/model/workspaceRules.ts";
import {
  OK_AGENT,
  assertStep,
  pollUntil,
  type VerifyContext,
} from "../harness.ts";

const PARTITION = { by: "conversation", alias: "issue" } as const;
// Long enough for a cleanup of an empty folder, which takes well under a second.
const NOTHING_HAPPENS_MS = 3_000;

// A closed GitHub issue takes its folder with it, once; the file server purges only what was seen.
export async function conversationClose(context: VerifyContext): Promise<void> {
  const env = {
    FILE_SYSTEM_URL: context.fileSystem.url,
    FILE_SYSTEM_ADMIN_SECRET: context.fileSystem.adminSecret,
    FILE_SYSTEM_TOKEN_SECRET: context.fileSystem.tokenSecret,
  };
  const saved = Object.fromEntries(
    Object.keys(env).map((name) => [name, process.env[name]]),
  );
  Object.assign(process.env, env);
  try {
    await purgeTakesWhatWasSeen(context);
    await closeTakesTheFolder(context);
  } finally {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
}

async function purgeTakesWhatWasSeen(context: VerifyContext): Promise<void> {
  const disk = await fileSystemDisk(`close-${context.runId}`);
  const purge = async (query: string): Promise<number> => {
    const response = await fetch(
      `${context.fileSystem.url}/v1/disks/${disk.id}?${query}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${context.fileSystem.adminSecret}` },
      },
    );
    await response.body?.cancel();

    return response.status;
  };
  await disk.write("old.md", "old");
  const seen = await disk.mark();
  if (!seen) throw new Error("the disk just written is not there");
  await disk.write("new.md", "new");
  const changed = await disk.destroy({ purge: true, since: seen });
  const kept = (await disk.entries()).map((entry) => entry.path).sort();
  assertStep(
    "a purge of a disk that changed since it was seen deletes nothing",
    changed === "overtaken" && kept.join() === "new.md,old.md",
    `${changed} ${kept.join()}`,
  );
  const halves = [
    await purge(`purge=1&if_seq=${seen.seq}`),
    await purge(`purge=1&if_identity=${seen.identity}`),
    await purge(`if_seq=${seen.seq}&if_identity=${seen.identity}`),
    await purge("purge=1&files=1"),
  ];
  assertStep(
    "a purge with half of its conditions is refused",
    halves.every((status) => status === 400),
    halves.join(),
  );

  const now = await disk.mark();
  if (!now) throw new Error("the disk is gone after a refused purge");
  const gone = await disk.destroy({ purge: true, since: now });
  const after = await disk.mark();
  assertStep(
    "a purge of the disk as it was seen deletes it",
    gone === "deleted" && after === null,
    `${gone} ${JSON.stringify(after)}`,
  );
  // The same changes again, so only its identity tells the second disk from the first.
  await disk.write("old.md", "old");
  await disk.write("new.md", "new");
  const again = await disk.mark();
  const late = await purge(
    `purge=1&if_seq=${again?.seq}&if_identity=${now.identity}`,
  );
  assertStep(
    "a purge that arrives again spares a disk made since under the same id",
    late === 409 &&
      again?.identity !== now.identity &&
      (await disk.entries()).length === 2,
    `${late} ${JSON.stringify([now, again])}`,
  );
  await disk.destroy({ purge: true });
}

async function closeTakesTheFolder(context: VerifyContext): Promise<void> {
  const name = `close-${context.runId}`;
  const deployed = await new BroodsSyncClient({
    baseUrl: context.edgeUrl,
    token: context.accountSecret,
  }).putManifest(
    {
      version: 1,
      project: name,
      stage: "development",
      resources: [
        {
          kind: "workspace",
          name: "notes",
          config: { isolation: "conversation" },
        },
        {
          kind: "agent",
          name: "triage",
          config: {
            ...context.model,
            agent: OK_AGENT,
            channels: {
              github: {
                webhookSecret: name,
                appId: context.github.appId,
                privateKey: context.github.privateKey,
                partition: PARTITION,
              },
            },
            workspaces: [{ name: "notes", workspaceId: "notes" }],
          },
        },
      ],
    },
    true,
  );
  const { deployment } = deployed;
  if (!deployment) throw new Error("the manifest deployed no agent");
  const { accountId } = await context.account.getAccount();
  const issue = `gh:owner/${name}:issue:7`;
  const folder = isolatedWorkspaceNamespace(
    await workspaceNamespace(accountId, deployed.ids.workspaces.notes ?? ""),
    "conversation",
    {
      channelName: "github",
      channelScopeKey: issue,
      conversationKey: issue,
      partition: PARTITION,
    },
  );
  const disk = await fileSystemDisk(folder);
  const close = async (delivery: string): Promise<number> => {
    const body = JSON.stringify({
      action: "closed",
      repository: {
        full_name: `owner/${name}`,
        name: name,
        owner: { login: "owner" },
      },
      issue: {
        number: 7,
        title: "Bug",
        body: "Details",
        closed_at: new Date().toISOString(),
      },
      installation: { id: 1 },
    });
    const response = await fetch(
      context.client.stageWebhookUrl(
        accountId,
        deployment.endpointId,
        "github",
      ),
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "issues",
          "x-github-delivery": delivery,
          "x-hub-signature-256": `sha256=${createHmac("sha256", name).update(body).digest("hex")}`,
        },
        body: body,
        signal: AbortSignal.timeout(10_000),
      },
    );
    await response.body?.cancel();

    return response.status;
  };
  const isGone = async (): Promise<boolean> =>
    (await pollUntil(
      { initialIntervalMs: 100, maxIntervalMs: 500, timeoutMs: 20_000 },
      async () => ((await disk.mark()) === null ? true : null),
    )) ?? false;

  await disk.write("notes.md", "from the issue");
  const first = await close(`${name}-1`);
  assertStep(
    "a closed issue takes its folder with it",
    first === 200 && (await isGone()),
    `status ${first}`,
  );
  await disk.write("notes.md", "after it reopened");
  const repeated = await close(`${name}-1`);
  await Bun.sleep(NOTHING_HAPPENS_MS);
  assertStep(
    "the same close delivered again leaves the folder of the reopened issue",
    repeated === 200 && (await disk.mark()) !== null,
    `status ${repeated}`,
  );
  const second = await close(`${name}-2`);
  assertStep(
    "the next close takes it",
    second === 200 && (await isGone()),
    `status ${second}`,
  );
}
