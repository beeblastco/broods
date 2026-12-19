import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { BroodsAccountClient, SandboxPortTokenGrant } from "./account.ts";

const DEFAULT_TTL_SECONDS = 60 * 60;
const RENEW_AT = 0.8;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface SandboxPortForward {
  /** The local address that reaches the sandbox port, e.g. `http://127.0.0.1:52011/`. */
  url: string;
  localPort: number;
  /** Stops the listener and revokes its port token. */
  close(): Promise<void>;
}

/**
 * Serves a private sandbox port on 127.0.0.1 with a port token it renews itself (Node only).
 * HTTP only; a request whose Host is not local is refused, against DNS rebinding.
 */
export async function forwardSandboxPort(
  client: BroodsAccountClient,
  sandboxId: string,
  reservationKey: string,
  port: number,
  options: { localPort?: number; ttlSeconds?: number } = {},
): Promise<SandboxPortForward> {
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  const mint = (): Promise<SandboxPortTokenGrant> =>
    client.createSandboxPortToken(sandboxId, reservationKey, port, {
      ttlSeconds: ttlSeconds,
      name: "forward",
    });
  let grant = await mint();
  const renew = setInterval(
    (): void => {
      void mint().then(async (next): Promise<void> => {
        const old = grant;
        grant = next;
        await client
          .revokeSandboxPortToken(sandboxId, reservationKey, port, old.tokenId)
          .catch((): boolean => false);
      });
    },
    ttlSeconds * 1000 * RENEW_AT,
  );
  renew.unref();
  const server = createServer((request, response): void => {
    void relay(grant, request, response);
  });
  await new Promise<void>((resolve, reject): void => {
    server.once("error", reject);
    server.listen(options.localPort ?? 0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const localPort = typeof address === "object" && address ? address.port : 0;

  return {
    url: `http://127.0.0.1:${localPort}/`,
    localPort: localPort,
    close: async (): Promise<void> => {
      clearInterval(renew);
      await new Promise<void>((resolve): void => {
        server.close((): void => resolve());
      });
      await client.revokeSandboxPortToken(
        sandboxId,
        reservationKey,
        port,
        grant.tokenId,
      );
    },
  };
}

async function relay(
  grant: SandboxPortTokenGrant,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const host = (request.headers.host ?? "").replace(/:\d+$/, "");
  if (!LOCAL_HOSTS.has(host)) {
    response.writeHead(403).end("Only localhost may use this forward");

    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers))
    if (value !== undefined && name !== "host")
      headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  headers.set(grant.header, grant.token);
  try {
    const answer = await fetch(
      new URL((request.url ?? "/").replace(/^\/+/, ""), grant.url),
      {
        method: request.method ?? "GET",
        headers: headers,
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
        redirect: "manual",
      },
    );
    // fetch already decoded the body, so its encoding and length no longer hold.
    answer.headers.delete("content-encoding");
    answer.headers.delete("content-length");
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    response.end(Buffer.from(await answer.arrayBuffer()));
  } catch (err) {
    response.writeHead(502).end(err instanceof Error ? err.message : "failed");
  }
}
