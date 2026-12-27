import {
  afterEach,
  describe,
  expect,
  mock,
  setSystemTime,
  test,
} from "bun:test";
import { createHmac } from "node:crypto";

interface SentCommand {
  name: string;
  input: Record<string, unknown>;
}

const sent: SentCommand[] = [];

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

// The account reserved no machine, so none is released.
const query = mock(async (name: string): Promise<unknown> =>
  name === "listFolderReservationKeys" ? [] : null,
);
const mutate = mock(async (): Promise<unknown> => false);
const RUNTIME_PATH = import.meta
  .resolve("../../../../apps/core/src/shared/convex/runtime.ts");
const realRuntime = await import(RUNTIME_PATH);
await mock.module(RUNTIME_PATH, () => ({
  ...realRuntime,
  runtime: { query: query, mutate: mutate },
}));

// Lazy so the module mocks above are in place first.
const { createIncomingEventRouter } =
  await import("../../../../apps/core/src/harness/integrations.ts");
const { setStorageForTests } =
  await import("../../../../apps/core/src/shared/storage.ts");
const { coreRequest } =
  await import("../../../../apps/core/tests/helpers/http.ts");
const { startFakeFileSystem } =
  await import("../../../../apps/core/tests/helpers/file-system.ts");
const { workspaceNamespace } =
  await import("../../../../apps/core/src/shared/workspaces.ts");
const { startLegacyImport } =
  await import("../../../../apps/core/src/shared/legacy-import.ts");

const SECRET = "partition-secret";
const BUCKET = "managed-bucket";
const previousBucket = process.env["FILESYSTEM_BUCKET_NAME"];
process.env["FILESYSTEM_BUCKET_NAME"] = BUCKET;
process.env["CONVEX_URL"] ??= "https://convex.test";
process.env["CONVEX_DEPLOY_KEY"] ??= "prod:test|key";
// Core starts with this look at the bucket, which holds no files from before the file system here.
await startLegacyImport();
sent.length = 0;

afterEach((): void => {
  sent.length = 0;
  query.mockClear();
  mutate.mockClear();
  adminMutation.mockClear();
  setStorageForTests(null);
  setSystemTime();
});

function agentConfig(partition: unknown): Record<string, unknown> {
  return {
    channels: {
      github: {
        webhookSecret: SECRET,
        appId: "app-1",
        privateKey: "key",
        ...(partition === undefined ? {} : { partition: partition }),
      },
    },
    workspaces: [
      { workspaceId: "ws_conversation" },
      { workspaceId: "ws_shared" },
      { workspaceId: "ws_missing" },
    ],
  };
}

function install(lookups: string[], storage?: Record<string, unknown>): void {
  setStorageForTests({
    sandboxConfigs: { list: async (): Promise<unknown[]> => [] },
    workspaceConfigs: {
      getById: async (_accountId: string, workspaceId: string) => {
        lookups.push(workspaceId);
        if (workspaceId === "ws_missing") return null;

        return {
          workspaceId: workspaceId,
          config: {
            isolation:
              workspaceId === "ws_conversation" ? "conversation" : "agent",
            ...(storage ? { storage: storage } : {}),
          },
        };
      },
    },
  } as never);
}

