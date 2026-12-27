import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineCoreFrame } from "../../../apps/core/src/shared/machine-socket.ts";
import {
  bwrapShell,
  derSignatureToRaw,
  systemdUnit,
} from "../src/cli/machine-linux.ts";
import {
  formatLocalServiceNotice,
  launchdPlist,
  missingGrants,
  onAcPower,
  shellSandboxProfile,
  sleepSudoersRule,
  stableBinary,
  staysAwake,
  watchScreenGrants,
} from "../src/cli/machine-service.ts";
import {
  runMachineDaemon,
  type MachineAuditEntry,
} from "../src/cli/machine.ts";
import { startFakeCore } from "./fixtures/fake-core.ts";

const servers: Bun.Server<undefined>[] = [];
const workdirs: string[] = [];

afterEach(async (): Promise<void> => {
  for (const server of servers.splice(0)) await server.stop(true);
  for (const dir of workdirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the service plist restarts after a crash and escapes its arguments", (): void => {
  const plist = launchdPlist({
    label: "app.broods.machine",
    programArguments: ["/usr/local/bin/node", "/tmp/a&b/cli.js", "machine"],
    logFile: "/tmp/service.log",
    path: "/opt/homebrew/bin:/usr/bin",
  });

  expect(plist).toContain("<string>/tmp/a&amp;b/cli.js</string>");
  expect(plist).toContain(
    "<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>",
  );
  expect(plist).toContain(
    "<key>PATH</key><string>/opt/homebrew/bin:/usr/bin</string>",
  );
});

test("the systemd unit restarts after a crash and quotes its arguments", (): void => {
  const unit = systemdUnit({
    execStart: ["/home/me/.bun/bin/bun", '/tmp/a "b"/50%$x.js', "machine"],
    logFile: "/home/me/.broods/machine/service.log",
    path: "/home/me/.bun/bin:/usr/bin$x",
  });

  expect(unit).toContain(
    'ExecStart="/home/me/.bun/bin/bun" "/tmp/a \\"b\\"/50%%$$x.js" "machine"',
  );
  expect(unit).toContain("Restart=on-failure");
  expect(unit).toContain('Environment="PATH=/home/me/.bun/bin:/usr/bin$x"');
});

test("a DER ECDSA signature becomes the raw r and s the gateway checks", (): void => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  });
  // Enough rounds to hit r and s with and without the DER leading zero.
  for (let round = 0; round < 64; round += 1) {
    const message = Buffer.from(`proof ${round}`);
    const der = sign("sha256", message, {
      key: privateKey,
      dsaEncoding: "der",
    });
    const raw = derSignatureToRaw(der);

    expect(raw.length).toBe(64);
    expect(
      verify(
        "sha256",
        message,
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        raw,
      ),
    ).toBe(true);
  }
});

test("a DER signature with a short r and a padded s keeps both in place", (): void => {
  const r = new Uint8Array(31).fill(0x11);
  const s = new Uint8Array([0x00, ...new Uint8Array(32).fill(0x92)]);
  const der = new Uint8Array([0x30, 68, 0x02, 31, ...r, 0x02, 33, ...s]);
  const raw = derSignatureToRaw(der);

  expect([...raw.subarray(0, 32)]).toEqual([0, ...r]);
  expect([...raw.subarray(32)]).toEqual([...s.subarray(1)]);
  expect((): Uint8Array => derSignatureToRaw(new Uint8Array(70))).toThrow();
});

test("the Linux lock hides ~/.broods, freezes the service's folders and hides systemd", (): void => {
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.XDG_DATA_HOME;
  const home = mkdtempSync(join(tmpdir(), "broods-home-"));
  workdirs.push(home);
  const runtime = join(home, "run");
  mkdirSync(join(runtime, "systemd"), { recursive: true });
  writeFileSync(join(runtime, "bus"), "");

  expect(bwrapShell("id", home, runtime)).toEqual([
    "/usr/bin/bwrap",
    "--dev-bind",
    "/",
    "/",
    "--tmpfs",
    join(home, ".broods"),
    ...[
      join(home, ".config", "systemd"),
      join(home, ".config", "environment.d"),
      join(home, ".local", "share", "systemd"),
    ].flatMap((path): string[] => ["--ro-bind", path, path]),
    "--ro-bind",
    "/dev/null",
    join(runtime, "bus"),
    "--tmpfs",
    join(runtime, "systemd"),
    "--unsetenv",
    "DBUS_SESSION_BUS_ADDRESS",
    "--die-with-parent",
    "/bin/bash",
    "-lc",
    "id",
  ]);
});

