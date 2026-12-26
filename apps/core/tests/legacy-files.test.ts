import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { fileSystemDisk } from "@broods/convex/model/file-system";
import { deleteAccountRuntimeData } from "../src/accounts/cleanup.ts";
import { createIncomingEventRouter } from "../src/harness/integrations.ts";
import { fileSystemDiskToken } from "../src/harness/sandbox/file-system-mount.ts";
import { runtime } from "../src/shared/convex/runtime.ts";
import * as log from "../src/shared/log.ts";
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
  isolatedWorkspaceNamespace,
  resolveAgentRuntime,
  workspaceNamespace,
  type WorkspaceIsolationScope,
} from "../src/shared/workspaces.ts";
import {
  type FakeFileSystem,
  startFakeFileSystem,
} from "./helpers/file-system.ts";
import { listObjectsPage } from "./helpers/fake-file-system.ts";
import { coreRequest } from "./helpers/http.ts";

const BASE = `fs-${"a".repeat(40)}`;
const CHAT = `${BASE}/threads/fs-${"b".repeat(40)}`;
const ISSUE = "gh:owner/repo:issue:7";
const savedEnv = { ...process.env };
let fileSystem: FakeFileSystem;
let objects: Set<string>;
// How many deletes S3 refuses before it takes one.
let refusals: number;

beforeEach((): void => {
  fileSystem = startFakeFileSystem();
  process.env.LEGACY_WORKSPACE_BUCKET = "platform-files";
  process.env.LEGACY_WORKSPACE_BUCKET_ACCESS_KEY_ID = "key";
  process.env.LEGACY_WORKSPACE_BUCKET_SECRET_ACCESS_KEY = "secret";
  objects = new Set();
  refusals = 0;
  spyOn(S3Client.prototype, "send").mockImplementation(answerS3);
});

afterEach((): void => {
  mock.restore();
  fileSystem.stop();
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
  accountToDelete([record("live"), record("own", "acme")], [record("trashed")]);
  const key = (accountId: string, workspaceId: string): string =>
    `${workspaceNamespace(accountId, workspaceId)}/file.txt`;
  const kept = [key("acct_1", "own"), key("acct_2", "live")];
  for (const one of [key("acct_1", "live"), key("acct_1", "trashed"), ...kept])
    objects.add(one);

  await deleteAccountRuntimeData({ accountId: "acct_1" } as never);

  expect([...objects]).toEqual(kept);
});

test("a disk that a late call makes during an account delete takes no old file in, and goes too", async () => {
  accountToDelete([record("live")], []);
  const folder = `${workspaceNamespace("acct_1", "live")}/threads/fs-${"b".repeat(40)}`;
  fileSystem.bucket.set(`${folder}/secret.txt`, new Uint8Array(3));
  await startLegacyImport();
  let taken: number | undefined;
  const lateCall = async (): Promise<void> => {
    if (taken !== undefined) return;
    taken = -1;
    const disk = await fileSystemDisk(folder);
    await disk.create();
    taken = fileSystem.disks.get(disk.id)?.size;
  };
  // Between the two deletes, whichever comes first.
  spyOn(S3Client.prototype, "send").mockImplementation(
    async (command: object): Promise<object> => {
      if (fileSystem.requests.includes("GET /v1/disks")) await lateCall();
      const answer = await answerS3(command);
      if (command instanceof DeleteObjectsCommand) await lateCall();

      return answer;
    },
  );

  await deleteAccountRuntimeData({ accountId: "acct_1" } as never);

  expect(taken).toBe(0);
  expect(fileSystem.disks.size).toBe(0);
});

test.each([0, 2])(
  "a closed issue's old files are gone before its disk, also when S3 refuses %i times",
  async (failures) => {
    spyOn(Bun, "sleep").mockResolvedValue();
    refusals = failures;
    const left: number[] = [];
    const closing = closeIssue();
    objects.add(`${closing.namespace}/old.md`);
    fileSystem.before = (method): undefined => {
      if (method === "DELETE") left.push(objects.size);
    };

    await closing.run();

    expect(left).toEqual([0]);
    expect(objects.size).toBe(0);
  },
);

