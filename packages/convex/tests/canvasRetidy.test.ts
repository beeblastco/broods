/// <reference types="vite/client" />
// The 224x120 card: a canvas saved for the smaller card is laid out again, once.

import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { internal } from "../_generated/api";
import { NODE_WIDTH } from "../model/canvasLayout";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

test("counts on a dry run, moves cards saved at the old width apart, and leaves a tidy canvas alone", async () => {
  const t = convexTest(schema, modules);
  const layoutId = await t.run(async (ctx) => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "acme",
      slug: "acme",
      ownerAuthId: "auth_owner",
      plan: "free",
      createdAt: now,
    });
    const projectId = await ctx.db.insert("projects", {
      authId: "auth_owner",
      orgId: orgId,
      name: "Retidy",
      slug: "retidy",
      updatedAt: now,
    });
    const stageId = await ctx.db.insert("stages", {
      authId: "auth_owner",
      projectId: projectId,
      name: "development",
      kind: "development",
      isDefault: true,
      updatedAt: now,
    });

    return await ctx.db.insert("canvasLayouts", {
      authId: "auth_owner",
      projectId: projectId,
      stageId: stageId,
      nodes: [
        {
          id: "a",
          type: "agent",
          position: { x: 0, y: 0 },
          data: { label: "a" },
        },
        {
          id: "b",
          type: "agent",
          position: { x: 224, y: 0 },
          data: { label: "b" },
        },
      ],
      edges: [],
      updatedAt: 1,
    });
  });

  expect(
    await t.mutation(internal.canvas.retidyLayouts, { dryRun: true }),
  ).toEqual({ cursor: null, moved: 1 });
  const untouched = await t.run(async (ctx) => await ctx.db.get(layoutId));
  expect(untouched?.updatedAt).toBe(1);

  expect(await t.mutation(internal.canvas.retidyLayouts, {})).toEqual({
    cursor: null,
    moved: 1,
  });
  const moved = await t.run(async (ctx) => await ctx.db.get(layoutId));
  const [a, b] = moved?.nodes ?? [];
  expect(b.position.x - a.position.x).toBeGreaterThan(NODE_WIDTH);
  expect(moved?.updatedAt).toBeGreaterThan(1);

  expect(await t.mutation(internal.canvas.retidyLayouts, {})).toEqual({
    cursor: null,
    moved: 0,
  });
});
