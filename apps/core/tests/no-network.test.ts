import { expect, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

// Loopback, but not on the guard's list: a hole in the guard still sends nothing out.
const HOST = "127.0.0.2";
const PORT = 9;

test.each([
  ["fetch", () => fetch(`http://${HOST}:${PORT}`)],
  ["http", () => settled(http.get({ host: HOST, port: PORT }))],
  ["https", () => settled(https.get({ host: HOST, port: PORT }))],
  ["net.connect", () => settled(net.connect(PORT, HOST))],
  ["socket.connect", () => settled(new net.Socket().connect(PORT, HOST))],
  ["tls.connect", () => settled(tls.connect({ host: HOST, port: PORT }))],
] as const)("the preload blocks %s off loopback", async (_name, dial) => {
  await expect(dial()).rejects.toThrow(`Unit tests must not reach ${HOST}`);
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

// Rejects with the connection error.
async function settled(
  connection: net.Socket | http.ClientRequest,
): Promise<void> {
  await once(connection, "close");
}
