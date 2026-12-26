import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { createHmac } from "node:crypto";
import {
  byeolMountCidrs,
  byeolMountHost,
  byeolMountTarget,
  mintByeolToken,
  refreshPlainDisks,
  revokeSandboxTokens,
  verifyByeolToken,
  workspaceDisk,
} from "../src/harness/sandbox/byeol-mount.ts";
import { resetConvexClientForTests } from "../src/shared/convex/client.ts";
import { getStorage } from "../src/shared/storage.ts";

// Printed by the real binary: `BYEOL_TOKEN_SECRET=fixture-secret-0123456789abcdef0123456789 byeol
// token fs-0123abcd 1` and the same with `ro`; `exp` and `iat` are what it stamped.
const SECRET = "fixture-secret-0123456789abcdef0123456789";
const CLAIMS = {
  aud: "mount" as const,
  disk: "fs-0123abcd",
  exp: 1797135551,
  iat: 1797135550,
};
const WRITE_TOKEN =
  "v2.550255f8333b3279.eyJhdWQiOiJtb3VudCIsImRpc2siOiJmcy0wMTIzYWJjZCIsImV4cCI6MTc5NzEzNTU1MSwiaWF0IjoxNzk3MTM1NTUwLCJ3cml0ZSI6dHJ1ZX0.CYn90f8vQmGlvPQ5mPcN_N2O2P2A8J0mzXyOOwaiUlc";
const READ_TOKEN =
  "v2.550255f8333b3279.eyJhdWQiOiJtb3VudCIsImRpc2siOiJmcy0wMTIzYWJjZCIsImV4cCI6MTc5NzEzNTU1MSwiaWF0IjoxNzk3MTM1NTUwLCJ3cml0ZSI6ZmFsc2V9.Xa_MFwKz3bdWgV3vgr8mP9MbarFt6QYEKtjBIyour8s";
const BYEOL_URL = "http://byeol.test:7002";
const R2_STORAGE = {
  provider: "s3" as const,
  bucket: "agent-files",
  prefix: "broods/",
  endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
  auth: {
    type: "r2" as const,
    accessKeyId: "${R2_ACCESS_KEY_ID}",
    secretAccessKey: "${R2_SECRET_ACCESS_KEY}",
  },
  owner: { accountId: "acct_1", workspaceId: "ws_1" },
};
const PRIVATE_FOLDERS = "*/fs-[0-9a-f]{40}/";
const realFetch = globalThis.fetch;

let calls: { method: string; path: string; body: string }[] = [];
let missing: Set<string> = new Set();
// `METHOD path` answered once with this status, as a restarted Byeol answers a plain disk.
let failOnce: Map<string, number> = new Map();
let keysState = "valid";

