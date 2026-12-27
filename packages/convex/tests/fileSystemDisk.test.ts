import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  fakeFileSystemServer,
  type FakeFileSystemServer,
} from "../../../apps/core/tests/helpers/fake-file-system";
import {
  FileSystemDisk,
  fileSystemDiskId,
  orphanWorkspaceDisks,
} from "../model/fileSystem";
import { clientErrorData } from "../model/clientError";

const SERVER = { url: "http://file-system.test", bearer: "admin-secret" };

let fileSystem: FakeFileSystemServer;
let diskConflicts: number;

beforeEach(() => {
  fileSystem = fakeFileSystemServer();
  fileSystem.disks.set("fs-a", new Map());
  diskConflicts = 0;
  fileSystem.before = (method, path): Response | undefined =>
    path === "/v1/disks/fs-a" && method === "DELETE" && diskConflicts-- > 0
      ? Response.json({ error: "a writer is connected" }, { status: 409 })
      : undefined;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
    fileSystem.handle(new Request(url, init)),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("a delete answers 0 only when the path was not there", async () => {
  fileSystem.disks.get("fs-a")!.set("one.txt", new Uint8Array(1));

  expect(await disk().remove("one.txt")).toBe(1);
  expect(await disk().remove("one.txt")).toBe(0);
});

test("a read past the limit throws even when the server sends no length", async () => {
  const grown = (): Response =>
    new Response(new Blob([new Uint8Array(11)]).stream());
  fileSystem.before = grown;

  await expect(disk().read("grew.log", 10)).rejects.toThrow(
    "grew.log is 11 bytes, over the 10 byte limit",
  );
  expect(await disk().read("grew.log", 11)).toHaveLength(11);
});

test("a server that takes a call and never answers is given up on, and a save may still arrive", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => {
    if (init?.body instanceof ReadableStream)
      void new Response(init.body).text();

    return new Promise(() => {});
  });
  const late = (call: Promise<unknown>): Promise<string> =>
    call.then(
      () => "answered",
      (error: Error) => error.message,
    );
  const read = late(disk().bytes());
  const saves = [
    late(disk().write("a.txt", "a")),
    late(disk().setSaves("safe")),
    late(disk().forward("DELETE", "/file?path=a.txt")),
    late(
      disk().forward("PUT", "/file?path=a.txt", {
        body: new Blob(["a"]).stream() as ReadableStream<Uint8Array>,
      }),
    ),
  ];
  const list = late(disk().list());

  await vi.advanceTimersByTimeAsync(91_000);
  expect(await Promise.race([read, "waiting"])).toBe(
    "The workspace could not be reached: the file server did not answer within 90 s. Retry in a few minutes",
  );
  for (const save of saves)
    expect(await Promise.race([save, "waiting"])).toBe("waiting");
  await vi.advanceTimersByTimeAsync(150_000);
  for (const save of saves)
    expect(await Promise.race([save, "waiting"])).toBe(
      "The workspace could not be reached: the file server did not answer within 240 s. The change may still arrive: look before you send it again",
    );
  expect(await Promise.race([list, "waiting"])).toBe("waiting");
  await vi.advanceTimersByTimeAsync(360_000);
  expect(await Promise.race([list, "waiting"])).toContain("within 600 s");
});

test("a file server that is down is named as such, without its address", async () => {
  vi.stubGlobal("fetch", () =>
    Promise.reject(
      Object.assign(new Error(`Unable to connect to ${SERVER.url}`), {
        code: "ConnectionRefused",
      }),
    ),
  );
  const failure = await disk()
    .list()
    .catch((error: unknown) => error);

  expect(clientErrorData(failure)).toEqual({
    code: "service_unavailable",
    message:
      "The workspace could not be reached: the file server is down or cannot be reached. Retry in a few minutes",
  });
});

