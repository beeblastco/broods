/// <reference types="vite/client" />

import type { WithoutSystemFields } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { DEFAULT_SANDBOX_IDLE_MS } from "../model/sandboxIdle";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

test("lists the sandboxes an account may be running, by key", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const now = Date.now();
  const account = (name: string): Promise<Id<"accounts">> =>
    t.run(async (ctx) => {
      const orgId = await ctx.db.insert("orgs", {
        name: name,
        slug: name,
        ownerAuthId: `auth_${name}`,
        plan: "free",
        createdAt: now,
      });

      return await ctx.db.insert("accounts", {
        orgId: orgId,
        username: name,
        secretHash: name,
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
    });
  const mine = await account("mine");
  const other = await account("other");
  const row = (
    reservationKey: string,
    fields: Partial<Doc<"sandboxInstances">> = {},
  ): WithoutSystemFields<Doc<"sandboxInstances">> => ({
    accountId: mine,
    provider: "lambda",
    reservationKey: reservationKey,
    externalId: `vm-${reservationKey}`,
    name: "box",
    specs: { vcpu: 1, memoryMb: 1024 },
    status: "running",
    createdAt: now,
    lastUsedAt: now,
    meteredUntil: now,
    ...fields,
  });
  const sandbox = (
    reservationKey: string,
    fields: Partial<Doc<"sandboxInstances">> = {},
  ): Promise<Id<"sandboxInstances">> =>
    t.run((ctx) =>
      ctx.db.insert("sandboxInstances", row(reservationKey, fields)),
    );
  // More suspended rows than one read takes must not hide the running ones.
  await t.run(async (ctx): Promise<void> => {
    for (let index = 0; index < 4000; index += 1) {
      await ctx.db.insert(
        "sandboxInstances",
        row(`old-${index}`, { status: "suspended" }),
      );
    }
  });
  await sandbox("in-use");
  await sandbox("stopping", { status: "terminating" });
  await sandbox("long-idle-limit", {
    idleTimeoutSeconds: 24 * 60 * 60,
    lastUsedAt: now - 2 * DEFAULT_SANDBOX_IDLE_MS,
  });
  await sandbox("idle-past-limit", {
    lastUsedAt: now - DEFAULT_SANDBOX_IDLE_MS - 1000,
  });
  await sandbox("suspended", { status: "suspended" });
  await sandbox("failed", { status: "error" });
  await sandbox("one-call", { ephemeral: true });
  await sandbox("own-key", { ownCredentials: true });
  await sandbox("shell-worker", { provider: "worker" });
  await sandbox("someone-else", { accountId: other });

  expect(
    await t.query(internal.sandbox.instances.listRunningKeys, {
      accountId: mine,
    }),
  ).toEqual(["in-use", "long-idle-limit", "stopping"]);
});