test("lid-close sleep follows the charger", (): void => {
  expect(
    onAcPower("Now drawing from 'AC Power'\n -InternalBattery-0 80%; charging"),
  ).toBe(true);
  expect(
    onAcPower("Now drawing from 'Battery Power'\n -InternalBattery-0 80%"),
  ).toBe(false);
});

test("agents hold the Mac awake while a command runs and 15 minutes after", (): void => {
  const minute = 60_000;
  const at = (quiet: number, running = 0): boolean =>
    staysAwake({ lastWork: 0, now: quiet * minute, running: running });
  expect(at(14)).toBe(true);
  expect(at(15)).toBe(false);
  expect(at(60, 1)).toBe(true);
});

test("the sleep rule refuses a user name that could add to it", (): void => {
  expect(sleepSudoersRule("ada")).toContain("ada ALL=(root) NOPASSWD: ");
  expect((): string => sleepSudoersRule("ada ALL=(ALL) ALL\nx")).toThrow();
});

test("the service runs node by the path that survives an upgrade", (): void => {
  const root = mkdtempSync(join(tmpdir(), "broods-bin-"));
  workdirs.push(root);
  mkdirSync(join(root, "cellar"));
  mkdirSync(join(root, "bin"));
  const versioned = realpathSync(join(root, "cellar"));
  writeFileSync(join(versioned, "node"), "");
  symlinkSync(join(versioned, "node"), join(root, "bin", "node"));

  expect(stableBinary(join(versioned, "node"), `/nowhere:${root}/bin`)).toBe(
    join(root, "bin", "node"),
  );
  expect(stableBinary(join(versioned, "node"), "/nowhere")).toBe(
    join(versioned, "node"),
  );
});

// skip: sandbox-exec is the macOS sandbox; Linux CI has none.
test.skipIf(process.platform !== "darwin")(
  "a sandboxed shell cannot read Broods' own files and still runs commands",
  (): void => {
    const home = mkdtempSync(join(tmpdir(), "broods-home-"));
    workdirs.push(home);
    mkdirSync(join(home, ".broods"));
    writeFileSync(join(home, ".broods", "config.json"), "secret-login");
    writeFileSync(join(home, "notes.txt"), "plain");
    const run = (code: string): { status: number | null; stdout: string } => {
      const result = spawnSync(
        "/usr/bin/sandbox-exec",
        ["-p", shellSandboxProfile(home), "/bin/bash", "-c", code],
        { encoding: "utf8" },
      );

      return { status: result.status, stdout: result.stdout };
    };

    expect(run(`cat ${home}/notes.txt`).stdout).toBe("plain");
    expect(run(`cat ${home}/.broods/config.json`)).toMatchObject({
      status: 1,
      stdout: "",
    });
    expect(run(`echo x > ${home}/.broods/paused`).status).not.toBe(0);
  },
);

