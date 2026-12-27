import { BroodsAccountClient } from "../../../packages/broods/src/account.ts";
import type { CliManifest } from "../../../packages/broods/src/contracts.ts";
import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import { assertStep, type VerifyContext } from "../harness.ts";

/** The read `broods deploy` makes first: an API edit is listed, and a sync clears it. */
export async function handChanges(context: VerifyContext): Promise<void> {
  const client = new BroodsSyncClient({
    baseUrl: context.edgeUrl,
    token: context.accountSecret,
  });
  const project = `hand-${context.runId}`;
  const manifest: CliManifest = {
    version: 1,
    project: project,
    stage: "development",
    resources: [
      {
        kind: "agent",
        name: "base",
        config: {
          model: context.model.model,
          agent: { system: "You are base." },
        },
      },
    ],
  };
  const listed = async (): Promise<string[]> =>
    ((await client.handChanges(project, "development"))?.changes ?? []).map(
      (entry): string => `${entry.change} ${entry.kind} ${entry.name}`,
    );

  const synced = await client.putManifest(manifest, false);
  const afterSync = await listed();
  assertStep(
    "a sync lists no hand changes of its own",
    afterSync.length === 0,
    afterSync.join("; "),
  );

  const agentId = synced.ids.agents.base;
  await new BroodsAccountClient({
    baseUrl: context.edgeUrl,
    accountSecret: context.accountSecret,
  }).updateAgent(agentId ?? "", { description: "edited by hand" });
  const afterEdit = await context.measure(
    "read hand changes",
    async (): Promise<string[]> => await listed(),
  );
  assertStep(
    "an agent edited through the API is listed",
    afterEdit.join("; ") === "changed agent base",
    afterEdit.join("; "),
  );

  await client.putManifest(manifest, false);
  const afterSecondSync = await listed();
  assertStep(
    "the next sync clears the list",
    afterSecondSync.length === 0,
    afterSecondSync.join("; "),
  );
}
