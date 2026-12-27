import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
  type Mock,
} from "bun:test";
import { resetConvexClientForTests } from "../src/shared/convex/client.ts";
import { getStorage } from "../src/shared/storage.ts";
import { importLegacyFilesWith } from "@broods/convex/model/fileSystem";
import { handleWorkspaceFilesRequest } from "../src/workspace-files.ts";
import { refuseUnknown } from "./helpers/fake-file-system.ts";

const CREATED = "2026-01-01T00:00:00.000Z";
const FILE = "/v1/workspaces/ws_1/file?path=a.txt";
const LINK = "/v1/uploads/link-token-0123456789";
const DOWNLOAD = "/v1/downloads/link-token-0123456789";
const savedEnv = { ...process.env };
let refusal: { status: number; error?: string };
let wrote: boolean;
let linkKind: "attachment" | "upload";
let diskStatus: Record<string, unknown>;
// Given first, in order, to the calls for a file.
let fileAnswers: { status: number; error?: string }[];

beforeEach((): void => {
  refusal = { status: 200 };
  wrote = false;
  linkKind = "upload";
  diskStatus = { bytes: 1 };
  fileAnswers = [];
  process.env.CONVEX_URL = "https://convex.example.com";
  process.env.CONVEX_DEPLOY_KEY = "dev:test|key";
  process.env.FILE_SYSTEM_URL = "https://file-system.example.com";
  process.env.FILE_SYSTEM_ADMIN_SECRET = "admin-secret";
  resetConvexClientForTests();
  spyOn(getStorage().accounts, "getById").mockResolvedValue({
    accountId: "acct_1",
    username: "acme",
    secretHash: "hash",
    status: "active",
    createdAt: CREATED,
    updatedAt: CREATED,
  });
  spyOn(getStorage().workspaceConfigs, "getById").mockResolvedValue({
    accountId: "acct_1",
    workspaceId: "ws_1",
    name: "notes",
    config: { storage: { provider: "s3" } },
    fence: 0,
    createdAt: CREATED,
    updatedAt: CREATED,
  });
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(answer, { preconnect: globalThis.fetch.preconnect }),
  );
});

afterEach((): void => {
  mock.restore();
  process.env = { ...savedEnv };
  resetConvexClientForTests();
});

// Every status the file server answers a file call with, and what the caller reads.
it.each([
  [412, "changed", 409, "the file changed since it was read"],
  [507, "the disk is over its limit", 409, "The workspace is full"],
  [403, "the disk is immutable", 403, "Permission denied: the disk is"],
  [409, "file exists", 409, "file exists"],
  [503, "a mount holds the disk", 503, "The workspace is busy"],
  [400, "the path is a directory", 400, "the path is a directory"],
  [404, "no such file", 404, "Workspace file not found"],
  [408, "the body arrives too slowly", 503, "the body arrives too slowly"],
  [413, "the body is over 64 MiB", 413, "A file write takes up to 64 MiB"],
  [502, "bucket: credentials are expired", 503, "The bucket that holds"],
  [504, "bucket: not listed within 300 s", 503, "The bucket that holds"],
  [401, "missing or wrong bearer token", 502, "File call failed"],
  [500, "input/output error", 502, "File call failed"],
])(
  "The file server's %d (%s) answers %d on the file route",
  async (status, error, expected, message): Promise<void> => {
    refusal = { status: status, error: error };

    const response = await put("/v1/workspaces/ws_1/file?path=a.txt");
    const body = (await response.json()) as { error: { message: string } };

    expect(response.status).toBe(expected);
    expect(body.error.message).toStartWith(message);
    expect(body.error.message).not.toContain('{"error"');
  },
);

