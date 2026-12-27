// A conversation that closes while a run of it, or of a message that reopens it, still writes.

import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import {
  destroyFileSystemWorkspace,
  fileSystemDisk,
  undeleteFileSystemWorkspace,
} from "@broods/convex/model/fileSystem";
import { runtime } from "../src/shared/convex/runtime.ts";
import * as log from "../src/shared/log.ts";
import * as sandboxes from "../src/shared/sandbox-cleanup.ts";
import {
  resetStorageForTests,
  setStorageForTests,
} from "../src/shared/storage.ts";
import { workspaceDisk } from "../src/harness/sandbox/file-system-mount.ts";
import { closeIssue } from "./helpers/close-issue.ts";
import {
  type FakeFileSystem,
  startFakeFileSystem,
} from "./helpers/file-system.ts";

const OWN_BUCKET = {
  provider: "s3" as const,
  bucket: "acme",
  prefix: "team/",
  endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
  auth: {
    type: "r2" as const,
    accessKeyId: "${KEY}",
    secretAccessKey: "${SECRET}",
  },
  owner: { accountId: "acct_1", workspaceId: "ws_issue" },
};
const HOUR_MS = 60 * 60 * 1000;
const savedEnv = { ...process.env };
let fileSystem: FakeFileSystem;
let latest: number;

beforeEach((): void => {
  fileSystem = startFakeFileSystem();
  latest = 1;
  spyOn(log, "logWarn").mockImplementation((): void => {});
});

afterEach((): void => {
  mock.restore();
  fileSystem.stop();
  process.env = { ...savedEnv };
  resetStorageForTests();
});

test("what a message saved that reopens the conversation while its folder is deleted stays", async () => {
  const closing = closeIssue(undefined, () => latest);
  const id = await folderWith(closing.namespace, "old.md");
  onFirst("DELETE", id, (): void => {
    latest = 2;
    fileSystem.disks.get(id)!.set("new.md", bytes("new"));
  });

  await closing.run();

  expect([...fileSystem.disks.get(id)!.keys()]).toEqual(["old.md", "new.md"]);
});

test("what a message saved that came after the close and was done before the first look stays", async () => {
  const closing = closeIssue(undefined, () => latest);
  const id = await folderWith(closing.namespace, "old.md");
  onFirst("GET", id, (): void => {
    latest = 2;
    fileSystem.disks.get(id)!.set("new.md", bytes("new"));
  });

  await closing.run();

  expect([...fileSystem.disks.get(id)!.keys()]).toEqual(["old.md", "new.md"]);
});

test("what a message saved that came while the close was still being claimed stays", async () => {
  const closing = closeIssue(undefined, () => latest);
  const id = await folderWith(closing.namespace, "old.md");
  const claims = spyOn(runtime, "mutate");
  claims.mockImplementationOnce((async (): Promise<boolean> => {
    latest = 2;
    fileSystem.disks.get(id)!.set("new.md", bytes("new"));

    return true;
  }) as never);

  await closing.run();

  expect(claims).toHaveBeenCalled();
  expect([...(fileSystem.disks.get(id) ?? new Map()).keys()]).toEqual([
    "old.md",
    "new.md",
  ]);
});

test("what a message saved that came while core looked up the close's deployment stays", async () => {
  let id = "";
  const closing = closeIssue(
    undefined,
    () => latest,
    (): void => {
      latest = 2;
      fileSystem.disks.get(id)!.set("new.md", bytes("new"));
    },
  );
  id = await folderWith(closing.namespace, "old.md");

  await closing.run();

  expect([...(fileSystem.disks.get(id) ?? new Map()).keys()]).toEqual([
    "old.md",
    "new.md",
  ]);
});

test("a close that is delivered again after the conversation reopened deletes nothing", async () => {
  const closing = closeIssue(undefined, () => latest);
  const id = await folderWith(closing.namespace, "old.md");
  await closing.run("delivery-1");
  expect(fileSystem.disks.has(id)).toBe(false);

  latest = 2;
  await folderWith(closing.namespace, "new.md");
  await closing.run("delivery-1");
  expect([...fileSystem.disks.get(id)!.keys()]).toEqual(["new.md"]);

  await closing.run("delivery-2");
  expect(fileSystem.disks.has(id)).toBe(false);
});

test("a close that arrives late for the first time keeps what a newer message saved", async () => {
  const closedAt = Date.now() - 60 * 60_000;
  latest = closedAt + 60_001;
  const closing = closeIssue(undefined, () => latest);
  const id = await folderWith(closing.namespace, "new.md");

  await closing.run("late", closedAt);
  expect(fileSystem.disks.has(id)).toBe(true);

  // A comment sent along with the close is admitted a moment after it.
  latest = closedAt + 60_000;
  await closing.run("late-too", closedAt);
  expect(fileSystem.disks.has(id)).toBe(false);
});

