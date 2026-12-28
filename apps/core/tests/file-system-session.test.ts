import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureSandbox,
  clearSessions,
  closeSandbox,
  endSessions,
  flushSessions,
  inSandbox,
  inWorkspace,
  mountWorkspace,
  type SandboxShell,
  type ShellResult,
  tellNotice,
  withFullNote,
  workspacePoint,
} from "../src/harness/sandbox/file-system-session.ts";
import {
  sessionStdout,
  startFakeFileSystem,
  type FakeFileSystem,
} from "./helpers/file-system.ts";

const NS = "fs-0123456789abcdef0123456789abcdef01234567";

function answered(exitCode: number | null, stdout = "", stderr = "") {
  return async (): Promise<ShellResult> => ({
    exitCode: exitCode,
    stdout: stdout,
    stderr: stderr,
  });
}

describe("mounting", () => {
  let fileSystem: FakeFileSystem;
  const mount = (shell: SandboxShell): ReturnType<typeof mountWorkspace> =>
    mountWorkspace({ shell: shell, root: "/ws" }, {}, { namespace: NS }, "s");

  beforeEach(() => {
    fileSystem = startFakeFileSystem();
  });
  afterEach(() => {
    fileSystem.stop();
  });

  test("has root make only the listed folders, then mounts again", async () => {
    const scripts: string[] = [];
    const mounted = await mount(async (script) => {
      scripts.push(script);
      const refused = scripts.length === 1;

      return {
        exitCode: refused ? 6 : 0,
        stdout: sessionStdout(
          script,
          refused ? { needs_root: [`/ws/${NS}`, "/ws"] } : {},
        ),
        stderr: "",
      };
    });

    const up = `exec file-system session up --json --server '127.0.0.1:7001' '/ws/${NS}'`;
    expect(scripts).toEqual([
      up,
      `sudo mkdir -p '/ws/${NS}' '/ws' && sudo chown "$(id -u):$(id -g)" '/ws/${NS}' '/ws'`,
      up,
    ]);
    expect(mounted).toEqual({ path: `'/ws/${NS}'` });
  });

  const up = "exec file-system session up x";
  test.each([
    [
      "no file-system",
      answered(127, "", "file-system: not found"),
      "put a current file-system",
    ],
    [
      "an old file-system",
      answered(1, "", "usage: file-system"),
      'knows "file-system session"',
    ],
    [
      "a file-system that says nothing",
      answered(0, "ok"),
      "put a current file-system",
    ],
    ["a killed exec", answered(null), "did not answer in time"],
    [
      "folders for root that it does not name",
      answered(6, `${sessionStdout(up)}{logout\n`),
      "file-system session up ended with 6",
    ],
    [
      "a bad call",
      answered(7, "", "file-system: bad --ack"),
      "file-system: bad --ack",
    ],
    [
      "a cut off mount",
      answered(5, sessionStdout(up, { error: "no answer" })),
      "nothing was run: /ws: no answer",
    ],
  ])("says why on %s", async (_name, shell, message) => {
    await expect(mount(shell)).rejects.toThrow(message);
  });
});

test("a sandbox that never answers does not hold its caller", async () => {
  jest.useFakeTimers();
  try {
    const ended = endSessions({
      shell: () => new Promise((): void => {}),
      root: "/ws",
    }).catch((error: Error) => error.message);
    jest.advanceTimersByTime(105_000);

    expect(await ended).toBe(
      "the workspace did not answer in time and may still finish, so try again: no answer within 105 s",
    );
  } finally {
    jest.useRealTimers();
  }
});

test("a save gets the time a burst takes on a slow line, a mount does not", async () => {
  const fileSystem = startFakeFileSystem();
  const scripts: string[] = [];
  const sessions = {
    shell: async (script: string): Promise<ShellResult> => {
      scripts.push(script.slice(script.indexOf("exec ")));

      return { exitCode: 0, stdout: sessionStdout(script), stderr: "" };
    },
    root: "/ws",
  };
  try {
    await mountWorkspace(sessions, {}, { namespace: NS }, "s");
    await flushSessions(sessions);
    await endSessions(sessions);
    await clearSessions(sessions);
  } finally {
    fileSystem.stop();
  }

  const save = "--timeout 90 --json --all '/ws'";
  expect(scripts[0]).not.toContain("--timeout");
  expect(scripts.slice(1)).toEqual([
    `exec file-system session flush ${save}`,
    `exec file-system session down --stop-users 10 ${save}`,
    `exec file-system session down --clear ${save}`,
  ]);
});

