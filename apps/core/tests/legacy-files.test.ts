import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { byeolDisk } from "@broods/convex/model/byeol";
import { deleteAccountRuntimeData } from "../src/accounts/cleanup.ts";
import { byeolDiskToken } from "../src/harness/sandbox/byeol-mount.ts";
import { runtime } from "../src/shared/convex/runtime.ts";
import type { WorkspaceStorageConfig } from "../src/shared/domain/workspace-config.ts";
import {
  deleteLegacyFiles,
  startLegacyImport,
} from "../src/shared/legacy-import.ts";
import {
  agentNamespaceFolder,
  normalizeFilesystemNamespace,
} from "../src/shared/runtime-keys.ts";
import {
  resetStorageForTests,
  setStorageForTests,
} from "../src/shared/storage.ts";
import {
  resolveAgentRuntime,
  workspaceNamespace,
  type WorkspaceIsolationScope,
} from "../src/shared/workspaces.ts";
import { type FakeByeol, startFakeByeol } from "./helpers/byeol.ts";
import { listObjectsPage } from "./helpers/fake-byeol.ts";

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
        return listObjectsPage(
          [...objects, ...byeol.bucket.keys()],
          command.input,
        );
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

test("a run opens its private folder's old files on its own disk, and the shared disk holds none", async () => {
  const base = workspaceNamespace("acct_1", "ws_private");
  const chat = normalizeFilesystemNamespace("slack:T1:C1");
  const user = normalizeFilesystemNamespace("bsu:u1");
  const agent = agentNamespaceFolder("agent_1");
  const old = {
    "plan.md": "shared",
    [`${agent}/notes.md`]: "the agent's",
    [`${agent}/users/${user}/mine.md`]: "the user's with that agent",
    [`users/${user}/mine.md`]: "the user's",
    [`support/${chat}/chat.md`]: "the conversation's",
    [`agent/fs-${"0".repeat(40)}/lost.md`]: "a deleted agent's",
  };
  for (const [path, text] of Object.entries(old))
    byeol.bucket.set(`${base}/${path}`, new TextEncoder().encode(text));
  await startLegacyImport();
  const conversation: WorkspaceIsolationScope = {
    channelName: "slack",
    conversationKey: "slack:T1:C1",
    partition: { by: "conversation", alias: "support" },
  };
  const user1 = { userConversationKey: "bsu:u1" };

  // Whatever opens first: the shared disk leaves the folders out before their disks exist.
  expect(await openedFiles(undefined, {})).toEqual({ "plan.md": "shared" });
  expect(await openedFiles("agent", {})).toEqual({ "notes.md": "the agent's" });
  expect(await openedFiles("agent", user1)).toEqual({
    "mine.md": "the user's with that agent",
  });
  expect(await openedFiles(undefined, user1)).toEqual({
    "mine.md": "the user's",
  });
  expect(await openedFiles("conversation", conversation)).toEqual({
    "chat.md": "the conversation's",
  });
  const held = [...byeol.disks.values()].flatMap((files) => [...files.keys()]);
  expect(held).toHaveLength(5);
  expect(byeol.bucket.size).toBe(6);
});

test("a file read before the run's first mount finds the old file", async () => {
  const namespace = `${workspaceNamespace("acct_1", "ws_memory")}/${agentNamespaceFolder("agent_1")}`;
  byeol.bucket.set(
    `${namespace}/memory/MEMORY.md`,
    new TextEncoder().encode("remembered"),
  );
  await startLegacyImport();

  const memory = await (
    await byeolDisk(namespace)
  ).read("memory/MEMORY.md", 1000);

  expect(new TextDecoder().decode(memory!)).toBe("remembered");
});

