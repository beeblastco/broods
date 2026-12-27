import { beforeEach, expect, test, vi } from "vitest";
import {
  copyS3Object,
  findS3Object,
  readS3Bytes,
  type S3ObjectInfo,
} from "../model/s3";
import { renameWorkspacePath } from "../model/workspaceFs";
import { workspaceNamespace } from "../model/workspaceRules";

const objects = vi.hoisted(() => new Map<string, string>());
const heads = vi.hoisted(
  () =>
    new Map<
      string,
      {
        ContentEncoding?: string;
        ContentType?: string;
        Metadata?: Record<string, string>;
      }
    >(),
);
const clock = vi.hoisted(() => ({ lastModified: "" }));
let writesLeft = Infinity;
// How S3 ends the ETag of a multipart upload, as every file a sandbox writes is; a copy has none.
const MULTIPART = "-1";
const HUGE = "huge";
const OVER_COPY_LIMIT = "over";
const SIZES = vi.hoisted((): Record<string, number> => ({
  huge: 2 ** 30,
  over: 5 * 2 ** 30 + 1,
}));

const info = vi.hoisted(() => (key: string): S3ObjectInfo => {
  const etag = objects.get(key) ?? "";

  return {
    key: key,
    etag: etag,
    lastModified: clock.lastModified,
    size: SIZES[etag.slice(0, 4)] ?? etag.replace("-1", "").length,
  };
});

vi.mock("../model/s3", async (importOriginal) => ({
  forEachS3: (await importOriginal<typeof import("../model/s3")>()).forEachS3,
  copyS3Object: vi.fn(
    async (_from: string, source: string, _to: string, key: string) => {
      spendWrite();
      objects.set(key, (objects.get(source) ?? "missing").replace("-1", ""));
    },
  ),
  deleteS3Object: vi.fn(async (_bucket: string, key: string) => {
    spendWrite();
    objects.delete(key);
  }),
  ensureS3DirectoryMarkers: vi.fn(),
  listS3Prefix: vi.fn(async (_bucket: string, prefix: string) =>
    [...objects.keys()]
      .filter((key) => key.startsWith(prefix))
      .sort()
      .map(info),
  ),
  findS3Object: vi.fn(async (_bucket: string, key: string) =>
    objects.has(key) ? info(key) : null,
  ),
  headS3Object: vi.fn(async (_bucket: string, key: string) =>
    objects.has(key) ? (heads.get(key) ?? {}) : null,
  ),
  readS3Bytes: vi.fn(async (_bucket: string, key: string) =>
    new TextEncoder().encode(objects.get(key)?.replace("-1", "")),
  ),
}));

const REF = { accountId: "account_a", workspaceId: "workspace_a" };
const ROOT = `${await workspaceNamespace(REF.accountId, REF.workspaceId)}/`;

beforeEach(() => {
  vi.stubEnv("FILESYSTEM_BUCKET_NAME", "managed-workspace-bucket");
  objects.clear();
  heads.clear();
  clock.lastModified = "before";
  vi.mocked(readS3Bytes).mockClear();
});

test.each<{
  name: string;
  files: Record<string, string>;
  move: [string, string];
  message: string;
}>([
  {
    name: "a file onto a file",
    files: { "x.txt": "new", "y.txt": "old" },
    move: ["x.txt", "y.txt"],
    message: "y.txt already exists",
  },
  {
    name: "a file onto a folder",
    files: { x: "file", "b/y.txt": "old" },
    move: ["x", "b"],
    message: "b already exists",
  },
  {
    name: "a folder onto a file",
    files: { "a/x.txt": "new", b: "old" },
    move: ["a", "b"],
    message: "b already exists",
  },
  {
    name: "a folder into one that holds the same file",
    files: { "a/x.txt": "new", "b/x.txt": "old", "b/z.txt": "other" },
    move: ["a", "b"],
    message: "b/x.txt already exists",
  },
  {
    name: "a folder into one where its file is a folder",
    files: { "a/x": "file", "b/x/y.txt": "old" },
    move: ["a", "b"],
    message: "b/x already exists",
  },
  {
    name: "a folder into one where its folder is a file",
    files: { "a/x/": "", "a/x/y.txt": "new", "b/x": "old" },
    move: ["a", "b"],
    message: "b/x already exists",
  },
  {
    name: "a folder up while it holds a folder of its own name",
    files: { "a/b/x.txt": "outer", "a/b/b/y.txt": "inner" },
    move: ["a/b", "a"],
    message: "Rename a/b/b first",
  },
  {
    name: "a file into a folder whose name is a file",
    files: { "x.txt": "new", notes: "old" },
    move: ["x.txt", "notes/x.txt"],
    message: "notes already exists",
  },
  {
    name: "a folder two levels below a file",
    files: { "a/x.txt": "new", b: "old" },
    move: ["a", "b/c/d"],
    message: "b already exists",
  },
  {
    name: "the only file of a folder onto its name, while the folder's marker is there",
    files: { "a/": "", "a/b": "file" },
    move: ["a/b", "a"],
    message: "a already exists",
  },
  {
    name: "a file onto another of the same length",
    files: { x: "one", y: "two" },
    move: ["x", "y"],
    message: "y already exists",
  },
  {
    name: "a file whose name ends in a slash onto another",
    files: { "a/": "one", "a/x.txt": "x", "b/": "two" },
    move: ["a", "b"],
    message: "b/ already exists",
  },
])("moving $name is refused and changes nothing", async (row) => {
  fill(row.files);

  await expect(
    renameWorkspacePath(REF, row.move[0], row.move[1]),
  ).rejects.toMatchObject({
    data: { code: "conflict", message: expect.stringContaining(row.message) },
  });

  expect(files()).toEqual(row.files);
});

