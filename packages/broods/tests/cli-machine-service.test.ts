import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineCoreFrame } from "../../../apps/core/src/shared/machine-socket.ts";
import {
  launchdPlist,
  onAcPower,
  shellSandboxProfile,
  sleepSudoersRule,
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
    keepAlive: true,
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
  expect(
    launchdPlist({ label: "menu", programArguments: ["x"], keepAlive: false }),
  ).not.toContain("KeepAlive");
});

test("lid-close sleep follows the charger", (): void => {
  expect(
    onAcPower("Now drawing from 'AC Power'\n -InternalBattery-0 80%; charging"),
  ).toBe(true);
  expect(
    onAcPower("Now drawing from 'Battery Power'\n -InternalBattery-0 80%"),
  ).toBe(false);
});

test("the sleep rule allows the two pmset commands and nothing else", (): void => {
  expect(sleepSudoersRule("ada")).toBe(
    "ada ALL=(root) NOPASSWD: /usr/bin/pmset -a disablesleep 0, /usr/bin/pmset -a disablesleep 1\n",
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
        "sandbox-exec",
        ["-p", shellSandboxProfile(home), "bash", "-c", code],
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
