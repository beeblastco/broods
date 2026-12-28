import { beforeEach, expect, test, vi } from "vitest";
import {
  copyS3Object,
  findS3Object,
  headS3Object,
  readS3Object,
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
        ContentLength?: number | undefined;
        ContentType?: string;
        ETag?: string;
        Metadata?: Record<string, string>;
      }
    >(),
);
const store = vi.hoisted(() => ({ lastModified: "", hasETags: true }));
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
  const body = objects.get(key) ?? "";

  return {
    key: key,
    ...(store.hasETags ? { etag: `etag-${body}` } : {}),
    lastModified: store.lastModified,
    size: SIZES[body.slice(0, 4)] ?? body.replace("-1", "").length,
  };
});

vi.mock("../model/s3", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model/s3")>()),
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
  headS3Object: vi.fn(async (_bucket: string, key: string) => {
    if (!objects.has(key)) return null;
    const { etag, size } = info(key);

    return {
      $metadata: {},
      ContentLength: size,
      ...(etag ? { ETag: `"${etag}"` } : {}),
      ...heads.get(key),
    };
  }),
  readS3Object: vi.fn(async (_bucket: string, key: string) => ({
    bytes: new TextEncoder().encode(objects.get(key)?.replace("-1", "")),
    etag: info(key).etag,
  })),
}));

// 16 files move at a time, so a file after these is looked up once the first of them is copied.
const FIRST_16 = Object.fromEntries(
  Array.from({ length: 16 }, (_, index) => [`a/x${index}.txt`, "x"]),
);
const REF = { accountId: "account_a", workspaceId: "workspace_a" };
const ROOT = `${await workspaceNamespace(REF.accountId, REF.workspaceId)}/`;

const head = vi.mocked(headS3Object).getMockImplementation()!;

beforeEach(() => {
  vi.mocked(headS3Object).mockImplementation(head);
  vi.stubEnv("FILESYSTEM_BUCKET_NAME", "managed-workspace-bucket");
  objects.clear();
  heads.clear();
  store.lastModified = "before";
  store.hasETags = true;
  vi.mocked(readS3Object).mockClear();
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

  expect(readS3Object).not.toHaveBeenCalled();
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
    fill(FIRST_16);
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
    fill({ "a/y.txt": "edited" });
    throw new Error("SlowDown");
  });

  await expect(renameWorkspacePath(REF, "a", "b")).rejects.toThrow(
    "a/y.txt or its copy changed during the move",
  );
});

test("an edit of the same length right before the last look at the original is kept", async () => {
  fill({ x: "old", y: "old" });
  const looks: string[] = [];
  vi.mocked(headS3Object).mockImplementation(async (bucket, key) => {
    // The first two looks compare the files before the move starts.
    if (looks.push(key) === 3) fill({ x: "new" });

    return head(bucket, key);
  });

  await expect(renameWorkspacePath(REF, "x", "y")).rejects.toThrow(
    "x or its copy changed during the move",
  );

  expect(looks.slice(2)).toEqual([`${ROOT}y`, `${ROOT}x`]);
  expect(files()).toEqual({ x: "new", y: "old" });
});

test("a change that was seen is told, also when the next look would fail", async () => {
  fill({ x: "old", y: "old" });
  let looks = 0;
  vi.mocked(headS3Object).mockImplementation(async (bucket, key) => {
    looks += 1;
    if (looks === 3) fill({ y: "new" });
    if (looks > 3) throw new Error("SlowDown");

    return head(bucket, key);
  });

  await expect(renameWorkspacePath(REF, "x", "y")).rejects.toThrow(
    "x or its copy changed during the move",
  );

  expect(files()).toEqual({ x: "old", y: "new" });
});

test("a file stays when its equal copy is deleted during the move", async () => {
  fill(FIRST_16);
  fill({ "a/y.txt": "y", "b/y.txt": "y" });
  vi.mocked(copyS3Object).mockImplementationOnce(async () => {
    objects.delete(`${ROOT}b/y.txt`);
  });

  await expect(renameWorkspacePath(REF, "a", "b")).rejects.toThrow(
    "a/y.txt or its copy changed during the move",
  );

  expect(files()).toMatchObject({ "a/y.txt": "y" });
});

test("a file is not dropped for an equal one in a store that sends no ETag", async () => {
  store.hasETags = false;
  fill({ x: "same", y: "same" });

  await expect(renameWorkspacePath(REF, "x", "y")).rejects.toThrow(
    "y already exists",
  );

  expect(files()).toEqual({ x: "same", y: "same" });
});