test("a folder with a file over the copy limit is refused before anything moves", async () => {
  const before = { "a/x.txt": "x", "a/y.bin": OVER_COPY_LIMIT };
  fill(before);

  await expect(renameWorkspacePath(REF, "a", "b")).rejects.toThrow(
    "a/y.bin is over 5 GiB",
  );

  expect(files()).toEqual(before);
});

test("a folder is refused before anything moves when a new path is too long to store", async () => {
  // Two bytes each in UTF-8, so the character count alone looks short enough.
  const name = "é".repeat((1024 - ROOT.length - "a/".length) / 2);
  const before = { "a/1.txt": "x", [`a/${name}`]: "y" };
  fill(before);

  await expect(renameWorkspacePath(REF, "a", "long")).rejects.toThrow(
    `a/${name} would get a path over 1024 bytes`,
  );

  expect(files()).toEqual(before);
});

test("a new path that is too long itself is refused before any lookup", async () => {
  fill({ x: "x" });
  vi.mocked(findS3Object).mockClear();

  await expect(
    renameWorkspacePath(REF, "x", "a/".repeat(10_000) + "x"),
  ).rejects.toThrow("The new path is over 1024 bytes");

  expect(findS3Object).not.toHaveBeenCalled();
});

test("an empty file whose mode changes during the move stops it", async () => {
  fill({ "a/a.txt": "x", "a/run.sh": "", "b/run.sh": "" });
  vi.mocked(copyS3Object).mockImplementationOnce(async () => {
    heads.set(`${ROOT}a/run.sh`, { Metadata: { "file-permissions": "755" } });
  });

  await expect(renameWorkspacePath(REF, "a", "b")).rejects.toThrow(
    "a/run.sh or its copy changed during the move",
  );
});

test("a file moves within a folder that shares its name with a file", async () => {
  fill({ a: "file", "a/x.txt": "x" });

  await renameWorkspacePath(REF, "a/x.txt", "a/y.txt");

  expect(files()).toEqual({ a: "file", "a/y.txt": "x" });
});

test("a file too large to read twice is refused when its ETag differs", async () => {
  fill({ x: `${HUGE}${MULTIPART}`, y: HUGE });

  await expect(renameWorkspacePath(REF, "x", "y")).rejects.toThrow(
    "y already exists with the same size, maybe from a move that was cut off",
  );

  expect(readS3Bytes).not.toHaveBeenCalled();
});

test.each([
  { name: "to a new name", from: "a", to: "b", etag: "" },
  { name: "up onto its parent", from: "c/a", to: "c", etag: "" },
  { name: "of sandbox files", from: "a", to: "b", etag: MULTIPART },
])("a folder move $name cut off halfway can be run again", async (row) => {
  const names = ["x.txt", "y/z.txt", "z.txt"];
  for (let cut = 0; cut < names.length * 2; cut += 1) {
    objects.clear();
    fill(
      Object.fromEntries(
        names.map((name) => [`${row.from}/${name}`, `${name}${row.etag}`]),
      ),
    );
    writesLeft = cut;

    await expect(renameWorkspacePath(REF, row.from, row.to)).rejects.toThrow(
      "cut off",
    );
    writesLeft = Infinity;
    await renameWorkspacePath(REF, row.from, row.to);

    expect(files()).toEqual(
      Object.fromEntries(names.map((name) => [`${row.to}/${name}`, name])),
    );
  }
});

