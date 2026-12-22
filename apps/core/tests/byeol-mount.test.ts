import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { createHmac } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  byeolDrainAllScript,
  byeolDrainScript,
  byeolMount,
  byeolMountCidrs,
  byeolMountHost,
  byeolMountScript,
  WRITES_LOST_EXIT,
  withoutMounts,
  byeolMountTarget,
  mintByeolToken,
  refreshPlainDisks,
  revokeSandboxTokens,
  verifyByeolToken,
  workspaceDisk,
} from "../src/harness/sandbox/byeol-mount.ts";
import { REMOUNTED, shellQuote } from "../src/harness/sandbox/utils.ts";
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
      { bytes: 0, plain: { credentials: keysState } },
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

  test("dials TLS only for a tls:// address, mounts at the given path and never prints the token", () => {
    const plain = byeolMountScript("'/mnt/workspaces/fs-a'", "127.0.0.1:7001");
    const tls = byeolMountScript('"$HOME/w"', "tls://byeol.example:7443");
    expect(plain).toStartWith("m='/mnt/workspaces/fs-a'\n");
    expect(tls).toStartWith('m="$HOME/w"\n');
    expect(plain).toContain(`sh "$m" '127.0.0.1:7001' '' <`);
    expect(plain).toContain(`--token-file "$1.token"`);
    expect(tls).toContain(`sh "$m" 'byeol.example:7443' --tls <`);
    expect(plain).toEndWith('unset BYEOL_TOKEN\ncd "$m" || exit 1');
    expect(plain).not.toContain("v2.");
  });

  test("makes a managed disk on every mount, so one destroyed since comes back, and hands the mount a token for it", async () => {
    const first = await byeolMount(
      undefined,
      "fs-managed",
      (disk): string => `"$HOME/.broods/workspaces/${disk}"`,
    );
    await byeolMount(undefined, "fs-managed", (): string => "'/w'");

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "PUT /v1/disks/fs-managed?mode=511",
      "PUT /v1/disks/fs-managed?mode=511",
    ]);
    expect(first.script).toStartWith('m="$HOME/.broods/workspaces/fs-managed"');
    const claims = JSON.parse(
      Buffer.from(first.env.BYEOL_TOKEN.split(".")[2]!, "base64url").toString(),
    ) as { disk: string; write: boolean; aud: string };
    expect(claims).toMatchObject({
      disk: "fs-managed",
      write: true,
      aud: "mount",
    });
  });

  test("caps a managed disk at the operator's limits when no plan prices the account", async () => {
    process.env.WORKSPACE_MAX_BYTES = "1000000";
    process.env.WORKSPACE_MAX_INODES = "500";
    try {
      await byeolMount(undefined, "fs-capped", (): string => "'/w'");
    } finally {
      delete process.env.WORKSPACE_MAX_BYTES;
      delete process.env.WORKSPACE_MAX_INODES;
    }
    await byeolMount(undefined, "fs-open", (): string => "'/w'");

    expect(calls.map((call) => call.body)).toEqual([
      JSON.stringify({ limits: { bytes: 1000000, inodes: 500 } }),
      "",
    ]);
  });

  test("hands a sandbox that mounts by itself the server, TLS and a token for the disk", async () => {
    process.env.BYEOL_MOUNT_ADDRESS = "tls://byeol.example:7443";
    const target = await byeolMountTarget(undefined, "fs-target");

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
    await expect(
      byeolMount(undefined, "fs-managed", (): string => "'/w'"),
    ).rejects.toThrow("set BYEOL_MOUNT_ADDRESS and BYEOL_TOKEN_SECRET");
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
    expect(await byeolMountCidrs()).toContain("127.0.0.1/32");
    process.env.BYEOL_MOUNT_ADDRESS = "[::1]:7001";
    expect(await byeolMountCidrs()).toEqual(["::1/128"]);
  });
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
      plain: { ...location, credentials: keys },
      label: "users/abc/",
    });
  });

  test("keys are cached per store, so a workspace whose bucket changed gets keys for the new one", async () => {
    await workspaceDisk(R2_STORAGE, "fs-moved");
    await workspaceDisk({ ...R2_STORAGE, bucket: "agent-files-2" }, "fs-moved");

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "PUT /v1/disks/fs-moved/credentials",
      "PUT /v1/disks/fs-moved/credentials",
    ]);
    expect(JSON.parse(calls[1]!.body)).toMatchObject({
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
      "PUT /v1/disks/fs-expiring/credentials",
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

test("a command waits to mount while its sandbox's disk is copied", async () => {
  const order: string[] = [];
  const mount = (): Promise<unknown> =>
    byeolMount(undefined, "fs-held", () => "'/w'", undefined, "sbx-held").then(
      () => order.push("mount"),
    );
  const failed = withoutMounts("sbx-held", async () => {
    void mount();
    await Bun.sleep(20);
    order.push("captured");
    throw new Error("the capture failed");
  });
  await expect(failed).rejects.toThrow("the capture failed");
  await mount();

  expect(order).toEqual(["captured", "mount", "mount"]);
});

test("a drain of several mounts answers lost only when no other one could still be saved", () => {
  const drains = (exits: number[]): number | null => {
    const root = mkdtempSync(join(tmpdir(), "byeol-each-"));
    try {
      for (const exit of exits)
        writeFileSync(join(root, `m${exit}.token-sub`), "");
      // Each mount's own drain is swapped for an exit with the code its name holds.
      const script = byeolDrainAllScript(root)
        .replace("/proc/mounts", "/dev/null")
        .replace(/\( m=[\s\S]*?; \} \); c=\$\?/, '( exit "${p##*m}" ); c=$?');

      return Bun.spawnSync(["sh", "-c", script]).exitCode;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  expect(drains([])).toBe(0);
  expect(drains([0, 3])).toBe(WRITES_LOST_EXIT);
  expect(drains([1, 3])).toBe(1);
  expect(drains([137, 3])).toBe(1);
});

// Runs the real script in sh, which is dash on CI as in most images.
// skip: flock and setsid come from util-linux, so macOS has none; CI runs this on Linux.
test.skipIf(!Bun.which("flock") || !Bun.which("setsid"))(
  "mounts once on a 0600 token file and gives a running mount every command's token before it touches it",
  (): void => {
    const root = mkdtempSync(join(tmpdir(), "byeol-mount-"));
    const mark = join(root, "mounted");
    const mountPath = join(root, "fs-a", "agents", "b");
    // The real binary refuses BYEOL_TOKEN next to --token-file, and a mountpoint that is no folder.
    const stubs = {
      byeol: `[ "$1" = mount ] || exit 1; for last; do :; done; [ -z "$BYEOL_TOKEN" ] && [ -d "$last" ] || exit 1; echo "$@" > '${root}/args'; touch '${mark}'; while :; do sleep 0.05; done`,
      fusermount3: "exit 0",
      mountpoint: `cat '${mountPath}.token' >> '${root}/seen' 2>/dev/null; [ -e '${mark}' ]`,
    };
    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(join(root, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
    const run = (
      token: string,
      sub = "sandbox-a",
    ): Bun.SyncSubprocess<"pipe", "pipe"> =>
      Bun.spawnSync(
        [
          "timeout",
          "5",
          "sh",
          "-c",
          `${byeolMountScript(shellQuote(mountPath), "127.0.0.1:7001", sub)}\npwd; echo "[$BYEOL_TOKEN]"`,
        ],
        {
          env: { PATH: `${root}:${process.env.PATH}`, BYEOL_TOKEN: token },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
    const tokenFile = `${mountPath}.token`;
    const pid = (): string => readFileSync(`${mountPath}.pid`, "utf8");
    try {
      const first = run("token-1");
      expect(first.stderr.toString()).toBe("");
      expect(first.exitCode).toBe(0);
      expect(first.stdout.toString()).toBe(`${mountPath}\n[]\n`);
      expect(readFileSync(`${root}/args`, "utf8")).toBe(
        `mount --server 127.0.0.1:7001 --no-writeback-cache --token-file ${tokenFile} --cache-dir ${mountPath}.cache ${mountPath}\n`,
      );
      expect(readFileSync(tokenFile, "utf8")).toBe("token-1\n");
      expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
      const daemon = pid();

      rmSync(join(root, "seen"));
      expect(run("token-2").exitCode).toBe(0);
      expect(readFileSync(tokenFile, "utf8")).toBe("token-2\n");
      expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
      expect(pid()).toBe(daemon);
      // A mount whose token was revoked answers nothing until it reads a newer one.
      expect(readFileSync(join(root, "seen"), "utf8")).toBe("token-2\n");

      // A fork carries its parent's running mount: that one stops and its own takes over.
      expect(run("token-4", "sandbox-b").exitCode).toBe(0);
      expect(readFileSync(tokenFile, "utf8")).toBe("token-4\n");
      expect(Bun.spawnSync(["kill", "-0", daemon.trim()]).exitCode).not.toBe(0);
      expect(pid()).not.toBe(daemon);
      // A restart ends the mount: it starts again on a new token. Cut off before, it says so once.
      const restart = (log: string): void => {
        Bun.spawnSync(["kill", "-9", pid().trim()]);
        rmSync(mark);
        writeFileSync(`${mountPath}.log`, log);
      };
      restart("byeol: mounted fs-a\n");
      const restarted = run("token-5", "sandbox-b");
      expect([restarted.exitCode, restarted.stderr.toString()]).toEqual([
        0,
        "",
      ]);
      expect(readFileSync(tokenFile, "utf8")).toBe("token-5\n");
      restart("byeol: connection to byeol:7001 lost, retrying: refused\n");
      expect(run("token-6", "sandbox-b").stderr.toString()).toStartWith(
        REMOUNTED,
      );
      expect(run("token-7", "sandbox-b").stderr.toString()).toBe("");
    } finally {
      Bun.spawnSync([
        "sh",
        "-c",
        `kill "$(cat '${mountPath}.pid')" 2>/dev/null`,
      ]);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

// skip: flock and setsid come from util-linux, so macOS has none; CI runs this on Linux.
test.skipIf(!Bun.which("flock") || !Bun.which("setsid"))(
  "the drain flushes the mount, stops it, waits for it and fails when it lost writes",
  (): void => {
    const root = mkdtempSync(join(tmpdir(), "byeol-drain-"));
    const mark = join(root, "mounted");
    const mountPath = join(root, "fs-a");
    const stubs = {
      // Ships on SIGTERM as the real client does, and says so in its log when it cannot.
      byeol: `[ "$1" = mount ] || exit 1; trap 'rm -f "${mark}"; [ -e "${root}/lose" ] && { echo "NOT SHIPPED: 5 bytes" >&2; exit 1; }; echo unmounted >&2; exit 0' TERM; touch '${mark}'; while :; do sleep 0.05; done`,
      fusermount3: "exit 0",
      mountpoint: `[ -e '${mark}' ]`,
      sync: `echo "$@" >> '${root}/synced'`,
    };
    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(join(root, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
    const sh = (script: string): Bun.SyncSubprocess<"pipe", "pipe"> =>
      Bun.spawnSync(["timeout", "10", "sh", "-c", script], {
        env: { PATH: `${root}:${process.env.PATH}`, BYEOL_TOKEN: "token" },
        stdout: "pipe",
        stderr: "pipe",
      });
    const mount = byeolMountScript(shellQuote(mountPath), "127.0.0.1:7001");
    const drain = byeolDrainScript(shellQuote(mountPath));
    try {
      expect(sh(mount).exitCode).toBe(0);
      const daemon = readFileSync(`${mountPath}.pid`, "utf8").trim();
      const drained = sh(drain);
      expect(drained.stderr.toString()).toBe("");
      expect(drained.exitCode).toBe(0);
      expect(readFileSync(`${root}/synced`, "utf8")).toBe(
        `-f ${mountPath}\n${mountPath}\n`,
      );
      expect(sh(`kill -0 ${daemon}`).exitCode).not.toBe(0);
      expect(readFileSync(`${mountPath}.log`, "utf8")).toContain("unmounted");
      // Nothing mounted and no daemon: there is nothing to drain.
      expect(sh(drain).exitCode).toBe(0);

      writeFileSync(join(root, "lose"), "");
      expect(sh(mount).exitCode).toBe(0);
      const lost = sh(drain);
      expect(lost.exitCode).toBe(WRITES_LOST_EXIT);
      expect(lost.stderr.toString()).toContain(
        "stopped with changes that were not saved: NOT SHIPPED: 5 bytes",
      );
    } finally {
      Bun.spawnSync([
        "sh",
        "-c",
        `kill "$(cat '${mountPath}.pid')" 2>/dev/null`,
      ]);
      rmSync(root, { recursive: true, force: true });
    }
  },
);