describe("on an own bucket whose keys the file server lost in a restart", () => {
  const GONE = { status: 502, error: "bucket: credentials are missing" };

  beforeEach((): void => {
    spyOn(getStorage().workspaceConfigs, "getById").mockResolvedValue({
      accountId: "acct_1",
      workspaceId: "ws_1",
      name: "notes",
      config: {
        storage: {
          provider: "s3",
          bucket: "agent-files",
          prefix: "broods/",
          endpoint: "https://s3.example.com",
          auth: {
            type: "keys",
            accessKeyId: "${KEY_ID}",
            secretAccessKey: "${KEY_SECRET}",
          },
          owner: { accountId: "acct_1", workspaceId: "ws_1" },
        },
      },
      fence: 0,
      createdAt: CREATED,
      updatedAt: CREATED,
    });
    spyOn(
      getStorage().workspaceConfigs,
      "mintBucketCredentials",
    ).mockResolvedValue({
      accessKeyId: "key-id",
      secretAccessKey: "secret",
    });
    diskStatus = {
      bytes: 1,
      plain: {
        credentials: "valid",
        exclude_patterns: ["*/fs-[0-9a-f]{40}/"],
      },
    };
  });

  it("a read is answered, as the keys go again", async (): Promise<void> => {
    fileAnswers = [GONE, { status: 200 }];

    const response = await call("GET", "/v1/workspaces/ws_1/file?path=a.txt");

    expect(response.status).toBe(200);
  });

  it("a write says that nothing was written and when to send it again", async (): Promise<void> => {
    fileAnswers = [{ status: 200 }, GONE];

    const response = await put("/v1/workspaces/ws_1/file?path=a.txt");

    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
    expect(await response.text()).toContain("Nothing was written");
  });
});

it("a HEAD of a folder, whose refusal has no body, answers 400 as its GET does", async (): Promise<void> => {
  refusal = { status: 400 };

  const response = await call("HEAD", "/v1/workspaces/ws_1/file?path=docs");

  expect(response.status).toBe(400);
});

it.each([
  [502, "bucket: connect 10.1.2.3:9000 refused"],
  [504, "bucket: 10.1.2.3:9000 was not listed in time"],
  [413, "bucket: 10.1.2.3:9000 holds more than 9 new objects"],
])(
  "during the import, the old bucket's failure (%d) names its settings, not its host",
  async (status, error): Promise<void> => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    process.env.LEGACY_WORKSPACE_BUCKET = "platform-files";
    const unused = async (): Promise<never> => {
      throw new Error("not asked");
    };
    importLegacyFilesWith(unused);
    try {
      refusal = { status: status, error: error };

      const response = await put("/v1/workspaces/ws_1/file?path=a.txt");
      const text = await response.text();

      expect(response.status).toBe(503);
      expect(text).toContain("LEGACY_WORKSPACE_BUCKET_ENDPOINT");
      expect(text).not.toContain("10.1.2.3");
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      delete process.env.LEGACY_WORKSPACE_BUCKET;
      importLegacyFilesWith(unused);
      log.mockRestore();
    }
  },
);

it("a file of a disk whose old files were never listed is a refusal, not a missing file", async (): Promise<void> => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  process.env.LEGACY_WORKSPACE_BUCKET = "platform-files";
  importLegacyFilesWith(async () => ({
    accessKeyId: "key",
    secretAccessKey: "secret",
  }));
  diskStatus = {
    import: { store: "s3://platform-files/fs", state: "listing" },
  };
  refusal = { status: 502, error: "bucket: no route to host" };
  // Another disk than the tests before opened, which is asked for its listing once.
  spyOn(getStorage().workspaceConfigs, "getById").mockResolvedValue({
    accountId: "acct_1",
    workspaceId: "ws_unlisted",
    name: "notes",
    config: { storage: { provider: "s3" } },
    fence: 0,
    createdAt: CREATED,
    updatedAt: CREATED,
  });
  try {
    const response = await handleWorkspaceFilesRequest(
      new Request("https://core.example.com/v1/workspaces/ws_1/file?path=a", {
        headers: { authorization: "Bearer bcli_login" },
      }),
    );

    expect(response.status).toBe(503);
    expect(await response.text()).toContain("LEGACY_WORKSPACE_BUCKET");
  } finally {
    delete process.env.LEGACY_WORKSPACE_BUCKET;
    importLegacyFilesWith(async () => ({
      accessKeyId: "",
      secretAccessKey: "",
    }));
    log.mockRestore();
  }
});

it("an upload link into a full workspace says so, and into a missing folder is a flat 404", async (): Promise<void> => {
  refusal = { status: 507, error: "the disk is over its limit" };
  const full = await put(LINK);
  refusal = { status: 404, error: "no such disk" };
  const missing = await put(LINK);

  expect(full.status).toBe(409);
  expect(await full.text()).toContain("The workspace is full");
  expect(missing.status).toBe(404);
  expect(await missing.text()).not.toContain("disk");
});

