import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import { assertStep, type VerifyContext } from "../harness.ts";

export async function stageBill(context: VerifyContext): Promise<void> {
  const project = `stage-bill-${context.runId}`;
  const sync = new BroodsSyncClient({
    baseUrl: context.edgeUrl,
    token: context.accountSecret,
  });
  await context.measure("deploy a stage", () =>
    sync.putManifest(
      {
        version: 1,
        project: project,
        stage: "development",
        resources: [],
      },
      true,
    ),
  );

  const bill = await context.measure("read the stage's bill", () =>
    context.account.readBill({ project: project, stage: "development" }),
  );
  const storage = bill?.limits.find((limit) => limit.resource === "storageGb");
  assertStep(
    "the bill covers this month: no model cost yet, every limit, storage not paced",
    bill?.month === new Date().toISOString().slice(0, 7) &&
      bill.modelCost.soFarUsd === 0 &&
      bill.modelCost.forecastUsd === 0 &&
      bill.limits.length === 4 &&
      bill.extraUsage?.soFarEur === 0 &&
      bill.limits.every((limit) => limit.extraEur === 0) &&
      storage?.forecast === null &&
      storage.runsOut === null,
    JSON.stringify(bill),
  );

  const missing = await context.account.readBill({
    project: project,
    stage: "production",
  });
  assertStep(
    "a stage never deployed has no bill",
    missing === null,
    JSON.stringify(missing),
  );
}
