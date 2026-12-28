import {
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  deleteWorkspacePath,
  readWorkspaceFile,
  renameWorkspacePath,
} from "../model/workspaceFs";
import { workspaceNamespace } from "../model/workspaceRules";

// The role may list only under a prefix, so a missing key answers 403, not 404.
const { bucket, mockSend } = vi.hoisted(() => {
  const bucket = new Map<string, Uint8Array>();
  const read = (key: string | undefined): Uint8Array => {
    const bytes = bucket.get(key ?? "");
    if (bytes) return bytes;
    throw Object.assign(new Error("Forbidden"), {
      name: "403",
      $metadata: { httpStatusCode: 403 },
    });
  };
  const etag = (bytes: Uint8Array | undefined): string =>
    `"etag-${Buffer.from(bytes ?? []).toString("hex")}"`;
  const mockSend = vi.fn(async (command: object): Promise<object> => {
    if (command instanceof ListObjectsV2Command) {
      const { Prefix = "", MaxKeys } = command.input;
      const keys = [...bucket.keys()].filter((key) => key.startsWith(Prefix));

      return {
        Contents: keys
          .sort()
          .slice(0, MaxKeys)
          .map((key) => ({
            Key: key,
            Size: bucket.get(key)?.byteLength,
            ETag: etag(bucket.get(key)),
          })),
      };
    }
    if (command instanceof CopyObjectCommand) {
      const { CopySource = "", Key = "" } = command.input;
      const from = CopySource.slice(CopySource.indexOf("/") + 1);
      bucket.set(Key, read(decodeURIComponent(from)));
    } else if (command instanceof PutObjectCommand)
      bucket.set(command.input.Key ?? "", new Uint8Array());
    else if (command instanceof DeleteObjectCommand)
      bucket.delete(command.input.Key ?? "");
    else if (command instanceof DeleteObjectsCommand)
      for (const { Key = "" } of command.input.Delete?.Objects ?? [])
        bucket.delete(Key);
    else if (
      command instanceof GetObjectCommand ||
      command instanceof HeadObjectCommand
    ) {
      const bytes = read(command.input.Key);

      return {
        ContentLength: bytes.byteLength,
        ETag: etag(bytes),
        Body: { transformToByteArray: async () => bytes },
      };
    }

    return {};
  });

  return { bucket: bucket, mockSend: mockSend };
});

vi.mock("../model/aws", () => ({
  assumeScopedS3Credentials: vi.fn(async () => ({
    accessKeyId: "AKIA_TEST",
    secretAccessKey: "secret",
    sessionToken: "token",
  })),
  s3Client: vi.fn(async () => ({ send: mockSend })),
}));

const REF = { accountId: "account_a", workspaceId: "workspace_a" };

const send = mockSend.getMockImplementation()!;

