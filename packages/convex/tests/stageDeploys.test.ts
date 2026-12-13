/// <reference types="vite/client" />

import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { sha256Hex } from "../model/accountSecrets";
import { STAGE_DEPLOY_LIMIT, stageDeployChanges } from "../model/stageDeploy";
import schema from "../schema";
import type { StageDeploy } from "../stageDeploys";

const modules = import.meta.glob("../**/*.ts");

const KEY_BODY = "aB3-_xYzaB3-_xYzaB3-_xYzaB3-_xYzaB3-_xYzabc";
const ACCOUNT_KEY = `bask_${KEY_BODY}`;

type T = ReturnType<typeof convexTest>;

test("a deploy's changes name what was added, changed and removed", () => {
  const agent = (
    name: string,
    model: string,
    description?: string,
  ): Parameters<typeof stageDeployChanges>[0][number] => ({
    kind: "agent",
    name: name,
    description: description,
    config: { model: model, agent: { system: "hi" } },
  });

  expect(
    stageDeployChanges([agent("support", "a")], [agent("support", "a", "new")]),
  ).toEqual([
    {
      change: "changed",
      kind: "agent",
      name: "support",
      fields: ["description"],
    },
  ]);

  expect(
    stageDeployChanges(
      [agent("support", "a"), agent("triage", "a"), agent("old", "a")],
      [agent("support", "b"), agent("triage", "a"), agent("new", "a")],
    ),
  ).toEqual([
    { change: "added", kind: "agent", name: "new" },
    { change: "removed", kind: "agent", name: "old" },
    { change: "changed", kind: "agent", name: "support", fields: ["model"] },
  ]);
});

test("the newest deploy that worked is live, and a failed one keeps no canvas", async () => {
  const t = convexTest(schema, modules);
  const stageId = await seed(t);

  await record(t, stageId, { title: "first" });
  await record(t, stageId, { title: "second" });
  await record(t, stageId, { title: "broken", error: "bad cron" });
  const deploys = await list(t);

  expect(deploys.map((deploy) => [deploy.title, deploy.status])).toEqual([
    ["broken", "failed"],
    ["second", "live"],
    ["first", "replaced"],
  ]);
  expect(deploys[0]?.error).toBe("bad cron");
  expect(deploys[1]?.by).toBe("account key");
  const canvases = await t.run(async (ctx) =>
    ctx.db.query("stageDeployCanvases").collect(),
  );
  expect(canvases.map((canvas) => canvas.nodes.length)).toEqual([1, 1]);
});

test("only the newest deploys are kept", async () => {
  const t = convexTest(schema, modules);
  const stageId = await seed(t);

  for (let index = 0; index < STAGE_DEPLOY_LIMIT + 2; index += 1)
    await record(t, stageId, {});
  const deploys = await list(t);

  expect(deploys).toHaveLength(STAGE_DEPLOY_LIMIT);
  expect(deploys.at(-1)?.number).toBe(3);
  const canvases = await t.run(async (ctx) =>
    ctx.db.query("stageDeployCanvases").collect(),
  );
  expect(canvases).toHaveLength(STAGE_DEPLOY_LIMIT);
});

async function list(t: T): Promise<StageDeploy[]> {
  return (
    (await t.query(internal.cli.sync.deploysBySecretHash, {
      secretHash: await sha256Hex(ACCOUNT_KEY),
      project: "hand",
      stage: "production",
    })) ?? []
  );
}

async function record(
  t: T,
  stageId: Id<"stages">,
  fields: { title?: string; error?: string },
): Promise<number> {
  return await t.mutation(internal.stageDeploys.record, {
    stageId: stageId,
    origin: "cli",
    changes: [],
    ...fields,
  });
}

async function seed(t: T): Promise<Id<"stages">> {
  return await t.run(async (ctx): Promise<Id<"stages">> => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "acme",
      slug: "acme",
      ownerAuthId: "auth_owner",
      plan: "free",
      createdAt: now,
    });
    await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "acme-deploys",
      secretHash: await sha256Hex(ACCOUNT_KEY),
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    const projectId = await ctx.db.insert("projects", {
      authId: "auth_owner",
      orgId: orgId,
      name: "Hand",
      slug: "hand",
      updatedAt: now,
    });
    const stageId = await ctx.db.insert("stages", {
      authId: "auth_owner",
      projectId: projectId,
      name: "production",
      kind: "production",
      isDefault: true,
      updatedAt: now,
    });
    await ctx.db.insert("canvasLayouts", {
      authId: "auth_owner",
      projectId: projectId,
      stageId: stageId,
      nodes: [{ id: "a", type: "agent", position: { x: 0, y: 0 }, data: {} }],
      edges: [],
      updatedAt: now,
    });

    return stageId;
  });
}
