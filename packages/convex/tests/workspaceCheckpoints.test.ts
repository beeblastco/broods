/// <reference types="vite/client" />

import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { sha256Hex } from "../model/accountSecrets";
import { AUTOMATIC_CHECKPOINTS_KEPT } from "../model/file-system";
import {
  CHECKPOINTS_UNAVAILABLE,
  checkpointChanges,
  createCheckpoint,
  defaultCheckpointName,
  listCheckpoints,
  restoreCheckpoint,
} from "../model/workspaceCheckpoints";
import { workspaceNamespace } from "../model/workspaceRules";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const ACCOUNT_SECRET = "bask_workspace-checkpoints";
const REF = { accountId: "account_a", workspaceId: "workspace_a" };
const OWN_BUCKET = {
  provider: "s3" as const,
  bucket: "customer-bucket",
  prefix: "agents/",
  auth: {
    type: "assumeRole" as const,
    roleArn: "arn:aws:iam::123456789012:role/broods-mount",
  },
};

// The file server's snapshot routes in memory: disk id to its checkpoints, plus the writers it
// reports.
let disks: Map<string, Map<string, string>>;
let writers: number;
let stuck: boolean;
let lostAnswer: boolean;
let requests: string[];

beforeEach(() => {
  disks = new Map();
  writers = 0;
  stuck = false;
  lostAnswer = false;
  requests = [];
  vi.stubEnv("FILE_SYSTEM_URL", "http://file-system.test");
  vi.stubEnv(
    "FILE_SYSTEM_ADMIN_SECRET",
    "admin-secret-0123456789abcdef0123456789",
  );
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(url);
    const method = init?.method ?? "GET";
    requests.push(
      `${method} ${pathname}${searchParams.size ? "?" : ""}${searchParams}`,
    );
    const [, , , id = "", route = "", name = "", leaf = ""] =
      pathname.split("/");
    const checkpoints = disks.get(id);
    if (route === "" && method === "PUT") {
      disks.set(id, checkpoints ?? new Map());

      return Response.json({});
    }
    if (!checkpoints)
      return Response.json({ error: "no such disk" }, { status: 404 });
    if (route === "")
      return Response.json({
        bytes: 12,
        inodes: 3,
        in_store: true,
        lease_holder: null,
        writers: writers,
      });
    if (route === "diff")
      return checkpoints.has(searchParams.get("from") ?? "")
        ? Response.json({
            changes: [
              { path: "/src", change: "changed", kind: "dir" },
              { path: "/src/rank.ts", change: "added", kind: "file" },
            ],
            truncated: false,
          })
        : Response.json({ error: "no such snapshot" }, { status: 404 });
    if (route === "snapshots" && name === "" && method === "POST") {
      const body = JSON.parse(await new Response(init?.body).text()) as {
        name: string;
      };
      if (checkpoints.has(body.name))
        return Response.json(
          { error: "snapshot already exists" },
          { status: 409 },
        );
      checkpoints.set(body.name, `2026-12-1${checkpoints.size}T10:00:00Z`);

      return Response.json({ name: body.name, seq: 1 }, { status: 201 });
    }
    if (route === "snapshots" && name === "")
      return Response.json({
        snapshots: [...checkpoints].map(([key, created]) => ({
          name: key,
          created: created,
          in_store: true,
        })),
      });
    if (route === "branches") {
      const body = JSON.parse(await new Response(init?.body).text()) as {
        new_disk: string;
        from_snapshot: string;
      };
      if (!checkpoints.has(body.from_snapshot))
        return Response.json({ error: "no such snapshot" }, { status: 404 });
      disks.set(body.new_disk, new Map());

      return Response.json({ id: body.new_disk }, { status: 201 });
    }
    if (!checkpoints.has(name))
      return Response.json({ error: "no such snapshot" }, { status: 404 });
    if (leaf === "restore") {
      if (stuck)
        return Response.json(
          {
            error: "the holder of the whole lease is still flushing, try again",
          },
          { status: 503 },
        );
      const saveAs = searchParams.get("save_as") ?? "";
      if (checkpoints.has(saveAs))
        return Response.json(
          { error: "snapshot already exists" },
          { status: 409 },
        );
      checkpoints.set(saveAs, "2026-12-12T14:30:05Z");
      // Restored, but the answer never reached Broods.
      if (lostAnswer)
        return Response.json({ error: "upstream reset" }, { status: 500 });

      return Response.json({ seq: 2, saved_as: saveAs });
    }
    if (method === "DELETE") checkpoints.delete(name);

    return method === "DELETE"
      ? new Response(null, { status: 204 })
      : Response.json({ seq: 2 });
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("a first checkpoint makes the disk, and the list is newest first with the writers", async () => {
  const disk = await workspaceNamespace("account_a", "workspace_a");
  expect(await listCheckpoints(REF)).toEqual({ checkpoints: [], writers: 0 });

  await createCheckpoint(REF, "first");
  const second = await createCheckpoint(REF, "v1.2");
  writers = 2;

  expect(second).toEqual({
    name: "v1.2",
    createdAt: "2026-12-11T10:00:00.000Z",
  });
  expect(requests).toContain(`PUT /v1/disks/${disk}?mode=511`);
  expect(await listCheckpoints(REF)).toEqual({
    checkpoints: [
      { name: "v1.2", createdAt: "2026-12-11T10:00:00.000Z" },
      { name: "first", createdAt: "2026-12-10T10:00:00.000Z" },
    ],
    writers: 2,
  });
  await expect(createCheckpoint(REF, "first")).rejects.toThrow(
    "A checkpoint named first already exists",
  );
});

test("changes drop the leading slash, and a missing checkpoint is not found", async () => {
  await createCheckpoint(REF, "v1");

  expect(await checkpointChanges(REF, "v1")).toEqual({
    changes: [
      { path: "src", change: "changed", kind: "dir" },
      { path: "src/rank.ts", change: "added", kind: "file" },
    ],
    truncated: false,
  });
  await expect(checkpointChanges(REF, "gone")).rejects.toMatchObject({
    data: { code: "not_found" },
  });
});

test("a name the file server would refuse is refused in Broods' words, before any call", async () => {
  for (const name of ["head", ".hidden", "a/b", "x".repeat(65), ""])
    await expect(createCheckpoint(REF, name)).rejects.toThrow(
      /^Checkpoint names are 1 to 64/,
    );

  expect(requests).toEqual([]);
});

test("a restore saves live in the same call, and a refused one leaves no checkpoint behind", async () => {
  await createCheckpoint(REF, "v1");
  const now = Date.UTC(2026, 11, 12, 14, 30, 5);
  requests = [];

  const first = await restoreCheckpoint(REF, "v1", now);
  const second = await restoreCheckpoint(REF, "v1", now);

  expect(first).toEqual({
    restored: "v1",
    savedAs: expect.stringMatching(
      /^before-restore-20261212-143005-[0-9a-f]{6}$/,
    ),
  });
  // Two restores in one second keep two checkpoints instead of colliding.
  expect(second.savedAs).not.toBe(first.savedAs);
  // One call each: no write can land between saving live and restoring. A list for the prune
  // comes before each.
  expect(requests).toEqual([
    expect.stringMatching(/^GET \/v1\/disks\/.+\/snapshots$/),
    expect.stringMatching(
      new RegExp(
        `^POST /v1/disks/.+/snapshots/v1/restore\\?save_as=${first.savedAs}$`,
      ),
    ),
    expect.stringMatching(/^GET \/v1\/disks\/.+\/snapshots$/),
    expect.stringMatching(/\/snapshots\/v1\/restore\?save_as=before-restore-/),
  ]);

  stuck = true;
  await expect(restoreCheckpoint(REF, "v1", now + 1000)).rejects.toMatchObject({
    data: { code: "service_unavailable" },
  });
  expect(
    (await listCheckpoints(REF)).checkpoints.map((entry) => entry.name),
  ).not.toContainEqual(
    expect.stringMatching(/^before-restore-20261212-143006/),
  );
});

test("a restore keeps the newest automatic checkpoints only, and never one somebody named", async () => {
  await createCheckpoint(REF, "v1");
  const disk = [...disks.values()][0]!;
  for (let minute = 10; minute < 10 + AUTOMATIC_CHECKPOINTS_KEPT + 5; minute++)
    disk.set(
      `turn-20261211-09${minute}00-abc123`,
      `2026-12-11T09:${minute}:00Z`,
    );
  disk.set("turn-by-hand", "2026-12-01T00:00:00Z");

  await restoreCheckpoint(REF, "v1", Date.UTC(2026, 11, 12, 14, 30, 5));

  const names = [...disk.keys()];
  const automatic = names.filter((name) =>
    /^(turn|before-restore)-\d{8}-\d{6}-/.test(name),
  );
  expect(automatic).toHaveLength(AUTOMATIC_CHECKPOINTS_KEPT);
  // The oldest go: the newest turn and the restore's own checkpoint stay.
  expect(names).not.toContain("turn-20261211-091000-abc123");
  expect(names).toContain(
    `turn-20261211-09${10 + AUTOMATIC_CHECKPOINTS_KEPT + 4}00-abc123`,
  );
  expect(names).toContainEqual(expect.stringMatching(/^before-restore-/));
  expect(names).toEqual(expect.arrayContaining(["v1", "turn-by-hand"]));
});

test("a restore makes room before it saves live, and keeps the checkpoint it restores", async () => {
  await createCheckpoint(REF, "v1");
  const disk = [...disks.values()][0]!;
  for (let minute = 10; minute < 10 + AUTOMATIC_CHECKPOINTS_KEPT; minute++)
    disk.set(
      `turn-20261211-09${minute}00-abc123`,
      `2026-12-11T09:${minute}:00Z`,
    );
  const oldest = "turn-20261211-091000-abc123";
  let held = 0;
  const set = disk.set.bind(disk);
  disk.set = (name, created) => {
    held = Math.max(held, disk.size + 1);

    return set(name, created);
  };

  await restoreCheckpoint(REF, "v1", Date.UTC(2026, 11, 12, 14, 30, 5));
  // v1 and the automatic ones: never one more than that, even for a moment.
  expect(held).toBe(1 + AUTOMATIC_CHECKPOINTS_KEPT);
  expect(disk.has(oldest)).toBe(false);

  const next = "turn-20261211-091100-abc123";
  await restoreCheckpoint(REF, next, Date.UTC(2026, 11, 12, 14, 30, 6));
  expect(disk.has(next)).toBe(true);
});

test("a restore whose answer is lost keeps its safety checkpoint and says it may have happened", async () => {
  await createCheckpoint(REF, "v1");
  lostAnswer = true;

  const error = await restoreCheckpoint(
    REF,
    "v1",
    Date.UTC(2026, 11, 12, 14, 30, 7),
  ).catch((caught: unknown) => caught);

  expect(error).toMatchObject({
    data: { code: "service_unavailable" },
    message: expect.stringMatching(
      /^Restoring v1 failed without a clear answer, so it may have happened\. If checkpoint before-restore-20261212-143007-[0-9a-f]{6} exists/,
    ),
  });
  expect(
    (await listCheckpoints(REF)).checkpoints.map((entry) => entry.name),
  ).toContainEqual(expect.stringMatching(/^before-restore-20261212-143007-/));
  expect(requests.some((line) => line.startsWith("DELETE"))).toBe(false);
});

test("an own-bucket workspace answers 409 without reaching the file server", async () => {
  await expect(
    listCheckpoints({ ...REF, storage: OWN_BUCKET }),
  ).rejects.toMatchObject({
    data: { code: "conflict" },
    message: CHECKPOINTS_UNAVAILABLE,
  });

  expect(requests).toEqual([]);
});

test("an unnamed checkpoint is named for the UTC second it was taken", () => {
  expect(
    defaultCheckpointName("checkpoint", Date.UTC(2026, 0, 2, 3, 4, 5)),
  ).toBe("checkpoint-20260102-030405");
});

test("the checkpoint routes map to the model and an own bucket answers 409", async () => {
  const t = convexTest(schema, modules);
  await seedAccount(t);
  const send = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> =>
    await t.fetch(path, {
      method: method,
      headers: {
        Authorization: `Bearer ${ACCOUNT_SECRET}`,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const created = (await (
    await send("POST", "/v1/workspaces", { name: "docs" })
  ).json()) as { workspaceId: string };
  const own = (await (
    await send("POST", "/v1/workspaces", {
      name: "byo",
      config: { storage: OWN_BUCKET },
    })
  ).json()) as { workspaceId: string };
  const base = `/v1/workspaces/${created.workspaceId}/checkpoints`;

  const badBody = await t.fetch(base, {
    method: "POST",
    headers: { Authorization: `Bearer ${ACCOUNT_SECRET}` },
    body: "{not json",
  });
  const made = await send("POST", base, { name: "v1" });
  const unnamed = await send("POST", base);
  const listed = await send("GET", base);
  const changes = await send("GET", `${base}/v1/changes`);
  const restored = await send("POST", `${base}/v1/restore`);
  const wrongMethod = await send("GET", `${base}/v1/restore`);
  const deleted = await send("DELETE", `${base}/v1`);
  const missing = await send("DELETE", `${base}/v1`);
  const refused = await send(
    "GET",
    `/v1/workspaces/${own.workspaceId}/checkpoints`,
  );

  expect(badBody.status).toBe(400);
  expect(made.status).toBe(201);
  expect(
    ((await unnamed.json()) as { checkpoint: { name: string } }).checkpoint
      .name,
  ).toMatch(/^checkpoint-\d{8}-\d{6}$/);
  expect(
    ((await listed.json()) as { checkpoints: unknown[] }).checkpoints,
  ).toHaveLength(2);
  expect(changes.status).toBe(200);
  expect(((await restored.json()) as { savedAs: string }).savedAs).toMatch(
    /^before-restore-/,
  );
  expect(wrongMethod.status).toBe(405);
  expect(await deleted.json()).toEqual({ deleted: true });
  expect(await missing.json()).toEqual({ deleted: false });
  expect(refused.status).toBe(409);
  expect(
    ((await refused.json()) as { error: { message: string } }).error.message,
  ).toBe(CHECKPOINTS_UNAVAILABLE);
});

test("a fork is a new workspace with the source's config on a file system branch at the checkpoint", async () => {
  const t = convexTest(schema, modules);
  await seedAccount(t);
  const send = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> =>
    await t.fetch(path, {
      method: method,
      headers: {
        Authorization: `Bearer ${ACCOUNT_SECRET}`,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const source = (await (
    await send("POST", "/v1/workspaces", { name: "docs" })
  ).json()) as { workspaceId: string; accountId: string };
  const base = `/v1/workspaces/${source.workspaceId}/checkpoints`;
  await send("POST", base, { name: "v1" });

  const named = await send("POST", `${base}/v1/fork`, { name: "docs-try" });
  const unnamed = await send("POST", `${base}/v1/fork`);
  const missing = await send("POST", `${base}/v9/fork`);
  const broken = await send("POST", `${base}/v1/fork`, { name: "a\nb" });
  const fork = (await named.json()) as {
    workspace: { workspaceId: string; name: string };
    forkedFrom: { workspaceId: string; checkpoint: string };
  };
  const listed = (await (await send("GET", "/v1/workspaces")).json()) as {
    workspaces: { name: string }[];
  };

  expect(named.status).toBe(201);
  expect(fork.workspace.name).toBe("docs-try");
  expect(broken.status).toBe(400);
  expect(fork.forkedFrom).toEqual({
    workspaceId: source.workspaceId,
    checkpoint: "v1",
  });
  expect(
    ((await unnamed.json()) as { workspace: { name: string } }).workspace.name,
  ).toBe("docs-v1");
  // A refused branch takes its new workspace row back.
  expect(missing.status).toBe(404);
  expect(listed.workspaces.map((workspace) => workspace.name).sort()).toEqual([
    "docs",
    "docs-try",
    "docs-v1",
  ]);
  const branches = requests.filter((call) => call.includes("/branches"));
  expect(branches).toHaveLength(3);
});

test("a workspace GET carries its disk's status", async () => {
  const t = convexTest(schema, modules);
  await seedAccount(t);
  const get = async (path: string): Promise<Response> =>
    await t.fetch(path, {
      headers: { Authorization: `Bearer ${ACCOUNT_SECRET}` },
    });
  const created = (await (
    await t.fetch("/v1/workspaces", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ACCOUNT_SECRET}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "docs" }),
    })
  ).json()) as { workspaceId: string; accountId: string };
  const before = (await (
    await get(`/v1/workspaces/${created.workspaceId}`)
  ).json()) as { status: unknown };
  disks.set(
    await workspaceNamespace(created.accountId, created.workspaceId),
    new Map(),
  );
  writers = 1;
  const mounted = (await (
    await get(`/v1/workspaces/${created.workspaceId}`)
  ).json()) as { status: unknown };

  expect(before.status).toBeNull();
  expect(mounted.status).toEqual({
    bytes: 12,
    inodes: 3,
    writers: 1,
    exclusiveWriter: false,
    inStore: true,
  });
});

async function seedAccount(t: ReturnType<typeof convexTest>): Promise<void> {
  await t.run(async (ctx) => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "checkpoints",
      slug: "checkpoints",
      ownerAuthId: "auth_owner",
      plan: "free",
      createdAt: now,
    });
    await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "checkpoints",
      secretHash: await sha256Hex(ACCOUNT_SECRET),
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
  });
}