beforeEach(() => {
  mockSend.mockImplementation(send);
  vi.stubEnv("FILESYSTEM_BUCKET_NAME", "managed-workspace-bucket");
  bucket.clear();
  mockSend.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

test("reads a file under the workspace's own namespace as text", async () => {
  const namespace = await workspaceNamespace("account_a", "workspace_a");
  bucket.set(`${namespace}/docs/guide.md`, new TextEncoder().encode("# Guide"));

  expect(await readWorkspaceFile(REF, "docs/guide.md")).toBe("# Guide");
});

test("a move in a customer bucket writes no folder above its own prefix", async () => {
  bucket.set("team/support/a.txt", new Uint8Array(1));

  await renameWorkspacePath(
    {
      ...REF,
      externalId: "external_a",
      storage: {
        provider: "s3",
        bucket: "customer-bucket",
        prefix: "team/support",
        auth: {
          type: "assumeRole",
          roleArn: "arn:aws:iam::111122223333:role/broods",
        },
      },
    },
    "a.txt",
    "docs/a.txt",
  );

  expect([...bucket.keys()].sort()).toEqual([
    "team/support/",
    "team/support/docs/",
    "team/support/docs/a.txt",
  ]);
});

test("a folder moves 16 files at a time and writes each marker once", async () => {
  const root = await fillFolder(40);
  const link = slowLink();

  expect(await renameWorkspacePath(REF, "src", "lib")).toBe(40);

  expect(link.peak()).toBe(16);
  expect(
    mockSend.mock.calls.filter(
      ([command]) => command instanceof PutObjectCommand,
    ),
  ).toHaveLength(4);
  expect([...bucket.keys()].filter((key) => key.includes("/src/"))).toEqual([]);
  expect(bucket.get(`${root}lib/d1/f39`)).toEqual(new Uint8Array([39]));
});

test("a refused copy stops the move with no call running, and a second try finishes it", async () => {
  const root = await fillFolder(120);
  const link = slowLink(`${root}lib/d0/f4`);

  await expect(renameWorkspacePath(REF, "src", "lib")).rejects.toThrow(
    "AccessDenied",
  );
  expect(link.running()).toBe(0);
  const files = [...bucket].filter(([key]) => !key.endsWith("/"));
  expect(new Set(files.map(([, bytes]) => bytes[0])).size).toBe(120);
  expect(bucket.has(`${root}src/d0/f4`)).toBe(true);
  expect(
    [...bucket.keys()].filter((key) => key.includes("/src/")).length,
  ).toBeGreaterThan(60);

  slowLink();
  await renameWorkspacePath(REF, "src", "lib");
  expect([...bucket.keys()].filter((key) => key.includes("/src/"))).toEqual([]);
  expect(bucket.get(`${root}lib/d0/f4`)).toEqual(new Uint8Array([4]));
});

test("a moved folder marker keeps its content while files move into that folder", async () => {
  const root = await fillFolder(40);
  bucket.set(`${root}src/d1/`, new Uint8Array([99]));
  slowLink();

  await renameWorkspacePath(REF, "src", "lib");

  expect(bucket.get(`${root}lib/d1/`)).toEqual(new Uint8Array([99]));
});

test("a file stays when its equal copy is gone and a missing key answers 403", async () => {
  const root = `${await workspaceNamespace("account_a", "workspace_a")}/`;
  // 16 files move at a time, so the one after them is looked up after the first copies.
  for (let index = 0; index < 16; index += 1)
    bucket.set(`${root}a/x${index}`, new Uint8Array(1));
  for (const path of ["a/y", "b/y"])
    bucket.set(`${root}${path}`, new Uint8Array(1));
  mockSend.mockImplementation(async (command) => {
    if (command instanceof CopyObjectCommand) bucket.delete(`${root}b/y`);

    return send(command);
  });

  await expect(renameWorkspacePath(REF, "a", "b")).rejects.toThrow("Forbidden");

  expect(bucket.has(`${root}a/y`)).toBe(true);
});

test("a move to a path of 400 folders looks them up a few at a time", async () => {
  const root = `${await workspaceNamespace("account_a", "workspace_a")}/`;
  bucket.set(`${root}x.txt`, new Uint8Array(1));
  const link = slowLink();

  await renameWorkspacePath(REF, "x.txt", `${"d/".repeat(400)}x.txt`);

  expect(link.peak()).toBe(16);
  expect(bucket.has(`${root}${"d/".repeat(400)}x.txt`)).toBe(true);
});

test("a refused last look at a copy leaves no look at its original running", async () => {
  const root = `${await workspaceNamespace("account_a", "workspace_a")}/`;
  for (const path of ["x", "y"])
    bucket.set(`${root}${path}`, new Uint8Array(1));
  let looks = 0;
  let running = 0;
  mockSend.mockImplementation(async (command) => {
    if (!(command instanceof HeadObjectCommand)) return send(command);
    looks += 1;
    // The first two looks compare the files before the move starts.
    if (looks > 2 && command.input.Key === `${root}y`)
      throw new Error("AccessDenied");
    running += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    running -= 1;

    return send(command);
  });

  await expect(renameWorkspacePath(REF, "x", "y")).rejects.toThrow(
    "AccessDenied",
  );

  expect(running).toBe(0);
  expect(bucket.has(`${root}x`)).toBe(true);
});

test("no lookup runs or starts after a refused one has ended the move", async () => {
  const root = `${await workspaceNamespace("account_a", "workspace_a")}/`;
  bucket.set(`${root}x.txt`, new Uint8Array(1));
  let running = 0;
  mockSend.mockImplementation(async (command) => {
    if (
      command instanceof ListObjectsV2Command &&
      command.input.Prefix === `${root}x.txt`
    )
      throw new Error("Forbidden");
    running += 1;
    await new Promise((resolve) => setTimeout(resolve, 1));
    running -= 1;

    return send(command);
  });

  await expect(
    renameWorkspacePath(REF, "x.txt", `${"d/".repeat(400)}x.txt`),
  ).rejects.toThrow("Forbidden");

  expect(running).toBe(0);
  const calls = mockSend.mock.calls.length;
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(mockSend).toHaveBeenCalledTimes(calls);
});

test("a file of unknown size is not downloaded", async () => {
  mockSend.mockImplementation(async (command) =>
    command instanceof ListObjectsV2Command
      ? { Contents: [{ Key: command.input.Prefix }] }
      : send(command),
  );

  await expect(readWorkspaceFile(REF, "x.txt")).rejects.toThrow("over 512 KiB");
});

test("a missing file is a client error, not a crash", async () => {
  const namespace = await workspaceNamespace("account_a", "workspace_a");
  bucket.set(`${namespace}/gone.txt.bak`, new Uint8Array(1));

  await expect(readWorkspaceFile(REF, "gone.txt")).rejects.toThrow(
    "Workspace file not found",
  );
});

test("a file over the upload limit is refused before it is downloaded", async () => {
  const namespace = await workspaceNamespace("account_a", "workspace_a");
  bucket.set(`${namespace}/big.log`, new Uint8Array(512 * 1024 + 1));

  await expect(readWorkspaceFile(REF, "big.log")).rejects.toThrow(
    "cannot be previewed",
  );
  expect(
    mockSend.mock.calls.some(
      ([command]) => command instanceof GetObjectCommand,
    ),
  ).toBe(false);
});

test("a file is renamed and deleted where a missing key answers 403", async () => {
  const namespace = await workspaceNamespace("account_a", "workspace_a");
  bucket.set(`${namespace}/a.txt`, new TextEncoder().encode("a"));

  await renameWorkspacePath(REF, "a.txt", "docs/b.txt");
  expect(await readWorkspaceFile(REF, "docs/b.txt")).toBe("a");
  await expect(readWorkspaceFile(REF, "a.txt")).rejects.toThrow("not found");

  expect(await deleteWorkspacePath(REF, "docs")).toBe(2);
});

test("a folder move writes no marker for a folder that has one or just got one", async () => {
  const root = `${await workspaceNamespace("account_a", "workspace_a")}/`;
  for (const path of ["a/", "a/x/1", "a/x/2", "a/y/1", "a/z/1", "b/y/"])
    bucket.set(`${root}${path}`, new Uint8Array());

  await renameWorkspacePath(REF, "a", "b");

  expect(
    mockSend.mock.calls.flatMap(([command]) =>
      command instanceof PutObjectCommand ? [command.input.Key] : [],
    ),
  ).toEqual([root, `${root}b/x/`, `${root}b/z/`]);
});

test("a move of a path with an empty folder name writes no marker over a file's name", async () => {
  const root = `${await workspaceNamespace("account_a", "workspace_a")}/`;
  for (const path of ["a//x/y.txt", "b/x"])
    bucket.set(`${root}${path}`, new Uint8Array(1));

  await renameWorkspacePath(REF, "a", "b");

  expect([...bucket.keys()].map((key) => key.slice(root.length))).toEqual([
    "b/x",
    "",
    "b/",
    "b//x/",
    "b//x/y.txt",
  ]);
});

test("a cut off move of a path with an empty folder name can be run again", async () => {
  const root = `${await workspaceNamespace("account_a", "workspace_a")}/`;
  for (const path of ["a//x.txt", "a//y.txt"])
    bucket.set(`${root}${path}`, new Uint8Array(1));
  mockSend.mockImplementation(async (command) => {
    if (command instanceof DeleteObjectCommand) throw new Error("cut off");

    return send(command);
  });

  await expect(renameWorkspacePath(REF, "a", "b")).rejects.toThrow("cut off");
  mockSend.mockImplementation(send);
  await renameWorkspacePath(REF, "a", "b");

  expect(
    [...bucket.keys()].map((key) => key.slice(root.length)).sort(),
  ).toEqual(["", "b/", "b//x.txt", "b//y.txt"]);
});

test("a move into a folder leaves what is stored under its marker's name", async () => {
  const root = `${await workspaceNamespace("account_a", "workspace_a")}/`;
  const kept = [root, `${root}notes/`, `${root}notes/deep/`];
  for (const key of kept) bucket.set(key, new TextEncoder().encode("content"));
  bucket.set(`${root}x.txt`, new Uint8Array(1));

  await renameWorkspacePath(REF, "x.txt", "notes/deep/y.txt");

  expect(kept.map((key) => bucket.get(key)?.byteLength)).toEqual([7, 7, 7]);
});

/** Files `f0`, `f1`, ... in the folders `src/d0` and `src/d1`, each with its number as content. */
async function fillFolder(files: number): Promise<string> {
  const root = `${await workspaceNamespace("account_a", "workspace_a")}/`;
  for (let index = 0; index < files; index += 1)
    bucket.set(`${root}src/d${index % 2}/f${index}`, new Uint8Array([index]));

  return root;
}

/** Lets each call take a moment, and refuses the copy to `refused`. */
function slowLink(refused?: string): {
  peak: () => number;
  running: () => number;
} {
  let running = 0;
  let peak = 0;
  mockSend.mockImplementation(async (command: object): Promise<object> => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, 1));
    running -= 1;
    if (command instanceof CopyObjectCommand && command.input.Key === refused)
      throw new Error("AccessDenied");

    return send(command);
  });

  return { peak: () => peak, running: () => running };
}
