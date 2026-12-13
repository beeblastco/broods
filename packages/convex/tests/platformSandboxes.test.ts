/// <reference types="vite/client" />

import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import type { Id } from "../_generated/dataModel";
import {
  APPLY_SANDBOX_NAME,
  isProjectSandboxInstance,
} from "../model/platformSandboxes";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

test("the Sandboxes list keeps the stage's own rows and drops Apply's compile sandbox", async () => {
  const configId = await seedSandboxConfig();

  expect(isProjectSandboxInstance({ name: APPLY_SANDBOX_NAME })).toBe(false);
  expect(
    isProjectSandboxInstance({
      name: APPLY_SANDBOX_NAME,
      sandboxConfigId: configId,
    }),
  ).toBe(true);
  expect(
    isProjectSandboxInstance({
      name: "internal-sandbox",
      sandboxConfigId: configId,
    }),
  ).toBe(true);
  expect(isProjectSandboxInstance({ name: "internal-sandbox" })).toBe(true);
});

async function seedSandboxConfig(): Promise<Id<"sandboxConfigs">> {
  const t = convexTest(schema, modules);

  return await t.run(async (ctx) => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "beeblast",
      slug: "beeblast",
      ownerAuthId: "auth_beeblast",
      plan: "free",
      createdAt: now,
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "beeblast",
      secretHash: "hash",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });

    return await ctx.db.insert("sandboxConfigs", {
      accountId: accountId,
      name: "apply",
      managedBy: "cli",
      createdAt: now,
      updatedAt: now,
    });
  });
}
