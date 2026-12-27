import { BroodsClient, signUserToken } from "broods";
import { api } from "./broods/_generated/api";

// These agents need a signed user token; your backend signs one per signed-in user.
const client = new BroodsClient({
  userToken: () => signUserToken({ userId: "demo-user" }),
});

const run = await client.runAsync(api.agents.search, {
  input: "Explain what a background job is in two sentences.",
});

console.log("Run id:", run.runId);
console.log("Status URL:", run.statusUrl);

const status = await run.wait();

console.log("Status:", status.status);
console.log("Response:", formatResponse(status.response));
if (status.error) console.error("Error:", status.error);

function formatResponse(response: unknown): string {
  return typeof response === "string"
    ? response
    : JSON.stringify(response, null, 2);
}
