import { BroodsClient, signUserToken } from "broods";
import { api } from "./broods/_generated/api";

// New agents need a signed user token; your backend signs one per signed-in user.
const client = new BroodsClient({
  userToken: () => signUserToken({ userId: "demo-user" }),
});
// Every turn with this key is the same conversation, on the same machine.
const conversationKey = `harness-${crypto.randomUUID()}`;

await turn(
  "The test in cart.test.mjs fails. Find the bug, fix it, run the test.",
);

// The harness remembers its own work from the turn before.
await turn("Without opening a file: which line did you change, and why?");

// Sent while the agent works, this joins the running turn at its next step.
await turn(
  "Add applyCoupon(amount, code) to cart.mjs with a test: SAVE10 takes 10% off.",
  "One more thing: an unknown coupon code must throw an error. Test that too.",
);

// Streams one turn. `correction` is sent as soon as the agent calls its first tool.
async function turn(input: string, correction?: string): Promise<void> {
  console.log(`\n\n> ${input}\n`);
  const steers: ReturnType<typeof client.runAsync>[] = [];
  for await (const part of client.stream(api.agents.codingAgent, {
    conversationKey: conversationKey,
    input: input,
  })) {
    if (part.type === "text-delta") process.stdout.write(part.text);
    if (part.type === "error") throw new Error(String(part.error));
    if (part.type !== "tool-call") continue;
    console.log(`\n[${part.toolName}]`);
    if (correction && steers.length === 0) {
      console.log(`\n> ${correction}\n`);
      steers.push(
        client.runAsync(api.agents.codingAgent, {
          conversationKey: conversationKey,
          input: correction,
        }),
      );
    }
  }
  for (const steer of steers) {
    const steered = await (await steer).wait();
    console.log(`\n[correction ${steered.status} as ${steered.appliedMode}]`);
  }
}
