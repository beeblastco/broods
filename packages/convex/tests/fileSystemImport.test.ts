import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FileSystemDisk, importLegacyFilesWith } from "../model/fileSystem";
import { clientErrorData } from "../model/clientError";

const SERVER = { url: "http://file-system.test", bearer: "admin-secret" };

let calls: { method: string; route: string; body: unknown }[];
// What GET /v1/disks/{id} answers; null is a 404.
let status: { import?: object; [field: string]: unknown } | null;
// What a change of the hidden folders answers when it is refused.
let unhidden: { code: number; error?: string } | undefined;
// What a create answers when it is refused.
let refusal: Response | undefined;

beforeEach(() => {
  calls = [];
  status = null;
  refusal = undefined;
  unhidden = undefined;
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
        typeof init?.body === "string" && !route.startsWith("/file")
          ? JSON.parse(init.body)
          : undefined;
      calls.push({ method: method, route: route, body: body });
      if (method === "GET" && route === "")
        return status
          ? Response.json(status)
          : Response.json({ error: "no such disk" }, { status: 404 });
      if (method === "PUT" && refusal) return refusal;
      if (route === "/exclude" && unhidden)
        return new Response(
          unhidden.error && JSON.stringify({ error: unhidden.error }),
          { status: unhidden.code },
        );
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

      if (method !== "PUT") return Response.json({});
      // A create answers the disk's status: what was there, or what was asked for, now listed.
      const from = body?.import
        ? { ...body.import, ...status?.import, state: "copying" }
        : status?.import;

      return Response.json(
        { ...body, ...status, ...(from ? { import: from } : {}) },
        { status: 201 },
      );
    },
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("a managed disk's first create imports its namespace's old prefix with platform keys", async () => {
  const disk = new FileSystemDisk(SERVER, "fs-new", undefined, "fs-new", {
    limits: async () => ({ bytes: 10 }),
  });
  await disk.create();

  expect(calls.map((call) => `${call.method} ${call.route}`)).toEqual([
    "GET ",
    "PUT ",
  ]);
  expect(calls[1]!.body).toEqual({
    limits: { bytes: 10 },
    ack: "store",
    import: {
      store: "s3://platform-files/fs-new",
      region: "eu-west-1",
      endpoint: "https://s3.example.com",
      credentials: {
        access_key_id: "key-for-fs-new/",
        secret_access_key: "secret",
      },
      exclude_patterns: ["*/fs-[0-9a-f]{40}/"],
    },
  });
});

test("no disk is made while the old bucket gives no keys, and the refusal names its settings", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  importLegacyFilesWith(async () => {
    throw new Error("connect ECONNREFUSED 10.1.2.3:9000");
  });
  const disk = new FileSystemDisk(SERVER, "fs-new", undefined, "fs-new");

  const refusal: unknown = await disk.create().catch((error) => error);

  expect(clientErrorData(refusal)).toEqual({
    code: "service_unavailable",
    message: expect.stringContaining("LEGACY_WORKSPACE_BUCKET_ENDPOINT"),
  });
  expect(String(refusal)).not.toContain("10.1.2.3");
  expect(log).toHaveBeenCalledOnce();
  expect(calls.map((call) => call.method)).toEqual(["GET"]);
});

test("The file server failing on the old bucket is the same refusal, and its own gateway's is not", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const refused = async (status: number, body: string): Promise<unknown> => {
    refusal = new Response(body, { status: status });

    return clientErrorData(
      await new FileSystemDisk(SERVER, "fs-new", undefined, "fs-new")
        .create()
        .catch((error) => error),
    );
  };
  const unread = {
    code: "service_unavailable",
    message: expect.stringContaining("LEGACY_WORKSPACE_BUCKET_ENDPOINT"),
  };

  expect(await refused(502, '{"error":"bucket: no route to host"}')).toEqual(
    unread,
  );
  expect(await refused(504, '{"error":"bucket: not listed in time"}')).toEqual(
    unread,
  );
  // Too many old objects, or settings that cannot be right.
  for (const status of [400, 413])
    expect(await refused(status, '{"error":"bucket: too many"}')).toEqual(
      unread,
    );
  expect(log).toHaveBeenCalledTimes(4);
  expect(await refused(502, "Bad Gateway")).not.toEqual(unread);
});