test("an edit made while a file is being copied is kept", async () => {
  fill({ x: "old" });
  vi.mocked(copyS3Object).mockImplementationOnce(async () => {
    fill({ x: "new", y: "old" });
  });

  await expect(renameWorkspacePath(REF, "x", "y")).rejects.toThrow(
    "x or its copy changed during the move",
  );

  expect(files()).toEqual({ x: "new", y: "old" });
});

test("an edit between the check and the copy stops the move, and the next try ends it", async () => {
  fill({ x: "old" });
  vi.mocked(copyS3Object).mockImplementationOnce(async () => {
    fill({ x: "new", y: "new" });
  });

  await expect(renameWorkspacePath(REF, "x", "y")).rejects.toThrow(
    "Check both paths before you try again",
  );
  expect(files()).toEqual({ x: "new", y: "new" });

  await renameWorkspacePath(REF, "x", "y");
  expect(files()).toEqual({ y: "new" });
});

test("a file moves in a store whose HEAD has a weak ETag and no length", async () => {
  fill({ x: "same" });
  heads.set(`${ROOT}x`, {
    ContentLength: undefined,
    ETag: 'W/"etag-same"',
  });

  await renameWorkspacePath(REF, "x", "y");

  expect(files()).toEqual({ y: "same" });
});

test("a file stays when its last look has neither a length nor an ETag", async () => {
  store.hasETags = false;
  fill({ x: "same" });
  heads.set(`${ROOT}x`, { ContentLength: undefined });

  await expect(renameWorkspacePath(REF, "x", "y")).rejects.toThrow(
    "x or its copy changed during the move",
  );

  expect(files()).toEqual({ x: "same", y: "same" });
});

test("a folder marker that got content stays in a store that sends no length", async () => {
  fill({ "a/x.txt": "x", "a/z/": "" });
  heads.set(`${ROOT}a/z/`, { ContentLength: undefined, ETag: '"new"' });

  await expect(renameWorkspacePath(REF, "a", "b")).rejects.toThrow(
    "a/z/ or its copy changed during the move",
  );
  expect(files()).toHaveProperty("a/z/");

  heads.set(`${ROOT}a/z/`, { ContentLength: undefined });
  await renameWorkspacePath(REF, "a", "b");

  expect(files()).toEqual({ "b/x.txt": "x", "b/z/": "" });
});

test("a file moves in a store that sends no ETag", async () => {
  store.hasETags = false;
  fill({ x: "same" });

  await renameWorkspacePath(REF, "x", "y");

  expect(files()).toEqual({ y: "same" });
});

test("an upload that rewrites a folder marker during the move does not stop it", async () => {
  fill({ ...FIRST_16, "a/z/": "", "b/z/": "" });
  vi.mocked(copyS3Object).mockImplementationOnce(async () => {
    fill({ "b/x.txt": "x", "b/z/new.txt": "new" });
    heads.set(`${ROOT}b/z/`, { ContentType: "text/plain", ETag: '"new"' });
    store.lastModified = "after";
  });

  await renameWorkspacePath(REF, "a", "b");

  expect(files()).toMatchObject({ "b/z/": "", "b/z/new.txt": "new" });
  expect(files()).not.toHaveProperty(["a/z/"]);
});

test("a file already copied is only deleted, and not read when its ETag says so", async () => {
  fill({ x: "same", y: "same" });

  await renameWorkspacePath(REF, "x", "y");

  expect(files()).toEqual({ y: "same" });
  expect(readS3Object).not.toHaveBeenCalled();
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
  expect(readS3Object).toHaveBeenCalledTimes(2);
});

test("a file that is equal only while it is read is not taken for a copy", async () => {
  fill({ x: "one", y: "two" });
  const one = { bytes: new TextEncoder().encode("one"), etag: "etag-one" };
  vi.mocked(readS3Object).mockResolvedValueOnce(one).mockResolvedValueOnce(one);

  await expect(renameWorkspacePath(REF, "x", "y")).rejects.toThrow(
    "y already exists",
  );

  expect(files()).toEqual({ x: "one", y: "two" });
});

test("a file of unknown size is refused before anything moves", async () => {
  fill({ x: "x" });
  vi.mocked(findS3Object).mockResolvedValueOnce({
    key: `${ROOT}x`,
    lastModified: "before",
  });

  await expect(renameWorkspacePath(REF, "x", "y")).rejects.toThrow(
    "x is over 5 GiB",
  );

  expect(files()).toEqual({ x: "x" });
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
