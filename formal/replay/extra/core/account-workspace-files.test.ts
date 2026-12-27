import { afterEach, describe, expect, mock, test } from "bun:test";

interface SentCommand {
  name: string;
  input: Record<string, unknown>;
}

const sent: SentCommand[] = [];
let fileSystem: FakeFileSystem | undefined;

function commandClass(
  name: string,
): new (input: Record<string, unknown>) => SentCommand {
  return class {
    readonly name: string = name;
    readonly input: Record<string, unknown>;

    constructor(input: Record<string, unknown>) {
      this.input = input;
    }
  };
}

class FakeS3Client {
  async send(command: SentCommand): Promise<Record<string, unknown>> {
    sent.push(command);
    return {};
  }
}

await mock.module("@aws-sdk/client-s3", () => ({
  S3Client: FakeS3Client,
  CopyObjectCommand: commandClass("copy"),
  DeleteObjectCommand: commandClass("delete"),
  DeleteObjectsCommand: commandClass("deleteMany"),
  GetObjectCommand: commandClass("get"),
  HeadObjectCommand: commandClass("head"),
  ListObjectsV2Command: commandClass("list"),
  PutObjectCommand: commandClass("put"),
}));

const adminMutation = mock(async (): Promise<unknown> => true);
const CLIENT_PATH = import.meta
  .resolve("../../../../apps/core/src/shared/convex/client.ts");
const realClient = await import(CLIENT_PATH);
await mock.module(CLIENT_PATH, () => ({
  ...realClient,
  adminMutation: adminMutation,
}));

const query = mock(async (): Promise<unknown> => null);
const mutate = mock(async (): Promise<unknown> => false);
const RUNTIME_PATH = import.meta
  .resolve("../../../../apps/core/src/shared/convex/runtime.ts");
const realRuntime = await import(RUNTIME_PATH);
await mock.module(RUNTIME_PATH, () => ({
  ...realRuntime,
  runtime: { query: query, mutate: mutate },
}));

// Lazy so the module mocks above are in place first.
const { deleteAccountRuntimeData } =
  await import("../../../../apps/core/src/accounts/cleanup.ts");
const { setStorageForTests } =
  await import("../../../../apps/core/src/shared/storage.ts");
const { workspaceNamespace } =
  await import("../../../../apps/core/src/shared/workspaces.ts");
const { startFakeFileSystem } =
  await import("../../../../apps/core/tests/helpers/file-system.ts");
type FakeFileSystem = ReturnType<typeof startFakeFileSystem>;

process.env["CONVEX_URL"] ??= "https://convex.test";
process.env["CONVEX_DEPLOY_KEY"] ??= "prod:test|key";
const previousBucket = process.env["FILESYSTEM_BUCKET_NAME"];

const ACCOUNT = {
  accountId: "acct_files",
  username: "files",
  secretHash: "hash",
  status: "disabled" as const,
  createdAt: "2026-07-13T00:00:00.000Z",
  updatedAt: "2026-07-13T00:00:00.000Z",
};

function install(workspaces: unknown[]): void {
  setStorageForTests({
    sandboxConfigs: {
      list: async (): Promise<unknown[]> => [],
      removeAllForAccount: async (): Promise<number> => 0,
    },
    workspaceConfigs: {
      list: async (): Promise<unknown[]> => workspaces,
      removeAllForAccount: async (): Promise<number> => 0,
    },
  } as never);
  query.mockImplementation(async () => ({
    page: [],
    cursor: null,
    isDone: true,
  }));
  mutate.mockImplementation(async () => ({
    conversationsDeleted: 0,
    processedEventsDeleted: 0,
    asyncAgentResultDeleted: 0,
    asyncToolResultDeleted: 0,
    sandboxReservationDeleted: 0,
    totalDeleted: 0,
  }));
}

afterEach((): void => {
  sent.length = 0;
  query.mockReset();
  mutate.mockReset();
  setStorageForTests(null);
  fileSystem?.stop();
  fileSystem = undefined;
  for (const name of [
    "FILE_SYSTEM_URL",
    "FILE_SYSTEM_ADMIN_SECRET",
    "FILE_SYSTEM_TOKEN_SECRET",
    "FILE_SYSTEM_MOUNT_ADDRESS",
  ])
    delete process.env[name];
  if (previousBucket === undefined)
    delete process.env["FILESYSTEM_BUCKET_NAME"];
  else process.env["FILESYSTEM_BUCKET_NAME"] = previousBucket;
});

describe("account workspace filesystems", (): void => {
  test("each workspace's disk and its isolated disks are destroyed", async (): Promise<void> => {
    delete process.env["FILESYSTEM_BUCKET_NAME"];
    fileSystem = startFakeFileSystem();
    const own = workspaceNamespace("acct_files", "ws_own");
    const managed = workspaceNamespace("acct_files", "ws_managed");
    const other = workspaceNamespace("acct_other", "ws_own");
    for (const id of [own, `${own}-0123456789abcdef0123`, managed, other])
      fileSystem.disks.set(id, new Map([["a.txt", new Uint8Array([1])]]));
    install([
      { workspaceId: "ws_disk", config: { storage: { provider: "disk" } } },
      {
        workspaceId: "ws_own",
        config: { storage: { bucket: "own-bucket", prefix: "tenant/" } },
      },
      { workspaceId: "ws_managed", config: {} },
    ]);

    const summary = await deleteAccountRuntimeData(ACCOUNT as never);

    expect(summary.filesystemObjectsDeleted).toBe(3);
    expect([...fileSystem.disks.keys()]).toEqual([other]);
    expect(sent).toEqual([]);
  });

  test("an account with no workspaces asks the file server nothing", async (): Promise<void> => {
    delete process.env["FILESYSTEM_BUCKET_NAME"];
    fileSystem = startFakeFileSystem();
    install([]);

    const summary = await deleteAccountRuntimeData(ACCOUNT as never);

    expect(summary.filesystemObjectsDeleted).toBe(0);
    expect(fileSystem.requests).toEqual([]);
  });

  test("a deployment with no file server cannot delete a workspace", async (): Promise<void> => {
    delete process.env["FILESYSTEM_BUCKET_NAME"];
    install([{ workspaceId: "ws_managed", config: {} }]);

    await expect(deleteAccountRuntimeData(ACCOUNT as never)).rejects.toThrow(
      "This deployment has no file server",
    );
  });
});