test("a save the bucket does not take yet is not told as one that failed", async () => {
  fileSystem.before = (): Response =>
    Response.json(
      {
        error:
          "the store has taken nothing for 30 s: the commit is in the data dir alone",
      },
      { status: 500 },
    );
  const failure = await disk()
    .write("a.txt", "a")
    .catch((error: unknown) => error);

  expect(clientErrorData(failure)).toEqual({
    code: "service_unavailable",
    message:
      "The bucket takes nothing right now, so this change is on the file server's disk alone. It goes to the bucket by itself: look before you send it again",
  });
});

test("a refusal in core's own shape, through its file route, is told in its words", async () => {
  const refuse = (status: number, message: string): void => {
    fileSystem.before = (): Response =>
      Response.json({ error: { message: message } }, { status: status });
  };
  refuse(401, "Unauthorized");
  await expect(disk().list()).rejects.toThrow(
    "File server list failed (401): Unauthorized",
  );
  refuse(413, "bucket: too large");
  await expect(disk().write("a.txt", "a")).rejects.toThrow("bucket: too large");
});

test("a checkpoint past the server's cap says so, not that files must go", async () => {
  const reason =
    "the disk has 20 checkpoints, the most this server keeps for one (--max-snapshots): delete one first";
  fileSystem.before = (): Response =>
    Response.json({ error: reason }, { status: 507 });

  await expect(disk().createCheckpoint("v1")).rejects.toThrow(reason);
  fileSystem.before = (): Response =>
    Response.json({ error: "disk full" }, { status: 507 });
  await expect(disk().write("a.txt", "a")).rejects.toThrow("delete files");
});

test("a disk delete waits out a writer lease that is still draining", async () => {
  vi.useFakeTimers();
  diskConflicts = 2;
  const destroyed = disk().destroy();
  await vi.advanceTimersByTimeAsync(2_000);
  await destroyed;

  expect(
    fileSystem.requests.filter((call) => call === "DELETE /v1/disks/fs-a"),
  ).toHaveLength(3);
});

test("a disk delete gives up once the grace period is over", async () => {
  vi.useFakeTimers();
  diskConflicts = 1_000;
  const destroyed = disk().destroy();
  const failed = expect(destroyed).rejects.toThrow("a writer is connected");
  await vi.advanceTimersByTimeAsync(16_000);
  await failed;
});

test("a purge that the file server cannot end yet is asked for again, and is done then", async () => {
  vi.useFakeTimers();
  fileSystem.stopsPurge = true;
  const destroyed = disk().destroy({ purge: true });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(fileSystem.settings.get("fs-a")?.purging).toBe(true);
  fileSystem.stopsPurge = false;
  await vi.advanceTimersByTimeAsync(2_000);

  expect(await destroyed).toBe("deleted");
  expect(fileSystem.trash.has("fs-a")).toBe(false);
});

test("a folder whose purge stopped half way is cleared and made again by who opens it", async () => {
  const own = { ...STORE, prefix: "a/" };
  for (const open of [
    async (): Promise<unknown> => await disk().create(),
    async (): Promise<unknown> => await disk().write("new.md", "new"),
    async (): Promise<unknown> =>
      await new FileSystemDisk(SERVER, "fs-a").attachPlain(own),
  ]) {
    await stopPurge("fs-a");
    fileSystem.stopsPurge = false;

    await open();

    expect([...fileSystem.disks.get("fs-a")!.keys()]).not.toContain("old.md");
    expect(fileSystem.trash.has("fs-a")).toBe(false);
  }
});

test("a disk that another caller made after the purge is not cleared again", async () => {
  await stopPurge("fs-a");
  fileSystem.stopsPurge = false;
  fileSystem.before = (method): undefined => {
    if (method !== "DELETE") return;
    fileSystem.before = undefined;
    fileSystem.trash.delete("fs-a");
    fileSystem.settings.delete("fs-a");
    fileSystem.disks.set(
      "fs-a",
      new Map([["theirs.md", new TextEncoder().encode("theirs")]]),
    );
  };

  await disk().write("new.md", "new");

  expect([...fileSystem.disks.get("fs-a")!.keys()].sort()).toEqual([
    "new.md",
    "theirs.md",
  ]);
});

