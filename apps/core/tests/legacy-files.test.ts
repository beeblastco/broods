import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { deleteAccountRuntimeData } from "../src/accounts/cleanup.ts";
import { runtime } from "../src/shared/convex/runtime.ts";
import { deleteLegacyFiles } from "../src/shared/legacy-import.ts";
import {
  resetStorageForTests,
  setStorageForTests,
} from "../src/shared/storage.ts";
import { workspaceNamespace } from "../src/shared/workspaces.ts";
import { type FakeByeol, startFakeByeol } from "./helpers/byeol.ts";

const BASE = `fs-${"a".repeat(40)}`;
const CHAT = `${BASE}/threads/fs-${"b".repeat(40)}`;
const savedEnv = { ...process.env };
let byeol: FakeByeol;
let objects: Set<string>;

// A bucket by S3's own rule: a prefix matches any key that starts with it.
beforeEach((): void => {
  byeol = startFakeByeol();
  process.env.LEGACY_WORKSPACE_BUCKET = "platform-files";
  process.env.LEGACY_WORKSPACE_BUCKET_ACCESS_KEY_ID = "key";
  process.env.LEGACY_WORKSPACE_BUCKET_SECRET_ACCESS_KEY = "secret";
  objects = new Set();
  spyOn(S3Client.prototype, "send").mockImplementation(
    async (command: object) => {
      if (command instanceof ListObjectsV2Command)
        return {
          Contents: [...objects]
            .filter((key) => key.startsWith(command.input.Prefix ?? ""))
            .map((key) => ({ Key: key })),
        };
      if (command instanceof DeleteObjectsCommand)
        for (const { Key: key = "" } of command.input.Delete?.Objects ?? [])
          objects.delete(key);

      return {};
    },
  );
});

afterEach((): void => {
  mock.restore();
  byeol.stop();
  process.env = { ...savedEnv };
  resetStorageForTests();
});

test.each([BASE, CHAT])(
  "a purge deletes the old objects of %s and of no neighbour",
  async (namespace) => {
    const neighbours = [
      `${namespace}x/file.txt`,
      `${namespace.slice(0, -1)}c/file.txt`,
      "attachments/file.txt",
      ...(namespace === CHAT ? [`${BASE}/file.txt`] : []),
    ];
    for (const key of [`${namespace}/file.txt`, `${namespace}/a/b.txt`])
      objects.add(key);
    for (const key of neighbours) objects.add(key);

    expect(await deleteLegacyFiles(namespace)).toBe(2);
    expect([...objects]).toEqual(neighbours);
  },
);

test.each([
  "",
  "/",
  "fs-",
  `${BASE}/`,
  `${BASE}/../${BASE}`,
  `${BASE}/./fs-${"b".repeat(40)}`,
  `${BASE}/threads`,
  `${BASE}//fs-${"b".repeat(40)}`,
])("no old object is deleted under %p", async (namespace) => {
  objects.add(`${BASE}/file.txt`);

  await expect(deleteLegacyFiles(namespace)).rejects.toThrow(
    "not a workspace namespace",
  );
  expect(objects.size).toBe(1);
});

test("an account delete takes the old objects of its managed workspaces, the trash included", async () => {
  const record = (workspaceId: string, bucket?: string): object => ({
    workspaceId: workspaceId,
    config: {
      storage: { provider: "s3", ...(bucket ? { bucket: bucket } : {}) },
    },
  });
  const none = async (): Promise<number> => 0;
  setStorageForTests({
    workspaceConfigs: {
      list: async (_accountId: string, deleted?: boolean) =>
        deleted ? [record("trashed")] : [record("live"), record("own", "acme")],
      removeAllForAccount: none,
    },
    sandboxConfigs: { list: async () => [], removeAllForAccount: none },
  } as never);
  spyOn(runtime, "query").mockResolvedValue({
    page: [],
    cursor: null,
    isDone: true,
  } as never);
  spyOn(runtime, "mutate").mockResolvedValue({
    conversationsDeleted: 0,
    processedEventsDeleted: 0,
    asyncAgentResultDeleted: 0,
    asyncToolResultDeleted: 0,
    sandboxReservationDeleted: 0,
    totalDeleted: 0,
  } as never);
  const key = (accountId: string, workspaceId: string): string =>
    `${workspaceNamespace(accountId, workspaceId)}/file.txt`;
  const kept = [key("acct_1", "own"), key("acct_2", "live")];
  for (const one of [key("acct_1", "live"), key("acct_1", "trashed"), ...kept])
    objects.add(one);

  await deleteAccountRuntimeData({ accountId: "acct_1" } as never);

  expect([...objects]).toEqual(kept);
});
