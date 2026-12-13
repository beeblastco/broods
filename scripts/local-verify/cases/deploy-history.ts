import type { CliManifest } from "../../../packages/broods/src/contracts.ts";
import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import { assertStep, type VerifyContext } from "../harness.ts";

/** Only a sync that says it is a deploy is recorded, with what it changed or why it failed. */
export async function deployHistory(context: VerifyContext): Promise<void> {
  const client = new BroodsSyncClient({
    baseUrl: context.edgeUrl,
    token: context.accountSecret,
  });
  const project = `deploys-${context.runId}`;
  const manifest = (system: string, extra: string[] = []): CliManifest => ({
    version: 1,
    project: project,
    stage: "development",
    resources: ["base", ...extra].map((name) => ({
      kind: "agent",
      name: name,
      config: { model: context.model.model, agent: { system: system } },
    })),
  });
  const listed = async (): Promise<string[]> =>
    (await client.listDeploys(project, "development")).map(
      (deploy): string =>
        `${deploy.status} ${deploy.title ?? ""}: ${deploy.changes
          .map(
            (entry): string =>
              `${entry.change} ${entry.name}${entry.fields ? ` (${entry.fields.join(",")})` : ""}`,
          )
          .join(", ")}`,
    );

  await client.putManifest(manifest("You are base."), false);
  const afterDev = await listed();
  assertStep(
    "a dev sync records no deploy",
    afterDev.length === 0,
    afterDev.join("; "),
  );

  const deploy = (
    next: CliManifest,
    title: string,
  ): ReturnType<typeof client.putManifest> =>
    client.putManifest(next, false, false, undefined, undefined, {
      title: title,
    });
  const first = await deploy(manifest("You are base.", ["helper"]), "one");
  await deploy(manifest("You are changed.", ["helper"]), "two");
  const afterDeploys = await context.measure(
    "list deploys",
    async (): Promise<string[]> => await listed(),
  );
  assertStep(
    "each deploy is listed with what it changed, newest first and live",
    first.deployNumber === 1 &&
      afterDeploys.join("; ") ===
        "live two: changed base (agent), changed helper (agent); replaced one: added helper",
    `${first.deployNumber} ${afterDeploys.join("; ")}`,
  );

  const broken = manifest("You are base.");
  broken.resources.push({
    kind: "cron",
    name: "nightly",
    config: {
      agentId: "nobody",
      events: [{ role: "user", content: "Report." }],
      scheduleExpression: "rate(1 day)",
    },
  });
  const refused = await deploy(broken, "three").then(
    (): string => "",
    (error: unknown): string =>
      error instanceof Error ? error.message : String(error),
  );
  const afterFailure = await listed();
  assertStep(
    "a refused deploy is listed as failed with its error, and the earlier one stays live",
    refused !== "" &&
      afterFailure[0]?.startsWith("failed three") === true &&
      afterFailure[1]?.startsWith("live two") === true,
    `${refused} | ${afterFailure.join("; ")}`,
  );
}
