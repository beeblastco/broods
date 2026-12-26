import { afterAll, beforeEach, expect, it } from "bun:test";
import { Bash, InMemoryFs, MountableFs } from "just-bash/browser";
import { FileSystemDisk } from "../../../packages/convex/model/file-system.ts";
import { RemoteFs } from "../src/remote-fs.ts";
import { fakeFileSystem, type FakeFileSystem } from "./fake-file-system.ts";

const DISK = "fs-test";
const TOKEN = "disk-token";
const MOUNT = "/workspace/fs-test";

let fileSystem: FakeFileSystem;
const server = Bun.serve({
  port: 0,
  fetch: (request): Promise<Response> => fileSystem.handle(request),
});

beforeEach((): void => {
  fileSystem = fakeFileSystem(DISK, TOKEN);
});

afterAll(async (): Promise<void> => {
  await server.stop(true);
});

it("writes through to the file server and reads what is already there", async (): Promise<void> => {
  fileSystem.write("notes/hello.txt", "from a mount\n");
  const result = await run(
    "cat notes/hello.txt > copy.txt && echo more >> copy.txt && mkdir -p out/deep && echo x > out/deep/x.txt && find . -type f | sort && ls",
  );

  expect(result).toEqual({
    stdout:
      "./copy.txt\n./notes/hello.txt\n./out/deep/x.txt\ncopy.txt\nnotes\nout\n",
    stderr: "",
    exitCode: 0,
  });
  expect(fileSystem.read("copy.txt")).toBe("from a mount\nmore\n");
  expect(fileSystem.read("out/deep/x.txt")).toBe("x\n");
});

it("moves, copies, removes and marks executable on the disk", async (): Promise<void> => {
  fileSystem.write("src/a.sh", "echo a\n");
  const result = await run(
    "cp -r src lib && mv lib/a.sh lib/b.sh && chmod +x lib/b.sh && rm -rf src && mkdir empty && ls -R",
  );

  expect(result.exitCode).toBe(0);
  expect(fileSystem.read("src/a.sh")).toBeNull();
  expect(fileSystem.read("lib/b.sh")).toBe("echo a\n");
  expect(fileSystem.mode("lib/b.sh")).toBe(0o777);
  expect(fileSystem.mode("empty")).not.toBeNull();
  expect(result.stdout).toContain("empty");
});

it("answers a shell's errors for what is not there", async (): Promise<void> => {
  fileSystem.write("dir/file.txt", "kept\n");
  const missing = await run("cat nope.txt");
  const noParent = await run("echo x > nowhere/x.txt");
  const notEmpty = await run("rmdir dir");

  expect(missing.exitCode).toBe(1);
  expect(missing.stderr).toContain("No such file");
  expect(noParent.exitCode).not.toBe(0);
  expect(notEmpty.exitCode).not.toBe(0);
  expect(fileSystem.read("dir/file.txt")).toBe("kept\n");
  expect(fileSystem.read("nowhere/x.txt")).toBeNull();
});

it("reads a file from the file server once per command and keeps scratch paths off it", async (): Promise<void> => {
  fileSystem.write("big.txt", "line\n");
  const result = await run(
    "cat big.txt big.txt > /tmp/twice && grep -c line /tmp/twice && echo scratch > /tmp/s",
  );

  expect(result.stdout).toBe("2\n");
  expect(
    fileSystem.calls.filter((call) => call === "GET file big.txt"),
  ).toHaveLength(1);
  expect(fileSystem.calls.some((call) => call.includes("tmp"))).toBe(false);
});

it("an append keeps what another writer appended after this command read the file", async (): Promise<void> => {
  fileSystem.write("log.txt", "base\n");
  const a = await RemoteFs.open(disk());
  const b = await RemoteFs.open(disk());

  expect(await a.readFile("/log.txt")).toBe("base\n");
  await b.appendFile("/log.txt", "B\n");
  await a.appendFile("/log.txt", "A\n");

  expect(fileSystem.read("log.txt")).toBe("base\nB\nA\n");
  expect(await a.readFile("/log.txt")).toBe("base\nB\nA\n");
});

