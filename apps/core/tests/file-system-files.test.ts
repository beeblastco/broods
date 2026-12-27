import { afterAll, afterEach, beforeEach, expect, it } from "bun:test";
import { createHmac } from "node:crypto";
import type { FileSystemRevocation } from "@broods/convex/model/fileSystem";
import { handleFileSystemFilesRequest } from "../src/file-system-files.ts";
import {
  mintFileSystemToken,
  workspaceDisk,
  type FileSystemTokenGrant,
} from "../src/harness/sandbox/file-system-mount.ts";
import {
  resetStorageForTests,
  setStorageForTests,
} from "../src/shared/storage.ts";
import { refuseUnknown } from "./helpers/fake-file-system.ts";

// What a file tool may send along; each call takes only some of it.
const EVERY_FIELD =
  "path=a&at=v1&append=1&create=1&recursive=1&limit=10&cursor=c1&mode=511&uid=0&if_version=v6";
const SECRET = "token-secret-0123456789abcdef0123456789";
const ADMIN_SECRET = "admin-secret-0123456789abcdef0123456789";
const DISK = "fs-0123abcd";
const LATER = Date.now() + 60 * 60 * 1000;
const FILES: FileSystemTokenGrant = { aud: "files", account: "acct_live" };

let seen: { method: string; url: string; auth: string; body: string }[] = [];
// What the disk's status says it refuses.
let revoked: FileSystemRevocation & { tokensFrom?: number } = {};
// How many file calls it still refuses for want of the bucket's keys.
let keysLost = 0;
const fileSystem = Bun.serve({
  port: 0,
  fetch: async (request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    const unknown = await refuseUnknown(request);
    if (unknown) return unknown;
    if (/^\/v1\/disks\/[^/]+$/.test(pathname))
      return Response.json({
        bytes: 0,
        writers: 0,
        revoked: revoked,
        tokens_from: revoked.tokensFrom,
        plain: { exclude_patterns: ["*/fs-[0-9a-f]{40}/"] },
      });
    if (pathname.endsWith("/credentials")) return Response.json({});
    if (keysLost > 0) {
      keysLost -= 1;

      return Response.json(
        { error: "bucket: credentials are missing" },
        { status: 502 },
      );
    }
    seen.push({
      method: request.method,
      url: request.url.slice(fileSystem.url.origin.length),
      auth: request.headers.get("authorization") ?? "",
      body: await request.text(),
    });

    return new Response("from file-system", {
      status: 207,
      headers: { "x-file-system-version": "v7" },
    });
  },
});

beforeEach((): void => {
  seen = [];
  revoked = {};
  process.env.FILE_SYSTEM_URL = fileSystem.url.origin;
  process.env.FILE_SYSTEM_ADMIN_SECRET = ADMIN_SECRET;
  process.env.FILE_SYSTEM_TOKEN_SECRET = SECRET;
  setStorageForTests({
    accounts: {
      getById: async function (accountId: string) {
        return { status: accountId === "acct_live" ? "active" : "disabled" };
      },
    },
    workspaceConfigs: {
      mintBucketCredentials: async function () {
        return { accessKeyId: "key-id", secretAccessKey: "secret" };
      },
    },
  } as never);
});

afterEach((): void => {
  resetStorageForTests();
});

afterAll(async (): Promise<void> => {
  await fileSystem.stop(true);
});

it("takes a token signed with the previous secret while an operator rotates it, and no longer", async (): Promise<void> => {
  const old = token(DISK, false);
  process.env.FILE_SYSTEM_TOKEN_SECRET =
    "rotated-secret-0123456789abcdef01234567";

  const rotated = await call("GET", `${DISK}/file?path=a.txt`, old);
  process.env.FILE_SYSTEM_TOKEN_SECRET_PREVIOUS = SECRET;
  const during = await call("GET", `${DISK}/file?path=a.txt`, old);
  delete process.env.FILE_SYSTEM_TOKEN_SECRET_PREVIOUS;

  expect(rotated.status).toBe(401);
  expect(during.status).toBe(207);
});

it("sends an own bucket's keys again when a restarted file server lost them", async (): Promise<void> => {
  const { id } = await workspaceDisk(
    {
      provider: "s3",
      bucket: "agent-files",
      prefix: "broods/",
      endpoint: "https://s3.example.com",
      auth: {
        type: "keys",
        accessKeyId: "${KEY_ID}",
        secretAccessKey: "${KEY_SECRET}",
      },
      owner: { accountId: "acct_live", workspaceId: "ws_1" },
    },
    "fs-0123abcd",
  );
  keysLost = 1;
  const read = await call("GET", `${id}/file?path=a.txt`, token(id, false));
  keysLost = 1;
  const write = await call(
    "PUT",
    `${id}/file?path=a.txt`,
    token(id, true),
    "bytes",
  );

  expect(read.status).toBe(207);
  expect(write.status).toBe(503);
  expect(write.headers.get("retry-after")).toBe("5");
  expect(await write.text()).toContain("Nothing was written");
});

