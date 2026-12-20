import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  listWorkspaceFiles,
  purgeWorkspaceFilesystem,
  readWorkspaceFile,
  renameWorkspacePath,
  uploadWorkspaceFile,
} from "../model/workspaceFs";
import { byeolDiskId } from "../model/byeol";
import { workspaceNamespace } from "../model/workspaceRules";

const BYEOL_URL = "http://byeol.test";
const REF = { accountId: "account_a", workspaceId: "workspace_a" };

// A Byeol admin API in memory: disk id to its files, path to bytes.
let disks: Map<string, Map<string, Uint8Array>>;
let labels: Map<string, string>;
let plain: Map<string, unknown>;
let requests: string[];
let failOnce: Set<string>;

beforeEach(() => {
  disks = new Map();
  labels = new Map();
  plain = new Map();
  requests = [];
  failOnce = new Set();
  vi.stubEnv("BYEOL_URL", BYEOL_URL);
  vi.stubEnv("BYEOL_ADMIN_SECRET", "admin-secret-0123456789abcdef0123456789");
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(url);
    const method = init?.method ?? "GET";
    requests.push(
      `${method} ${pathname}${searchParams.has("purge") ? `?purge=${searchParams.get("purge")}` : ""}`,
    );
    if (failOnce.delete(`${method} ${pathname}`))
      return Response.json({ error: "bucket unreachable" }, { status: 502 });
    if (pathname === "/v1/disks")
      return Response.json({
        disks: [...disks.keys()],
        labels: Object.fromEntries(labels),
      });
    const [, , , id = "", route = ""] = pathname.split("/");
    const files = disks.get(id);
    const path = searchParams.get("path") ?? "";
    if (route === "") {
      if (method === "DELETE") disks.delete(id);
      if (method === "GET")
        return files
          ? Response.json({ bytes: 0, writers: 0, label: labels.get(id) })
          : Response.json({ error: "no disk" }, { status: 404 });
      if (method === "PUT") {
        disks.set(id, files ?? new Map());
        if (typeof init?.body === "string")
          plain.set(id, JSON.parse(init.body));
      }

      return Response.json({});
    }
    if (!files) return Response.json({ error: "no disk" }, { status: 404 });
    if (route === "credentials")
      return plain.has(id)
        ? Response.json({})
        : Response.json({ error: "no disk" }, { status: 404 });
    if (route === "file" && method === "PUT") {
      files.set(
        path,
        new Uint8Array(await new Response(init?.body).arrayBuffer()),
      );

      return Response.json({});
    }
    if (route === "file") {
      const bytes = files.get(path);
      if (!bytes) return Response.json({ error: "missing" }, { status: 404 });

      return new Response(method === "HEAD" ? null : bytes.slice(), {
        headers: { "content-length": String(bytes.byteLength) },
      });
    }
    if (route === "files") {
      const names = [...files.keys()].filter((name) => !name.includes("/"));

      return Response.json({
        files: names.map((name) => ({
          name: name,
          kind: "file",
          mode: 0o666,
          size: files.get(name)!.byteLength,
          mtime_ns: 0,
        })),
      });
    }
    if (route === "rename") {
      const body = JSON.parse(
        typeof init?.body === "string" ? init.body : "{}",
      ) as {
        from: string;
        to: string;
      };
      const bytes = files.get(body.from);
      if (!bytes) return Response.json({ error: "missing" }, { status: 404 });
      files.delete(body.from);
      files.set(body.to, bytes);

      return Response.json({});
    }

    return Response.json({ error: route }, { status: 404 });
  });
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

  expect([...(disks.get(disk)?.keys() ?? [])]).toEqual(["moved.md"]);
  expect(await readWorkspaceFile(REF, "moved.md")).toBe("# Notes");
  expect(await listWorkspaceFiles(REF)).toMatchObject([
    { path: "moved.md", name: "moved.md", isFolder: false, sizeBytes: 7 },
  ]);
});

test("a missing file is a client error, and one over the limit is refused unread", async () => {
  const disk = await workspaceNamespace("account_a", "workspace_a");
  disks.set(disk, new Map([["big.log", new Uint8Array(512 * 1024 + 1)]]));

  await expect(readWorkspaceFile(REF, "gone.txt")).rejects.toThrow(
    "Workspace file not found",
  );
  await expect(readWorkspaceFile(REF, "big.log")).rejects.toThrow(
    "cannot be previewed",
  );
  expect(requests).not.toContain(`GET /v1/disks/${disk}/file`);
});

test("purge deletes the workspace's disk and its isolated disks, never a neighbour's", async () => {
  const disk = await workspaceNamespace("account_a", "workspace_a");
  const neighbour = await workspaceNamespace("account_a", "workspace_b");
  for (const id of [disk, `${disk}-0123456789abcdef0123`, neighbour])
    disks.set(id, new Map());

  expect(await purgeWorkspaceFilesystem(REF)).toBe(2);
  expect([...disks.keys()]).toEqual([neighbour]);
  // To Byeol's trash: a plain DELETE, never `purge=1`.
  expect(requests.filter((call) => call.startsWith("DELETE"))).toEqual([
    `DELETE /v1/disks/${disk}`,
    `DELETE /v1/disks/${disk}-0123456789abcdef0123`,
  ]);
});

test("an explicit purge deletes the disks now", async () => {
  const disk = await workspaceNamespace("account_a", "workspace_a");
  disks.set(disk, new Map());

  expect(await purgeWorkspaceFilesystem(REF, { purge: true })).toBe(1);
  expect(requests.filter((call) => call.startsWith("DELETE"))).toEqual([
    `DELETE /v1/disks/${disk}?purge=1`,
  ]);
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

  expect(plain.get(disk)).toEqual({
    plain: {
      store: "s3://customer-bucket/agents",
      region: "eu-west-1",
      credentials: {
        access_key_id: "AKIA_TEST",
        secret_access_key: "secret",
        session_token: "token",
        expires_at: 4070908800,
      },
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
  requests = [];
  failOnce.add(`GET /v1/disks/${disk}/files`);

  expect(await listWorkspaceFiles(ref)).toEqual([]);
  expect(requests).toEqual([
    `PUT /v1/disks/${disk}/credentials`,
    `GET /v1/disks/${disk}/files`,
    `PUT /v1/disks/${disk}/credentials`,
    `GET /v1/disks/${disk}/files`,
    // The isolated folders the listing adds.
    "GET /v1/disks",
  ]);
});

test("an isolated agent's disk lists as a folder at its old path, and reads and writes there go to it", async () => {
  const base = await workspaceNamespace(REF.accountId, REF.workspaceId);
  const folder = `agent/fs-${"a".repeat(40)}`;
  const isolated = await byeolDiskId(`${base}/${folder}`);
  disks.set(base, new Map([["shared.txt", new TextEncoder().encode("s")]]));
  disks.set(
    isolated,
    new Map([["notes.txt", new TextEncoder().encode("mine")]]),
  );
  labels.set(isolated, `${folder}/`);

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
  expect(new TextDecoder().decode(disks.get(isolated)?.get("new.txt"))).toBe(
    "added",
  );
  expect(disks.get(base)?.has(`${folder}/new.txt`)).toBe(false);
  // Without an isolated disk the same shape of path is the shared disk's.
  await uploadWorkspaceFile(REF, {
    path: `agent/fs-${"b".repeat(40)}/x.txt`,
    contentBase64: btoa("x"),
  });
  expect(disks.get(base)?.has(`agent/fs-${"b".repeat(40)}/x.txt`)).toBe(true);
});
