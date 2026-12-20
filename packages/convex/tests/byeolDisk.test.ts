import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ByeolDisk, orphanWorkspaceDisks } from "../model/byeol";

const SERVER = { url: "http://byeol.test", bearer: "admin-secret" };

// One disk's tree, path to bytes; a folder is a path ending in "/".
let tree: Map<string, Uint8Array>;
let requests: string[];
// Called on each DELETE of a file; lets a test remove a sibling "concurrently".
let onDelete: (path: string) => void;
let diskConflicts: number;

beforeEach(() => {
  tree = new Map();
  requests = [];
  onDelete = (): void => {};
  diskConflicts = 0;
  vi.stubGlobal(
    "fetch",
    async (url: string, init?: RequestInit): Promise<Response> => {
      const { pathname, searchParams } = new URL(url);
      const method = init?.method ?? "GET";
      const path = searchParams.get("path") ?? "";
      requests.push(`${method} ${pathname.split("/").at(-1)} ${path}`);
      if (pathname.endsWith("/fs-a") && method === "DELETE") {
        if (diskConflicts-- > 0)
          return Response.json(
            { error: "a writer is connected" },
            { status: 409 },
          );

        return Response.json({});
      }
      if (pathname.endsWith("/files")) {
        const prefix = path ? `${path}/` : "";
        if (path && !tree.has(`${path}/`))
          return Response.json({ error: "missing" }, { status: 404 });
        const names = [...tree.keys()].filter(
          (key) =>
            key.startsWith(prefix) &&
            key !== prefix &&
            !key.slice(prefix.length).replace(/\/$/, "").includes("/"),
        );

        return Response.json({
          files: names.map((key) => ({
            name: key.slice(prefix.length).replace(/\/$/, ""),
            kind: key.endsWith("/") ? "dir" : "file",
            mode: 0o666,
            size: tree.get(key)!.byteLength,
            mtime_ns: 0,
          })),
        });
      }
      if (method === "DELETE") {
        onDelete(path);
        const key = tree.has(path) ? path : `${path}/`;
        if (!tree.delete(key))
          return Response.json({ error: "missing" }, { status: 404 });

        return Response.json({});
      }
      const bytes = tree.get(path);
      if (!bytes) return Response.json({ error: "missing" }, { status: 404 });

      // No content-length: a body that outgrows the header check must still be caught.
      return new Response(bytes.slice());
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("a folder delete carries on past a child another writer removed first", async () => {
  for (const key of [
    "dir/",
    "dir/a.txt",
    "dir/b.txt",
    "dir/sub/",
    "dir/sub/c.txt",
  ])
    tree.set(key, new Uint8Array(1));
  onDelete = (path): void => {
    if (path === "dir/sub/c.txt") tree.delete("dir/b.txt");
  };

  expect(await disk().remove("dir")).toBe(2);
  expect([...tree.keys()]).toEqual([]);
});

test("a delete answers 0 only when the path was not there", async () => {
  tree.set("one.txt", new Uint8Array(1));

  expect(await disk().remove("one.txt")).toBe(1);
  expect(await disk().remove("one.txt")).toBe(0);
});

test("a read past the limit throws even when the server sends no length", async () => {
  tree.set("grew.log", new Uint8Array(11));

  await expect(disk().read("grew.log", 10)).rejects.toThrow(
    "grew.log is 11 bytes, over the 10 byte limit",
  );
  expect(await disk().read("grew.log", 11)).toHaveLength(11);
});

test("a disk delete waits out a writer lease that is still draining", async () => {
  vi.useFakeTimers();
  diskConflicts = 2;
  const destroyed = disk().destroy();
  await vi.advanceTimersByTimeAsync(2_000);
  await destroyed;

  expect(requests.filter((call) => call === "DELETE fs-a ")).toHaveLength(3);
});

test("a disk delete gives up once the grace period is over", async () => {
  vi.useFakeTimers();
  diskConflicts = 1_000;
  const destroyed = disk().destroy();
  const failed = expect(destroyed).rejects.toThrow("a writer is connected");
  await vi.advanceTimersByTimeAsync(16_000);
  await failed;
});

test("a disk delete revokes the disk's tokens first, this second's included", async () => {
  const bodies: string[] = [];
  const answer = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url.endsWith("/revoke"))
      bodies.push(typeof init?.body === "string" ? init.body : "");

    return await answer(url, init);
  });
  const now = Math.floor(Date.now() / 1000);

  await disk().destroy();

  expect(requests.slice(0, 2)).toEqual(["POST revoke ", "DELETE fs-a "]);
  expect(JSON.parse(bodies[0]!).before).toBeGreaterThan(now);
});

test("an isolated own-bucket disk is made with its folder as label and leaves that folder of its base disk, and gives it back when destroyed", async () => {
  const base = `fs-${"a".repeat(40)}`;
  const isolated = `${base}-${"b".repeat(20)}`;
  const folder = `threads/fs-${"c".repeat(40)}/`;
  const sent: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const body = typeof init?.body === "string" ? init.body : "";
    sent.push(`${init?.method ?? "GET"} ${path} ${body}`);
    if (path === "/v1/disks")
      return Response.json({
        disks: [base, isolated],
        labels: { [isolated]: folder },
      });
    if (path.endsWith("/credentials"))
      return Response.json({ error: "no such disk" }, { status: 404 });
    if (path === `/v1/disks/${isolated}` && init?.method === "GET")
      return Response.json({ bytes: 0, writers: 0, label: folder, plain: {} });

    return Response.json({ exclude: [folder] });
  });
  const store = {
    bucket: "acme",
    prefix: "agents/",
    credentials: { accessKeyId: "id", secretAccessKey: "secret" },
  };

  await new ByeolDisk(SERVER, isolated).attachPlain(store, true, folder);
  const hiddenFirst = sent.findIndex((line) =>
    line.startsWith(`POST /v1/disks/${base}/exclude`),
  );
  const isolatedMade = sent.findIndex((line) =>
    line.startsWith(`PUT /v1/disks/${isolated} `),
  );
  await new ByeolDisk(SERVER, base).attachPlain(store);
  await new ByeolDisk(SERVER, isolated).destroy();

  const made = (id: string): Record<string, unknown> =>
    JSON.parse(
      sent
        .find((line) => line.startsWith(`PUT /v1/disks/${id} `))!
        .split(" ")
        .slice(2)
        .join(" "),
    ) as Record<string, unknown>;
  expect(made(isolated)).toMatchObject({ label: folder });
  // The folder leaves the base disk before its own disk exists.
  expect(hiddenFirst).toBeGreaterThanOrEqual(0);
  expect(hiddenFirst).toBeLessThan(isolatedMade);
  expect((made(base).plain as { exclude: string[] }).exclude).toEqual([folder]);
  expect(sent).toContain(
    `POST /v1/disks/${base}/exclude ${JSON.stringify({ add: [folder] })}`,
  );
  expect(sent.at(-1)).toBe(
    `POST /v1/disks/${base}/exclude ${JSON.stringify({ remove: [folder] })}`,
  );
});