it("forwards a listing's paging and a recursive delete, and nothing else", async (): Promise<void> => {
  await call(
    "GET",
    `${DISK}/files?path=a&recursive=1&limit=10&cursor=c1&at=v1`,
    token(DISK, false),
  );
  await call(
    "DELETE",
    `${DISK}/file?path=a&recursive=1&purge=1`,
    token(DISK, true),
  );

  expect(seen.map((request) => request.url)).toEqual([
    `/v1/disks/${DISK}/files?path=a&recursive=1&limit=10&cursor=c1`,
    `/v1/disks/${DISK}/file?path=a&recursive=1`,
  ]);
});

it("forwards a write on the token's disk with the admin secret and only path and mode", async (): Promise<void> => {
  const response = await call(
    "PUT",
    `${DISK}/file?path=a%2Fb.txt&mode=511&uid=0`,
    token(DISK, true),
    "bytes",
  );

  expect(response.status).toBe(207);
  expect(await response.text()).toBe("from file-system");
  expect(seen).toEqual([
    {
      method: "PUT",
      url: `/v1/disks/${DISK}/file?path=a%2Fb.txt&mode=511`,
      auth: `Bearer ${ADMIN_SECRET}`,
      body: "bytes",
    },
  ]);
});

it("forwards a conditional write's version and hands back the file's version", async (): Promise<void> => {
  const response = await call(
    "PUT",
    `${DISK}/file?path=a.txt&if_version=v6`,
    token(DISK, true),
    "bytes",
  );

  expect(response.headers.get("x-file-system-version")).toBe("v7");
  expect(seen.map((call) => call.url)).toEqual([
    `/v1/disks/${DISK}/file?path=a.txt&if_version=v6`,
  ]);
});

it.each([
  ["from before the disk", { tokensFrom: LATER }, [401, 401]],
  [
    "from before its session's cut",
    { sub_before: { sbx_1: LATER } },
    [401, 207],
  ],
  ["from after every cut", { before: 1, sub_before: { sbx_1: 1 } }, [207, 207]],
])("a token %s", async (name, cut, statuses): Promise<void> => {
  revoked = cut;
  const disk = `fs-${name.replace(/\W/g, "-")}`;

  const answers = ["sbx_1", "sbx_2"].map((sub) =>
    call(
      "GET",
      `${disk}/files?path=`,
      token(disk, true, 60, { ...FILES, sub: sub }),
    ),
  );

  expect((await Promise.all(answers)).map((answer) => answer.status)).toEqual(
    statuses,
  );
});

it("refuses a token the disk revoked, by its cut or its sandbox, and a body over 64 MiB, before the file system sees it", async (): Promise<void> => {
  revoked = { subs: ["sbx_gone"] };
  const bySub = await call(
    "GET",
    "fs-revoked-sub/files?path=",
    token("fs-revoked-sub", true, 60, {
      aud: "files",
      account: "acct_live",
      sub: "sbx_gone",
    }),
  );
  revoked = { before: Date.now() + 1 };
  const byCut = await call(
    "GET",
    "fs-revoked-cut/files?path=",
    token("fs-revoked-cut", true),
  );
  revoked = {};
  const tooBig = await handleFileSystemFilesRequest(
    new Request(
      `http://core/v1/file-system/v1/disks/fs-too-big/file?path=big`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token("fs-too-big", true)}`,
          "Content-Length": String(64 * 1024 * 1024 + 1),
        },
        body: "x",
      },
    ),
  );

  const streamed = await handleFileSystemFilesRequest(
    new Request(
      `http://core/v1/file-system/v1/disks/fs-too-big/file?path=big`,
      {
        method: "PUT",
        headers: { Authorization: `Bearer ${token("fs-too-big", true)}` },
        body: new ReadableStream({
          start: function (controller): void {
            for (let mib = 0; mib <= 64; mib++)
              controller.enqueue(new Uint8Array(1024 * 1024));
            controller.close();
          },
        }),
      },
    ),
  );

  expect([bySub.status, byCut.status, tooBig.status]).toEqual([401, 401, 413]);
  expect(streamed.status).toBe(413);
  expect(seen).toHaveLength(0);
});

