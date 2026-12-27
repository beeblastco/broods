import { afterEach, beforeEach, expect, test, vi } from "vitest";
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

test("a move up that would overwrite its own file is refused and changes nothing", async () => {
  fill({ "a/b/x.txt": "outer", "a/b/b/x.txt": "inner" });

  await expect(renameWorkspacePath(REF, "a/b", "a")).rejects.toThrow(
    "destination directory is not empty",
  );

  expect(files()).toEqual({ "a/b/x.txt": "outer", "a/b/b/x.txt": "inner" });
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
