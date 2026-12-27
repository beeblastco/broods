import { machineSocketUrl } from "../../../apps/core/src/shared/machine-socket.ts";
import { webSocketSubprotocols } from "../../../packages/broods/src/websocket.ts";
import { assertStep, type VerifyContext } from "../harness.ts";

// Hits the Convex site directly from a forwarded address of its own, so the edge's address,
// which other cases fail logins from, is never blocked. Runs last for the same reason: its one
// machine socket through the edge spends a single failed login there.
export async function authFailures(context: VerifyContext): Promise<void> {
  const source = `198.18.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}`;
  const status = async (bearer: string): Promise<number> => {
    const response = await fetch(`${context.configPlaneUrl}/v1/agents`, {
      headers: {
        Authorization: `Bearer ${bearer}`,
        "X-Forwarded-For": source,
      },
      signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();

    return response.status;
  };

  const statuses: number[] = [];
  await context.measure("rotate invalid tokens from one source", async () => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const answer = await status(`bask_invalid${attempt}${context.runId}`);
      statuses.push(answer);
      if (answer === 429) break;
    }
  });
  assertStep(
    "rotating invalid tokens from one source is blocked within 20 tries",
    statuses.at(-1) === 429 && statuses.slice(0, -1).every((s) => s === 401),
    statuses.join(","),
  );
  const valid = await status(context.accountSecret);
  assertStep(
    "a valid key still works from the blocked source",
    valid === 200,
    `status ${valid}`,
  );

  const refused = await new Promise<number>((resolve, reject): void => {
    const socket = new WebSocket(
      machineSocketUrl(context.edgeUrl),
      webSocketSubprotocols(`bask_invalid${context.runId}`),
    );
    const deadline = setTimeout((): void => {
      socket.close();
      reject(new Error("the machine socket did not close within 10 seconds"));
    }, 10_000);
    socket.onclose = (event): void => {
      clearTimeout(deadline);
      resolve(event.code);
    };
  });
  assertStep(
    "a machine daemon with a bad key that stays silent is closed with 4401",
    refused === 4401,
    `close code ${refused}`,
  );
}