it("sends the file server no field that the call does not take", async (): Promise<void> => {
  const calls = [
    ["GET", "file"],
    ["HEAD", "file"],
    ["PUT", "file"],
    ["POST", "file"],
    ["PATCH", "file"],
    ["DELETE", "file"],
    ["GET", "files"],
  ] as const;
  for (const [method, route] of calls)
    expect(
      (
        await call(
          method,
          `${DISK}/${route}?${EVERY_FIELD}`,
          token(DISK, true),
          method === "PUT" || method === "POST" ? "bytes" : undefined,
        )
      ).status,
    ).toBe(207);

  expect(seen.map(({ method, url }) => `${method} ${url}`)).toEqual([
    `GET /v1/disks/${DISK}/file?path=a`,
    `HEAD /v1/disks/${DISK}/file?path=a`,
    `PUT /v1/disks/${DISK}/file?path=a&mode=511&if_version=v6`,
    `POST /v1/disks/${DISK}/file?path=a&mode=511&if_version=v6&append=1&create=1`,
    `PATCH /v1/disks/${DISK}/file?path=a&mode=511&if_version=v6`,
    `DELETE /v1/disks/${DISK}/file?path=a&if_version=v6&recursive=1`,
    `GET /v1/disks/${DISK}/files?path=a&recursive=1&limit=10&cursor=c1`,
  ]);
});

it("forwards an append and a mode change, and only their own flags", async (): Promise<void> => {
  await call(
    "POST",
    `${DISK}/file?path=log.txt&append=1&create=1&offset=0`,
    token(DISK, true),
    "line\n",
  );
  await call(
    "PATCH",
    `${DISK}/file?path=run.sh&mode=511&uid=0`,
    token(DISK, true),
  );

  expect(seen.map((call) => `${call.method} ${call.url} ${call.body}`)).toEqual(
    [
      `POST /v1/disks/${DISK}/file?path=log.txt&append=1&create=1 line\n`,
      `PATCH /v1/disks/${DISK}/file?path=run.sh&mode=511 `,
    ],
  );
});

it("refuses another disk, an expired, read-only or malformed token on a write, and a route it does not pass", async (): Promise<void> => {
  const answers = [
    await call("GET", "fs-other/files?path=", token(DISK, true)),
    await call("GET", `${DISK}/files?path=`, token(DISK, true, -1)),
    await call("DELETE", `${DISK}/file?path=a`, token(DISK, false)),
    await call("GET", `${DISK}/files?path=`, ADMIN_SECRET),
    await call("GET", `${DISK}/files?path=`, malformed()),
    await call("PUT", DISK, token(DISK, true)),
    await call("PUT", `${DISK}/rename`, token(DISK, true)),
  ].map((response): number => response.status);
  const read = await call("GET", `${DISK}/file?path=a`, token(DISK, false));

  expect(answers).toEqual([401, 401, 401, 401, 401, 404, 405]);
  expect(read.status).toBe(207);
  expect(seen).toHaveLength(1);
});

it("refuses a mount token, a token with no account, and one whose account is disabled", async (): Promise<void> => {
  const answers = [
    await call(
      "GET",
      `${DISK}/files?path=`,
      token(DISK, true, 60, { aud: "mount" }),
    ),
    await call(
      "GET",
      `${DISK}/files?path=`,
      mintFileSystemToken(SECRET, {
        disk: DISK,
        iat_ms: Date.now(),
        exp: Math.floor(Date.now() / 1000) + 60,
        write: true,
        aud: "files",
      }),
    ),
    await call(
      "GET",
      `${DISK}/files?path=`,
      token(DISK, true, 60, { aud: "files", account: "acct_disabled" }),
    ),
  ].map((response): number => response.status);

  expect(answers).toEqual([401, 401, 401]);
  expect(seen).toHaveLength(0);
});

function call(
  method: string,
  route: string,
  bearer: string,
  body?: string,
): Promise<Response> {
  return handleFileSystemFilesRequest(
    new Request(`http://core/v1/file-system/v1/disks/${route}`, {
      method: method,
      headers: { Authorization: `Bearer ${bearer}` },
      ...(body === undefined ? {} : { body: body }),
    }),
  );
}

// Signed with the right secret and kid, but its claims part is not base64url JSON.
function malformed(): string {
  const body = `${token(DISK, true).split(".").slice(0, 2).join(".")}.%%%`;

  return `${body}.${createHmac("sha256", SECRET).update(body).digest("base64url")}`;
}

function token(
  disk: string,
  write: boolean,
  ttlSeconds = 60,
  grant: FileSystemTokenGrant = FILES,
): string {
  return mintFileSystemToken(SECRET, {
    disk: disk,
    iat_ms: Date.now(),
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    write: write,
    ...grant,
  });
}