beforeEach(() => {
  calls = [];
  missing = new Set();
  failOnce = new Map();
  keysState = "valid";
  process.env.BYEOL_URL = BYEOL_URL;
  process.env.BYEOL_ADMIN_SECRET = "admin-secret-0123456789abcdef0123456789";
  process.env.BYEOL_TOKEN_SECRET = SECRET;
  process.env.BYEOL_MOUNT_ADDRESS = "127.0.0.1:7001";
  globalThis.fetch = (async (
    url: string,
    init?: RequestInit,
  ): Promise<Response> => {
    const path = url.slice(BYEOL_URL.length);
    calls.push({
      method: init?.method ?? "GET",
      path: path,
      body: typeof init?.body === "string" ? init.body : "",
    });

    const call = `${init?.method ?? "GET"} ${path}`;
    const failure = failOnce.get(call);
    failOnce.delete(call);
    if (failure) return new Response("{}", { status: failure });

    return Response.json(
      {
        bytes: 0,
        plain: { credentials: keysState, exclude_patterns: [PRIVATE_FOLDERS] },
      },
      { status: missing.has(path) ? 404 : 200 },
    );
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("byeol mount", () => {
  test("mints the token the byeol binary mints for the same claims", () => {
    expect(mintByeolToken(SECRET, { ...CLAIMS, write: true })).toBe(
      WRITE_TOKEN,
    );
    expect(mintByeolToken(SECRET, { ...CLAIMS, write: false })).toBe(
      READ_TOKEN,
    );
    expect(
      mintByeolToken("another-secret", { ...CLAIMS, write: true }),
    ).not.toBe(WRITE_TOKEN);
  });

  test("verifies a live token it minted and nothing else", () => {
    const live = { ...CLAIMS, exp: Math.floor(Date.now() / 1000) + 60 };
    const token = mintByeolToken(SECRET, { ...live, write: false });

    expect(verifyByeolToken(SECRET, token)).toEqual({ ...live, write: false });
    expect(verifyByeolToken("another-secret", token)).toBeNull();
    expect(verifyByeolToken(SECRET, `${token}x`)).toBeNull();
    expect(verifyByeolToken(SECRET, "not-a-token")).toBeNull();
    expect(verifyByeolToken(SECRET, WRITE_TOKEN)).toBeNull();
  });

  test("a signed token whose claims are not base64url of a JSON object with an expiry verifies as nothing", () => {
    const signed = (encoded: string): string => {
      const body = `${WRITE_TOKEN.split(".").slice(0, 2).join(".")}.${encoded}`;

      return `${body}.${createHmac("sha256", SECRET).update(body).digest("base64url")}`;
    };
    const json = (claims: string): string =>
      Buffer.from(claims).toString("base64url");

    for (const encoded of [
      json("not json"),
      json("null"),
      json("[]"),
      json('{"disk":"fs-a"}'),
      "%%%not*base64%%%",
      "",
    ])
      expect(verifyByeolToken(SECRET, signed(encoded))).toBeNull();
  });

  test("caps a managed disk at the operator's limits when no plan prices the account", async () => {
    process.env.WORKSPACE_MAX_BYTES = "1000000";
    process.env.WORKSPACE_MAX_INODES = "500";
    try {
      await byeolMountTarget(undefined, "fs-capped");
    } finally {
      delete process.env.WORKSPACE_MAX_BYTES;
      delete process.env.WORKSPACE_MAX_INODES;
    }
    await byeolMountTarget(undefined, "fs-open");

    expect(calls.map((call) => call.body)).toEqual([
      JSON.stringify({ limits: { bytes: 1000000, inodes: 500 } }),
      "",
    ]);
  });

  test("hands a sandbox that mounts by itself the server, TLS and a token for the disk", async () => {
    process.env.BYEOL_MOUNT_ADDRESS = "tls://byeol.example:7443";
    const target = await byeolMountTarget(undefined, "fs-target");
    // Asked for on every mount, so a disk destroyed since comes back.
    await byeolMountTarget(undefined, "fs-target");

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "PUT /v1/disks/fs-target?mode=511",
      "PUT /v1/disks/fs-target?mode=511",
    ]);
    expect(target).toMatchObject({
      server: "byeol.example:7443",
      tls: true,
      disk: "fs-target",
    });
    expect(verifyByeolToken(SECRET, target.token)).toMatchObject({
      disk: "fs-target",
      write: true,
      aud: "mount",
    });
  });

  test("names the sandbox a mount token is for, so revoking that sandbox ends it alone", async () => {
    const target = await byeolMountTarget(
      undefined,
      "fs-target",
      undefined,
      "sbx_1",
    );

    expect(verifyByeolToken(SECRET, target.token)).toMatchObject({
      aud: "mount",
      sub: "sbx_1",
    });
  });

  test("refuses to mount on a deployment without a mount address", async () => {
    delete process.env.BYEOL_MOUNT_ADDRESS;
    await expect(byeolMountTarget(undefined, "fs-managed")).rejects.toThrow(
      "set BYEOL_MOUNT_ADDRESS and BYEOL_TOKEN_SECRET",
    );
  });

  test("names the host a sandbox allow-list needs", async () => {
    expect(byeolMountHost()).toEqual({
      host: "127.0.0.1",
      port: 7001,
      ip: true,
    });
    process.env.BYEOL_MOUNT_ADDRESS = "tls://localhost:7443";
    expect(byeolMountHost()).toEqual({
      host: "localhost",
      port: 7443,
      ip: false,
    });
    expect(await byeolMountCidrs()).toEqual(["127.0.0.1/32"]);
  });

  test("gives Daytona the host's IPv4 addresses, and refuses a host without one", async () => {
    const v4 = { address: "203.0.113.7", family: 4 };
    const v6 = { address: "2001:db8::7", family: 6 };
    let addresses = [v6, v4];
    await mock.module("node:dns/promises", () => ({
      lookup: async (): Promise<typeof addresses> => addresses,
    }));
    process.env.BYEOL_MOUNT_ADDRESS = "tls://byeol.test:7443";
    expect(await byeolMountCidrs()).toEqual(["203.0.113.7/32"]);

    addresses = [v6];
    const refusal =
      "Daytona needs an IPv4 address for the workspace file server";
    await expect(byeolMountCidrs()).rejects.toThrow(refusal);
    process.env.BYEOL_MOUNT_ADDRESS = "[::1]:7001";
    await expect(byeolMountCidrs()).rejects.toThrow(refusal);
  });
});

test("a workspace stored as a retired disk is refused, not opened empty", async () => {
  await expect(
    workspaceDisk({ provider: "disk" } as never, "fs-retired"),
  ).rejects.toThrow('"disk" was removed');
  expect(calls).toEqual([]);
});

describe("workspaceDisk on an own bucket", () => {
  const mints: string[] = [];
  let mint: { mockRestore(): void } | undefined;

  beforeEach(() => {
    mints.length = 0;
    mint = spyOn(
      getStorage().workspaceConfigs,
      "mintBucketCredentials",
    ).mockImplementation(async (_accountId, _workspaceId, prefix) => {
      mints.push(prefix);

      return {
        accessKeyId: "key-id",
        secretAccessKey: "secret",
        sessionToken: "session",
        expiration: "2099-01-01T00:00:00.000Z",
      };
    });
  });

  afterEach(() => {
    mint?.mockRestore();
  });

  test("creates the plain disk on its first use with keys for its own prefix, then reuses them", async () => {
    missing.add("/v1/disks/fs-plain-cee9e472f874613e1aa0/credentials");
    const disk = await workspaceDisk(R2_STORAGE, "fs-plain/users/abc");
    await workspaceDisk(R2_STORAGE, "fs-plain/users/abc");

    expect(disk.id).toBe("fs-plain-cee9e472f874613e1aa0");
    expect(mints).toEqual(["broods/users/abc/"]);
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      `PUT /v1/disks/${disk.id}/credentials`,
      `PUT /v1/disks/${disk.id}?mode=511`,
    ]);
    const keys = {
      access_key_id: "key-id",
      secret_access_key: "secret",
      session_token: "session",
      expires_at: 4070908800,
    };
    const location = {
      store: "s3://agent-files/broods/users/abc",
      region: "auto",
      endpoint: R2_STORAGE.endpoint,
    };
    // A refresh names the store too, so Byeol refuses keys for another one.
    expect(JSON.parse(calls[0]!.body)).toEqual({ ...location, ...keys });
    // An isolated disk is labelled with its folder, so the file browser lists it there.
    expect(JSON.parse(calls[1]!.body)).toEqual({
      plain: {
        ...location,
        credentials: keys,
        exclude_patterns: [PRIVATE_FOLDERS],
      },
      label: "users/abc/",
    });
  });

  test("keys are cached per store, so a workspace whose bucket changed gets keys for the new one", async () => {
    await workspaceDisk(R2_STORAGE, "fs-moved");
    await workspaceDisk({ ...R2_STORAGE, bucket: "agent-files-2" }, "fs-moved");

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "PUT /v1/disks/fs-moved/credentials",
      "GET /v1/disks/fs-moved",
      "PUT /v1/disks/fs-moved/credentials",
      "GET /v1/disks/fs-moved",
    ]);
    expect(JSON.parse(calls[2]!.body)).toMatchObject({
      store: "s3://agent-files-2/broods",
    });
  });

  test("hands an existing plain disk fresh keys once its old ones near expiry", async () => {
    mint?.mockRestore();
    mint = spyOn(
      getStorage().workspaceConfigs,
      "mintBucketCredentials",
    ).mockImplementation(async () => ({
      accessKeyId: "key-id",
      secretAccessKey: "secret",
      sessionToken: "session",
      expiration: new Date(Date.now() + 60_000).toISOString(),
    }));
    await workspaceDisk(R2_STORAGE, "fs-expiring");
    await workspaceDisk(R2_STORAGE, "fs-expiring");

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "PUT /v1/disks/fs-expiring/credentials",
      "GET /v1/disks/fs-expiring",
      "PUT /v1/disks/fs-expiring/credentials",
      "GET /v1/disks/fs-expiring",
    ]);
  });
});