test("a service daemon keeps its instance, audits each command and can refuse bash", async (): Promise<void> => {
  const core = startFakeCore((frame): MachineCoreFrame | null =>
    frame.type === "hello"
      ? {
          type: "exec",
          id: "exec_1",
          code: "echo never-runs",
          timeoutSeconds: 5,
          outputLimitBytes: 1024,
        }
      : null,
  );
  servers.push(core.server);
  const audit: MachineAuditEntry[] = [];

  await expect(
    runMachineDaemon({
      audit: (entry): void => {
        audit.push(entry);
      },
      bash: false,
      credential: async (): Promise<string> => "key",
      baseUrl: core.url,
      cwd: process.cwd(),
      instance: "kept-instance",
      log: (): void => {},
      sandbox: "my-mac",
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow("Replaced by a newer connection");

  expect(core.received[0]).toMatchObject({ instance: "kept-instance" });
  expect(core.received[1]).toMatchObject({
    type: "result",
    exitCode: null,
    stderr: "bash is turned off on this computer\n",
  });
  expect(audit.map((entry): string => entry.kind)).toEqual([
    "connected",
    "exec",
    "disconnected",
  ]);
  expect(audit[1]).toMatchObject({ detail: "echo never-runs", exitCode: null });
});

test("broods machine --no-bash refuses bash without a service too", async (): Promise<void> => {
  const core = startFakeCore((frame): MachineCoreFrame | null =>
    frame.type === "hello"
      ? {
          type: "exec",
          id: "exec_1",
          code: "echo never-runs",
          timeoutSeconds: 5,
          outputLimitBytes: 1024,
        }
      : null,
  );
  servers.push(core.server);
  const home = mkdtempSync(join(tmpdir(), "broods-machine-"));
  workdirs.push(home);
  const daemon = Bun.spawn({
    cmd: [
      process.execPath,
      new URL("../src/cli/index.ts", import.meta.url).pathname,
      "machine",
      "my-mac",
      "--no-bash",
      "--stage",
      "development",
      "--project",
      "demo",
    ],
    cwd: home,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      BROODS_BASE_URL: core.url,
      BROODS_TOKEN: "token",
    },
    stdout: "ignore",
    stderr: "ignore",
  });

  await daemon.exited;

  expect(core.received[1]).toMatchObject({
    type: "result",
    exitCode: null,
    stderr: "bash is turned off on this computer\n",
  });
});

test("a command that cannot start still answers the agent and ends in the audit", async (): Promise<void> => {
  const core = startFakeCore((frame): MachineCoreFrame | null =>
    frame.type === "hello"
      ? {
          type: "exec",
          id: "exec_1",
          code: "true",
          env: { BAD: "a\u0000b" },
          timeoutSeconds: 5,
          outputLimitBytes: 1024,
        }
      : null,
  );
  servers.push(core.server);
  const audit: MachineAuditEntry[] = [];

  await expect(
    runMachineDaemon({
      audit: (entry): void => {
        audit.push(entry);
      },
      credential: async (): Promise<string> => "key",
      baseUrl: core.url,
      cwd: process.cwd(),
      instance: "kept-instance",
      log: (): void => {},
      sandbox: "my-mac",
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow("Replaced by a newer connection");

  expect(core.received[1]).toMatchObject({ type: "result", exitCode: null });
  expect(audit.map((entry): string => entry.kind)).toContain("exit");
});

test("a daemon reports why computer use is unavailable in its hello frame", async (): Promise<void> => {
  const core = startFakeCore((): MachineCoreFrame | null => null);
  servers.push(core.server);
  const reason = missingGrants({
    accessibility: false,
    screenRecording: false,
  });

  await expect(
    runMachineDaemon({
      baseUrl: core.url,
      computer: false,
      computerUnavailable: reason,
      credential: async (): Promise<string> => "key",
      cwd: process.cwd(),
      log: (): void => {},
      sandbox: "my-mac",
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow("Replaced by a newer connection");

  expect(core.received[0]).toMatchObject({
    type: "hello",
    computer: false,
    computerUnavailable: reason,
  });
});

test("watchScreenGrants skips failed checks, updates on partial grants, and fires once both are granted", async (): Promise<void> => {
  const states: (
    | { accessibility: boolean; screenRecording: boolean }
    | undefined
  )[] = [
    { accessibility: false, screenRecording: false },
    { accessibility: false, screenRecording: true },
    undefined,
    { accessibility: true, screenRecording: true },
    { accessibility: true, screenRecording: true },
  ];
  let checks = 0;
  const changes: { accessibility: boolean; screenRecording: boolean }[] = [];
  let grantedCount = 0;
  let resolveGranted: () => void = (): void => {};
  const granted = new Promise<void>((resolve): void => {
    resolveGranted = resolve;
  });

  const stop = watchScreenGrants({
    check: async (): Promise<
      { accessibility: boolean; screenRecording: boolean } | undefined
    > => {
      const next = states[Math.min(checks, states.length - 1)];
      checks += 1;

      return next;
    },
    initial: { accessibility: false, screenRecording: false },
    intervalMs: 10,
    onChange: (permissions): void => {
      changes.push(permissions);
    },
    onGranted: (): void => {
      grantedCount += 1;
      resolveGranted();
    },
  });

  await granted;
  await Bun.sleep(35);
  stop();

  expect(changes).toEqual([
    { accessibility: false, screenRecording: true },
    { accessibility: true, screenRecording: true },
  ]);
  expect(grantedCount).toBe(1);
  expect(checks).toBe(4);
});

test("formatLocalServiceNotice diagnoses registered machine states locally", (): void => {
  expect(
    formatLocalServiceNotice({
      computer: true,
      sandbox: "phicks-mac",
      screen: { accessibility: false, screenRecording: false },
      state: "connected",
      wantComputer: true,
    }),
  ).toContain("Screen Recording and Accessibility");
  expect(
    formatLocalServiceNotice({
      computer: true,
      detail: "screen control could not start: swiftc missing",
      sandbox: "phicks-mac",
      state: "connected",
      wantComputer: true,
    }),
  ).toContain("screen control could not start: swiftc missing");
  expect(
    formatLocalServiceNotice({
      computer: false,
      sandbox: "phicks-mac",
      state: "connected",
      wantComputer: true,
    }),
  ).toContain('Turn on "Screen control" in the Broods menu');
  expect(
    formatLocalServiceNotice({
      computer: true,
      sandbox: "phicks-mac",
      state: "stopped",
      wantComputer: true,
    }),
  ).toContain("broods machine start");
});