test("what the file server tells an operator does not reach a caller as it is", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const message = async (use: Promise<unknown>): Promise<string> =>
    String(await use.catch((error: unknown) => error));
  const refuse = (status: number, error?: string, code?: string): void => {
    refusal = new Response(
      error && JSON.stringify({ error: error, code: code }),
      { status: status },
    );
  };
  const own = new FileSystemDisk(SERVER, "fs-own");
  const store = {
    bucket: "acme",
    prefix: "",
    credentials: { accessKeyId: "id", secretAccessKey: "secret" },
  };

  refuse(
    409,
    "the disk is in the trash: undelete it, or delete it with ?purge=1",
    "trashed",
  );
  expect(await message(own.write("a.txt", "a"))).toMatch(
    /in the trash(?!.*purge)/,
  );
  refuse(413, "bucket: the prefix holds more than 9 new objects");
  expect(await message(own.write("a.txt", "a"))).toContain("more than 9");

  // An existing disk that cannot get the rule.
  refusal = undefined;
  status = { listed: true, plain: {} };
  for (const [code, error, told] of [
    [404, undefined, "a build that knows exclude_patterns"],
    [405, undefined, "a build that knows exclude_patterns"],
    [409, '"agent/fs-1/pay.txt" is only on this disk', "cannot be kept apart"],
  ] as const) {
    unhidden = { code: code, error: error };
    const answer = await message(own.attachPlain(store));
    expect(answer).toContain(told);
    expect(answer).not.toContain("pay.txt");
  }
});

test("a disk whose old files were never listed is not opened as an empty one", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const listing = {
    store: "s3://platform-files/fs-unlisted",
    state: "listing",
    credentials: "valid",
  };
  status = { import: listing };
  refusal = new Response('{"error":"bucket: no route to host"}', {
    status: 502,
  });
  const disk = new FileSystemDisk(
    SERVER,
    "fs-unlisted",
    undefined,
    "fs-unlisted",
  );
  const opens = async (): Promise<unknown[]> =>
    await Promise.all(
      [disk.entries(), disk.read("a.txt"), disk.write("a.txt", "a")].map(
        (call) => call.then(() => "opened", clientErrorData),
      ),
    );
  for (const answer of await opens())
    expect(answer).toMatchObject({ code: "service_unavailable" });
  expect(calls.some((call) => call.route !== "")).toBe(false);

  // The bucket is back: the next use lists it first.
  refusal = undefined;
  calls = [];
  await disk.write("a.txt", "a");
  expect(calls.map((call) => `${call.method} ${call.route}`)).toEqual([
    "GET ",
    "GET ",
    "PUT ",
    "PUT /file",
  ]);
});

test("a file server that would import private folders into the shared disk is refused, its disk purged", async () => {
  refusal = Response.json({ import: { state: "copying" } }, { status: 201 });
  await expect(
    new FileSystemDisk(SERVER, "fs-new", undefined, "fs-new").create(),
  ).rejects.toThrow("a build that knows exclude_patterns");

  expect(calls.map((call) => call.method)).toEqual(["GET", "PUT", "DELETE"]);
});

test.each(["copying", "complete"])(
  "a disk whose import is %s without the rule is refused by every process, and never deleted",
  async (state) => {
    // Its create's answer was lost, so nobody was told.
    status = {
      import: {
        store: "s3://platform-files/fs",
        state: state,
        credentials: "valid",
      },
    };
    for (const cutover of [true, false]) {
      if (!cutover) vi.stubEnv("LEGACY_WORKSPACE_BUCKET", "");
      importLegacyFilesWith(async () => ({
        accessKeyId: "key",
        secretAccessKey: "secret",
      }));
      const id = `fs-${state}-${cutover}`;
      const disk = new FileSystemDisk(SERVER, id, undefined, id);
      for (const use of [disk.create(), disk.list(), disk.read("a.txt")])
        await expect(use).rejects.toThrow(
          "a build that knows exclude_patterns",
        );
    }

    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    expect(calls.some((call) => call.route !== "")).toBe(false);
  },
);