test("a closed issue whose old files cannot be deleted keeps its disk as it was, and the next close ends both", async () => {
  spyOn(Bun, "sleep").mockResolvedValue();
  const errors = spyOn(log, "logError").mockImplementation((): void => {});
  await startLegacyImport();
  const closing = closeIssue();
  fileSystem.bucket.set(`${closing.namespace}/plan.md`, bytes("old"));
  const disk = await fileSystemDisk(closing.namespace);
  await disk.create();
  fileSystem.disks.get(disk.id)?.set("plan.md", bytes("edited"));

  refusals = Infinity;
  await closing.run();
  expect(errors.mock.calls.map(([, data]) => data?.namespace)).toEqual([
    closing.namespace,
  ]);
  await (await fileSystemDisk(closing.namespace)).create();
  expect(fileSystem.disks.get(disk.id)?.get("plan.md")).toEqual(
    bytes("edited"),
  );

  refusals = 0;
  await closing.run();
  expect(
    fileSystem.bucket.size + fileSystem.disks.size + fileSystem.trash.size,
  ).toBe(0);
});

test("an account delete that cannot delete an old file fails, keeps every disk and row, and can be repeated", async () => {
  spyOn(Bun, "sleep").mockResolvedValue();
  const removed = accountToDelete([record("live"), record("other")], []);
  for (const id of ["live", "other"]) {
    const namespace = workspaceNamespace("acct_1", id);
    await (await fileSystemDisk(namespace)).create();
    objects.add(`${namespace}/file.txt`);
  }

  refusals = Infinity;
  await expect(
    deleteAccountRuntimeData({ accountId: "acct_1" } as never),
  ).rejects.toThrow("S3 is down");
  expect([fileSystem.disks.size, removed()]).toEqual([2, 0]);

  refusals = 0;
  await deleteAccountRuntimeData({ accountId: "acct_1" } as never);
  expect([fileSystem.disks.size, objects.size, removed()]).toEqual([0, 0, 2]);
});

test("without the old bucket's setting a cleanup fails and deletes no old file, and with it the next one does", async () => {
  const errors = spyOn(log, "logError").mockImplementation((): void => {});
  await startLegacyImport();
  const closing = closeIssue();
  objects.add(`${closing.namespace}/old.md`);
  process.env.FILESYSTEM_BUCKET_NAME = "platform-files";
  delete process.env.LEGACY_WORKSPACE_BUCKET;

  await expect(deleteLegacyFiles(closing.namespace)).rejects.toThrow(
    "cannot be opened yet",
  );
  await closing.run();
  expect(objects.size).toBe(1);
  expect(errors.mock.calls.map(([, data]) => data?.namespace)).toEqual([
    closing.namespace,
  ]);

  process.env.LEGACY_WORKSPACE_BUCKET = "platform-files";
  await closing.run();
  expect(objects.size).toBe(0);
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
    fileSystem.bucket.set(`${base}/${path}`, new TextEncoder().encode(text));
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
  const held = [...fileSystem.disks.values()].flatMap((files) => [
    ...files.keys(),
  ]);
  expect(held).toHaveLength(5);
  expect(fileSystem.bucket.size).toBe(6);
});

test("a file read before the run's first mount finds the old file", async () => {
  const namespace = `${workspaceNamespace("acct_1", "ws_memory")}/${agentNamespaceFolder("agent_1")}`;
  fileSystem.bucket.set(
    `${namespace}/memory/MEMORY.md`,
    new TextEncoder().encode("remembered"),
  );
  await startLegacyImport();

  const memory = await (
    await fileSystemDisk(namespace)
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
    process.env.LEGACY_WORKSPACE_BUCKET = "another-bucket";
    if (waits.mock.calls.length === 2) objects.delete(`${BASE}/file.txt`);
    // A wait that takes no time would hang the run if core never stopped asking.
    if (waits.mock.calls.length > 2) throw new Error("asked again");
  });

  await startLegacyImport();

  expect(waits).toHaveBeenCalledTimes(2);
  expect(String(log.mock.calls[0])).toContain("is not set to it");
  expect(String(log.mock.calls[1])).toContain("names another bucket");
});

test("a private folder opened again keeps what was written after the cutover", async () => {
  const base = workspaceNamespace("acct_1", "ws_again");
  const key = `${base}/${agentNamespaceFolder("agent_1")}/notes.md`;
  fileSystem.bucket.set(key, new TextEncoder().encode("old"));
  await startLegacyImport();
  fileSystem.unlistable = true;
  await expect(openedFiles("agent", {}, "ws_again")).rejects.toThrow(
    "old workspace files cannot be read",
  );
  fileSystem.unlistable = false;
  expect(await openedFiles("agent", {}, "ws_again")).toEqual({
    "notes.md": "old",
  });
  const [files] = fileSystem.disks.values();
  files!.set("notes.md", new TextEncoder().encode("written since"));

  // Nothing is read from the old bucket a second time, even when an object changed there.
  fileSystem.bucket.set(key, new TextEncoder().encode("old, changed late"));
  expect(await openedFiles("agent", {}, "ws_again")).toEqual({
    "notes.md": "written since",
  });
});

