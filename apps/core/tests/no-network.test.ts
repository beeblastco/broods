import { expect, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

// Loopback, but not on the guard's list: a hole in the guard still sends nothing out.
const HOST = "127.0.0.2";
const BLOCKED = `Unit tests must not reach ${HOST}`;

test.each([
  ["fetch", (port: number) => fetch(`http://${HOST}:${port}`)],
  ["http", (port: number) => settled(http.get({ host: HOST, port: port }))],
  ["https", (port: number) => settled(https.get({ host: HOST, port: port }))],
  ["net.connect", (port: number) => settled(net.connect(port, HOST))],
  [
    "socket.connect",
    (port: number) => settled(new net.Socket().connect(port, HOST)),
  ],
  [
    "tls.connect",
    (port: number) => settled(tls.connect({ host: HOST, port: port })),
  ],
] as const)("the preload blocks %s off loopback", async (_name, dial) => {
  const server = net.createServer((socket) => socket.end()).listen(0, HOST);
  await once(server, "listening");
  const address = server.address();
  if (typeof address !== "object" || !address) throw new Error("no port");

  try {
    await expect(dial(address.port)).rejects.toThrow(BLOCKED);
  } finally {
    server.close();
  }
});

test("node:http still reaches a loopback server", async () => {
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("ok"),
  });

  const [response] = await once(http.get(server.url), "response");

  expect(response.statusCode).toBe(200);
});

// Rejects with the connection error; resolves when the peer closes instead.
async function settled(
  connection: net.Socket | http.ClientRequest,
): Promise<void> {
  await once(connection, "close");
}
