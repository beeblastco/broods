import { beforeEach, expect, test, vi } from "vitest";
import { renameWorkspacePath } from "../model/workspaceFs";
import { workspaceNamespace } from "../model/workspaceRules";

const objects = vi.hoisted(() => new Map<string, string>());

vi.mock("../model/s3", () => ({
  copyS3Object: vi.fn(
    async (_from: string, source: string, _to: string, key: string) => {
      objects.set(key, objects.get(source) ?? "missing");
    },
  ),
  deleteS3Object: vi.fn(async (_bucket: string, key: string) => {
    objects.delete(key);
  }),
  ensureS3DirectoryMarkers: vi.fn(),
  listS3Prefix: vi.fn(async (_bucket: string, prefix: string) =>
    [...objects.keys()]
      .filter((key) => key.startsWith(prefix))
      .sort()
      .map((key) => ({ key: key, etag: objects.get(key) })),
  ),
  headS3Object: vi.fn(async (_bucket: string, key: string) =>
    objects.has(key) ? { ETag: objects.get(key) } : null,
  ),
}));

const REF = { accountId: "account_a", workspaceId: "workspace_a" };
const ROOT = `${await workspaceNamespace(REF.accountId, REF.workspaceId)}/`;

beforeEach(() => {
  vi.stubEnv("FILESYSTEM_BUCKET_NAME", "managed-workspace-bucket");
  objects.clear();
});

test.each([
  {
    name: "a file onto a file",
    files: { "x.txt": "new", "y.txt": "old" },
    move: ["x.txt", "y.txt"],
    lost: "y.txt",
  },
  {
    name: "a folder into one that holds the same file",
    files: { "a/x.txt": "new", "b/x.txt": "old", "b/z.txt": "other" },
    move: ["a", "b"],
    lost: "b/x.txt",
  },
  {
    name: "a folder up onto its own file of equal content",
    files: { "a/b/x.txt": "same", "a/b/b/x.txt": "same" },
    move: ["a/b", "a"],
    lost: "a/b/x.txt",
  },
  // S3 lists `a.txt` before `b/` and `x.txt` after it, so each loses a different file.
  ...["a.txt", "x.txt"].map((file) => ({
    name: `a folder up onto its own ${file}`,
    files: { [`a/b/${file}`]: "outer", [`a/b/b/${file}`]: "inner" },
    move: ["a/b", "a"],
    lost: `a/b/${file}`,
  })),
])("moving $name is refused and changes nothing", async (row) => {
  fill(row.files);

  await expect(
    renameWorkspacePath(REF, row.move[0], row.move[1]),
  ).rejects.toThrow(`${row.lost} already exists, so nothing was moved`);

  expect(files()).toEqual(row.files);
});

test("a move cut off halfway can be run again", async () => {
  fill({ "a/x.txt": "x", "a/y.txt": "y", "b/x.txt": "x" });

  await renameWorkspacePath(REF, "a", "b");

  expect(files()).toEqual({ "b/x.txt": "x", "b/y.txt": "y" });
});

test("a folder joins one that holds other files", async () => {
  fill({
    "a/": "",
    "a/x.txt": "x",
    "b/": "",
    "b/y.txt": "y",
    "b-2/x.txt": "z",
  });

  await renameWorkspacePath(REF, "a", "b");

  expect(files()).toMatchObject({ "b/x.txt": "x", "b/y.txt": "y" });
  expect(files()).not.toHaveProperty("a/x.txt");
});

test("a move up with no shared name still works", async () => {
  fill({ "a/b/": "", "a/b/x.txt": "outer", "a/b/b/": "", "a/b/b/y.txt": "in" });

  expect(await renameWorkspacePath(REF, "a/b", "a")).toBe(4);

  expect(files()).toMatchObject({ "a/x.txt": "outer", "a/b/y.txt": "in" });
});

function files(): Record<string, string> {
  return Object.fromEntries(
    [...objects].map(([key, body]) => [key.slice(ROOT.length), body]),
  );
}

function fill(entries: Record<string, string>): void {
  for (const [path, body] of Object.entries(entries))
    objects.set(`${ROOT}${path}`, body);
}