test.each([
  { file: "y.txt", edited: "a/y.txt" },
  { file: "y.txt", edited: "b/y.txt" },
  { file: "z/", edited: "a/z/" },
])(
  "an equal $file is kept when $edited is edited during the move",
  async ({ file, edited }) => {
    const body = file.endsWith("/") ? "" : "y";
    // 16 files move at a time, so the one after them is looked up after the edit.
    for (let index = 0; index < 16; index += 1)
      fill({ [`a/x${index}.txt`]: "x" });
    fill({ [`a/${file}`]: body, [`b/${file}`]: body });
    vi.mocked(copyS3Object).mockImplementationOnce(async () => {
      fill({ [edited]: "edited" });
    });

    await expect(renameWorkspacePath(REF, "a", "b")).rejects.toThrow(
      `a/${file} or its copy changed during the move`,
    );

    expect(files()).toMatchObject({ [`a/${file}`]: expect.any(String) });
    expect(files()[edited]).toBe("edited");
  },
);

test("a move names the file to look at, not another file's passing error", async () => {
  fill({ "a/1.txt": "1", "a/y.txt": "y", "b/y.txt": "y" });
  vi.mocked(copyS3Object).mockImplementationOnce(async () => {
    fill({ "b/y.txt": "edited" });
    throw new Error("SlowDown");
  });

  await expect(renameWorkspacePath(REF, "a", "b")).rejects.toThrow(
    "a/y.txt or its copy changed during the move",
  );
});

test("an upload that rewrites a folder marker during the move does not stop it", async () => {
  fill({ "a/x.txt": "x", "a/z/": "", "b/z/": "" });
  vi.mocked(copyS3Object).mockImplementationOnce(async () => {
    fill({ "b/x.txt": "x", "b/z/new.txt": "new" });
    clock.lastModified = "after";
  });

  await renameWorkspacePath(REF, "a", "b");

  expect(files()).toEqual({ "b/x.txt": "x", "b/z/": "", "b/z/new.txt": "new" });
});

test("a file already copied is only deleted, and not read when its ETag says so", async () => {
  fill({ x: "same", y: "same" });

  await renameWorkspacePath(REF, "x", "y");

  expect(files()).toEqual({ y: "same" });
  expect(readS3Bytes).not.toHaveBeenCalled();
});

test.each([
  ["mode", { Metadata: { "file-permissions": "0100777" } }],
  ["content type", { ContentType: "text/html" }],
  ["content encoding", { ContentEncoding: "gzip" }],
])(
  "a file is not dropped for an equal one with another %s",
  async (_name, head) => {
    fill({ "run.sh": "same", "backup.sh": "same" });
    heads.set(`${ROOT}run.sh`, head);

    await expect(
      renameWorkspacePath(REF, "run.sh", "backup.sh"),
    ).rejects.toMatchObject({
      data: {
        code: "conflict",
        message: expect.stringContaining("backup.sh already exists"),
      },
    });

    expect(files()).toEqual({ "run.sh": "same", "backup.sh": "same" });
  },
);

test("an equal copy with another ETag is read once, before the move", async () => {
  fill({ "a/x.txt": `same${MULTIPART}`, "b/x.txt": "same" });

  await renameWorkspacePath(REF, "a", "b");

  expect(files()).toEqual({ "b/x.txt": "same" });
  expect(readS3Bytes).toHaveBeenCalledTimes(2);
});

test("a folder can move up onto a name that a file beside it also has", async () => {
  fill({ a: "file", "a/": "", "a/b/": "", "a/b/x.txt": "x" });

  await renameWorkspacePath(REF, "a/b", "a");

  expect(files()).toEqual({ a: "file", "a/": "", "a/x.txt": "x" });
});

test("a file can take the name of the folder it leaves empty", async () => {
  fill({ "a/b": "file" });

  await renameWorkspacePath(REF, "a/b", "a");

  expect(files()).toEqual({ a: "file" });
});

test("a folder joins one that holds other files", async () => {
  fill({
    "a/": "",
    "a/x.txt": "x",
    "b/": "own marker",
    "b/y.txt": "y",
    "b-2/x.txt": "z",
  });

  expect(await renameWorkspacePath(REF, "a", "b")).toBe(2);

  expect(files()).toEqual({
    "b/": "own marker",
    "b/x.txt": "x",
    "b/y.txt": "y",
    "b-2/x.txt": "z",
  });
});

function files(): Record<string, string> {
  return Object.fromEntries(
    [...objects].map(([key, body]) => [key.slice(ROOT.length), body]),
  );
}

function spendWrite(): void {
  if (writesLeft === 0) throw new Error("cut off");
  writesLeft -= 1;
}

function fill(entries: Record<string, string>): void {
  for (const [path, body] of Object.entries(entries))
    objects.set(`${ROOT}${path}`, body);
}
