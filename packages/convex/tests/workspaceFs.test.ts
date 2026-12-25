import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  deleteWorkspacePath,
  listWorkspaceFiles,
  type ListOptions,
  purgeWorkspaceFilesystem,
  readWorkspaceFile,
  renameWorkspacePath,
  uploadWorkspaceFile,
} from "../model/workspaceFs";
import { byeolDiskId } from "../model/byeol";
import { workspaceNamespace } from "../model/workspaceRules";
import {
  fakeByeolServer,
  type FakeByeolServer,
} from "../../../apps/core/tests/helpers/fake-byeol";

const BYEOL_URL = "http://byeol.test";
const REF = { accountId: "account_a", workspaceId: "workspace_a" };

let byeol: FakeByeolServer;

beforeEach(() => {
  byeol = fakeByeolServer();
  vi.stubEnv("BYEOL_URL", BYEOL_URL);
  vi.stubEnv("BYEOL_ADMIN_SECRET", "admin-secret-0123456789abcdef0123456789");
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
    byeol.handle(new Request(url, init)),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("an upload makes the workspace's disk and lists, reads and renames there", async () => {
  const disk = await workspaceNamespace("account_a", "workspace_a");
  await uploadWorkspaceFile(REF, {
    path: "notes.md",
    contentBase64: btoa("# Notes"),
  });
  await renameWorkspacePath(REF, "notes.md", "moved.md");

  expect([...(byeol.disks.get(disk)?.keys() ?? [])]).toEqual(["moved.md"]);
  expect(await readWorkspaceFile(REF, "moved.md")).toBe("# Notes");
  expect(await listWorkspaceFiles(REF)).toMatchObject([
    { path: "moved.md", name: "moved.md", isFolder: false, sizeBytes: 7 },
  ]);
});

test("a missing file is a client error, and one over the limit is refused unread", async () => {
  const disk = await workspaceNamespace("account_a", "workspace_a");
  byeol.disks.set(disk, new Map([["big.log", new Uint8Array(512 * 1024 + 1)]]));

  await expect(readWorkspaceFile(REF, "gone.txt")).rejects.toThrow(
    "Workspace file not found",
  );
  await expect(readWorkspaceFile(REF, "big.log")).rejects.toThrow(
    "cannot be previewed",
  );
  expect(byeol.requests).not.toContain(`GET /v1/disks/${disk}/file`);
});

test("purge deletes the workspace's disk and its isolated disks, never a neighbour's", async () => {
  const disk = await workspaceNamespace("account_a", "workspace_a");
  const neighbour = await workspaceNamespace("account_a", "workspace_b");
  for (const id of [disk, `${disk}-0123456789abcdef0123`, neighbour])
    byeol.disks.set(id, new Map());

  expect(await purgeWorkspaceFilesystem(REF)).toBe(2);
  expect([...byeol.disks.keys()]).toEqual([neighbour]);
  expect([...byeol.trash.keys()]).toEqual([
    disk,
    `${disk}-0123456789abcdef0123`,
  ]);
});

test("an explicit purge deletes the disks now", async () => {
  const disk = await workspaceNamespace("account_a", "workspace_a");
  byeol.disks.set(disk, new Map());

  expect(await purgeWorkspaceFilesystem(REF, { purge: true })).toBe(1);
  expect(byeol.disks.size + byeol.trash.size).toBe(0);
});

test("an own-bucket workspace is a plain disk made with the keys minted for its prefix", async () => {
  const disk = await workspaceNamespace("account_a", "workspace_a");
  const ref = {
    ...REF,
    storage: {
      provider: "s3" as const,
      bucket: "customer-bucket",
      prefix: "agents/",
      auth: {
        type: "assumeRole" as const,
        roleArn: "arn:aws:iam::123456789012:role/broods-workspace",
      },
    },
  };
  await expect(listWorkspaceFiles(ref)).rejects.toThrow(
    "Workspace storage credentials were not minted",
  );
  await listWorkspaceFiles({
    ...ref,
    plain: {
      bucket: "customer-bucket",
      prefix: "agents/",
      region: "eu-west-1",
      credentials: {
        accessKeyId: "AKIA_TEST",
        secretAccessKey: "secret",
        sessionToken: "token",
        expiresAt: new Date("2099-01-01T00:00:00Z"),
      },
    },
  });

  expect(byeol.plain.get(disk)).toEqual({
    plain: {
      store: "s3://customer-bucket/agents",
      region: "eu-west-1",
      credentials: {
        access_key_id: "AKIA_TEST",
        secret_access_key: "secret",
        session_token: "token",
        expires_at: 4070908800,
      },
      exclude_patterns: ["*/fs-[0-9a-f]{40}/"],
    },
  });
});

test("a 502 on a plain disk sends its keys again once, as after a Byeol restart, and retries", async () => {
  const disk = await workspaceNamespace("account_a", "workspace_a");
  const ref = {
    ...REF,
    storage: {
      provider: "s3" as const,
      bucket: "customer-bucket",
      prefix: "agents/",
      auth: {
        type: "assumeRole" as const,
        roleArn: "arn:aws:iam::123456789012:role/broods-workspace",
      },
    },
    plain: {
      bucket: "customer-bucket",
      prefix: "agents/",
      credentials: { accessKeyId: "AKIA_TEST", secretAccessKey: "secret" },
    },
  };
  await listWorkspaceFiles(ref);
  byeol.requests.length = 0;
  let failed = false;
  byeol.before = (_method, path): Response | undefined => {
    if (failed || !path.startsWith(`/v1/disks/${disk}/files`)) return undefined;
    failed = true;

    return Response.json({ error: "bucket unreachable" }, { status: 502 });
  };

  expect(await listWorkspaceFiles(ref)).toEqual([]);
  // Next to it, the isolated folders the listing adds.
  expect(byeol.requests.filter((call) => call !== "GET /v1/disks")).toEqual([
    `PUT /v1/disks/${disk}/credentials`,
    `GET /v1/disks/${disk}`,
    `GET /v1/disks/${disk}/files`,
    `PUT /v1/disks/${disk}/credentials`,
    `GET /v1/disks/${disk}`,
    `GET /v1/disks/${disk}/files`,
  ]);
});

test("an isolated agent's disk lists as a folder at its old path, and reads and writes there go to it", async () => {
  const base = await workspaceNamespace(REF.accountId, REF.workspaceId);
  const folder = `agent/fs-${"a".repeat(40)}`;
  const isolated = await byeolDiskId(`${base}/${folder}`);
  byeol.disks.set(
    base,
    new Map([["shared.txt", new TextEncoder().encode("s")]]),
  );
  byeol.disks.set(
    isolated,
    new Map([["notes.txt", new TextEncoder().encode("mine")]]),
  );
  byeol.settings.set(isolated, {
    label: `${folder}/`,
    snapshots: new Map(),
    revokedSubs: [],
  });

  const listed = (await listWorkspaceFiles(REF)).map(
    (entry) => `${entry.path}${entry.isFolder ? "/" : ""}`,
  );
  const read = await readWorkspaceFile(REF, `${folder}/notes.txt`);
  await uploadWorkspaceFile(REF, {
    path: `${folder}/new.txt`,
    contentBase64: btoa("added"),
  });

  expect(listed).toEqual([
    "shared.txt",
    "agent/",
    `${folder}/`,
    `${folder}/notes.txt`,
  ]);
  expect(read).toBe("mine");
  expect(
    new TextDecoder().decode(byeol.disks.get(isolated)?.get("new.txt")),
  ).toBe("added");
  expect(byeol.disks.get(base)?.has(`${folder}/new.txt`)).toBe(false);
  // Named only, its files stay unlisted and its disk unasked, until a caller opens the folder.
  byeol.requests.length = 0;
  const closed = await listWorkspaceFiles(REF, { isolated: [] });
  expect(closed).toEqual([
    expect.objectContaining({ path: "shared.txt" }),
    { path: "agent", name: "agent", isFolder: true },
    {
      path: folder,
      name: folder.split("/")[1],
      isFolder: true,
      isolated: true,
    },
  ]);
  expect(byeol.requests.some((call) => call.includes(isolated))).toBe(false);
  expect(await listWorkspaceFiles(REF, { isolated: [folder] })).toHaveLength(5);
  // A write before that disk exists would sit in the shared one and vanish behind it later.
  await expect(
    uploadWorkspaceFile(REF, {
      path: `agent/fs-${"b".repeat(40)}/x.txt`,
      contentBase64: btoa("x"),
    }),
  ).rejects.toThrow("does not exist yet");
  expect([...byeol.disks.get(base)!.keys()]).toEqual(["shared.txt"]);
});

test("a listing opens only the isolated disks under its prefix, eight at a time", async () => {
  const base = await workspaceNamespace(REF.accountId, REF.workspaceId);
  byeol.disks.set(base, new Map());
  const folders = Array.from(
    { length: 20 },
    (_, index) => `users/fs-${String(index).padStart(40, "0")}`,
  );
  for (const folder of folders) {
    const id = await byeolDiskId(`${base}/${folder}`);
    byeol.disks.set(id, new Map([["a.txt", new Uint8Array(1)]]));
    byeol.settings.set(id, {
      label: `${folder}/`,
      snapshots: new Map(),
      revokedSubs: [],
    });
  }
  let open = 0;
  let most = 0;
  byeol.before = async (_method, path): Promise<undefined> => {
    if (!path.includes("/files?") || path.includes(`${base}/`)) return;
    most = Math.max(most, ++open);
    // Long enough for a slow machine to start the other seven.
    await new Promise((resolve) => setTimeout(resolve, 50));
    open--;
  };
  const opened = async (options: ListOptions): Promise<number> => {
    byeol.requests.length = 0;
    await listWorkspaceFiles(REF, options);

    return byeol.requests.filter(
      (call) => call.endsWith("/files") && !call.includes(`${base}/`),
    ).length;
  };

  expect(await listWorkspaceFiles(REF)).toHaveLength(41);
  expect(most).toBe(8);
  expect(await opened({ prefix: `${folders[3]}/` })).toBe(1);
  expect(await opened({ prefix: `${folders[3]}/`, shallow: true })).toBe(1);
  expect(await opened({ prefix: "users/", shallow: true })).toBe(0);
  expect(await opened({ prefix: "docs/" })).toBe(0);
});

test("a listing asks Byeol for its prefix only, and for one level when shallow", async () => {
  const base = await workspaceNamespace(REF.accountId, REF.workspaceId);
  const folder = `agent/fs-${"a".repeat(40)}`;
  const isolated = await byeolDiskId(`${base}/${folder}`);
  const files = (paths: string[]): Map<string, Uint8Array<ArrayBuffer>> =>
    new Map(paths.map((path) => [path, new Uint8Array(1)]));
  byeol.disks.set(base, files(["docs/a.txt", "docs/old/b.txt", "top.txt"]));
  byeol.disks.set(isolated, files(["mine/c.txt", "mine/deep/d.txt", "e.txt"]));
  byeol.settings.set(isolated, {
    label: `${folder}/`,
    snapshots: new Map(),
    revokedSubs: [],
  });
  const asked: string[] = [];
  byeol.before = (_method, path): undefined => {
    if (!path.includes("/files?")) return;
    const url = new URL(path, "http://byeol.test");
    asked.push(
      `${url.pathname.includes(isolated) ? "isolated" : "shared"} ${url.searchParams.get("path")}${url.searchParams.has("recursive") ? " all" : ""}`,
    );
  };
  const list = async (
    prefix: string,
    shallow = false,
  ): Promise<[string[], string[]]> => {
    asked.length = 0;
    const listed = await listWorkspaceFiles(REF, {
      prefix: prefix,
      shallow: shallow,
    });

    return [
      listed.map((entry) => entry.path).filter((it) => it.startsWith(prefix)),
      [...asked],
    ];
  };

  expect(await list("docs/")).toEqual([
    ["docs/a.txt", "docs/old", "docs/old/b.txt"],
    ["shared docs all"],
  ]);
  expect(await list("docs/", true)).toEqual([
    ["docs/a.txt", "docs/old"],
    ["shared docs"],
  ]);
  // A prefix may end inside a name.
  expect(await list("to", true)).toEqual([["top.txt"], ["shared "]]);
  expect(await list(`${folder}/mine/`, true)).toEqual([
    [`${folder}/mine/c.txt`, `${folder}/mine/deep`],
    ["isolated mine"],
  ]);
  expect((await list(`${folder}/`))[1]).toEqual(["isolated  all"]);
});

test("a folder of many files lists and deletes in one call each", async () => {
  const disk = await workspaceNamespace(REF.accountId, REF.workspaceId);
  byeol.disks.set(
    disk,
    new Map(
      ["a/1.txt", "a/b/2.txt", "a/b/c/3.txt", "keep.txt"].map((path) => [
        path,
        new Uint8Array(1),
      ]),
    ),
  );

  expect((await listWorkspaceFiles(REF)).map((entry) => entry.path)).toEqual([
    "a",
    "a/1.txt",
    "a/b",
    "a/b/2.txt",
    "a/b/c",
    "a/b/c/3.txt",
    "keep.txt",
  ]);
  byeol.requests.length = 0;
  // Entries, as Byeol counts them: three files and three folders, with no listing first.
  expect(await deleteWorkspacePath(REF, "a")).toBe(6);
  expect([...byeol.disks.get(disk)!.keys()]).toEqual(["keep.txt"]);
  expect(byeol.requests).toHaveLength(1);
});