function disk(): ByeolDisk {
  return new ByeolDisk(SERVER, "fs-a");
}

test("the sweep picks workspace disks no live namespace owns, and nothing else", () => {
  const live = `fs-${"a".repeat(40)}`;
  const gone = `fs-${"b".repeat(40)}`;
  const isolated = (base: string): string => `${base}-${"0".repeat(20)}`;

  expect(
    orphanWorkspaceDisks(
      [
        live,
        isolated(live),
        gone,
        isolated(gone),
        "apply-cache",
        `fs-${"c".repeat(39)}`,
        `${gone}-extra`,
      ],
      new Set([live]),
    ),
  ).toEqual([gone, isolated(gone)]);
});

test("attaching an existing isolated own-bucket disk hides its folder on a base disk that still shows it, and only then", async () => {
  const base = `fs-${"a".repeat(40)}`;
  const isolated = `${base}-${"b".repeat(20)}`;
  const folder = `threads/fs-${"c".repeat(40)}/`;
  let hidden: string[] = [];
  const excludes: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === `/v1/disks/${base}` && (init?.method ?? "GET") === "GET")
      return Response.json({
        bytes: 0,
        writers: 0,
        plain: { exclude: hidden },
      });
    if (path === `/v1/disks/${base}/exclude`) {
      excludes.push(typeof init?.body === "string" ? init.body : "");
      hidden = [folder];
    }

    return Response.json({ exclude: hidden });
  });
  const store = {
    bucket: "acme",
    prefix: "agents/",
    credentials: { accessKeyId: "id", secretAccessKey: "secret" },
  };

  await new ByeolDisk(SERVER, isolated).attachPlain(store, true, folder);
  await new ByeolDisk(SERVER, isolated).attachPlain(store, true, folder);

  expect(excludes).toEqual([JSON.stringify({ add: [folder] })]);
});
