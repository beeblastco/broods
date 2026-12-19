/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { internal } from "../_generated/api";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");
const ACTOR = { kind: "apiAccountSecret" as const };

// A private port opens only to a live session for that port; public opens to anyone; the
// instance's ports and sessions go with it.
test("a port route lets in a live token of its own port, or anyone when public", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const { accountId, sandboxConfigId, instanceId } = await t.run(
    async (ctx) => {
      const orgId = await ctx.db.insert("orgs", {
        name: "corp",
        slug: "corp",
        ownerAuthId: "owner",
        plan: "free",
        createdAt: 1,
      });
      const accountId = await ctx.db.insert("accounts", {
        orgId: orgId,
        username: "corp",
        secretHash: "hash",
        status: "active",
        createdAt: 1,
        updatedAt: 1,
      });
      const sandboxConfigId = await ctx.db.insert("sandboxConfigs", {
        accountId: accountId,
        name: "box",
        createdAt: 1,
        updatedAt: 1,
      });

      return {
        accountId: accountId,
        sandboxConfigId: sandboxConfigId,
        instanceId: await ctx.db.insert("sandboxInstances", {
          accountId: accountId,
          provider: "machine",
          reservationKey: "box-key",
          sandboxConfigId: sandboxConfigId,
          externalId: "ext",
          name: "box",
          status: "suspended",
          specs: { vcpu: 1, memoryMb: 1024 },
          createdAt: 1,
          lastUsedAt: 1,
        }),
      };
    },
  );
  const keys = {
    accountId: accountId,
    sandboxConfigId: sandboxConfigId,
    reservationKey: "box-key",
  };
  const route = (port: number, sub?: string) =>
    t.query(internal.runtimeLookups.sandboxPortRoute, {
      routeId: instanceId,
      port: port,
      now: 1_000,
      ...(sub ? { sub: sub } : {}),
    });
  const mint = (port: number, sub: string, expiresAt: number) =>
    t.mutation(internal.sandbox.ports.createToken, {
      ...keys,
      port: port,
      name: sub,
      sub: sub,
      expiresAt: expiresAt,
      now: 1_000,
      actor: ACTOR,
    });
  const expose = (port: number, open: boolean) =>
    t.mutation(internal.sandbox.ports.expose, {
      ...keys,
      port: port,
      public: open,
      now: 1_000,
      actor: ACTOR,
    });

  await expect(mint(8000, "early", 5_000)).rejects.toThrow("not exposed");
  expect((await expose(8000, false)).created).toBe(true);
  expect((await expose(8000, false)).created).toBe(false);
  await expose(9000, false);
  const live = await mint(8000, "live", 5_000);
  await mint(8000, "old", 500);
  await mint(9000, "other", 5_000);

  expect(await route(8000)).toMatchObject({
    allowed: false,
    status: "suspended",
    reservationKey: "box-key",
  });
  expect((await route(8000, "live"))?.allowed).toBe(true);
  expect((await route(8000, "old"))?.allowed).toBe(false);
  expect((await route(8000, "other"))?.allowed).toBe(false);
  expect(await route(7000, "live")).toBeNull();
  expect(
    await t.query(internal.sandbox.ports.listTokens, {
      ...keys,
      port: 8000,
      now: 1_000,
    }),
  ).toHaveLength(1);

  await t.mutation(internal.sandbox.ports.revokeToken, {
    ...keys,
    port: 8000,
    tokenId: live.token.tokenId,
    actor: ACTOR,
  });
  expect((await route(8000, "live"))?.allowed).toBe(false);

  await expose(8000, true);
  expect((await route(8000))?.allowed).toBe(true);

  await t.mutation(internal.sandbox.instances.remove, {
    accountId: accountId,
    reservationKey: "box-key",
  });
  const left = await t.run(async (ctx) => ({
    ports: (await ctx.db.query("sandboxPorts").collect()).length,
    tokens: (await ctx.db.query("sandboxPortTokens").collect()).length,
  }));
  expect(left).toEqual({ ports: 0, tokens: 0 });
});

test("an instance row of a sandbox with an ingress service exposes that port, private", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const { accountId, sandboxConfigId } = await t.run(async (ctx) => {
    const orgId = await ctx.db.insert("orgs", {
      name: "corp",
      slug: "corp",
      ownerAuthId: "owner",
      plan: "free",
      createdAt: 1,
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "corp",
      secretHash: "hash",
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    });
    await ctx.db.insert("sandboxReservations", {
      accountId: accountId,
      provider: "sandbox",
      reservationKey: "web-key",
      externalId: "ext",
      expiresAt: Date.now() + 60_000,
    });

    return {
      accountId: accountId,
      sandboxConfigId: await ctx.db.insert("sandboxConfigs", {
        accountId: accountId,
        name: "web",
        createdAt: 1,
        updatedAt: 1,
      }),
    };
  });
  const written = await t.mutation(internal.sandbox.instances.upsert, {
    accountId: accountId,
    provider: "sandbox",
    reservationKey: "web-key",
    externalId: "ext",
    name: "web",
    specs: { vcpu: 1, memoryMb: 1024 },
    sandboxConfigId: sandboxConfigId,
    ingressPorts: [8080],
  });
  expect(written).toBe(true);
  const ports = await t.query(internal.sandbox.ports.list, {
    accountId: accountId,
    sandboxConfigId: sandboxConfigId,
    reservationKey: "web-key",
  });
  expect(ports.map((port) => [port.port, port.public])).toEqual([
    [8080, false],
  ]);
});