test("a folder goes also when the closed conversation's own last run wrote to it after the close", async () => {
  const closing = closeIssue(undefined, () => latest);
  const id = await folderWith(closing.namespace, "old.md");
  onFirst("DELETE", id, (): void => {
    fileSystem.disks.get(id)!.set("last.md", bytes("last"));
  });

  await closing.run();

  expect(fileSystem.disks.has(id) || fileSystem.trash.has(id)).toBe(false);
});

test("a folder that a run of the closed conversation writes to all the time is left to the next close", async () => {
  const closing = closeIssue(undefined, () => latest);
  const id = await folderWith(closing.namespace, "old.md");
  fileSystem.before = (method): undefined => {
    if (method === "DELETE")
      fileSystem.disks.get(id)!.set("last.md", bytes("again"));
  };

  await closing.run();
  expect(fileSystem.disks.has(id)).toBe(true);

  fileSystem.before = undefined;
  await closing.run();
  expect(fileSystem.disks.has(id)).toBe(false);
});

test("a workspace that is deleted while a close runs comes back from the trash whole", async () => {
  const closing = closeIssue(undefined, () => latest);
  const id = await folderWith(closing.namespace, "old.md");
  const base = closing.namespace.slice(0, closing.namespace.indexOf("/"));
  await folderWith(base, "shared.md");
  let trashed = 0;
  onFirst("GET", id, async (): Promise<void> => {
    fileSystem.before = async (method, path): Promise<undefined> => {
      if (method !== "DELETE" || !path.includes("if_seq")) return;
      fileSystem.before = undefined;
      trashed = await destroyFileSystemWorkspace(base, {
        fence: 1,
      });
    };
  });

  await closing.run();

  expect(trashed).toBe(2);
  await undeleteFileSystemWorkspace(base, {
    fence: 2,
    before: Date.now(),
    expected: trashed,
  });
  expect([...fileSystem.disks.keys()].sort()).toEqual([base, id].sort());
  expect(log.logWarn).toHaveBeenCalledWith(
    "Channel cleanup left a conversation's folder",
    expect.objectContaining({ reason: "its workspace is in the trash" }),
  );
});

test("a close from before a delete takes no folder that a restore brought back and then died", async () => {
  const closing = closeIssue(undefined, () => latest);
  const id = await folderWith(closing.namespace, "old.md");
  const base = closing.namespace.slice(0, closing.namespace.indexOf("/"));
  await folderWith(base, "shared.md");
  let trashed = 0;
  onFirst("DELETE", id, async (): Promise<void> => {
    trashed = await destroyFileSystemWorkspace(base, { fence: 1 });
    await fetch(
      `${process.env.FILE_SYSTEM_URL}/v1/disks/${id}/undelete?fence=2`,
      { method: "POST" },
    );
  });

  await closing.run();

  await undeleteFileSystemWorkspace(base, {
    fence: 3,
    before: Date.now(),
    expected: trashed,
  });
  expect([...fileSystem.disks.keys()].sort()).toEqual([base, id].sort());
});

test.each(["before the delete lists the disks", "after it"])(
  "a folder that a close purges %s does not stop the workspace's restore",
  async (when) => {
    const closing = closeIssue(undefined, () => latest);
    const id = await folderWith(closing.namespace, "old.md");
    const base = closing.namespace.slice(0, closing.namespace.indexOf("/"));
    await folderWith(base, "shared.md");
    // The workspace is in the trash since the close read it, and no disk was told yet.
    if (when === "after it") onFirst("DELETE", base, () => closing.run());
    else await closing.run();
    const pass = (): Promise<number> =>
      destroyFileSystemWorkspace(base, { fence: 1 });
    const counted = Math.max(await pass(), await pass());
    expect(fileSystem.disks.size).toBe(0);
    expect(fileSystem.trash.has(id)).toBe(false);

    await undeleteFileSystemWorkspace(base, {
      fence: 2,
      before: Date.now(),
      expected: counted,
    });

    expect([...fileSystem.disks.keys()]).toEqual([base]);
  },
);

test("a close whose workspace is in the trash says that the folder stays", async () => {
  const closing = closeIssue(undefined, () => latest);
  const id = await folderWith(closing.namespace, "old.md");
  setStorageForTests({
    workspaceConfigs: { getById: async () => null },
  } as never);

  await closing.run();

  expect(fileSystem.disks.has(id)).toBe(true);
  expect(log.logWarn).toHaveBeenCalledWith(
    "Channel cleanup passed a workspace over that is in the trash or gone",
    { accountId: "acct_1", workspaceId: "ws_issue" },
  );
});