it("a write of a file this command read fails, and keeps the other writer's change, when it changed since", async (): Promise<void> => {
  fileSystem.write("notes.txt", "base\n");
  const a = await RemoteFs.open(disk());
  const b = await RemoteFs.open(disk());

  expect(await a.readFile("/notes.txt")).toBe("base\n");
  await b.writeFile("/notes.txt", "from b\n");
  await expect(a.writeFile("/notes.txt", "from a\n")).rejects.toThrow(
    "changed since it was read",
  );
  expect(fileSystem.read("notes.txt")).toBe("from b\n");
  // Read again, the write goes through.
  expect(await a.readFile("/notes.txt")).toBe("from b\n");
  await a.writeFile("/notes.txt", "from a\n");
  expect(fileSystem.read("notes.txt")).toBe("from a\n");
});

it("chmod sends only the mode, so a write by another sandbox meanwhile stays", async (): Promise<void> => {
  fileSystem.write("run.sh", "old\n");
  const a = await RemoteFs.open(disk());
  await a.readFile("/run.sh");
  fileSystem.write("run.sh", "new\n");
  await a.chmod("/run.sh", 0o755);

  expect(fileSystem.read("run.sh")).toBe("new\n");
  expect(fileSystem.mode("run.sh")).toBe(0o777);
  expect(fileSystem.calls).not.toContain("PUT file run.sh");
});

it("rmdir fails, and deletes nothing, when another writer adds a file after it listed the folder", async (): Promise<void> => {
  expect((await run("mkdir d")).exitCode).toBe(0);
  fileSystem.afterCall = (call): void => {
    if (call === "GET files d") fileSystem.write("d/new", "theirs\n");
  };

  const result = await run("rmdir d");

  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("not empty");
  expect(fileSystem.read("d/new")).toBe("theirs\n");
  expect(fileSystem.calls).toContain("DELETE file d");
  expect(fileSystem.calls).not.toContain("DELETE file d/new");
});

it("a write keeps an existing file's mode and gives a new file the shared one", async (): Promise<void> => {
  fileSystem.write("secret.txt", "old\n", 0o600);

  const result = await run("echo new > secret.txt && echo made > fresh.txt");

  expect(result.exitCode).toBe(0);
  expect(fileSystem.read("secret.txt")).toBe("new\n");
  expect(fileSystem.mode("secret.txt")).toBe(0o600);
  expect(fileSystem.mode("fresh.txt")).toBe(0o666);
});

it("a write into a folder another disk owns fails as permission denied", async (): Promise<void> => {
  fileSystem.excluded = "agent/";

  const result = await run("mkdir -p agent && echo x > agent/mine.txt");

  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toLowerCase()).toContain("permission denied");
  expect(fileSystem.read("agent/mine.txt")).toBeNull();
});

it("a write to a workspace past its limit fails the command, saying the workspace is full", async (): Promise<void> => {
  fileSystem.full = true;

  await expect(run("echo x > big.txt")).rejects.toThrow(
    "The workspace is full",
  );
  expect(fileSystem.read("big.txt")).toBeNull();
});

async function run(
  script: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const fs = new MountableFs({
    base: new InMemoryFs(),
    mounts: [{ mountPoint: MOUNT, filesystem: await RemoteFs.open(disk()) }],
  });
  const bash = new Bash({ fs: fs, cwd: MOUNT });
  const { stdout, stderr, exitCode } = await bash.exec(script, {
    cwd: MOUNT,
    rawScript: true,
  });

  return { stdout: stdout, stderr: stderr, exitCode: exitCode };
}

function disk(): FileSystemDisk {
  return new FileSystemDisk({ url: server.url.origin, bearer: TOKEN }, DISK);
}
