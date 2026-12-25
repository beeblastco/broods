import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  fakeByeolServer,
  type FakeByeolServer,
} from "../../../apps/core/tests/helpers/fake-byeol";
import { ByeolDisk, byeolDiskId, orphanWorkspaceDisks } from "../model/byeol";
import { clientErrorData } from "../model/clientError";

const SERVER = { url: "http://byeol.test", bearer: "admin-secret" };

let byeol: FakeByeolServer;
let diskConflicts: number;

beforeEach(() => {
  byeol = fakeByeolServer();
  byeol.disks.set("fs-a", new Map());
  diskConflicts = 0;
  byeol.before = (method, path): Response | undefined =>
    path === "/v1/disks/fs-a" && method === "DELETE" && diskConflicts-- > 0
      ? Response.json({ error: "a writer is connected" }, { status: 409 })
      : undefined;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
    byeol.handle(new Request(url, init)),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("a delete answers 0 only when the path was not there", async () => {
  byeol.disks.get("fs-a")!.set("one.txt", new Uint8Array(1));

  expect(await disk().remove("one.txt")).toBe(1);
  expect(await disk().remove("one.txt")).toBe(0);
});

test("a read past the limit throws even when the server sends no length", async () => {
  const grown = (): Response =>
    new Response(new Blob([new Uint8Array(11)]).stream());
  byeol.before = grown;

  await expect(disk().read("grew.log", 10)).rejects.toThrow(
    "grew.log is 11 bytes, over the 10 byte limit",
  );
  expect(await disk().read("grew.log", 11)).toHaveLength(11);
});

test("a server that takes a call and never answers is given up on, a listing later than a write", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  const late = (call: Promise<unknown>): Promise<string> =>
    call.then(
      () => "answered",
      (error: Error) => error.message,
    );
  const write = late(disk().write("a.txt", "a"));
  const list = late(disk().list());

  await vi.advanceTimersByTimeAsync(91_000);
  expect(await Promise.race([write, "waiting"])).toContain(
    "The workspace could not be reached",
  );
  expect(await Promise.race([list, "waiting"])).toBe("waiting");
  await vi.advanceTimersByTimeAsync(510_000);
  expect(await Promise.race([list, "waiting"])).toContain(
    "The workspace could not be reached",
  );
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

test("a checkpoint past the server's cap says so, not that files must go", async () => {
  const reason =
    "the disk has 20 checkpoints, the most this server keeps for one (--max-snapshots): delete one first";
  byeol.before = (): Response =>
    Response.json({ error: reason }, { status: 507 });

  await expect(disk().createCheckpoint("v1")).rejects.toThrow(reason);
  byeol.before = (): Response =>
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
    byeol.requests.filter((call) => call === "DELETE /v1/disks/fs-a"),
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

  expect(byeol.requests.slice(0, 2)).toEqual([
    "POST /v1/disks/fs-a/revoke",
    "DELETE /v1/disks/fs-a",
  ]);
  expect(JSON.parse(bodies[0]!).before).toBeGreaterThan(now);
});

const BASE = `fs-${"a".repeat(40)}`;
const ISOLATED = `${BASE}-${"b".repeat(20)}`;
const FOLDER = `threads/fs-${"c".repeat(40)}/`;
const STORE = {
  bucket: "acme",
  prefix: "agents/",
  credentials: { accessKeyId: "id", secretAccessKey: "secret" },
};
const attachIsolated = (): Promise<boolean> =>
  new ByeolDisk(SERVER, ISOLATED).attachPlain(STORE, true, FOLDER);
const hidden = (): string[] | undefined => byeol.settings.get(BASE)?.exclude;

test("an isolated own-bucket folder leaves its base disk, and only a purge of its disk gives it back", async () => {
  await new ByeolDisk(SERVER, BASE).attachPlain(STORE);
  await attachIsolated();
  expect(byeol.settings.get(ISOLATED)?.label).toBe(FOLDER);
  expect(hidden()).toEqual([FOLDER]);

  // In the trash it may come back, and its last deletes may not be in the bucket yet.
  await new ByeolDisk(SERVER, ISOLATED).destroy();
  expect(hidden()).toEqual([FOLDER]);

  await new ByeolDisk(SERVER, ISOLATED).destroy({ purge: true });
  await attachIsolated();
  await new ByeolDisk(SERVER, ISOLATED).destroy({ purge: true });
  expect(byeol.trash.size).toBe(0);
  expect(hidden()).toEqual([]);
});

test("a base and an isolated own-bucket disk first made at once still leave the folder to one", async () => {
  // Each looks for the other before either is made: every create waits until both have looked.
  let release = (): void => {};
  const bothLooked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let creates = 0;
  byeol.before = async (method): Promise<undefined> => {
    if (method !== "PUT") return undefined;
    creates++;
    if (creates === 4) release();
    if (creates > 2) await bothLooked;

    return undefined;
  };

  await Promise.all([
    new ByeolDisk(SERVER, BASE).attachPlain(STORE),
    attachIsolated(),
  ]);

  expect(hidden()).toEqual([FOLDER]);
});

const AGENT = `agent/fs-${"d".repeat(40)}/`;
const USER = `users/fs-${"e".repeat(40)}/`;

async function attachFolder(folder: string): Promise<ByeolDisk> {
  const disk = new ByeolDisk(
    SERVER,
    await byeolDiskId(isolatedNamespace(folder)),
  );
  await disk.attachPlain(STORE, true, folder);

  return disk;
}

const isolatedNamespace = (folder: string): string =>
  `${BASE}/${folder.slice(0, -1)}`;

test.each(["agent first", "user first"])(
  "a user's own-bucket folder inside an agent's leaves the agent's disk too, and a purge gives it back to both: %s",
  async (order) => {
    await new ByeolDisk(SERVER, BASE).attachPlain(STORE);
    const nested = `${AGENT}${USER}`;
    if (order === "agent first") await attachFolder(AGENT);
    const user = await attachFolder(nested);
    const agent = await attachFolder(AGENT);
    const agentHides = (): string[] | undefined =>
      byeol.settings.get(agent.id)?.exclude;

    expect(agentHides()).toEqual([USER]);
    expect([...hidden()!].sort()).toEqual([AGENT, nested].sort());
    expect(byeol.settings.get(user.id)?.exclude).toEqual([]);

    await user.destroy({ purge: true });
    expect(agentHides()).toEqual([]);
    expect(hidden()).toEqual([AGENT]);
  },
);

test("an agent's and its user's own-bucket disks first made at once still leave the folder to one", async () => {
  let release = (): void => {};
  const bothLooked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let creates = 0;
  byeol.before = async (method, path): Promise<undefined> => {
    if (method !== "PUT" || path.endsWith("/credentials")) return undefined;
    if (++creates === 2) release();
    await bothLooked;

    return undefined;
  };

  const [agent] = await Promise.all([
    attachFolder(AGENT),
    attachFolder(`${AGENT}${USER}`),
  ]);

  expect(byeol.settings.get(agent.id)?.exclude).toEqual([USER]);
});

test("managed disks of one workspace share no prefix, so none is hidden from another", async () => {
  for (const namespace of [
    BASE,
    isolatedNamespace(AGENT),
    isolatedNamespace(`${AGENT}${USER}`),
  ])
    await new ByeolDisk(
      SERVER,
      await byeolDiskId(namespace),
      undefined,
      namespace,
    ).write("own.txt", namespace);

  expect(byeol.disks.size).toBe(4);
  for (const [id, files] of byeol.disks)
    if (id !== "fs-a") expect([...files.keys()]).toEqual(["own.txt"]);
  expect(byeol.requests.some((call) => call.endsWith("/exclude"))).toBe(false);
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
  await attachIsolated();
  await new ByeolDisk(SERVER, BASE).attachPlain(STORE);
  byeol.settings.get(BASE)!.exclude = [];

  await attachIsolated();
  await attachIsolated();

  expect(hidden()).toEqual([FOLDER]);
  expect(
    byeol.requests.filter((call) => call.endsWith(`${BASE}/exclude`)),
  ).toHaveLength(1);
});