test("core starts only once no old file is left unnamed, and asks again by itself", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  delete process.env.LEGACY_WORKSPACE_BUCKET;
  process.env.FILESYSTEM_BUCKET_NAME = "platform-files";
  objects.add("attachments/file.txt");
  objects.add(`${BASE}/file.txt`);
  const waits = spyOn(Bun, "sleep").mockImplementation(async () => {
    if (waits.mock.calls.length === 2) objects.delete(`${BASE}/file.txt`);
    // A wait that takes no time would hang the run if core never stopped asking.
    if (waits.mock.calls.length > 2) throw new Error("asked again");
  });

  await startLegacyImport();

  expect(waits).toHaveBeenCalledTimes(2);
  expect(String(log.mock.calls[0])).toContain("LEGACY_WORKSPACE_BUCKET");
});

test("a private folder opened again keeps what was written after the cutover", async () => {
  const base = workspaceNamespace("acct_1", "ws_again");
  const key = `${base}/${agentNamespaceFolder("agent_1")}/notes.md`;
  byeol.bucket.set(key, new TextEncoder().encode("old"));
  await startLegacyImport();
  byeol.unlistable = true;
  await expect(openedFiles("agent", {}, "ws_again")).rejects.toThrow(
    "old workspace files cannot be read",
  );
  byeol.unlistable = false;
  expect(await openedFiles("agent", {}, "ws_again")).toEqual({
    "notes.md": "old",
  });
  const [files] = byeol.disks.values();
  files!.set("notes.md", new TextEncoder().encode("written since"));

  // Nothing is read from the old bucket a second time, even when an object changed there.
  byeol.bucket.set(key, new TextEncoder().encode("old, changed late"));
  expect(await openedFiles("agent", {}, "ws_again")).toEqual({
    "notes.md": "written since",
  });
});

test("a run on an own bucket's shared disk finds no private folder before its owner's first run", async () => {
  const agent = agentNamespaceFolder("agent_1");
  const put = (path: string): unknown =>
    byeol.bucket.set(`team/${path}`, new TextEncoder().encode(path));
  for (const path of ["plan.md", `${agent}/notes.md`]) put(path);
  const own = {
    provider: "s3" as const,
    bucket: "acme",
    prefix: "team/",
    endpoint: `https://${"0".repeat(32)}.r2.cloudflarestorage.com`,
    auth: {
      type: "r2" as const,
      accessKeyId: "${R2_ACCESS_KEY_ID}",
      secretAccessKey: "${R2_SECRET_ACCESS_KEY}",
    },
    owner: { accountId: "acct_1", workspaceId: "ws_own" },
  };

  expect(await openedFiles(undefined, {}, "ws_own", own)).toEqual({
    "plan.md": "plan.md",
  });
  expect(await openedFiles("agent", {}, "ws_own", own)).toEqual({
    "notes.md": `${agent}/notes.md`,
  });
  expect(byeol.bucket.size).toBe(2);
});

// The files on the disk one run of `agent_1` mounts, opened as a sandbox opens it.
async function openedFiles(
  isolation: "agent" | "conversation" | undefined,
  scope: WorkspaceIsolationScope,
  workspaceId = "ws_private",
  storage: WorkspaceStorageConfig = { provider: "s3" },
): Promise<Record<string, string>> {
  setStorageForTests({
    workspaceConfigs: {
      getById: async () => ({
        config: {
          storage: storage,
          ...(isolation ? { isolation: isolation } : {}),
        },
      }),
      mintBucketCredentials: async () => ({
        accessKeyId: "id",
        secretAccessKey: "secret",
      }),
    },
  } as never);
  const { workspaces } = await resolveAgentRuntime(
    { workspaces: [{ name: "files", workspaceId: workspaceId }] },
    { accountId: "acct_1", agentId: "agent_1" },
    scope,
  );
  const [workspace] = workspaces;
  const { disk } = await byeolDiskToken(
    workspace!.config.storage,
    workspace!.namespace,
    60,
    { aud: "mount", sub: "sandbox-1" },
  );

  return Object.fromEntries(
    [...byeol.disks.get(disk)!].map(([path, bytes]) => [
      path,
      new TextDecoder().decode(bytes),
    ]),
  );
}