test("an unlisted disk stays closed when the old bucket's setting went too early", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubEnv("LEGACY_WORKSPACE_BUCKET", "");
  importLegacyFilesWith(async () => ({
    accessKeyId: "key",
    secretAccessKey: "secret",
  }));
  status = {
    import: { store: "s3://platform-files/fs-early", state: "listing" },
  };
  const disk = new FileSystemDisk(SERVER, "fs-early", undefined, "fs-early");

  for (const use of [disk.create(), disk.list(), disk.write("a.txt", "a")])
    await expect(use).rejects.toThrow("LEGACY_WORKSPACE_BUCKET");
  expect(calls.some((call) => call.route !== "")).toBe(false);
  expect(log).toHaveBeenCalled();
});

test("the old bucket's setting works in a process that started without it", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubEnv("LEGACY_WORKSPACE_BUCKET", "");
  vi.stubEnv("FILESYSTEM_BUCKET_NAME", "platform-files");
  importLegacyFilesWith(
    async () => ({ accessKeyId: "key", secretAccessKey: "secret" }),
    async () => [`fs-${"a".repeat(40)}/`],
  );
  const disk = new FileSystemDisk(SERVER, "fs-later", undefined, "fs-later");
  await expect(disk.write("a.txt", "a")).rejects.toThrow(
    "LEGACY_WORKSPACE_BUCKET",
  );

  vi.stubEnv("LEGACY_WORKSPACE_BUCKET", "platform-files");
  await disk.write("a.txt", "a");

  expect(calls.find((call) => call.method === "PUT")?.body).toMatchObject({
    import: { store: "s3://platform-files/fs-later" },
  });
});

test("a process without the old bucket's keys never makes an old workspace's first disk", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.resetModules();
  const keyless = await import("../model/fileSystem");
  const disk = new keyless.FileSystemDisk(
    SERVER,
    "fs-first",
    undefined,
    "fs-first",
  );

  for (const use of [
    disk.create(),
    disk.createCheckpoint("v1"),
    disk.write("a.txt", "a"),
    disk.size("a.txt"),
    disk.list(),
  ])
    await expect(use).rejects.toThrow("LEGACY_WORKSPACE_BUCKET");
  expect(calls.every((call) => call.method === "GET")).toBe(true);
});

test.each<[string, (() => Promise<string[]>) | undefined]>([
  ["holds old files", async () => [`fs-${"a".repeat(40)}/`]],
  [
    "cannot be listed",
    async (): Promise<never> => {
      throw new Error("connect ECONNREFUSED 10.1.2.3:9000");
    },
  ],
  ["cannot be listed by this process", undefined],
])(
  "with the old bucket's setting missing, no first disk is made while the platform bucket %s",
  async (_why, folders) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("LEGACY_WORKSPACE_BUCKET", "");
    vi.stubEnv("FILESYSTEM_BUCKET_NAME", "platform-files");
    importLegacyFilesWith(
      async () => ({ accessKeyId: "key", secretAccessKey: "secret" }),
      folders,
    );
    // One of its own per row, as a process looks at a disk once.
    const id = `fs-${crypto.randomUUID()}`;
    const disk = new FileSystemDisk(SERVER, id, undefined, id);

    for (const use of [
      disk.create(),
      disk.createCheckpoint("v1"),
      disk.write("a.txt", "a"),
      disk.size("a.txt"),
      disk.list(),
    ]) {
      const refusal: unknown = await use.catch((error) => error);
      expect(clientErrorData(refusal)).toEqual({
        code: "service_unavailable",
        message: expect.stringContaining("LEGACY_WORKSPACE_BUCKET"),
      });
      expect(String(refusal)).not.toContain("10.1.2.3");
    }
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    expect(log).toHaveBeenCalledTimes(5);

    // One that exists is not asked about.
    status = {};
    await disk.write("a.txt", "a");
  },
);

test("a new installation asks for old files once, and then makes its disks as ever", async () => {
  vi.resetModules();
  const fresh = await import("../model/fileSystem");
  vi.stubEnv("LEGACY_WORKSPACE_BUCKET", "");
  vi.stubEnv("FILESYSTEM_BUCKET_NAME", "platform-files");
  const folders = vi.fn(async () => ["fs-notes/", `fs-${"a".repeat(41)}/`]);
  fresh.importLegacyFilesWith(async () => {
    throw new Error("not asked");
  }, folders);

  for (const id of ["fs-one", "fs-two"])
    await new fresh.FileSystemDisk(SERVER, id, undefined, id).create();

  expect(folders.mock.calls).toEqual([["platform-files", "fs-"]]);
  expect(calls.map((call) => call.method)).toEqual(["GET", "PUT", "PUT"]);
  expect(calls.at(-1)?.body).toEqual({ ack: "store" });
});

