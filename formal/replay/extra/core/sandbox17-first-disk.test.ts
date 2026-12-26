// A managed workspace's first disk, in a process that has no name for the old bucket.

import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import {
  fileSystemDisk,
  importLegacyFilesWith,
} from "../../../../packages/convex/model/file-system.ts";
import {
  type FakeFileSystem,
  startFakeFileSystem,
} from "../../../../apps/core/tests/helpers/file-system.ts";

const REFUSAL = "LEGACY_WORKSPACE_BUCKET";
const savedEnv = { ...process.env };
const noKeys = async (): Promise<never> => {
  throw new Error("not asked");
};
let fileSystem: FakeFileSystem;

beforeEach((): void => {
  fileSystem = startFakeFileSystem();
  delete process.env.LEGACY_WORKSPACE_BUCKET;
  process.env.FILESYSTEM_BUCKET_NAME = "platform-files";
  spyOn(console, "error").mockImplementation(() => {});
});

afterEach((): void => {
  mock.restore();
  fileSystem.stop();
  process.env = { ...savedEnv };
});

test("a process that cannot list the bucket has it made elsewhere, or refuses", async () => {
  importLegacyFilesWith(noKeys);
  const id = `fs-${"1".repeat(40)}`;
  const disk = await fileSystemDisk(id);
  const make = mock(async (): Promise<void> => {
    fileSystem.disks.set(id, new Map());
  });

  await expect(disk.create()).rejects.toThrow(REFUSAL);
  await expect(disk.openImport()).rejects.toThrow(REFUSAL);
  await disk.openImport(make);
  await disk.openImport(make);
  await disk.create();

  expect(make).toHaveBeenCalledTimes(1);
});

test("a bucket that does not list refuses, and one with no old folder does not", async () => {
  const disk = await fileSystemDisk(`fs-${"2".repeat(40)}`);
  importLegacyFilesWith(noKeys, noKeys);
  await expect(disk.create()).rejects.toThrow(REFUSAL);
  importLegacyFilesWith(noKeys, async () => [
    "fs-notes/",
    `fs-${"g".repeat(40)}/`,
  ]);

  await disk.create();

  expect(fileSystem.disks.size).toBe(1);
});
