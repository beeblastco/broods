import { afterAll, beforeAll, expect, it } from "bun:test";
import type { ResolvedWorkspace } from "../src/shared/workspaces.ts";
import workspaceCheckpointToolSet from "../src/harness/tools/workspace-checkpoint.tool.ts";
import {
  AUTOMATIC_CHECKPOINTS_KEPT,
  fileSystemDiskId,
} from "@broods/convex/model/file-system";
import { takeTurnCheckpoints } from "../src/harness/workspace-checkpoints.ts";

const seen: string[] = [];
// The disk's checkpoints as the file server lists them, and the ones deleted.
let listed: { name: string; created: string }[] = [];
const deleted: string[] = [];
let server: ReturnType<typeof Bun.serve>;
const saved = {
  url: process.env.FILE_SYSTEM_URL,
  secret: process.env.FILE_SYSTEM_ADMIN_SECRET,
};

beforeAll((): void => {
  server = Bun.serve({
    port: 0,
    fetch: async (request): Promise<Response> => {
      const path = new URL(request.url).pathname;
      if (request.method === "GET") return Response.json({ snapshots: listed });
      if (request.method === "DELETE") {
        deleted.push(path);

        return new Response(null, { status: 204 });
      }
      const body = (await request.json()) as { name: string };
      seen.push(`${path} ${body.name}`);

      return new Response(null, { status: 201 });
    },
  });
  process.env.FILE_SYSTEM_URL = server.url.href;
  process.env.FILE_SYSTEM_ADMIN_SECRET = "x".repeat(32);
});

afterAll(async (): Promise<void> => {
  await server.stop(true);
  if (saved.url === undefined) delete process.env.FILE_SYSTEM_URL;
  else process.env.FILE_SYSTEM_URL = saved.url;
  if (saved.secret === undefined) delete process.env.FILE_SYSTEM_ADMIN_SECRET;
  else process.env.FILE_SYSTEM_ADMIN_SECRET = saved.secret;
});

function workspace(
  name: string,
  namespace: string,
  checkpoints?: { tool?: true; eachTurn?: true },
  bucket?: string,
): ResolvedWorkspace {
  return {
    name: name,
    workspaceId: `ws_${name}`,
    namespace: namespace,
    config: {
      storage: { provider: "s3", ...(bucket ? { bucket: bucket } : {}) },
      ...(checkpoints ? { checkpoints: checkpoints } : {}),
    },
    sandbox: { provider: "sandbox", permissionMode: "bypass" },
  };
}

it("the tool checkpoints the disk an isolated run writes and names its folder, and refuses a bad name", async () => {
  seen.length = 0;
  const isolated = `fs-a/agent/fs-${"b".repeat(40)}`;
  const tools = workspaceCheckpointToolSet([
    workspace("notes", isolated, { tool: true }),
  ]);
  const disk = await fileSystemDiskId(isolated);
  const run = (input: { name?: string }): Promise<string> =>
    (
      tools.workspace_checkpoint as unknown as {
        execute: (input: { name?: string }) => Promise<string>;
      }
    ).execute(input);

  expect(await run({ name: "before-merge" })).toBe(
    `Checkpointed workspace notes (folder agent/fs-${"b".repeat(40)}) as before-merge.`,
  );
  expect(await run({})).toMatch(/as agent-\d{8}-\d{6}-[0-9a-f]{6}\.$/);
  await expect(run({ name: "head" })).rejects.toThrow("are not head");
  await expect(run({ name: "turn-mine" })).rejects.toThrow(
    "Broods takes and deletes",
  );
  expect(seen[0]).toBe(`/v1/disks/${disk}/snapshots before-merge`);
  expect(seen).toHaveLength(2);
});

it("a turn checkpoints only the writable workspaces with eachTurn, and an own bucket is skipped", async () => {
  seen.length = 0;
  const taken = await takeTurnCheckpoints(
    [
      workspace("notes", "fs-a", { eachTurn: true }),
      workspace("plain", "fs-c"),
      {
        ...workspace("read-only", "fs-e", { eachTurn: true }),
        sandbox: undefined,
      },
      workspace("byo", "fs-d", { eachTurn: true }, "own-bucket"),
    ],
    Date.UTC(2026, 11, 13, 8, 15, 30),
  );

  expect(taken.map((entry) => entry.workspace)).toEqual(["notes"]);
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatch(
    /^\/v1\/disks\/fs-a\/snapshots turn-20261213-081530-[0-9a-f]{6}$/,
  );
});

it("a turn keeps the newest automatic checkpoints only, and never one somebody named", async () => {
  seen.length = 0;
  deleted.length = 0;
  listed = [
    ...Array.from({ length: AUTOMATIC_CHECKPOINTS_KEPT + 2 }, (_, i) => ({
      name: `turn-20261213-08${String(i).padStart(2, "0")}00-abc123`,
      created: `2026-12-13T08:${String(i).padStart(2, "0")}:00Z`,
    })),
    { name: "before-merge", created: "2026-12-01T00:00:00Z" },
  ];

  await takeTurnCheckpoints(
    [workspace("notes", "fs-a", { eachTurn: true })],
    Date.UTC(2026, 11, 13, 9, 0, 0),
  );

  expect(seen).toHaveLength(1);
  // Room for this turn's own, made before it is taken: the server may cap how many a disk has.
  expect(deleted).toEqual([
    "/v1/disks/fs-a/snapshots/turn-20261213-080200-abc123",
    "/v1/disks/fs-a/snapshots/turn-20261213-080100-abc123",
    "/v1/disks/fs-a/snapshots/turn-20261213-080000-abc123",
  ]);
  listed = [];
});
