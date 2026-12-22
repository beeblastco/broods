// The in-memory Byeol on loopback, with the environment that points core at it.

import { fakeByeolServer, type FakeByeolServer } from "./fake-byeol.ts";

export type FakeByeol = FakeByeolServer & { stop: () => void };

export function startFakeByeol(): FakeByeol {
  const fake = fakeByeolServer();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request: Request): Promise<Response> => fake.handle(request),
  });
  process.env.BYEOL_URL = server.url.href.replace(/\/$/, "");
  process.env.BYEOL_ADMIN_SECRET = "admin-secret-0123456789abcdef0123456789";
  process.env.BYEOL_TOKEN_SECRET = "token-secret-0123456789abcdef0123456789";
  process.env.BYEOL_MOUNT_ADDRESS = "127.0.0.1:7001";

  return Object.assign(fake, {
    stop: (): void => {
      void server.stop(true);
    },
  });
}