test("a snapshot the binary refuses is the caller's to solve, not a fault of the server", async () => {
  const refused = clearSessions({
    shell: answered(7, "", "file-system: cannot read /ws/a"),
    root: "/ws",
  });
  await expect(refused).rejects.toMatchObject({
    data: { code: "conflict", message: "file-system: cannot read /ws/a" },
  });
});

test("nothing is cleared for a snapshot while a mount is in use", async () => {
  const script = "exec file-system session down x";
  await expect(
    clearSessions({
      shell: answered(4, sessionStdout(script, { error: "in use by node" })),
      root: "/ws",
    }),
  ).rejects.toThrow("Nothing was captured: /ws: in use by node");
});

test("a sandbox without file-system has nothing to end, and a command runs only through file-system", async () => {
  const bin = mkdtempSync(join(tmpdir(), "file-system-session-"));
  const shell: SandboxShell = async (script) => {
    const ran = Bun.spawnSync(["/bin/bash", "-c", script], {
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: "/home/me" },
      stdout: "pipe",
      stderr: "pipe",
    });

    return {
      exitCode: ran.exitCode,
      stdout: ran.stdout.toString(),
      stderr: ran.stderr.toString(),
    };
  };
  try {
    expect(await endSessions({ shell: shell, root: "/ws" })).toEqual({
      exitCode: 0,
      output: "",
    });
    const root = join(bin, "it's ws");
    mkdirSync(join(root, "a/b/c/.d.file-system"), { recursive: true });
    await expect(endSessions({ shell: shell, root: root })).rejects.toThrow(
      "put a current file-system",
    );

    writeFileSync(
      join(bin, "file-system"),
      '#!/bin/bash\necho "$1 $2 in $3"; shift 4; exec "$@"\n',
      { mode: 0o755 },
    );
    const code = `echo "it's $((1 + 1))"`;
    expect((await shell(inWorkspace('"$HOME/w"', code))).stdout).toBe(
      "session exec in /home/me/w\nit's 2\n",
    );
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test("a command runs in the workspace its sandbox was made for, whatever the key looks like", () => {
  expect(workspacePoint("/ws", { reservationKey: NS })).toBe(`'/ws/${NS}'`);
  expect(workspacePoint(undefined, { reservationKey: NS })).toBeUndefined();
});

describe("commands and a capture of one sandbox", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  test("wait for each other, also after a capture that failed", async () => {
    const order: string[] = [];
    const step = async (name: string): Promise<void> => {
      order.push(`${name} starts`);
      await Bun.sleep(5);
      order.push(`${name} ends`);
    };
    const running = inSandbox("sbx-order", () => step("command"));
    const captured = closeSandbox("sbx-order", async () => {
      await step("capture");
      throw new Error("the capture failed");
    });
    const second = closeSandbox("sbx-order", () => step("second capture"));
    const late = inSandbox("sbx-order", () => step("late command"));
    await inSandbox("sbx-other", () => step("other"));
    await expect(captured).rejects.toThrow("the capture failed");
    await Promise.all([running, second, late]);

    const mine = order.filter((entry) => !entry.startsWith("other"));
    expect(mine.map((entry) => entry.replace(/ (starts|ends)$/, ""))).toEqual(
      mine.flatMap((entry, index) =>
        index % 2 === 0
          ? Array(2).fill(entry.replace(/ (starts|ends)$/, ""))
          : [],
      ),
    );
    expect(mine.slice(0, 4)).toEqual([
      "command starts",
      "command ends",
      "capture starts",
      "capture ends",
    ]);
  });

  test("a snapshot the command itself asked for is refused, and the command goes on", async () => {
    jest.useFakeTimers();
    let nested = "";
    const command = inSandbox("sbx-nested", async () => {
      const snapshot = closeSandbox("sbx-nested", async () => "copied").catch(
        (error: Error) => error.message,
      );
      jest.advanceTimersByTime(30_000);
      nested = await snapshot;

      return "done";
    });

    expect(await command).toBe("done");
    expect(nested).toContain("A command still runs in this sandbox");
    expect(await closeSandbox("sbx-nested", async () => "copied")).toBe(
      "copied",
    );
  });

  test("a release stops what runs, then deletes", async () => {
    const stopped = Promise.withResolvers<void>();
    const order: string[] = [];
    const command = inSandbox("sbx-release", async () => {
      await stopped.promise;
      order.push("command ended");
    });
    await closeSandbox(
      "sbx-release",
      async () => {
        order.push("deleted");
      },
      async () => stopped.resolve(),
    );
    await command;

    expect(order).toEqual(["command ended", "deleted"]);
  });
});

describe("a copy of a sandbox's disk", () => {
  let fileSystem: FakeFileSystem;
  const steps: string[] = [];
  const sessions = {
    shell: async (script: string): Promise<ShellResult> => {
      steps.push(script.includes("down --clear") ? "clear" : "up");

      return { exitCode: 0, stdout: sessionStdout(script), stderr: "" };
    },
    root: "/ws",
  };
  const copy = (
    workspace: string | undefined,
    capture = async (): Promise<string> => {
      steps.push("copy");

      return "image-1";
    },
  ): Promise<string> =>
    captureSandbox(
      "sbx-copy",
      workspace,
      async () => sessions,
      capture,
      async (image) => {
        steps.push(`drop ${image}`);
      },
    );
  const endedBefore = (): number | undefined =>
    fileSystem.settings.get(NS)?.subBefore?.["sbx-copy"];

  beforeEach(() => {
    steps.length = 0;
    fileSystem = startFakeFileSystem();
    fileSystem.disks.set(NS, new Map());
  });
  afterEach(() => {
    fileSystem.stop();
  });

  test("ends a token another pod's command got while the disk was copied, and only that session's", async () => {
    let issued = 0;
    const image = await copy(NS, async () => {
      await mountWorkspace(sessions, {}, { namespace: NS }, "sbx-copy");
      issued = Date.now();

      return "image-1";
    });

    expect(image).toBe("image-1");
    expect(steps).toEqual(["clear", "up"]);
    expect(endedBefore()).toBeGreaterThan(issued);
    expect(fileSystem.settings.get(NS)?.revokedSubs).toEqual([]);
    // Past the cut: the next command's token is a good one.
    expect(Date.now()).toBeGreaterThanOrEqual(endedBefore()!);
  });

  test("is dropped when those tokens could not be ended", async () => {
    fileSystem.before = (_method, path) =>
      path.endsWith("/revoke")
        ? new Response("away", { status: 503 })
        : undefined;

    await expect(copy(NS)).rejects.toThrow("Nothing was captured");
    expect(steps).toEqual(["clear", "copy", "drop image-1"]);
  });

  test("of one without a workspace asks the file server nothing", async () => {
    await copy(undefined);
    await copy("reservation-1");

    expect(fileSystem.requests).toEqual([]);
  });
});

test("a notice of files a full disk refused says the workspace is full, once", () => {
  const told = (text: string): string =>
    tellNotice({ notice: { mount: "", id: 1, text: text } });

  for (const reason of ["the disk is over its limit", "Disk quota exceeded"])
    expect(told(`not saved: big.bin (${reason})`)).toBe(
      `About this workspace, from before this command: not saved: big.bin (${reason})\nThe workspace is full: delete files to write more\n`,
    );
  expect(told("the mount was killed")).not.toContain("full");
  // Said by the command's own status already, in its case.
  const status =
    "Disk quota exceeded\n[exit code 1; the workspace is full, delete files to write more]";
  expect(withFullNote(status)).toBe(status);
});
