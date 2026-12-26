import { connect, type Socket } from "node:net";
import type { BroodsAccount } from "../../../packages/broods/src/account.ts";
import { assertStep, type VerifyContext } from "../harness.ts";

const MIB = 1024 * 1024;
// Core takes 10 MiB a request and holds 32 MiB of bodies without a login: three leave 2 MiB.
const MAX_STALLED_UPLOADS = 6;
const UPLOAD_BYTES = 10 * MIB;
const PROBE_BYTES = 9 * MIB;
const SETTLE_MS = 15_000;

export async function bodyBudget(context: VerifyContext): Promise<void> {
  const account = await context.measure(
    "load account",
    (): Promise<BroodsAccount> => context.account.getAccount(),
  );
  const url = new URL(
    context.client.accountWebhookUrl(account.accountId, "whatsapp"),
  );
  const post = (bytes: number, token?: string): Promise<Response> =>
    fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: "x".repeat(bytes),
      signal: AbortSignal.timeout(SETTLE_MS),
    });
  const stalled: Socket[] = [];
  const largeAdmitted = async (): Promise<Response> => {
    const deadline = Date.now() + SETTLE_MS;
    for (;;) {
      const response = await post(PROBE_BYTES);
      if (!overBudget(response) || Date.now() > deadline) return response;
      await response.body?.cancel();
      await Bun.sleep(250);
    }
  };
  // One at a time: a probe racing uploads still arriving can get one of them refused instead.
  const fillBudget = async (): Promise<Response> => {
    for (;;) {
      stalled.push(await stalledUpload(url));
      const response = await post(PROBE_BYTES);
      if (overBudget(response) || stalled.length >= MAX_STALLED_UPLOADS) {
        return response;
      }
      await response.body?.cancel();
    }
  };

  try {
    const refused = await context.measure("fill the budget", fillBudget);
    assertStep(
      "a large body is refused while stalled uploads hold the budget",
      overBudget(refused),
      `${stalled.length} stalled: ${await answerOf(refused)}`,
    );
    const small = await post(1024);
    assertStep(
      "a small body still gets through",
      !overBudget(small),
      await answerOf(small),
    );
    const madeUp = await post(PROBE_BYTES, "bask_made-up");
    assertStep(
      "a large body with a made-up key is refused too",
      overBudget(madeUp),
      await answerOf(madeUp),
    );
    const signedIn = await post(PROBE_BYTES, context.accountSecret);
    assertStep(
      "a large body with a real key still gets through",
      !overBudget(signedIn),
      await answerOf(signedIn),
    );
  } finally {
    for (const socket of stalled) socket.destroy();
  }

  const admitted = await context.measure("release the budget", largeAdmitted);
  assertStep(
    "a large body is admitted again once the uploads are gone",
    !overBudget(admitted),
    await answerOf(admitted),
  );
}

async function answerOf(response: Response): Promise<string> {
  return `${response.status} retry-after=${response.headers.get("retry-after")} ${(await response.text()).slice(0, 200)}`;
}

// A webhook with no channel configured answers its own 503; only the budget's has Retry-After.
function overBudget(response: Response): boolean {
  return response.status === 503 && response.headers.get("retry-after") === "5";
}

// Sends all but the last byte of a declared body, then holds the connection open.
function stalledUpload(url: URL): Promise<Socket> {
  return new Promise<Socket>((resolve, reject): void => {
    const socket = connect(Number(url.port) || 80, url.hostname, (): void => {
      socket.write(
        `POST ${url.pathname} HTTP/1.1\r\nHost: ${url.host}\r\nContent-Type: application/json\r\nContent-Length: ${UPLOAD_BYTES}\r\n\r\n`,
      );
      socket.write(Buffer.alloc(UPLOAD_BYTES - 1, "x"), (): void =>
        resolve(socket),
      );
    });
    socket.once("error", reject);
  });
}
