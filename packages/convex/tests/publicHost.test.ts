// @vitest-environment node
import dns from "node:dns";
import net from "node:net";
import { convexTest } from "convex-test";
import { ListObjectsV2Command } from "@aws-sdk/client-s3";
import { afterEach, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import { isPrivateHostname } from "../model/agentRules";
import { s3Client } from "../model/aws";
import schema from "../schema";

const STORAGE = {
  region: "auto",
  endpoint: "https://storage.tenant.example",
  credentials: {
    accessKeyId: "key",
    secretAccessKey: "secret",
    sessionToken: "session",
  },
};

afterEach((): void => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

test.each(["10.0.0.5", "169.254.169.254", "100.64.0.1", "::1", "fd00::1"])(
  "an account's host that resolves to %s is never dialed",
  async (address): Promise<void> => {
    resolveTo(address);
    const dialed = stubSockets();
    const client = await s3Client(STORAGE);
    const t = convexTest(schema, import.meta.glob("../**/*.ts"));

    await expect(
      client.send(new ListObjectsV2Command({ Bucket: "bucket" })),
    ).rejects.toThrow(/resolves to a private address/);
    await expect(
      t.action(internal.audit.sinkPost.post, {
        url: "https://sink.tenant.example/audit",
        body: "[]",
        signature: "sha256=test",
      }),
    ).rejects.toThrow(/resolves to a private address/);
    expect(dialed).toEqual([]);
  },
);

test("the operator's switch keeps a private object store working", async () => {
  vi.stubEnv("ALLOW_PRIVATE_STORAGE_ENDPOINTS", "true");

  await expect(
    s3Client({ ...STORAGE, endpoint: "http://10.0.0.5:9000" }),
  ).resolves.toBeDefined();
});

test.each([
  "192.0.0.1",
  "198.18.0.1",
  "224.0.0.1",
  "255.255.255.255",
  "[64:ff9b::a00:5]",
  "[2002:a00:5::]",
  "[fec0::1]",
  "[ff02::1]",
  "[::a00:5]",
])("%s counts as private", (host) => {
  expect(isPrivateHostname(host)).toBe(true);
});

test.each(["8.8.8.8", "192.0.1.1", "198.20.0.1", "[2606:4700::1111]"])(
  "%s counts as public",
  (host) => {
    expect(isPrivateHostname(host)).toBe(false);
  },
);

function resolveTo(address: string): void {
  vi.spyOn(dns, "lookup").mockImplementation(((
    _hostname: string,
    _options: dns.LookupAllOptions,
    callback: (error: null, addresses: dns.LookupAddress[]) => void,
  ): void =>
    callback(null, [
      { address: address, family: address.includes(":") ? 6 : 4 },
    ])) as unknown as typeof dns.lookup);
}

// Resolves as a socket does, then records the address instead of opening a connection.
function stubSockets(): string[] {
  const dialed: string[] = [];
  vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (
    this: net.Socket,
    ...args: unknown[]
  ): net.Socket {
    const { host, lookup } = args[0] as net.TcpNetConnectOpts;
    process.nextTick((): void => {
      (lookup ?? (dns.lookup as net.LookupFunction))(
        host!,
        { all: true },
        (error, addresses): void => {
          if (!error) dialed.push(JSON.stringify(addresses));
          this.destroy(error ?? new Error(`dialed ${host}`));
        },
      );
    });

    return this;
  });

  return dialed;
}
