// What Broods asks of all of a workspace's disks at once: a restore, a live change of saves.

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  type FakeFileSystem,
  startFakeFileSystem,
} from "../../../../apps/core/tests/helpers/file-system.ts";
import {
  destroyFileSystemWorkspace,
  FileSystemDisk,
  fileSystemDisk,
  fileSystemServer,
  isolatedFolders,
  undeleteFileSystemWorkspace,
} from "../../../../packages/convex/model/fileSystem.ts";

const BASE = `fs-${"3".repeat(40)}`;
const savedEnv = { ...process.env };
let fileSystem: FakeFileSystem;
let ids: string[];

beforeEach(async (): Promise<void> => {
  fileSystem = startFakeFileSystem();
  const disks = [
    await fileSystemDisk(BASE),
    await fileSystemDisk(`${BASE}/agent-a`),
  ];
  for (const disk of disks) await disk.create();
  ids = disks.map((disk) => disk.id);
});

afterEach((): void => {
  fileSystem.stop();
  process.env = { ...savedEnv };
});

test("a restore brings back every disk, and a late delete or restore is refused", async () => {
  await destroyFileSystemWorkspace(BASE, { fence: 1 });
  expect(fileSystem.disks.size).toBe(0);
  const restore = { fence: 2, before: 1_000, expected: 2 };
  await undeleteFileSystemWorkspace(BASE, restore);
  await destroyFileSystemWorkspace(BASE, { fence: 1 });
  expect([...fileSystem.disks.keys()].sort()).toEqual([...ids].sort());

  await expect(
    undeleteFileSystemWorkspace(BASE, { fence: 1, before: 1_000 }),
  ).rejects.toThrow("deleted or restored again meanwhile");
  await expect(
    undeleteFileSystemWorkspace(BASE, { ...restore, expected: 3 }),
  ).rejects.toThrow("1 of the workspace's 3 disks are gone");

  fileSystem.before = (method) =>
    method === "POST" ? new Response(null, { status: 404 }) : undefined;
  await expect(undeleteFileSystemWorkspace(BASE, restore)).rejects.toThrow(
    "Files of the workspace are gone",
  );
});

test("saves change on a live disk, and one that is gone has none", async () => {
  const [id] = ids as [string, string];
  const disk = new FileSystemDisk(fileSystemServer(), id);
  await disk.setSaves("fast");
  expect(fileSystem.settings.get(id)?.ack).toBe("local");
  await disk.setSaves(undefined);
  expect(fileSystem.settings.get(id)?.ack).toBe("store");

  await new FileSystemDisk(fileSystemServer(), "gone").setSaves("safe");
});

test("a workspace's private folders are its disks' labels", async () => {
  expect(await isolatedFolders(fileSystemServer(), BASE)).toHaveLength(1);
});

test("a folder whose purge began opens once that is through, and one in the trash does not", async () => {
  const [base, agent] = ids as [string, string];
  const stopPurge = async (id: string): Promise<void> => {
    fileSystem.stopsPurge = true;
    await fetch(`${fileSystemServer().url}/v1/disks/${id}?purge=1`, {
      method: "DELETE",
    });
  };
  const store = {
    bucket: "acme",
    prefix: "team/",
    credentials: { accessKeyId: "id", secretAccessKey: "secret" },
  };
  const cleared = "This folder is being cleared";
  await stopPurge(base);
  await expect((await fileSystemDisk(BASE)).create()).rejects.toThrow(cleared);
  fileSystem.stopsPurge = false;
  await (await fileSystemDisk(BASE)).create();

  const plain = new FileSystemDisk(fileSystemServer(), agent);
  await stopPurge(agent);
  await expect(plain.attachPlain(store)).rejects.toThrow(cleared);
  fileSystem.stopsPurge = false;
  expect(await plain.attachPlain(store)).toBe(true);

  await destroyFileSystemWorkspace(BASE, { fence: 1 });
  await expect((await fileSystemDisk(BASE)).create()).rejects.toThrow(
    "restore the workspace first",
  );
});

test("only a write that names no version makes a missing disk", async () => {
  const namespace = `fs-${"4".repeat(40)}`;
  const disk = await fileSystemDisk(namespace);

  await expect(disk.append("log.txt", "a", true)).rejects.toThrow("404");
  await expect(disk.write("log.txt", "a", { ifVersion: "1" })).rejects.toThrow(
    "changed since it was read",
  );
  expect(fileSystem.disks.has(disk.id)).toBe(false);

  await disk.write("log.txt", "a");
  expect(fileSystem.disks.has(disk.id)).toBe(true);
  expect(await disk.append("log.txt", "b", true)).toBe(2);
  await expect(disk.unlink("log.txt", "0")).rejects.toThrow(
    "changed since it was read",
  );
  expect(await disk.unlink("log.txt")).toBe(true);
});

test("a purge that a disk refuses fails and leaves the disk", async () => {
  await destroyFileSystemWorkspace(BASE, { fence: 5 });

  await expect(
    destroyFileSystemWorkspace(BASE, { fence: 4, purge: true }),
  ).rejects.toThrow("is still there");
  expect(fileSystem.trash.size).toBe(2);
  expect(
    await destroyFileSystemWorkspace(BASE, { fence: 5, purge: true }),
  ).toBe(2);
});

test("a delete that a restore overtook leaves the disks and does not fail", async () => {
  await destroyFileSystemWorkspace(BASE, { fence: 5 });
  await undeleteFileSystemWorkspace(BASE, { fence: 6, before: 1_000 });

  expect(await destroyFileSystemWorkspace(BASE, { fence: 5 })).toBe(0);
  expect(fileSystem.disks.size).toBe(2);
});

test("nothing is deleted on a file server that does not tell its time", async () => {
  fileSystem.before = (method): Response | undefined =>
    method === "GET" ? Response.json({ disks: ids }) : undefined;

  await expect(destroyFileSystemWorkspace(BASE)).rejects.toThrow("update it");
  expect(fileSystem.disks.size).toBe(2);
});
