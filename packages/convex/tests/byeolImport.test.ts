import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ByeolDisk, importLegacyFilesWith } from "../model/byeol";

const SERVER = { url: "http://byeol.test", bearer: "admin-secret" };

let calls: { method: string; route: string; body: unknown }[];
// What GET /v1/disks/{id} answers; null is a 404.
let status: Record<string, unknown> | null;

beforeEach(() => {
  calls = [];
  status = null;
  vi.stubEnv("LEGACY_WORKSPACE_BUCKET", "platform-files");
  vi.stubEnv("LEGACY_WORKSPACE_BUCKET_ENDPOINT", "https://s3.example.com");
  vi.stubEnv("AWS_REGION", "eu-west-1");
  importLegacyFilesWith(async (prefix: string) => ({
    accessKeyId: `key-for-${prefix}`,
    secretAccessKey: "secret",
  }));
  vi.stubGlobal(
    "fetch",
    async (url: string, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? "GET";
      const route = new URL(url).pathname.replace(/^\/v1\/disks\/[^/]+/, "");
      const body =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method: method, route: route, body: body });
      if (method === "GET" && route === "")
        return status
          ? Response.json(status)
          : Response.json({ error: "no such disk" }, { status: 404 });
      if (route === "/relist")
        return Response.json({ error: "not plain" }, { status: 409 });
      if (route === "/import/delete-source")
        return Response.json(
          {
            error: "the import does not verify",
            report: { mismatched_count: 2 },
          },
          { status: 409 },
        );

      return Response.json({}, { status: method === "PUT" ? 201 : 200 });
    },
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("a managed disk's first create imports its namespace's old prefix with platform keys", async () => {
  const disk = new ByeolDisk(
    SERVER,
    "fs-new",
    undefined,
    "fs-new",
    async () => ({ bytes: 10 }),
  );
  await disk.create();

  expect(calls.map((call) => `${call.method} ${call.route}`)).toEqual([
    "GET ",
    "PUT ",
  ]);
  expect(calls[1]!.body).toEqual({
    limits: { bytes: 10 },
    import: {
      store: "s3://platform-files/fs-new",
      region: "eu-west-1",
      endpoint: "https://s3.example.com",
      credentials: {
        access_key_id: "key-for-fs-new/",
        secret_access_key: "secret",
      },
    },
  });
});

test("a disk made without an import, or done copying, is never asked again in this process", async () => {
  status = {
    bytes: 0,
    inodes: 1,
    writers: 0,
    lease_holder: null,
    in_store: true,
  };
  const disk = new ByeolDisk(SERVER, "fs-old", undefined, "fs-old");
  await disk.create();
  await disk.create();

  expect(calls.map((call) => `${call.method} ${call.route}`)).toEqual([
    "GET ",
    "PUT ",
    "PUT ",
  ]);
  expect(calls[1]!.body).toBeUndefined();
});

test("an unfinished import gets keys again only when Byeol lacks valid ones", async () => {
  const copying = {
    store: "s3://platform-files/fs-copy",
    region: "eu-west-1",
    endpoint: "https://s3.example.com",
    state: "copying",
    files: 3,
    bytes: 30,
    files_done: 1,
    bytes_done: 10,
    error_count: 0,
  };
  status = {
    bytes: 30,
    inodes: 4,
    writers: 0,
    lease_holder: null,
    in_store: true,
    import: { ...copying, credentials: "valid" },
  };
  const disk = new ByeolDisk(SERVER, "fs-copy", undefined, "fs-copy");
  await disk.create();
  expect(calls[1]!.body).toBeUndefined();
  status = { ...status, import: { ...copying, credentials: "missing" } };
  await disk.create();

  expect(calls[3]!.body).toMatchObject({
    import: { store: "s3://platform-files/fs-copy" },
  });
  expect((await disk.summary())?.import).toEqual({
    state: "copying",
    files: 3,
    bytes: 30,
    filesDone: 1,
    bytesDone: 10,
    errorCount: 0,
  });
});

test("an own bucket's status lists what stays on one side, and a managed disk cannot relist", async () => {
  status = {
    bytes: 1,
    inodes: 2,
    writers: 0,
    lease_holder: null,
    in_store: true,
    plain: {
      credentials: "valid",
      pending: 0,
      not_mirrored: [{ key: "bad\u0001name", reason: "a control character" }],
      not_mirrored_count: 1,
      not_imported: [],
      not_imported_count: 0,
    },
    import: { state: "complete", files: 0, bytes: 0 },
  };
  const summary = await new ByeolDisk(SERVER, "fs-plain").summary();

  expect(summary).toMatchObject({
    pendingUploads: 0,
    notMirrored: [{ key: "bad\u0001name", reason: "a control character" }],
    notMirroredCount: 1,
    notImported: [],
    notImportedCount: 0,
  });
  expect(summary).not.toHaveProperty("import");
  await expect(new ByeolDisk(SERVER, "fs-plain").relist()).rejects.toThrow(
    "Only a workspace in your own bucket is listed again",
  );
});

test("a public bucket is made read-only with no keys, and its exclude is never reset", async () => {
  const disk = new ByeolDisk(SERVER, "fs-public");
  const store = { scheme: "gs" as const, bucket: "open-data", prefix: "sets/" };
  await disk.attachPlain(store);
  status = {
    bytes: 0,
    inodes: 1,
    writers: 0,
    lease_holder: null,
    in_store: true,
  };
  await disk.attachPlain(store);

  expect(calls.map((call) => `${call.method} ${call.route}`)).toEqual([
    "GET ",
    "PUT ",
    "GET ",
  ]);
  expect(calls[1]!.body).toEqual({
    plain: { store: "gs://open-data/sets", anonymous: true },
  });
});

test("fresh keys go flat beside the store they are for, as Byeol reads them", async () => {
  await new ByeolDisk(SERVER, "fs-az").attachPlain({
    scheme: "az",
    bucket: "acme/files",
    prefix: "agents/",
    credentials: { tenantId: "t", clientId: "c", clientSecret: "s" },
  });

  expect(calls[0]).toEqual({
    method: "PUT",
    route: "/credentials",
    body: {
      store: "az://acme/files/agents",
      tenant_id: "t",
      client_id: "c",
      client_secret: "s",
    },
  });
});

test("a verify hands a complete import's keys to Byeol again, which drops them after an hour", async () => {
  status = {
    import: { store: "s3://platform-files/fs-done", state: "complete" },
  };
  const disk = new ByeolDisk(SERVER, "fs-done");

  expect(await disk.refreshImport()).toBe(false);
  expect(await disk.refreshImport(true)).toBe(true);

  expect(calls.filter((call) => call.method === "PUT")).toEqual([
    {
      method: "PUT",
      route: "/credentials",
      body: {
        store: "s3://platform-files/fs-done",
        access_key_id: "key-for-fs-done/",
        secret_access_key: "secret",
      },
    },
  ]);
});

test("the old objects are never deleted while a copy does not verify", async () => {
  await expect(
    new ByeolDisk(SERVER, "fs-x").deleteImportSource(),
  ).rejects.toThrow("the import does not verify: 2 files differ");
});