test("the old bucket's refusal reads the same in a process without its keys", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubEnv("LEGACY_WORKSPACE_BUCKET", "");
  importLegacyFilesWith(async () => ({
    accessKeyId: "key",
    secretAccessKey: "secret",
  }));
  status = {
    import: {
      store: "s3://platform-files/fs-keyless",
      state: "copying",
      exclude_patterns: ["*/fs-[0-9a-f]{40}/"],
    },
  };
  const disk = new FileSystemDisk(
    SERVER,
    "fs-keyless",
    undefined,
    "fs-keyless",
  );

  for (const code of [413, 502]) {
    refusal = Response.json(
      { error: "bucket: s3://platform-files holds too much" },
      { status: code },
    );
    const error: unknown = await disk.write("a.txt", "a").catch((e) => e);
    expect(clientErrorData(error)).toEqual({
      code: "service_unavailable",
      message: expect.stringContaining("LEGACY_WORKSPACE_BUCKET_ENDPOINT"),
    });
  }
});

test("The file server's own refusal of an unlisted disk is a clear 503, on an own bucket and a managed disk", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const refused = async (use: Promise<unknown>): Promise<unknown> =>
    clientErrorData(await use.catch((error: unknown) => error));
  const listing = (): Response =>
    Response.json(
      {
        error: "the disk is still listing its bucket: no route to 10.1.2.3",
        code: "listing",
      },
      { status: 503 },
    );
  const own = {
    code: "service_unavailable",
    message: expect.stringContaining("bucket is not listed yet"),
  };
  const store = {
    bucket: "acme",
    prefix: "",
    credentials: { accessKeyId: "id", secretAccessKey: "secret" },
  };
  refusal = listing();
  expect(
    await refused(new FileSystemDisk(SERVER, "fs-own").write("a.txt", "a")),
  ).toEqual(own);
  refusal = listing();
  expect(
    await refused(
      new FileSystemDisk(SERVER, "fs-m", undefined, "fs-m").write("a.txt", "a"),
    ),
  ).toEqual({
    code: "service_unavailable",
    message: expect.stringContaining("LEGACY_WORKSPACE_BUCKET"),
  });

  // Nothing opens such a disk: not a read, a mount or a token, which all attach first.
  refusal = undefined;
  status = {
    listed: false,
    plain: { exclude_patterns: ["*/fs-[0-9a-f]{40}/"] },
  };
  expect(
    await refused(new FileSystemDisk(SERVER, "fs-own").attachPlain(store)),
  ).toEqual(own);
});

test.each([
  ["made without an import", {}],
  [
    "done copying",
    { import: { state: "complete", exclude_patterns: ["*/fs-[0-9a-f]{40}/"] } },
  ],
])(
  "a create on a disk that is %s asks how it stands, and sends no import",
  async (_what, stands) => {
    status = stands;
    const disk = new FileSystemDisk(SERVER, "fs-old", undefined, "fs-old");
    await disk.create();
    await disk.create();

    expect(calls.map((call) => `${call.method} ${call.route}`)).toEqual([
      "GET ",
      "PUT ",
      "GET ",
      "PUT ",
    ]);
    expect(calls[3]!.body).toEqual({ ack: "store" });
  },
);

test("a purged disk is made over its old files again by a process that saw its import complete", async () => {
  status = {
    import: {
      store: "s3://platform-files/fs-purged",
      state: "complete",
      exclude_patterns: ["*/fs-[0-9a-f]{40}/"],
    },
  };
  const disk = new FileSystemDisk(SERVER, "fs-purged", undefined, "fs-purged");
  await disk.create();
  status = null;
  await disk.create();

  expect(calls.at(-1)?.body).toMatchObject({
    import: { store: "s3://platform-files/fs-purged" },
  });
});

