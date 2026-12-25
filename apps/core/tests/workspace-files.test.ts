import { afterEach, beforeEach, expect, it, mock, spyOn } from "bun:test";
import { resetConvexClientForTests } from "../src/shared/convex/client.ts";
import { getStorage } from "../src/shared/storage.ts";
import { handleWorkspaceFilesRequest } from "../src/workspace-files.ts";

const CREATED = "2026-01-01T00:00:00.000Z";
const LINK = "/v1/uploads/link-token-0123456789";
const savedEnv = { ...process.env };
let refusal: { status: number; error?: string };
let wrote: boolean;

beforeEach((): void => {
  refusal = { status: 200 };
  wrote = false;
  process.env.CONVEX_URL = "https://convex.example.com";
  process.env.CONVEX_DEPLOY_KEY = "dev:test|key";
  process.env.BYEOL_URL = "https://byeol.example.com";
  process.env.BYEOL_ADMIN_SECRET = "admin-secret";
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

// Every status Byeol answers a file call with, and what the caller reads.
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
  [502, "bucket: credentials are expired", 503, "bucket: credentials are"],
  [401, "missing or wrong bearer token", 502, "File call failed"],
  [500, "input/output error", 502, "File call failed"],
])(
  "Byeol's %d (%s) answers %d on the file route",
  async (status, error, expected, message): Promise<void> => {
    refusal = { status: status, error: error };

    const response = await put("/v1/workspaces/ws_1/file?path=a.txt");
    const body = (await response.json()) as { error: { message: string } };

    expect(response.status).toBe(expected);
    expect(body.error.message).toStartWith(message);
    expect(body.error.message).not.toContain('{"error"');
  },
);

it("a HEAD of a folder, whose refusal has no body, answers 400 as its GET does", async (): Promise<void> => {
  refusal = { status: 400 };

  const response = await call("HEAD", "/v1/workspaces/ws_1/file?path=docs");

  expect(response.status).toBe(400);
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
  if (url.hostname === "byeol.example.com") {
    if (request.method === "PUT" && url.pathname.endsWith("/file"))
      wrote = true;
    if (request.method === "PUT")
      return Response.json(
        { error: refusal.error },
        { status: refusal.status },
      );

    // A HEAD has no body: only a refusal that names no error is one of it.
    return url.pathname.endsWith("/file")
      ? new Response(null, { status: refusal.error ? 404 : refusal.status })
      : Response.json({ bytes: 1 });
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
          kind: "upload",
        }
      : {
          account: { _id: "acct_1" },
          lentToAgent: false,
          observed: false,
        },
  });
}