test("a run on an own bucket's shared disk finds no private folder before its owner's first run", async () => {
  const agent = agentNamespaceFolder("agent_1");
  const put = (path: string): unknown =>
    fileSystem.bucket.set(`team/${path}`, new TextEncoder().encode(path));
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
  expect(fileSystem.bucket.size).toBe(2);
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
  const { disk } = await fileSystemDiskToken(
    workspace!.config.storage,
    workspace!.namespace,
    60,
    { aud: "mount", sub: "sandbox-1" },
  );

  return Object.fromEntries(
    [...fileSystem.disks.get(disk)!].map(([path, bytes]) => [
      path,
      new TextDecoder().decode(bytes),
    ]),
  );
}

/** The rows of `acct_1`; answers how many kinds of them are removed. */
function accountToDelete(live: object[], trashed: object[]): () => number {
  let kinds = 0;
  const remove = async (): Promise<number> => ++kinds;
  setStorageForTests({
    workspaceConfigs: {
      list: async (_accountId: string, deleted?: boolean) =>
        deleted ? trashed : live,
      removeAllForAccount: remove,
    },
    sandboxConfigs: { list: async () => [], removeAllForAccount: remove },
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

  return (): number => kinds;
}

// A bucket by S3's own rule: a prefix matches any key that starts with it.
async function answerS3(command: object): Promise<object> {
  if (command instanceof ListObjectsV2Command)
    return listObjectsPage(
      [...objects, ...fileSystem.bucket.keys()],
      command.input,
    );
  if (command instanceof DeleteObjectsCommand) {
    if (refusals-- > 0) throw new Error("S3 is down");
    for (const { Key: key = "" } of command.input.Delete?.Objects ?? []) {
      objects.delete(key);
      fileSystem.bucket.delete(key);
    }
  }

  return {};
}

function bytes(text: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(text);
}

/** A GitHub issue with a folder of its own; `run` closes it and waits for the cleanup. */
function closeIssue(): { namespace: string; run: () => Promise<void> } {
  const secret = "issue-secret";
  const config = {
    channels: {
      github: {
        webhookSecret: secret,
        appId: "app-1",
        privateKey: "key",
        partition: { by: "conversation", alias: "issue" },
      },
    },
    workspaces: [{ name: "notes", workspaceId: "ws_issue", access: "write" }],
  };
  setStorageForTests({
    sandboxConfigs: { list: async () => [] },
    workspaceConfigs: {
      getById: async () => ({
        workspaceId: "ws_issue",
        config: { isolation: "conversation", storage: { provider: "s3" } },
      }),
    },
  } as never);
  spyOn(runtime, "query").mockResolvedValue([] as never);
  const body = JSON.stringify({
    action: "closed",
    repository: {
      full_name: "owner/repo",
      name: "repo",
      owner: { login: "owner" },
    },
    issue: { number: 7, title: "Bug", body: "Details" },
    installation: { id: 99 },
  });
  const agent = { accountId: "acct_1", agentId: "agent_1", config: config };
  const pending: Promise<unknown>[] = [];
  const route = createIncomingEventRouter({
    accountLoader: async () =>
      ({ accountId: "acct_1", status: "active", config: {} }) as never,
    agentLoader: async () => ({ ...agent, status: "active" }) as never,
    agentLister: async () => [{ ...agent, status: "active" }] as never,
    deploymentLoader: async () => null,
    channelRecordLoader: async () => null,
    waitUntil: (promise): void => {
      pending.push(Promise.resolve(promise));
    },
  });

  return {
    namespace: isolatedWorkspaceNamespace(
      workspaceNamespace("acct_1", "ws_issue"),
      "conversation",
      {
        channelName: "github",
        channelScopeKey: ISSUE,
        conversationKey: ISSUE,
        partition: { by: "conversation", alias: "issue" },
      },
    ),
    run: async (): Promise<void> => {
      const response = await route(
        coreRequest(
          "POST",
          "/v1/webhooks/acct_1/github",
          {
            "x-github-event": "issues",
            "x-github-delivery": "delivery-closed",
            "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
          },
          body,
        ),
        {
          handleDirectRequest: async () => new Response("ok"),
          handleChannelRequest: async (): Promise<void> => {},
        },
      );
      expect(response.status).toBe(200);
      await Promise.all(pending);
    },
  };
}

function record(workspaceId: string, bucket?: string): object {
  return {
    workspaceId: workspaceId,
    config: {
      storage: { provider: "s3", ...(bucket ? { bucket: bucket } : {}) },
    },
  };
}