test("whoever opens a folder that cannot be cleared yet is told so, and to try again", async () => {
  const busy =
    "This folder is being cleared, so it cannot be used yet: try again in a minute";
  await stopPurge("fs-a");
  const own = new FileSystemDisk(SERVER, "fs-a");

  await expect(disk().create()).rejects.toThrow(busy);
  await expect(
    own.attachPlain({ bucket: "acme", prefix: "a/" }),
  ).rejects.toThrow(busy);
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

  expect(fileSystem.requests.slice(0, 2)).toEqual([
    "POST /v1/disks/fs-a/revoke",
    "DELETE /v1/disks/fs-a",
  ]);
  expect(JSON.parse(bodies[0]!).before).toBeGreaterThan(now);
});

const BASE = `fs-${"a".repeat(40)}`;
const FOLDER = `threads/fs-${"c".repeat(40)}/`;
const STORE = {
  bucket: "acme",
  prefix: "agents/",
  credentials: { accessKeyId: "id", secretAccessKey: "secret" },
};
const AGENT = `agent/fs-${"d".repeat(40)}/`;
const USER = `users/fs-${"e".repeat(40)}/`;
const isolatedNamespace = (folder: string): string =>
  `${BASE}/${folder.slice(0, -1)}`;
const put = (path: string): unknown =>
  fileSystem.bucket.set(`agents/${path}`, new TextEncoder().encode(path));
const shown = (id: string): string[] =>
  [...fileSystem.disks.get(id)!.keys()].sort();

test("an own-bucket disk hides every private folder in its bucket from the moment it is made, and those that come later", async () => {
  for (const path of [
    "plan.md",
    "agent/readme.md",
    `${AGENT}notes.md`,
    `${AGENT}${USER}mine.md`,
  ])
    put(path);
  const agentId = await fileSystemDiskId(isolatedNamespace(AGENT));
  const agentStore = { ...STORE, prefix: `${STORE.prefix}${AGENT}` };
  // What a reader that attaches nothing sees between two calls of the attach.
  const seen: string[][] = [];
  const answer = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const response = await answer(url, init);
    for (const id of [BASE, agentId])
      if (fileSystem.disks.has(id)) seen.push(shown(id));

    return response;
  });

  await new FileSystemDisk(SERVER, BASE).attachPlain(STORE);
  // No label, as the config plane attaches it.
  await new FileSystemDisk(SERVER, agentId).attachPlain(agentStore);

  expect(seen.flat().filter((path) => /mine|agent\/fs-/.test(path))).toEqual(
    [],
  );
  expect(shown(BASE)).toEqual(["agent/readme.md", "plan.md"]);
  expect(shown(agentId)).toEqual(["notes.md"]);

  // From outside, taken in by the file server's own listing: Broods makes no call for it.
  put(`${FOLDER}chat.md`);
  put(`${AGENT}users/fs-${"9".repeat(40)}/late.md`);
  put("late.md");
  for (const id of [BASE, agentId])
    await fileSystem.handle(
      new Request(`${SERVER.url}/v1/disks/${id}/relist`, { method: "POST" }),
    );
  expect(shown(BASE)).toEqual(["agent/readme.md", "late.md", "plan.md"]);
  expect(shown(agentId)).toEqual(["notes.md"]);
  const base = new FileSystemDisk(SERVER, BASE);
  await expect(base.write(`${FOLDER}chat.md`, "x")).rejects.toThrow(
    "Permission denied",
  );
  expect(await base.privateFolders()).toEqual({
    folders: [AGENT, FOLDER].sort(),
    count: 2,
  });
});

