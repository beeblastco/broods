import { connect, type Socket } from "node:net";
import type { BroodsAccount } from "../../../packages/broods/src/account.ts";
import { assertStep, type VerifyContext } from "../harness.ts";

const MIB = 1024 * 1024;
// Core takes 10 MiB a request and holds 128 MiB of bodies: twelve stalled ones leave 8 MiB.
const STALLED_UPLOADS = 12;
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
  const post = (bytes: number): Promise<Response> =>
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "x".repeat(bytes),
      signal: AbortSignal.timeout(SETTLE_MS),
    });
  const largeUntil = async (refused: boolean): Promise<Response> => {
    const deadline = Date.now() + SETTLE_MS;
    for (;;) {
      const response = await post(PROBE_BYTES);
      if ((response.status === 503) === refused || Date.now() > deadline) {
        return response;
      }
      await response.body?.cancel();
      await Bun.sleep(250);
    }
  };

  const stalled = await context.measure(
    "stall large uploads",
    (): Promise<Socket[]> =>
      Promise.all(
        Array.from({ length: STALLED_UPLOADS }, () => stalledUpload(url)),
      ),
  );
  try {
    const refused = await context.measure("fill the budget", () =>
      largeUntil(true),
    );
    assertStep(
      "a large body is refused while stalled uploads hold the budget",
      refused.status === 503 && refused.headers.get("retry-after") === "5",
      `${refused.status} retry-after=${refused.headers.get("retry-after")} ${(await refused.text()).slice(0, 200)}`,
    );
    const small = await post(1024);
    assertStep(
      "a small body still gets through",
      small.status !== 503,
      `${small.status} ${(await small.text()).slice(0, 200)}`,
    );
  } finally {
    for (const socket of stalled) socket.destroy();
  }

  const admitted = await context.measure("release the budget", () =>
    largeUntil(false),
  );
  assertStep(
    "a large body is admitted again once the uploads are gone",
    admitted.status !== 503,
    `${admitted.status} ${(await admitted.text()).slice(0, 200)}`,
  );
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
