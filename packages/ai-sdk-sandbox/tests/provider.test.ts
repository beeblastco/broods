import { describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HarnessCapabilityUnsupportedError,
  type HarnessV1NetworkPolicy,
} from "@ai-sdk/harness";
import type { Experimental_SandboxProcess } from "@ai-sdk/provider-utils";
import {
  createBroodsSandbox,
  type BroodsSandboxDriver,
  type BroodsSandboxDriverSession,
  type BroodsSandboxSpawnOptions,
  type BroodsSandboxWriteFileOptions,
} from "../src/index.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

describe("BroodsSandboxProvider", () => {
  test("maps create, bootstrap, network, and idempotent lifecycle operations", async () => {
    const calls: Array<{ operation: string; input?: unknown }> = [];
    let ports: ReadonlyArray<number> = [4_321];
    const session = fakeSession({
      get ports() {
        return ports;
      },
      runCommand: async function (options) {
        calls.push({ operation: "runCommand", input: options });

        return { exitCode: 0, stdout: "/workspace\n", stderr: "" };
      },
      writeFile: async function (options) {
        calls.push({ operation: "writeFile", input: options });
      },
      getPortUrl: async function (options) {
        calls.push({ operation: "getPortUrl", input: options });

        return `wss://sandbox.example.test:${options.port}`;
      },
      setNetworkPolicy: async function (policy) {
        calls.push({ operation: "setNetworkPolicy", input: policy });
      },
      setPorts: async function (nextPorts, options) {
        calls.push({
          operation: "setPorts",
          input: { ports: nextPorts, options: options },
        });
        ports = [...nextPorts];
      },
      stop: async function () {
        calls.push({ operation: "stop" });
      },
      destroy: async function () {
        calls.push({ operation: "destroy" });
      },
    });
    const driver: BroodsSandboxDriver = {
      createSession: async function (options) {
        calls.push({ operation: "createSession", input: options });

        return { session: session, isFirstCreate: true };
      },
    };
    const provider = createBroodsSandbox({
      driver: driver,
      providerId: "broods-test",
    });
    const signal = new AbortController().signal;

    const networkSession = await provider.createSession({
      sessionId: "session-1",
      identity: "bootstrap-v1",
      abortSignal: signal,
      onFirstCreate: async (restricted, options) => {
        expect(options.abortSignal).toBe(signal);
        expect("stop" in restricted).toBe(false);
        await restricted.writeTextFile({
          path: "/workspace/bootstrap.txt",
          content: "ready",
        });
        await restricted.run({
          command: "pwd",
          workingDirectory: "/workspace",
        });
      },
    });

    expect(provider.providerId).toBe("broods-test");
    expect(networkSession.id).toBe("sandbox-1");
    expect(networkSession.description).toBe("Fake Broods sandbox");
    expect(networkSession.defaultWorkingDirectory).toBe("/workspace");
    expect(networkSession.ports).toEqual([4_321]);

    const leasedSession = Object.create(networkSession, {
      ports: { value: [4_322], enumerable: true },
    }) as typeof networkSession;
    expect(leasedSession.defaultWorkingDirectory).toBe("/workspace");
    expect(leasedSession.ports).toEqual([4_322]);
    await expect(
      leasedSession.restricted().run({ command: "pwd" }),
    ).resolves.toEqual({
      exitCode: 0,
      stdout: "/workspace\n",
      stderr: "",
    });

    expect(calls[0]).toEqual({
      operation: "createSession",
      input: {
        sessionId: "session-1",
        identity: "bootstrap-v1",
        abortSignal: signal,
      },
    });
    expect(calls[1]?.operation).toBe("writeFile");
    expect(
      decoder.decode(
        (calls[1]?.input as BroodsSandboxWriteFileOptions).content,
      ),
    ).toBe("ready");
    expect(calls[2]).toEqual({
      operation: "runCommand",
      input: { command: "pwd", workingDirectory: "/workspace" },
    });

    await expect(
      networkSession.getPortEndpoint({ port: 4_321, protocol: "ws" }),
    ).resolves.toEqual({ url: "wss://sandbox.example.test:4321" });
    const policy: HarnessV1NetworkPolicy = {
      mode: "custom",
      allowedHosts: ["example.com"],
    };
    await networkSession.setNetworkPolicy?.(policy);
    await networkSession.setPorts?.([8_080], { abortSignal: signal });
    expect(networkSession.ports).toEqual([8_080]);

    await Promise.all([networkSession.stop(), networkSession.stop()]);
    await Promise.all([networkSession.destroy?.(), networkSession.destroy?.()]);
    expect(calls.filter((call) => call.operation === "stop")).toHaveLength(1);
    expect(calls.filter((call) => call.operation === "destroy")).toHaveLength(
      1,
    );
  });

  test("maps command, process, and file operations without changing driver failures", async () => {
    const writes: BroodsSandboxWriteFileOptions[] = [];
    const process = fakeProcess();
    const runFailure = new Error("command failed in driver");
    const session = fakeSession({
      runCommand: async function (options) {
        if (options.command === "fail") throw runFailure;

        return { exitCode: 7, stdout: "out", stderr: "err" };
      },
      spawnCommand: async function () {
        return process;
      },
      readFile: async function ({ path }) {
        return path === "/missing" ? null : encoder.encode("one\ntwo\nthree\n");
      },
      writeFile: async function (options) {
        writes.push(options);
      },
    });
    const provider = createBroodsSandbox({
      driver: {
        createSession: async () => ({ session: session, isFirstCreate: true }),
      },
    });
    const sandbox = await provider.createSession();

    expect(
      await sandbox.run({ command: "exit 7", env: { MODE: "test" } }),
    ).toEqual({
      exitCode: 7,
      stdout: "out",
      stderr: "err",
    });
    expect(
      await sandbox.spawn({
        command: "server",
        workingDirectory: "/workspace",
      }),
    ).toBe(process);
    expect(
      await sandbox.readTextFile({ path: "/file", startLine: 2, endLine: 3 }),
    ).toBe("two\nthree");
    expect(await sandbox.readBinaryFile({ path: "/missing" })).toBeNull();
    expect(await readStream(await sandbox.readFile({ path: "/file" }))).toBe(
      "one\ntwo\nthree\n",
    );

    await sandbox.writeBinaryFile({
      path: "/binary",
      content: new Uint8Array([1, 2, 3]),
    });
    await sandbox.writeFile({
      path: "/stream",
      content: byteStream("hello", " world"),
    });
    await sandbox.writeTextFile({ path: "/text", content: "héllo" });
    expect([...writes[0]!.content]).toEqual([1, 2, 3]);
    expect(decoder.decode(writes[1]!.content)).toBe("hello world");
    expect(decoder.decode(writes[2]!.content)).toBe("héllo");

    await expect(sandbox.run({ command: "fail" })).rejects.toBe(runFailure);
  });

  test("aborts a stalled stream write and cancels its reader", async () => {
    let cancelReason: unknown;
    let writes = 0;
    const session = fakeSession({
      writeFile: async function () {
        writes += 1;
      },
    });
    const provider = createBroodsSandbox({
      driver: {
        createSession: async () => ({ session: session, isFirstCreate: true }),
      },
    });
    const sandbox = await provider.createSession();
    const controller = new AbortController();
    const content = new ReadableStream<Uint8Array>({
      cancel: function (reason) {
        cancelReason = reason;

        return new Promise<void>(() => {});
      },
    });
    const failure = new DOMException("write cancelled", "AbortError");

    const write = sandbox.writeFile({
      path: "/stalled",
      content: content,
      abortSignal: controller.signal,
    });
    await Promise.resolve();
    controller.abort(failure);

    await expect(write).rejects.toBe(failure);
    expect(cancelReason).toBe(failure);
    expect(content.locked).toBe(false);
    expect(writes).toBe(0);
  });

  test("destroy escalates past an in-flight stop", async () => {
    let releaseStop: (() => void) | undefined;
    let stops = 0;
    let destroys = 0;
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    const session = fakeSession({
      stop: async function () {
        stops += 1;
        await stopGate;
      },
      destroy: async function () {
        destroys += 1;
      },
    });
    const provider = createBroodsSandbox({
      driver: {
        createSession: async () => ({ session: session, isFirstCreate: true }),
      },
    });
    const sandbox = await provider.createSession();

    const stopping = sandbox.stop();
    await Promise.resolve();
    const destroying = sandbox.destroy!();
    await Promise.resolve();
    await Promise.resolve();

    expect(stops).toBe(1);
    expect(destroys).toBe(1);
    releaseStop?.();
    await Promise.all([stopping, destroying]);
  });

  test("maps resume only when the injected driver supports it", async () => {
    const resumeCalls: unknown[] = [];
    const resumed = fakeSession({ id: "resumed-sandbox" });
    const provider = createBroodsSandbox({
      driver: {
        createSession: async () => ({
          session: fakeSession(),
          isFirstCreate: true,
        }),
        resumeSession: async function (options) {
          resumeCalls.push(options);

          return resumed;
        },
      },
    });

    expect(provider.resumeSession).toBeDefined();
    const session = await provider.resumeSession!({ sessionId: "session-2" });
    expect(session.id).toBe("resumed-sandbox");
    expect(resumeCalls).toEqual([{ sessionId: "session-2" }]);

    const createOnly = createBroodsSandbox({
      driver: {
        createSession: async () => ({
          session: fakeSession(),
          isFirstCreate: true,
        }),
      },
    });
    expect(createOnly.resumeSession).toBeUndefined();
  });

  test("does not repeat one-time setup for an initialized identity", async () => {
    let bootstraps = 0;
    const provider = createBroodsSandbox({
      driver: {
        createSession: async () => ({
          session: fakeSession(),
          isFirstCreate: false,
        }),
      },
    });

    await provider.createSession({
      identity: "bootstrap-v1",
      onFirstCreate: async () => {
        bootstraps += 1;
      },
    });

    expect(bootstraps).toBe(0);
  });

  test("cleans up a fresh sandbox when one-time setup fails", async () => {
    const setupFailure = new Error("bootstrap failed");
    let destroys = 0;
    const session = fakeSession({
      destroy: async function () {
        destroys += 1;
      },
    });
    const provider = createBroodsSandbox({
      driver: {
        createSession: async () => ({ session: session, isFirstCreate: true }),
      },
    });

    await expect(
      provider.createSession({
        onFirstCreate: async () => {
          throw setupFailure;
        },
      }),
    ).rejects.toBe(setupFailure);
    expect(destroys).toBe(1);
  });

  test("preserves setup and cleanup failures in an AggregateError", async () => {
    const setupFailure = new Error("bootstrap failed");
    const cleanupFailure = new Error("cleanup failed");
    const session = fakeSession({
      destroy: async function () {
        throw cleanupFailure;
      },
    });
    const provider = createBroodsSandbox({
      driver: {
        createSession: async () => ({ session: session, isFirstCreate: true }),
      },
    });

    const error = await provider
      .createSession({
        onFirstCreate: async () => {
          throw setupFailure;
        },
      })
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([
      setupFailure,
      cleanupFailure,
    ]);
    expect((error as Error).cause).toBe(setupFailure);
  });

  test("uses stop as cleanup fallback and reports unsupported port exposure", async () => {
    let stops = 0;
    const session = fakeSession({
      getPortUrl: undefined,
      destroy: undefined,
      stop: async function () {
        stops += 1;
      },
    });
    const provider = createBroodsSandbox({
      driver: {
        createSession: async () => ({ session: session, isFirstCreate: true }),
      },
      providerId: "broods-no-network",
    });
    const sandbox = await provider.createSession();

    await expect(
      sandbox.getPortEndpoint({ port: 3_000 }),
    ).rejects.toBeInstanceOf(HarnessCapabilityUnsupportedError);
    await Promise.all([
      sandbox.destroy?.(),
      sandbox.destroy?.(),
      sandbox.stop(),
    ]);
    expect(stops).toBe(1);
  });

  test("answers stat, listDirectory and deleteFile through POSIX sh, relative to the work dir", async () => {
    const root = await mkdtemp(join(tmpdir(), "broods-sandbox-"));
    try {
      await mkdir(join(root, "dir"));
      await writeFile(join(root, "dir", "a.txt"), "hello");
      await writeFile(join(root, "dir", ".hidden"), "");
      await writeFile(join(root, "dir", "two\nlines"), "");
      await symlink(join(root, "dir", "a.txt"), join(root, "dir", "link"));
      const sandbox = await shellSandbox(root);

      expect(await sandbox.stat({ path: "dir/a.txt" })).toEqual({
        type: "file",
        size: 5,
      });
      expect(await sandbox.stat({ path: join(root, "dir") })).toEqual({
        type: "directory",
        size: 0,
      });
      expect(await sandbox.stat({ path: "nope" })).toBeNull();
      const entries = await sandbox.listDirectory({ path: "dir" });
      expect(
        entries?.sort((left, right) => left.name.localeCompare(right.name)),
      ).toEqual([
        { name: ".hidden", type: "file" },
        { name: "a.txt", type: "file" },
        { name: "link", type: "symlink" },
        { name: "two\nlines", type: "file" },
      ]);
      expect(await sandbox.listDirectory({ path: "nope" })).toBeNull();
      await expect(
        sandbox.listDirectory({ path: "dir/a.txt" }),
      ).rejects.toThrow("not a directory");
      await expect(sandbox.deleteFile({ path: "dir" })).rejects.toThrow(
        "is a directory",
      );
      expect(await sandbox.deleteFile({ path: "dir/link" })).toBe(true);
      expect(await sandbox.stat({ path: "dir/a.txt" })).not.toBeNull();
      expect(await sandbox.deleteFile({ path: "dir/link" })).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("stat reports a file it cannot read, and fails loudly when stat itself fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "broods-sandbox-"));
    try {
      await writeFile(join(root, "locked.txt"), "hello");
      await chmod(join(root, "locked.txt"), 0o000);
      const sandbox = await shellSandbox(root);

      expect(await sandbox.stat({ path: "locked.txt" })).toEqual({
        type: "file",
        size: 5,
      });
      const failing = await createBroodsSandbox({
        driver: {
          createSession: async () => ({
            session: fakeSession({
              runCommand: async () => ({
                exitCode: 0,
                stdout: "file \n",
                stderr: "",
              }),
            }),
            isFirstCreate: true,
          }),
        },
      }).createSession();
      await expect(failing.stat({ path: "x" })).rejects.toThrow("stat");
    } finally {
      await chmod(join(root, "locked.txt"), 0o600).catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  });

  test("gives a harness-v2 process its stdin, stable id and real credential", async () => {
    const spawned: BroodsSandboxSpawnOptions[] = [];
    const sandbox = await createBroodsSandbox({
      driver: {
        createSession: async () => ({
          session: fakeSession({
            spawnCommand: async function (options) {
              spawned.push(options);

              return { ...fakeProcess(), stdin: new WritableStream() };
            },
          }),
          isFirstCreate: true,
        }),
      },
      harnessV2: { sandboxId: "reservation-1" },
    }).createSession();

    await sandbox.addRequestTransformations!([
      {
        match: {
          host: "api.example.test",
          headers: [
            {
              key: { exact: "Authorization" },
              value: { exact: "Bearer placeholder" },
            },
          ],
        },
        transform: { headers: { Authorization: "Bearer real-key" } },
      },
    ]);
    const process = await sandbox.restricted().spawn({
      command: "agent",
      env: { API_KEY: "placeholder", MODE: "chat" },
      stdin: true,
    });

    expect(sandbox.id).toBe("reservation-1");
    expect(process.stdin).toBeInstanceOf(WritableStream);
    expect(spawned).toEqual([
      {
        command: "agent",
        env: { API_KEY: "real-key", MODE: "chat" },
        stdin: true,
      },
    ]);
  });

  test("offers a harness-v1 adapter no credential brokering", async () => {
    const sandbox = await createBroodsSandbox({
      driver: {
        createSession: async () => ({
          session: fakeSession(),
          isFirstCreate: true,
        }),
      },
    }).createSession();

    expect(sandbox.addRequestTransformations).toBeUndefined();
    expect(sandbox.id).toBe("sandbox-1");
  });
});

function fakeSession(
  overrides: Partial<BroodsSandboxDriverSession> = {},
): BroodsSandboxDriverSession {
  const session: BroodsSandboxDriverSession = {
    id: "sandbox-1",
    description: "Fake Broods sandbox",
    defaultWorkingDirectory: "/workspace",
    ports: [],
    runCommand: async function () {
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    spawnCommand: async function () {
      return fakeProcess();
    },
    readFile: async function () {
      return null;
    },
    writeFile: async function () {},
    stop: async function () {},
    destroy: async function () {},
  };
  Object.defineProperties(session, Object.getOwnPropertyDescriptors(overrides));

  return session;
}

async function shellSandbox(
  root: string,
): ReturnType<ReturnType<typeof createBroodsSandbox>["createSession"]> {
  const session = fakeSession({
    defaultWorkingDirectory: root,
    runCommand: async function (options) {
      const child = Bun.spawn(["/bin/sh", "-c", options.command], {
        cwd: options.workingDirectory ?? root,
        env: { ...process.env, ...options.env },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);

      return { exitCode: exitCode, stdout: stdout, stderr: stderr };
    },
  });

  return await createBroodsSandbox({
    driver: {
      createSession: async () => ({ session: session, isFirstCreate: true }),
    },
  }).createSession();
}

function fakeProcess(): Experimental_SandboxProcess {
  return {
    pid: 123,
    stdout: byteStream("stdout"),
    stderr: byteStream("stderr"),
    wait: async function () {
      return { exitCode: 0 };
    },
    kill: async function () {},
  };
}

function byteStream(...chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start: function (controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function readStream(
  stream: ReadableStream<Uint8Array> | null,
): Promise<string | null> {
  if (stream === null) return null;
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const size = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return decoder.decode(bytes);
}
