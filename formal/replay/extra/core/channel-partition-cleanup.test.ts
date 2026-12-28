import { afterEach, describe, expect, mock, test } from "bun:test";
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
  name === "listFolderReservationKeys"
    ? []
    : name === "latestConversationMessage"
      ? (messages.shift() ?? 1)
      : null,
);
// What the conversation's latest message is, one answer after the other; 1 from then on.
let messages: number[] = [];
let isDelivered = false;
const mutate = mock(
  async (name: string): Promise<unknown> =>
    name === "claimEvent" && !isDelivered,
);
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
  messages = [];
  isDelivered = false;
  query.mockClear();
  mutate.mockClear();
  adminMutation.mockClear();
  setStorageForTests(null);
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
          fence: 0,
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

/** A file server on which the conversation wrote a file; `onDelete` runs before each delete. */
function startWithFolder(onDelete?: (id: string) => void): {
  fileSystem: ReturnType<typeof startFakeFileSystem>;
  disks: () => string[][];
} {
  const fileSystem = startFakeFileSystem();
  fileSystem.before = (method, path): undefined => {
    const id = path.split("/")[3]?.split("?")[0] ?? "";
    if (method === "GET" && !fileSystem.disks.has(id))
      fileSystem.disks.set(id, new Map([["notes/a.txt", new Uint8Array(1)]]));
    if (method === "DELETE") onDelete?.(id);
  };

  return {
    fileSystem: fileSystem,
    disks: () =>
      [...fileSystem.disks.values()].map((files) => [...files.keys()]),
  };
}

describe("channel partition cleanup", (): void => {
  test("a closed issue has the file server delete the files of a disk in the customer's bucket", async (): Promise<void> => {
    install([], {
      provider: "s3",
      bucket: "customer-files",
      prefix: "agents/",
      auth: { type: "anonymous" },
    });
    const fileSystem = startFakeFileSystem();
    const purges: (string | null)[] = [];
    fileSystem.before = (method, path): Response | undefined => {
      if (method !== "DELETE") return undefined;
      purges.push(new URL(path, "http://disk").searchParams.get("files"));

      return Response.json({ status: "purging" }, { status: 202 });
    };
    try {
      await closeIssue(agentConfig({ by: "conversation", alias: "issue" }));

      expect(purges).toEqual(["1"]);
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
        method === "GET" &&
        id &&
        !fileSystem.disks.has(id) &&
        !fileSystem.trash.has(id)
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
      expect(mutate.mock.calls.map(([name]) => name)).toEqual(["claimEvent"]);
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

  test("a closed issue keeps a folder that a new message has again", async (): Promise<void> => {
    install([]);
    messages = [1, 2];
    const { fileSystem, disks } = startWithFolder();
    try {
      await closeIssue(agentConfig({ by: "conversation", alias: "issue" }));

      expect(disks()).toEqual([["notes/a.txt"]]);
      expect(
        fileSystem.requests.map((request) => request.split(" ")[0]),
      ).toEqual(["GET"]);
      expect(query).not.toHaveBeenCalledWith(
        "listFolderReservationKeys",
        expect.anything(),
      );
    } finally {
      fileSystem.stop();
    }
  });

  test("a close delivered again looks at no folder", async (): Promise<void> => {
    const lookups: string[] = [];
    install(lookups);
    isDelivered = true;

    await closeIssue(agentConfig({ by: "conversation", alias: "issue" }));

    expect(lookups).toEqual([]);
  });

  test("a folder that still changes after every pass stays", async (): Promise<void> => {
    install([]);
    let writes = 0;
    const { fileSystem, disks } = startWithFolder((id): void => {
      fileSystem.disks.get(id)?.set("last.md", new Uint8Array(++writes));
    });
    try {
      await closeIssue(agentConfig({ by: "conversation", alias: "issue" }));

      expect(writes).toBe(3);
      expect(disks()).toEqual([["notes/a.txt", "last.md"]]);
    } finally {
      fileSystem.stop();
    }
  });

  test("a file server that refuses the look leaves the folder", async (): Promise<void> => {
    install([]);
    const fileSystem = startFakeFileSystem();
    fileSystem.before = (): Response =>
      Response.json({ error: "down" }, { status: 500 });
    try {
      const result = await closeIssue(
        agentConfig({ by: "conversation", alias: "issue" }),
      );

      expect(result.status).toBe(200);
      expect(fileSystem.requests.some((one) => one.startsWith("DELETE"))).toBe(
        false,
      );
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
    expect(query).not.toHaveBeenCalledWith(
      "listFolderReservationKeys",
      expect.anything(),
    );
    expect(mutate.mock.calls.map(([name]) => name)).toEqual(["claimEvent"]);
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