test("a folder that was deleted and made again since a close looked at it stays", async () => {
  const closing = closeIssue(undefined, () => latest);
  const id = await folderWith(closing.namespace, "old.md");
  const again = await fileSystemDisk(closing.namespace);
  onFirst("DELETE", id, async (): Promise<void> => {
    await again.destroy({ purge: true });
    latest = 2;
    await again.create();
    await again.write("new.md", "new");
  });

  await closing.run();

  expect([...(fileSystem.disks.get(id) ?? new Map()).keys()]).toEqual([
    "new.md",
  ]);
});

test.each([0, -HOUR_MS, HOUR_MS])(
  "a workspace's delete that arrives late takes no folder made again since, by a server clock %i ms ahead",
  async (aheadMs) => {
    fileSystem.aheadMs = aheadMs;
    const closing = closeIssue(undefined, () => latest);
    const id = await folderWith(closing.namespace, "old.md");
    const base = closing.namespace.slice(0, closing.namespace.indexOf("/"));
    onFirst("DELETE", id, async (): Promise<void> => {
      await closing.run();
      await Bun.sleep(5);
      await folderWith(closing.namespace, "new.md");
    });

    expect(await destroyFileSystemWorkspace(base, { fence: 1 })).toBe(0);

    expect([...(fileSystem.disks.get(id) ?? new Map()).keys()]).toEqual([
      "new.md",
    ]);
  },
);

test("a disk that the closed conversation's last run makes while its old files go is deleted too", async () => {
  const closing = closeIssue(undefined, () => latest);
  const { id } = await fileSystemDisk(closing.namespace);
  const release = spyOn(sandboxes, "releaseReservedSandboxes");
  release.mockImplementationOnce(async (): Promise<number> => {
    await folderWith(closing.namespace, "last.md");

    return 0;
  });

  await closing.run();

  expect(release).toHaveBeenCalled();
  expect(fileSystem.disks.has(id)).toBe(false);
});

test("in an own bucket a close deletes the conversation's files only, and none a later message saved", async () => {
  const closing = closeIssue(OWN_BUCKET, () => latest);
  const folder = closing.namespace.slice(closing.namespace.indexOf("/") + 1);
  const inBucket = (path: string): string => `team/${folder}/${path}`;
  const others = ["team/shared.md", `team/${folder}2/other.md`];
  for (const key of [inBucket("old.md"), inBucket("a/b.md"), ...others])
    fileSystem.bucket.set(key, bytes(key));
  const { id } = await workspaceDisk(OWN_BUCKET, closing.namespace);
  onFirst("DELETE", id, (): void => {
    latest = 2;
    fileSystem.disks.get(id)!.set("new.md", bytes("new"));
    fileSystem.bucket.set(inBucket("new.md"), bytes("new"));
  });

  await closing.run();
  expect([...fileSystem.disks.get(id)!.keys()]).toContain("new.md");
  expect(fileSystem.bucket.has(inBucket("new.md"))).toBe(true);

  await closing.run();
  expect([...fileSystem.bucket.keys()]).toEqual(others);
  expect(fileSystem.disks.has(id)).toBe(false);
});

test("a public bucket's files cannot go, so its folder stays and the cleanup says so", async () => {
  const errors = spyOn(log, "logError").mockImplementation((): void => {});
  const storage = {
    ...OWN_BUCKET,
    bucket: "public",
    auth: { type: "anonymous" as const },
  };
  const closing = closeIssue(storage, () => latest);
  const { id } = await workspaceDisk(storage, closing.namespace);

  await closing.run();

  expect(fileSystem.disks.has(id)).toBe(true);
  expect(errors).toHaveBeenCalledWith(
    "Channel cleanup could not delete a conversation's folder",
    expect.objectContaining({ workspaceId: "ws_issue" }),
  );
});

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** Makes the disk of `namespace` with one file, and answers its id. */
async function folderWith(namespace: string, path: string): Promise<string> {
  const disk = await fileSystemDisk(namespace);
  await disk.create();
  await disk.write(path, "old");

  return disk.id;
}

/** Runs `act` just before the file server answers the first such request about disk `id`. */
function onFirst(
  method: string,
  id: string,
  act: () => void | Promise<void>,
): void {
  let done = false;
  fileSystem.before = async (asked, path): Promise<undefined> => {
    if (done || asked !== method || !path.startsWith(`/v1/disks/${id}`)) return;
    done = true;
    await act();
  };
}