test("a file call finds an opened disk's old files again after a purge, and asks nothing once the cutover is over", async () => {
  const done = {
    import: {
      state: "complete",
      exclude_patterns: ["*/fs-[0-9a-f]{40}/"],
    },
  };
  const disk = new FileSystemDisk(SERVER, "fs-opened", undefined, "fs-opened");
  status = done;
  await disk.size("a.txt");
  status = null;
  await disk.size("a.txt");

  expect(calls.find((call) => call.method === "PUT")?.body).toMatchObject({
    import: { store: "s3://platform-files/fs-opened" },
  });

  vi.stubEnv("LEGACY_WORKSPACE_BUCKET", "");
  calls = [];
  await disk.size("a.txt");
  expect(calls.map((call) => `${call.method} ${call.route}`)).toEqual([
    "HEAD /file",
  ]);
});

test("a listing that failed is asked for again, though the file server still has its keys", async () => {
  status = {
    import: {
      store: "s3://platform-files/fs-retry",
      state: "listing",
      credentials: "valid",
    },
  };
  await new FileSystemDisk(SERVER, "fs-retry", undefined, "fs-retry").create();

  expect(calls[1]!.body).toMatchObject({
    import: { store: "s3://platform-files/fs-retry" },
  });
});

test("an unfinished import gets keys again only when the file server lacks valid ones", async () => {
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
    exclude_patterns: ["*/fs-[0-9a-f]{40}/"],
  };
  status = {
    bytes: 30,
    inodes: 4,
    writers: 0,
    lease_holder: null,
    in_store: true,
    import: { ...copying, credentials: "valid" },
  };
  const disk = new FileSystemDisk(SERVER, "fs-copy", undefined, "fs-copy");
  await disk.create();
  expect(calls[1]!.body).toEqual({ ack: "store" });
  status = { ...status, import: { ...copying, credentials: "missing" } };
  await disk.create();

  // With the rule: a purge in between makes this the disk's first create.
  expect(calls[3]!.body).toMatchObject({
    import: {
      store: "s3://platform-files/fs-copy",
      exclude_patterns: ["*/fs-[0-9a-f]{40}/"],
    },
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
  const summary = await new FileSystemDisk(SERVER, "fs-plain").summary();

  expect(summary).toMatchObject({
    pendingUploads: 0,
    notMirrored: [{ key: "bad\u0001name", reason: "a control character" }],
    notMirroredCount: 1,
    notImported: [],
    notImportedCount: 0,
  });
  expect(summary).not.toHaveProperty("import");
  await expect(new FileSystemDisk(SERVER, "fs-plain").relist()).rejects.toThrow(
    "Only a workspace in your own bucket is listed again",
  );
});

test("a public bucket is made read-only with no keys, and its exclude is never reset", async () => {
  const disk = new FileSystemDisk(SERVER, "fs-public");
  const store = { scheme: "gs" as const, bucket: "open-data", prefix: "sets/" };
  await disk.attachPlain(store);
  status = {
    bytes: 0,
    inodes: 1,
    writers: 0,
    lease_holder: null,
    in_store: true,
    plain: { exclude_patterns: ["*/fs-[0-9a-f]{40}/"] },
  };
  await disk.attachPlain(store);

  expect(calls.map((call) => `${call.method} ${call.route}`)).toEqual([
    "GET ",
    "PUT ",
    "GET ",
    "GET ",
  ]);
  expect(calls[1]!.body).toEqual({
    plain: {
      store: "gs://open-data/sets",
      anonymous: true,
      exclude_patterns: ["*/fs-[0-9a-f]{40}/"],
    },
  });
});

test("fresh keys go flat beside the store they are for, as the file server reads them", async () => {
  status = { plain: { exclude_patterns: ["*/fs-[0-9a-f]{40}/"] } };
  await new FileSystemDisk(SERVER, "fs-az").attachPlain({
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

test("a verify hands a complete import's keys to the file server again, which drops them after an hour", async () => {
  status = {
    import: { store: "s3://platform-files/fs-done", state: "complete" },
  };
  const disk = new FileSystemDisk(SERVER, "fs-done");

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
    new FileSystemDisk(SERVER, "fs-x").deleteImportSource(),
  ).rejects.toThrow("the import does not verify: 2 files differ");
});