test("static own-bucket keys are read again every hour, by a use or by the sweep", async () => {
  let secret = "before";
  const mint = spyOn(
    getStorage().workspaceConfigs,
    "mintBucketCredentials",
  ).mockImplementation(async () => ({
    accessKeyId: "key-id",
    secretAccessKey: secret,
  }));
  const sent = (): string[] =>
    calls
      .filter((call) => call.path === "/v1/disks/fs-static/credentials")
      .map((call) => JSON.parse(call.body).secret_access_key);
  const minutes = (count: number): void => {
    setSystemTime(new Date(Date.now() + count * 60_000));
  };
  const storage = {
    ...R2_STORAGE,
    endpoint: "https://s3.example.com",
    auth: {
      type: "keys" as const,
      accessKeyId: "${ID}",
      secretAccessKey: "${SECRET}",
    },
  };
  try {
    await workspaceDisk(storage, "fs-static");
    secret = "rotated";
    minutes(59);
    await workspaceDisk(storage, "fs-static");
    expect(sent()).toEqual(["before"]);

    minutes(2);
    refreshPlainDisks();
    await Bun.sleep(20);
    expect(sent()).toEqual(["before", "rotated"]);
  } finally {
    mint.mockRestore();
    setSystemTime();
  }
});

test("a revoke Byeol does not answer is handed to Convex, which tries it again", async () => {
  const namespace = `fs-${"a".repeat(40)}`;
  const answer = globalThis.fetch;
  const mutations: unknown[] = [];
  process.env.CONVEX_URL = "https://convex.test";
  process.env.CONVEX_DEPLOY_KEY = "dev:test|key";
  resetConvexClientForTests();
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    if (!String(url).startsWith("https://convex.test"))
      return await answer(String(url), init);
    const { path, args } = JSON.parse(init?.body as string);
    mutations.push([path, args[0]]);

    return Response.json({ status: "success", value: null });
  }) as typeof fetch;
  try {
    await revokeSandboxTokens(namespace, "sbx-1");
    expect(mutations).toEqual([]);

    failOnce.set(`POST /v1/disks/${namespace}/revoke`, 503);
    await revokeSandboxTokens(namespace, "sbx-1");
    expect(mutations).toEqual([
      [
        "sandbox/machineMounts:revokeLater",
        { sub: "sbx-1", namespace: namespace },
      ],
    ]);
  } finally {
    delete process.env.CONVEX_URL;
    delete process.env.CONVEX_DEPLOY_KEY;
    resetConvexClientForTests();
  }
});

