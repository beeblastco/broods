// Runs one Convex function as the deployment's admin and prints what `convex run` prints, without
// starting the CLI, which takes longer than the call itself. Takes the deployment from the CLI's
// CONVEX_SELF_HOSTED_* variables: `bun convex-run.ts [--identity <json>] <function> <json args>`.

import { parseArgs } from "node:util";

/** What the backend answers, with status 560 when the function itself threw. */
type FunctionResponse =
  | { status: "success"; value: unknown }
  | { errorMessage: string; logLines?: string[]; status: "error" };

const FUNCTION_FAILED = 560;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { identity: { type: "string" } },
});
const [path = "", args = "{}"] = positionals;
const url = process.env.CONVEX_SELF_HOSTED_URL ?? "";
const adminKey = process.env.CONVEX_SELF_HOSTED_ADMIN_KEY ?? "";
const actingAs = values.identity
  ? `:${Buffer.from(values.identity).toString("base64")}`
  : "";

const response = await fetch(`${url}/api/function`, {
  method: "POST",
  headers: {
    Authorization: `Convex ${adminKey}${actingAs}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    args: JSON.parse(args),
    format: "convex_encoded_json",
    path: path,
  }),
});
if (!response.ok && response.status !== FUNCTION_FAILED) {
  throw new Error(`${path}: ${response.status} ${await response.text()}`);
}
const result = (await response.json()) as FunctionResponse;
if (result.status === "error") {
  for (const line of result.logLines ?? []) console.error(line);
  console.error(`Failed to run function "${path}":\n${result.errorMessage}`);
  process.exitCode = 1;
} else if (result.value !== null) {
  console.log(JSON.stringify(result.value, null, 2));
}