it.each([
  ["PUT", "/v1/workspaces/ws_1/file?path=a.txt", '"v1"', "v1"],
  ["POST", "/v1/workspaces/ws_1/file?path=a.txt", '"v1"', "v1"],
  ["PUT", LINK, '"v1"', "v1"],
  ["PUT", LINK, '""', ""],
])(
  "a %s to %s with If-Match %s is refused once the file changed",
  async (method, path, etag, version): Promise<void> => {
    fileAnswers = [
      { status: 404, error: "no such file" },
      { status: 412, error: "changed" },
    ];
    const response = await call(method, path, "bytes", { "if-match": etag });
    const sent = (globalThis.fetch as unknown as Mock<typeof fetch>).mock.calls
      .map(([input]) => new URL(input instanceof Request ? input.url : input))
      .filter((url) => url.pathname.endsWith("/file"));

    expect(response.status).toBe(409);
    expect(await response.text()).toContain("changed since it was read");
    expect(sent.at(-1)?.searchParams.get("if_version")).toBe(version);
  },
);

it.each([
  ["GET", FILE, '"v7"', 200],
  ["HEAD", FILE, '"v7"', 200],
  ["GET", FILE, "*", 200],
  ["GET", FILE, '"v6", "v7"', 200],
  ["GET", FILE, '"v6"', 412],
  ["HEAD", FILE, '"v6"', 412],
  ["GET", DOWNLOAD, '"v7"', 200],
  ["GET", DOWNLOAD, '"v6"', 412],
])(
  "a %s of %s with If-Match %s answers %d",
  async (method, path, etag, status): Promise<void> => {
    linkKind = "attachment";

    const response = await call(method, path, undefined, { "if-match": etag });

    expect(response.status).toBe(status);
    expect(response.headers.get("etag")).toBe('"v7"');
  },
);

it("a field that only a write has is left out of a read", async (): Promise<void> => {
  const response = await call("GET", `${FILE}&mode=438&uid=1000&gid=1000`);

  expect(response.status).toBe(200);
});

it.each(["/v1/workspaces/ws_1/file?path=a.txt", LINK])(
  "a PUT to %s with If-None-Match is refused before it writes",
  async (path): Promise<void> => {
    const response = await call("PUT", path, "bytes", { "if-none-match": "*" });

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("If-None-Match");
    expect(wrote).toBe(false);
  },
);

async function put(path: string): Promise<Response> {
  return await call("PUT", path, "bytes");
}

async function call(
  method: string,
  path: string,
  body?: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return await handleWorkspaceFilesRequest(
    new Request(`https://core.example.com${path}`, {
      method: method,
      headers: { authorization: "Bearer bcli_login", ...headers },
      body: body,
    }),
  );
}

async function answer(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const request =
    input instanceof Request ? input : new Request(input.toString(), init);
  const url = new URL(request.url);
  if (url.hostname === "file-system.example.com") {
    const unknown = await refuseUnknown(request);
    if (unknown) return unknown;
    const next = url.pathname.endsWith("/file") && fileAnswers.shift();
    if (next)
      return Response.json({ error: next.error }, { status: next.status });
    if (url.pathname.endsWith("/credentials")) return Response.json({});
    if (request.method === "PUT" && url.pathname.endsWith("/file"))
      wrote = true;
    if (request.method === "PUT")
      return Response.json(
        { error: refusal.error },
        { status: refusal.status },
      );

    // A HEAD has no body: only a refusal that names no error is one of it.
    return url.pathname.endsWith("/file")
      ? new Response(null, {
          status: refusal.error ? 404 : refusal.status,
          headers: { "x-file-system-version": "v7" },
        })
      : Response.json(diskStatus);
  }
  const { path } = (await request.json()) as { path: string };

  return Response.json({
    status: "success",
    value: path.endsWith(":resolveByHash")
      ? {
          accountId: "acct_1",
          workspaceId: "ws_1",
          path: "a.txt",
          filename: "a.txt",
          kind: linkKind,
        }
      : {
          account: { _id: "acct_1" },
          lentToAgent: false,
          observed: false,
        },
  });
}