describe("plain disk keys Byeol lost", () => {
  let mint: { mockRestore(): void } | undefined;

  beforeEach(() => {
    mint = spyOn(
      getStorage().workspaceConfigs,
      "mintBucketCredentials",
    ).mockImplementation(async () => ({
      accessKeyId: "key-id",
      secretAccessKey: "secret",
      sessionToken: "session",
      expiration: "2099-01-01T00:00:00.000Z",
    }));
  });

  afterEach(() => {
    mint?.mockRestore();
  });

  test("a 502 from a plain disk sends its keys again once and retries the call", async () => {
    const disk = await workspaceDisk(R2_STORAGE, "fs-restarted");
    calls = [];
    failOnce.set("GET /v1/disks/fs-restarted/file?path=a.txt", 502);

    expect(await disk.read("a.txt")).not.toBeNull();
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "GET /v1/disks/fs-restarted/file?path=a.txt",
      "PUT /v1/disks/fs-restarted/credentials",
      "GET /v1/disks/fs-restarted",
      "GET /v1/disks/fs-restarted/file?path=a.txt",
    ]);
  });

  test("a write to a plain disk Byeol lost hands it its keys again, never makes it a managed disk", async () => {
    const disk = await workspaceDisk(R2_STORAGE, "fs-vanished");
    calls = [];
    failOnce.set("PUT /v1/disks/fs-vanished/file?path=a.txt&mode=438", 404);

    await disk.write("a.txt", "x");

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "PUT /v1/disks/fs-vanished/file?path=a.txt&mode=438",
      "PUT /v1/disks/fs-vanished/credentials",
      "GET /v1/disks/fs-vanished",
      "PUT /v1/disks/fs-vanished/file?path=a.txt&mode=438",
    ]);
  });

  test("the sweep never makes a disk again once its workspace deleted it", async () => {
    await workspaceDisk(R2_STORAGE, "fs-deleted");
    calls = [];
    missing.add("/v1/disks/fs-deleted");
    missing.add("/v1/disks/fs-deleted/credentials");

    refreshPlainDisks();
    await Bun.sleep(20);
    refreshPlainDisks();
    await Bun.sleep(20);

    const sent = calls.map((call) => `${call.method} ${call.path}`);
    expect(sent).not.toContain("PUT /v1/disks/fs-deleted?mode=511");
    // Dropped from the sweep after the first 404: the second sweep asks nothing about it.
    expect(
      sent.filter((call) => call === "PUT /v1/disks/fs-deleted/credentials"),
    ).toHaveLength(1);
  });

  test("the sweep finds keys a restarted Byeol no longer holds and sends them again", async () => {
    await workspaceDisk(R2_STORAGE, "fs-swept");
    calls = [];
    keysState = "missing";

    refreshPlainDisks();
    await Bun.sleep(20);

    expect(calls.map((call) => `${call.method} ${call.path}`)).toContain(
      "PUT /v1/disks/fs-swept/credentials",
    );
  });
});
