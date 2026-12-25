import type { CliManifest } from "../../../packages/broods/src/contracts.ts";
import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import { assertStep, type VerifyContext } from "../harness.ts";

const AGENTS = 60;
const PROMPT = "You are a support agent. ".repeat(80);

// Convex refuses a sync that reads over 16 MiB, so the cost per agent must not grow with the stage.
export async function manyAgentSync(context: VerifyContext): Promise<void> {
  const client = new BroodsSyncClient({
    baseUrl: context.edgeUrl,
    token: context.accountSecret,
  });
  const sync = async (count: number, version: string): Promise<string> => {
    const manifest: CliManifest = {
      version: 1,
      project: `many-${context.runId}`,
      stage: "development",
      resources: Array.from({ length: count }, (_, index) => ({
        kind: "agent" as const,
        name: `agent-${index}`,
        config: {
          model: context.model.model,
          agent: { system: `${PROMPT}${index} ${version}` },
        },
      })),
    };
    try {
      await client.putManifest(manifest, false);

      return "synced";
    } catch (error) {
      return String(error);
    }
  };

  // The first sync deploys the stage, so the next ones run against a deployed one.
  await sync(1, "first");
  const added = await sync(AGENTS, "first");
  assertStep(
    `a deployed stage grows to ${AGENTS} agents`,
    added === "synced",
    added,
  );
  const changed = await context.measure(`change ${AGENTS} agents`, () =>
    sync(AGENTS, "second"),
  );
  assertStep(
    `one sync changes all ${AGENTS} agents of a deployed stage`,
    changed === "synced",
    changed,
  );
}
