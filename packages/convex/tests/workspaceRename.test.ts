import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { clientErrorData } from "../model/clientError";
import { renameWorkspacePath } from "../model/workspaceFs";
import { workspaceNamespace } from "../model/workspaceRules";
import {
  fakeFileSystemServer,
  type FakeFileSystemServer,
} from "../../../apps/core/tests/helpers/fake-file-system";

const REF = { accountId: "account_a", workspaceId: "workspace_a" };
const DISK = await workspaceNamespace(REF.accountId, REF.workspaceId);

let fileSystem: FakeFileSystemServer;

beforeEach(() => {
  fileSystem = fakeFileSystemServer();
  vi.stubEnv("FILE_SYSTEM_URL", "http://file-system.test");
  vi.stubEnv(
    "FILE_SYSTEM_ADMIN_SECRET",
    "admin-secret-0123456789abcdef0123456789",
  );
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
    fileSystem.handle(new Request(url, init)),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test.each<{
  name: string;
  files: Record<string, string>;
  move: [string, string];
  taken: string;
}>([
  {
    name: "a file onto a file",
    files: { "x.txt": "new", "y.txt": "old" },
    move: ["x.txt", "y.txt"],
    taken: "y.txt",
  },
  {
    name: "a file onto a folder",
    files: { x: "file", "b/y.txt": "old" },
    move: ["x", "b"],
    taken: "b",
  },
  {
    name: "a folder onto a file",
    files: { "a/x.txt": "new", b: "old" },
    move: ["a", "b"],
    taken: "b",
  },
  {
    name: "a folder into one that has files, also without a clash",
    files: { "a/x.txt": "new", "b/z.txt": "other" },
    move: ["a", "b"],
    taken: "b",
  },
  {
    name: "a folder up onto its parent",
    files: { "a/b/x.txt": "outer", "a/b/b/x.txt": "inner" },
    move: ["a/b", "a"],
    taken: "a",
  },
  {
    name: "a file into a folder whose name is a file",
    files: { "x.txt": "new", notes: "old" },
    move: ["x.txt", "notes/x.txt"],
    taken: "notes",
  },
  {
    name: "a folder two levels below a file",
    files: { "a/x.txt": "new", b: "old" },
    move: ["a", "b/c/d"],
    taken: "b",
  },
])("moving $name is refused and changes nothing", async (row) => {
  fill(row.files);

  const refused = await renameWorkspacePath(REF, ...row.move).catch(
    (error: unknown) => error,
  );

  expect(clientErrorData(refused)).toEqual({
    code: "conflict",
    message: `${row.taken} already exists, so this move changed nothing`,
  });
  expect(files()).toEqual(row.files);
});

test("two renames through an unused name keep both files", async () => {
  fill({ "a/b/x.txt": "outer", "a/b/b/x.txt": "inner" });

  await renameWorkspacePath(REF, "a/b", "moving");
  await renameWorkspacePath(REF, "moving", "a");

  expect(files()).toEqual({ "a/x.txt": "outer", "a/b/x.txt": "inner" });
});

function files(): Record<string, string> {
  return Object.fromEntries(
    [...(fileSystem.disks.get(DISK) ?? [])].map(([path, bytes]) => [
      path,
      new TextDecoder().decode(bytes),
    ]),
  );
}

function fill(entries: Record<string, string>): void {
  fileSystem.disks.set(
    DISK,
    new Map(
      Object.entries(entries).map(([path, text]) => [
        path,
        new TextEncoder().encode(text),
      ]),
    ),
  );
}