test("an own-bucket disk in the trash takes keys, yet nobody gets it as ready", async () => {
  const own = new FileSystemDisk(SERVER, BASE);
  await own.attachPlain(STORE);
  await own.destroy();

  expect(await own.attachPlain(STORE, false)).toBe(false);
  await expect(own.attachPlain(STORE)).rejects.toThrow(
    "The workspace's files are in the trash: restore the workspace first",
  );
});

test("a purge of a private folder's own-bucket disk gives it back to no other disk", async () => {
  put(`${FOLDER}chat.md`);
  const store = { ...STORE, prefix: `${STORE.prefix}${FOLDER}` };
  const own = new FileSystemDisk(
    SERVER,
    await fileSystemDiskId(isolatedNamespace(FOLDER)),
  );
  await new FileSystemDisk(SERVER, BASE).attachPlain(STORE);
  await own.attachPlain(store, true, FOLDER);
  expect(fileSystem.settings.get(own.id)?.label).toBe(FOLDER);

  await own.destroy({ purge: true });
  await new FileSystemDisk(SERVER, BASE).relist();

  expect(shown(BASE)).toEqual([]);
});

test("an own-bucket disk from before the rule gets it at its next attach, once", async () => {
  const id = `fs-${"7".repeat(40)}`;
  put(`${AGENT}notes.md`);
  put("plan.md");
  fileSystem.old = true;
  await fileSystem.handle(
    new Request(`${SERVER.url}/v1/disks/${id}`, {
      method: "PUT",
      body: JSON.stringify({ plain: { store: "s3://acme/agents" } }),
    }),
  );
  fileSystem.old = false;
  expect(shown(id)).toEqual([`${AGENT}notes.md`, "plan.md"]);

  await new FileSystemDisk(SERVER, id).attachPlain(STORE, false);
  await new FileSystemDisk(SERVER, id).attachPlain(STORE, false);

  expect(shown(id)).toEqual(["plan.md"]);
  expect(
    fileSystem.requests.filter((call) => call.endsWith("/exclude")),
  ).toHaveLength(1);
});

test("a file server that does not know the rule is refused, and leaves no disk behind", async () => {
  fileSystem.old = true;
  put(`${AGENT}notes.md`);
  const id = `fs-${"6".repeat(40)}`;
  const attach = (): Promise<boolean> =>
    new FileSystemDisk(SERVER, id).attachPlain(STORE);

  await expect(attach()).rejects.toThrow("a build that knows exclude_patterns");
  expect(fileSystem.disks.has(id)).toBe(false);
  // One an older Broods made stays, unopened.
  fileSystem.before = (method): Response | undefined =>
    method === "DELETE" ? new Response(null, { status: 204 }) : undefined;
  await expect(attach()).rejects.toThrow("exclude_patterns");
  await expect(attach()).rejects.toThrow("exclude_patterns");
});

test("managed disks of one workspace share no prefix, so none is hidden from another", async () => {
  for (const namespace of [
    BASE,
    isolatedNamespace(AGENT),
    isolatedNamespace(`${AGENT}${USER}`),
  ])
    await new FileSystemDisk(
      SERVER,
      await fileSystemDiskId(namespace),
      undefined,
      namespace,
    ).write("own.txt", namespace);

  expect(fileSystem.disks.size).toBe(4);
  for (const [id, files] of fileSystem.disks)
    if (id !== "fs-a") expect([...files.keys()]).toEqual(["own.txt"]);
  expect(fileSystem.requests.some((call) => call.endsWith("/exclude"))).toBe(
    false,
  );
});

function disk(): FileSystemDisk {
  return new FileSystemDisk(SERVER, "fs-a");
}

/** Leaves disk `id`, with the file `old.md`, half way through a purge. */
async function stopPurge(id: string): Promise<void> {
  fileSystem.disks.set(id, new Map([["old.md", new Uint8Array(1)]]));
  fileSystem.stopsPurge = true;
  await fileSystem.handle(
    new Request(`${SERVER.url}/v1/disks/${id}?purge=1`, { method: "DELETE" }),
  );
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
