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
      .map((key) => ({ key: key })),
  ),
  s3ObjectExists: vi.fn(async (_bucket: string, key: string) =>
    objects.has(key),
  ),
}));

const REF = { accountId: "account_a", workspaceId: "workspace_a" };
const ROOT = `${await workspaceNamespace(REF.accountId, REF.workspaceId)}/`;

beforeEach(() => {
  vi.stubEnv("FILESYSTEM_BUCKET_NAME", "managed-workspace-bucket");
  objects.clear();
});

// S3 lists `a.txt` before `b/` and `x.txt` after it, so each loses a different file.
test.each(["a.txt", "x.txt"])(
  "a move up that would overwrite its own %s is refused and changes nothing",
  async (name) => {
    fill({ [`a/b/${name}`]: "outer", [`a/b/b/${name}`]: "inner" });

    await expect(renameWorkspacePath(REF, "a/b", "a")).rejects.toThrow(
      `a/b/b/${name} would overwrite another file in this move`,
    );

    expect(files()).toEqual({
      [`a/b/${name}`]: "outer",
      [`a/b/b/${name}`]: "inner",
    });
  },
);

test("the two renames the refusal asks for keep both files", async () => {
  fill({ "a/b/x.txt": "outer", "a/b/b/x.txt": "inner" });

  await renameWorkspacePath(REF, "a/b", "moving");
  await renameWorkspacePath(REF, "moving", "a");

  expect(files()).toEqual({ "a/x.txt": "outer", "a/b/x.txt": "inner" });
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
