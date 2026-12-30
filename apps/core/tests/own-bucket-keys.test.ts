// The keys of a customer's bucket that core renews on the file server for its disk there.

import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import {
  refreshPlainDisks,
  workspaceDisk,
} from "../src/harness/sandbox/file-system-mount.ts";
import {
  resetStorageForTests,
  setStorageForTests,
} from "../src/shared/storage.ts";
import {
  type FakeFileSystem,
  startFakeFileSystem,
} from "./helpers/file-system.ts";

const STORAGE = {
  provider: "s3" as const,
  bucket: "acme",
  prefix: "team/",
  endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
  auth: {
    type: "r2" as const,
    accessKeyId: "${KEY}",
    secretAccessKey: "${SECRET}",
  },
  owner: { accountId: "acct_1", workspaceId: "ws_keys" },
};
const savedEnv = { ...process.env };
const mint = mock(async () => ({
  accessKeyId: "key",
  secretAccessKey: "secret",
}));
let fileSystem: FakeFileSystem;

beforeEach((): void => {
  fileSystem = startFakeFileSystem();
  setStorageForTests({
    workspaceConfigs: { mintBucketCredentials: mint },
  } as never);
  spyOn(console, "warn").mockImplementation((): void => {});
});

afterEach((): void => {
  mock.restore();
  mint.mockClear();
  fileSystem.stop();
  process.env = { ...savedEnv };
  resetStorageForTests();
});

test("no key of the customer goes to a disk in the trash", async () => {
  const disk = await workspaceDisk(STORAGE, "fs-trashed");
  await disk.destroy();

  expect(await keysSentBySweeps(3)).toEqual({ minted: 0, sent: 0 });
});

test("a purge that waits for keys gets them until it is through", async () => {
  const disk = await workspaceDisk(STORAGE, "fs-purging");
  fileSystem.stopsPurge = true;
  await fetch(`${process.env.FILE_SYSTEM_URL}/v1/disks/${disk.id}?purge=1`, {
    method: "DELETE",
  });

  expect(await keysSentBySweeps(2)).toEqual({ minted: 2, sent: 2 });

  fileSystem.stopsPurge = false;
  await disk.destroy({ purge: true });
  await keysSentBySweeps(1);
  expect(await keysSentBySweeps(2)).toEqual({ minted: 0, sent: 0 });
});

/** How often `count` sweeps read the customer's keys, and sent them to the file server. */
async function keysSentBySweeps(
  count: number,
): Promise<{ minted: number; sent: number }> {
  mint.mockClear();
  const from = fileSystem.requests.length;
  for (let sweep = 0; sweep < count; sweep++) {
    refreshPlainDisks();
    await Bun.sleep(50);
  }

  return {
    minted: mint.mock.calls.length,
    sent: fileSystem.requests
      .slice(from)
      .filter((request) => request.endsWith("/credentials")).length,
  };
}
