// Fires the daily job now and prints its run. Cron jobs live on the config plane, so this needs
// BROODS_ACCOUNT_SECRET, not a runtime key.

import { BroodsAccountClient } from "broods/account";
import { api } from "./broods/_generated/api";

const account = new BroodsAccountClient();
const cronId = api.crons.dailyCron;

const [previous] = await account.listCronRuns(cronId, { limit: 1 });
await account.runCron(cronId);

let run = previous;
while (!run || run.runId === previous?.runId || run.status === "started") {
  await Bun.sleep(1_000);
  [run] = await account.listCronRuns(cronId, { limit: 1 });
}

console.log(JSON.stringify(run, null, 2));
