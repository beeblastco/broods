import { afterAll, beforeAll, expect, it } from "bun:test";
import type { ResolvedWorkspace } from "../src/shared/workspaces.ts";
import workspaceCheckpointToolSet from "../src/harness/tools/workspace-checkpoint.tool.ts";
import { takeTurnCheckpoints } from "../src/harness/workspace-checkpoints.ts";

const seen: string[] = [];
let server: ReturnType<typeof Bun.serve>;
const saved = {
  url: process.env.BYEOL_URL,
  secret: process.env.BYEOL_ADMIN_SECRET,
};

beforeAll((): void => {
  server = Bun.serve({
    port: 0,
    fetch: async (request): Promise<Response> => {
      const body = (await request.json()) as { name: string };
      seen.push(`${new URL(request.url).pathname} ${body.name}`);

      return new Response(null, { status: 201 });
    },
  });
  process.env.BYEOL_URL = server.url.href;
  process.env.BYEOL_ADMIN_SECRET = "x".repeat(32);
});

afterAll(async (): Promise<void> => {
  await server.stop(true);
  if (saved.url === undefined) delete process.env.BYEOL_URL;
  else process.env.BYEOL_URL = saved.url;
  if (saved.secret === undefined) delete process.env.BYEOL_ADMIN_SECRET;
  else process.env.BYEOL_ADMIN_SECRET = saved.secret;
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
  };
}

it("the tool checkpoints the shared disk of an isolated namespace, and refuses a bad name", async () => {
  seen.length = 0;
  const tools = workspaceCheckpointToolSet([
    workspace("notes", "fs-a/agent/fs-b", { tool: true }),
  ]);
  const run = (input: { name?: string }): Promise<string> =>
    (
      tools.workspace_checkpoint as unknown as {
        execute: (input: { name?: string }) => Promise<string>;
      }
    ).execute(input);

  expect(await run({ name: "before-merge" })).toBe(
    "Checkpointed workspace notes as before-merge.",
  );
  expect(await run({})).toMatch(/as agent-\d{8}-\d{6}-[0-9a-f]{6}\.$/);
  await expect(run({ name: "head" })).rejects.toThrow("are not head");
  expect(seen[0]).toBe("/v1/disks/fs-a/snapshots before-merge");
  expect(seen).toHaveLength(2);
});

it("a turn checkpoints only the workspaces with eachTurn, and an own bucket is skipped", async () => {
  seen.length = 0;
  const taken = await takeTurnCheckpoints(
    [
      workspace("notes", "fs-a", { eachTurn: true }),
      workspace("plain", "fs-c"),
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