async function closeIssue(
  config: Record<string, unknown>,
): Promise<{ status: number; body: string }> {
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
  const signature = `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
  const pending: Promise<unknown>[] = [];
  const agent = {
    accountId: "acct_test",
    agentId: "agent_test",
    name: "Cleanup",
    status: "active" as const,
    config: config,
    createdAt: "2026-04-24T00:00:00.000Z",
    updatedAt: "2026-04-24T00:00:00.000Z",
  };
  const router = createIncomingEventRouter({
    accountLoader: async () =>
      ({
        accountId: "acct_test",
        username: "acct",
        description: "",
        secretHash: "hash",
        status: "active",
        config: {},
        createdAt: "2026-04-24T00:00:00.000Z",
        updatedAt: "2026-04-24T00:00:00.000Z",
      }) as never,
    agentLoader: async () => agent as never,
    agentLister: async () => [agent as never],
    deploymentLoader: async () => null,
    channelRecordLoader: async () => null,
    waitUntil: (promise): void => {
      pending.push(Promise.resolve(promise));
    },
  });
  const response = await router(
    coreRequest(
      "POST",
      "/v1/webhooks/acct_test/github",
      {
        "x-github-event": "issues",
        "x-github-delivery": "delivery-closed",
        "x-hub-signature-256": signature,
      },
      body,
    ),
    {
      handleDirectRequest: async (): Promise<Response> => new Response("ok"),
      handleChannelRequest: async (): Promise<void> => {},
    },
  );
  await Promise.all(pending);

  return { status: response.status, body: await response.text() };
}

describe("channel partition cleanup", (): void => {
  test("a closed issue deletes the files of a disk in the customer's bucket before the disk", async (): Promise<void> => {
    install([], {
      provider: "s3",
      bucket: "customer-files",
      prefix: "agents/",
      auth: { type: "anonymous" },
    });
    const fileSystem = startFakeFileSystem();
    fileSystem.before = (_method, path): undefined => {
      const files = fileSystem.disks.get(
        path.split("/")[3]?.split("?")[0] ?? "",
      );
      if (path.includes("/files?"))
        files?.set("notes/a.txt", new Uint8Array(1));
    };
    try {
      await closeIssue(agentConfig({ by: "conversation", alias: "issue" }));

      const calls = fileSystem.requests.map((request) =>
        request.replace(/fs-[0-9a-f]+(-[0-9a-f]+)?/, "disk"),
      );
      const file = calls.indexOf("DELETE /v1/disks/disk/file");
      expect(file).toBeGreaterThan(calls.indexOf("GET /v1/disks/disk/files"));
      expect(calls.indexOf("DELETE /v1/disks/disk")).toBeGreaterThan(file);
    } finally {
      fileSystem.stop();
    }
  });

  test("a closed issue drops the conversation workspace's disk only", async (): Promise<void> => {
    const lookups: string[] = [];
    install(lookups);
    const fileSystem = startFakeFileSystem();
    // The conversation wrote a file before its issue closed.
    fileSystem.before = (method, path): undefined => {
      const id = path.split("/")[3]?.split("?")[0];
      if (
        method === "POST" &&
        id &&
        path.endsWith("/revoke") &&
        !fileSystem.disks.has(id)
      )
        fileSystem.disks.set(id, new Map([["notes/a.txt", new Uint8Array(1)]]));
    };
    try {
      const result = await closeIssue(
        agentConfig({ by: "conversation", alias: "issue" }),
      );

      expect(result.status).toBe(200);
      expect(lookups).toEqual(["ws_conversation", "ws_shared", "ws_missing"]);
      const base = workspaceNamespace("acct_test", "ws_conversation");
      const disks = new Set(
        fileSystem.requests.map(
          (request) => request.split(" ")[1]?.split("/")[3],
        ),
      );
      expect(disks.size).toBe(1);
      const [disk = ""] = disks;
      expect(disk.startsWith(`${base}-`)).toBe(true);
      expect(fileSystem.requests).toEqual([
        `POST /v1/disks/${disk}/revoke`,
        `GET /v1/disks/${disk}`,
        `POST /v1/disks/${disk}/revoke`,
        `DELETE /v1/disks/${disk}`,
      ]);
      // Purged, not in the trash: an issue that opens again gets an empty disk, not a 409.
      expect(fileSystem.disks.has(disk) || fileSystem.trash.has(disk)).toBe(
        false,
      );
      expect(sent).toEqual([]);
      expect(query).toHaveBeenCalledWith("listFolderReservationKeys", {
        accountId: "acct_test",
        namespace: expect.stringContaining(`${base}/issue/fs-`),
      });
      expect(mutate).not.toHaveBeenCalled();
    } finally {
      fileSystem.stop();
      for (const name of [
        "FILE_SYSTEM_URL",
        "FILE_SYSTEM_ADMIN_SECRET",
        "FILE_SYSTEM_TOKEN_SECRET",
        "FILE_SYSTEM_MOUNT_ADDRESS",
      ])
        delete process.env[name];
    }
  });

  test("a closed issue keeps a folder that a new message is using again", async (): Promise<void> => {
    install([]);
    const fileSystem = startFakeFileSystem();
    const closedAt = Date.now();
    setSystemTime(closedAt);
    fileSystem.before = (method, path): undefined => {
      const id = path.split("/")[3]?.split("?")[0] ?? "";
      if (method !== "POST" || fileSystem.disks.has(id)) {
        setSystemTime(Date.now() + 20_000);

        return;
      }
      fileSystem.disks.set(id, new Map([["notes/a.txt", new Uint8Array(1)]]));
      fileSystem.settings.set(id, {
        snapshots: new Map(),
        revokedSubs: [],
        writerFrom: closedAt,
      });
    };
    try {
      await closeIssue(agentConfig({ by: "conversation", alias: "issue" }));

      expect([...fileSystem.disks.values()].map((files) => files.size)).toEqual(
        [1],
      );
      expect(query).not.toHaveBeenCalled();
      expect(mutate).not.toHaveBeenCalled();
    } finally {
      fileSystem.stop();
    }
  });

  test("a closed issue leaves an old disk workspace and its sandboxes alone", async (): Promise<void> => {
    const lookups: string[] = [];
    install(lookups, { provider: "disk" });

    const result = await closeIssue(
      agentConfig({ by: "conversation", alias: "issue" }),
    );

    expect(result.status).toBe(200);
    expect(lookups).toEqual(["ws_conversation", "ws_shared", "ws_missing"]);
    expect(query).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
  });

  test("a shared partition cleans nothing", async (): Promise<void> => {
    const lookups: string[] = [];
    install(lookups);

    const result = await closeIssue(agentConfig({ by: "shared" }));

    expect(result.status).toBe(200);
    expect(lookups).toEqual([]);
    expect(sent).toEqual([]);
  });

  test("a channel with no partition cleans nothing", async (): Promise<void> => {
    const lookups: string[] = [];
    install(lookups);

    await closeIssue(agentConfig(undefined));

    expect(lookups).toEqual([]);
    expect(sent).toEqual([]);
  });
});

process.on("exit", (): void => {
  if (previousBucket === undefined)
    delete process.env["FILESYSTEM_BUCKET_NAME"];
  else process.env["FILESYSTEM_BUCKET_NAME"] = previousBucket;
});
