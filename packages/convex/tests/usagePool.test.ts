/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { purgeOrg } from "../model/cascade";
import { PLAN_LIMITS, type Plan } from "../model/planLimits";
import schema from "../schema";
import { stubCoreAccountDelete } from "./coreAccountDelete";

const modules = import.meta.glob("../**/*.ts");

const NOW = Date.UTC(2026, 8, 23, 12);
const PAYER = "auth_payer";
const MEMBER = "auth_member";
const PRO_EGRESS = PLAN_LIMITS.pro.caps.egressGb;
const HOBBY_EGRESS = PLAN_LIMITS.free.caps.egressGb;
const NO_SHARES = {
  sandboxHours: 0,
  hostedMcpHours: 0,
  storageGb: 0,
  egressGb: 0,
};

const caller = vi.hoisted(() => ({ authId: "auth_payer" }));

vi.mock("../auth", () => ({
  authKit: {
    getAuthUser: async () => ({
      id: caller.authId,
      email: `${caller.authId}@example.com`,
    }),
    registerRoutes: () => undefined,
  },
}));

const poolTest = () => convexTest(schema, modules);

type T = ReturnType<typeof poolTest>;

interface SeededOrg {
  orgId: Id<"orgs">;
  accountId: Id<"accounts">;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  caller.authId = PAYER;
});

test("a Pro owner's orgs draw on one pool: usage on one stops the other, and the owner is warned once", async () => {
  vi.stubEnv("BROODS_MANAGED_SERVICE", "true");
  vi.useFakeTimers({ now: NOW });
  const t = poolTest();
  const a = await seedOrg(t, PAYER, "pro", "A");
  const b = await seedOrg(t, PAYER, "pro", "B");

  await record(t, a.accountId, { egressGb: PRO_EGRESS * 0.8 });
  const claims = [await claim(t, a.accountId), await claim(t, b.accountId)];
  await record(t, a.accountId, { egressGb: PRO_EGRESS * 0.2 });

  expect(claims).toEqual([true, false]);
  expect(await status(t, b.accountId)).toMatchObject({
    enforced: true,
    plan: "pro",
    usedPercent: 100,
    warned: true,
  });
  await activate(t, PAYER, b.orgId);
  const usage = await t.query(api.account.budget.getForActiveOrg, {});
  // B's own month is empty, but what it shows as used is what stops its runs.
  expect(usage).toMatchObject({
    usedPercent: 100,
    level: "exhausted",
    shares: { ...NO_SHARES, egressGb: 100 },
    orgShares: NO_SHARES,
    pool: { orgs: 2, shared: true },
  });
  expect(usage?.totals.egressGb).toBe(0);
  // The pool's amounts come with it, so the dashboard never rebuilds them from a rounded share.
  expect(usage?.pool?.totals.egressGb).toBe(PRO_EGRESS);
});

test("pools never mix: another payer's org and a member's own Hobby workspace stay at zero", async () => {
  vi.stubEnv("BROODS_MANAGED_SERVICE", "true");
  vi.useFakeTimers({ now: NOW });
  const t = poolTest();
  const a = await seedOrg(t, PAYER, "pro", "A");
  const other = await seedOrg(t, "auth_other", "pro", "Other");
  await addMember(t, MEMBER, a.orgId);
  const own = await seedOrg(t, MEMBER, "free", "Mine");

  await record(t, a.accountId, { egressGb: PRO_EGRESS });

  expect((await status(t, a.accountId))?.usedPercent).toBe(100);
  expect((await status(t, other.accountId))?.usedPercent).toBe(0);
  expect((await status(t, own.accountId))?.usedPercent).toBe(0);
});

test("a member sees the pool's percent and that it is shared, not the owner's org count", async () => {
  vi.stubEnv("BROODS_MANAGED_SERVICE", "true");
  vi.useFakeTimers({ now: NOW });
  const t = poolTest();
  const a = await seedOrg(t, PAYER, "pro", "A");
  await seedOrg(t, PAYER, "pro", "B");
  await addMember(t, MEMBER, a.orgId);
  await record(t, a.accountId, { egressGb: PRO_EGRESS / 2 });

  caller.authId = MEMBER;
  const usage = await t.query(api.account.budget.getForActiveOrg, {});

  expect(usage).toMatchObject({ usedPercent: 50, pool: { shared: true } });
  expect(usage?.pool).not.toHaveProperty("orgs");
});

test("usage metered before the pool existed counts: reads sum the owner's meters, the first write seeds the row once", async () => {
  vi.stubEnv("BROODS_MANAGED_SERVICE", "true");
  vi.useFakeTimers({ now: NOW });
  const t = poolTest();
  const a = await seedOrg(t, PAYER, "free", "A");
  const b = await seedOrg(t, PAYER, "free", "B");
  const other = await seedOrg(t, "auth_other", "free", "Other");
  await t.run(async (ctx) => {
    for (const [accountId, egressGb, storageGb] of [
      [a.accountId, 2, 2],
      [b.accountId, 4, 3],
      [other.accountId, 30, 50],
    ] as const) {
      await ctx.db.insert("usageMeters", {
        accountId: accountId,
        month: "2026-09",
        sandboxVcpuSeconds: 0,
        sandboxGbSeconds: 0,
        sandboxSnapshotGb: 0,
        sandboxSnapshotGbMonths: 0,
        hostedMcpGbSeconds: 0,
        hostedMcpRequests: 0,
        storageGbMonths: 0,
        egressGb: egressGb,
        ingressGb: 0,
        storageGb: storageGb,
        updatedAt: NOW,
      });
    }
  });
  const pools = async (): Promise<
    Array<{ egressGb: number; storageGb?: number }>
  > =>
    (await t.run(async (ctx) => ctx.db.query("usagePools").collect())).map(
      (row) => ({ egressGb: row.egressGb, storageGb: row.storageGb }),
    );

  // Before any write: (2 + 4) / 15 of egress, 5 / 10 of storage, no row.
  expect((await status(t, b.accountId))?.shares).toEqual({
    ...NO_SHARES,
    egressGb: 40,
    storageGb: 50,
  });
  expect(await pools()).toEqual([]);

  // The first write starts the row from the meters, the delta counted once.
  await record(t, a.accountId, { egressGb: 3 });
  expect(await pools()).toEqual([{ egressGb: 9, storageGb: 5 }]);
  await record(t, b.accountId, { egressGb: 3 });
  expect(await pools()).toEqual([{ egressGb: 12, storageGb: 5 }]);
  expect((await status(t, a.accountId))?.shares.egressGb).toBe(80);
});

test("after an upgrade, use made on Hobby does not count against Pro's limits", async () => {
  vi.stubEnv("BROODS_MANAGED_SERVICE", "true");
  vi.useFakeTimers({ now: NOW });
  const t = poolTest();
  const { accountId } = await seedOrg(t, PAYER, "free", "A");
  await record(t, accountId, { egressGb: HOBBY_EGRESS });
  expect(await status(t, accountId)).toMatchObject({ usedPercent: 100 });

  await setPlan(t, PAYER, "pro");
  expect(await status(t, accountId)).toMatchObject({
    plan: "pro",
    usedPercent: 0,
    shares: NO_SHARES,
  });
  await record(t, accountId, { egressGb: PRO_EGRESS / 2 });

  expect((await status(t, accountId))?.shares.egressGb).toBe(50);
  const usage = await t.query(api.account.budget.getForActiveOrg, {});
  expect(usage).toMatchObject({
    usedPercent: 50,
    level: "ok",
    shares: { ...NO_SHARES, egressGb: 50 },
  });
  // What counts against the limit is the Pro use; the month's whole use stays in the totals.
  expect(usage?.counted.egressGb).toBe(PRO_EGRESS / 2);
  expect(usage?.totals.egressGb).toBe(HOBBY_EGRESS + PRO_EGRESS / 2);
});

test("back on Pro in the same month, the limit continues where it stopped, and Hobby counts the whole month", async () => {
  vi.stubEnv("BROODS_MANAGED_SERVICE", "true");
  vi.useFakeTimers({ now: NOW });
  const t = poolTest();
  const { accountId } = await seedOrg(t, PAYER, "free", "A");
  const egress = async (): Promise<number | undefined> =>
    (await status(t, accountId))?.shares.egressGb;
  const onHobby = HOBBY_EGRESS * 0.2;
  const onPro = PRO_EGRESS * 0.4;
  await record(t, accountId, { egressGb: onHobby });
  await setPlan(t, PAYER, "pro");
  await record(t, accountId, { egressGb: onPro });
  expect(await egress()).toBeCloseTo(40);

  await setPlan(t, PAYER, "free");
  expect(await egress()).toBeCloseTo(
    ((onHobby + onPro) / HOBBY_EGRESS) * 100,
    1,
  );
  await record(t, accountId, { egressGb: onHobby });
  expect(await egress()).toBeCloseTo(
    ((2 * onHobby + onPro) / HOBBY_EGRESS) * 100,
    1,
  );

  await setPlan(t, PAYER, "pro");
  expect(await egress()).toBeCloseTo(40);
  await record(t, accountId, { egressGb: PRO_EGRESS * 0.1 });
  expect(await egress()).toBeCloseTo(50);
});

test("an earlier month with no use recorded on Pro still shows its whole use", async () => {
  vi.stubEnv("BROODS_MANAGED_SERVICE", "true");
  vi.useFakeTimers({ now: Date.UTC(2026, 7, 23, 12) });
  const t = poolTest();
  const { accountId } = await seedOrg(t, PAYER, "free", "A");
  await record(t, accountId, { egressGb: HOBBY_EGRESS });

  vi.setSystemTime(NOW);
  await setPlan(t, PAYER, "pro");
  await record(t, accountId, { egressGb: PRO_EGRESS / 5 });

  const earlier = await t.query(api.account.budget.getForActiveOrg, {
    month: "2026-08",
  });
  expect(earlier?.counted.egressGb).toBe(HOBBY_EGRESS);
  expect(earlier?.usedPercent).toBe((HOBBY_EGRESS / PRO_EGRESS) * 100);
  const current = await t.query(api.account.budget.getForActiveOrg, {});
  expect(current?.counted.egressGb).toBe(PRO_EGRESS / 5);
  expect(current?.usedPercent).toBe(20);
});

test("the 80% warning on Pro waits for 80% of use made on Pro", async () => {
  vi.stubEnv("BROODS_MANAGED_SERVICE", "true");
  vi.useFakeTimers({ now: NOW });
  const t = poolTest();
  const { accountId } = await seedOrg(t, PAYER, "free", "A");
  await record(t, accountId, { egressGb: HOBBY_EGRESS });
  await setPlan(t, PAYER, "pro");
  await record(t, accountId, { egressGb: PRO_EGRESS * 0.5 });
  const early = await claim(t, accountId);
  await record(t, accountId, { egressGb: PRO_EGRESS * 0.3 });

  expect([early, await claim(t, accountId)]).toEqual([false, true]);
});

test("taken off the unlimited list, a Pro owner is not stopped for use made while listed", async () => {
  vi.stubEnv("BROODS_MANAGED_SERVICE", "true");
  vi.stubEnv("BROODS_UNLIMITED_OWNERS", PAYER);
  vi.useFakeTimers({ now: NOW });
  const t = poolTest();
  const { accountId } = await seedOrg(t, PAYER, "pro", "A");
  await record(t, accountId, { egressGb: PRO_EGRESS * 2 });

  vi.stubEnv("BROODS_UNLIMITED_OWNERS", "");
  expect(await status(t, accountId)).toMatchObject({
    enforced: true,
    usedPercent: 0,
  });
  await record(t, accountId, { egressGb: PRO_EGRESS / 2 });

  expect((await status(t, accountId))?.usedPercent).toBe(50);
});

test("deleting an org leaves the owner's pool where it was", async () => {
  vi.stubEnv("BROODS_MANAGED_SERVICE", "true");
  vi.useFakeTimers({ now: NOW });
  const t = poolTest();
  const a = await seedOrg(t, PAYER, "pro", "A");
  const b = await seedOrg(t, PAYER, "pro", "B");
  await record(t, a.accountId, { egressGb: PRO_EGRESS });
  stubCoreAccountDelete(t);

  await t.run(async (ctx) => purgeOrg(ctx, a.orgId));
  await t.finishAllScheduledFunctions(vi.runAllTimers);

  expect(await t.run(async (ctx) => ctx.db.get(a.accountId))).toBeNull();
  expect((await status(t, b.accountId))?.usedPercent).toBe(100);
});

test("a retried write with the same id counts once in the pool", async () => {
  vi.useFakeTimers({ now: NOW });
  const t = poolTest();
  const a = await seedOrg(t, PAYER, "pro", "A");
  const write = {
    accountId: a.accountId,
    usage: { egressGb: 1 },
    writeId: "write-1",
  };

  await t.mutation(internal.account.budget.record, write);
  await t.mutation(internal.account.budget.record, write);

  const pool = await t.run(async (ctx) => ctx.db.query("usagePools").unique());
  expect(pool).toMatchObject({
    ownerAuthId: PAYER,
    month: "2026-09",
    egressGb: 1,
  });
});

test("the owner's accounts' storage snapshots sum in the pool, and carry into the next month", async () => {
  vi.stubEnv("BROODS_MANAGED_SERVICE", "true");
  vi.useFakeTimers({ now: NOW });
  const t = poolTest();
  const a = await seedOrg(t, PAYER, "pro", "A");
  const b = await seedOrg(t, PAYER, "pro", "B");
  const stored = async (): Promise<number | undefined> =>
    (await t.run(async (ctx) => ctx.db.query("usagePools").unique()))
      ?.storageGb;

  await record(t, a.accountId, { storageGbMonths: 10 / 30 });
  expect(await stored()).toBe(10);
  await record(t, b.accountId, { storageGbMonths: 10 / 30 });
  expect(await stored()).toBe(20);
  // A's next snapshot replaces A's size, not the pool's.
  await record(t, a.accountId, { storageGbMonths: 5 / 30 });
  expect(await stored()).toBe(15);
  const share = (15 / PLAN_LIMITS.pro.caps.storageGb) * 100;
  expect((await status(t, b.accountId))?.shares.storageGb).toBe(share);

  vi.setSystemTime(Date.UTC(2026, 9, 1, 0, 30));
  expect(await status(t, b.accountId)).toMatchObject({
    month: "2026-10",
    shares: { storageGb: share },
  });
});

test("an account no org owns is metered on its own", async () => {
  vi.stubEnv("BROODS_MANAGED_SERVICE", "true");
  vi.useFakeTimers({ now: NOW });
  const t = poolTest();
  const accountId = await t.run(async (ctx) =>
    ctx.db.insert("accounts", {
      orgId: "external:service",
      username: "service",
      secretHash: "hash",
      status: "active",
      createdAt: NOW,
      updatedAt: NOW,
    }),
  );

  await record(t, accountId, { egressGb: PLAN_LIMITS.free.caps.egressGb });

  expect(await status(t, accountId)).toMatchObject({
    plan: "free",
    usedPercent: 100,
  });
  expect([await claim(t, accountId), await claim(t, accountId)]).toEqual([
    true,
    false,
  ]);
  expect(
    await t.run(async (ctx) => ctx.db.query("usagePools").collect()),
  ).toEqual([]);
});

test("only the owners BROODS_UNLIMITED_OWNERS lists have no limits, in every org they own", async () => {
  vi.stubEnv("BROODS_MANAGED_SERVICE", "true");
  vi.stubEnv("BROODS_UNLIMITED_OWNERS", `auth_first, ${PAYER}`);
  vi.useFakeTimers({ now: NOW });
  const t = poolTest();
  const a = await seedOrg(t, PAYER, "pro", "A");
  const b = await seedOrg(t, PAYER, "pro", "B");
  const other = await seedOrg(t, "auth_other", "pro", "Other");
  await record(t, a.accountId, { egressGb: PRO_EGRESS * 2 });
  await record(t, other.accountId, { egressGb: PRO_EGRESS * 2 });

  expect((await status(t, a.accountId))?.enforced).toBe(false);
  expect((await status(t, b.accountId))?.enforced).toBe(false);
  expect(await status(t, other.accountId)).toMatchObject({
    enforced: true,
    usedPercent: 200,
  });
  await activate(t, PAYER, a.orgId);
  const usage = await t.query(api.account.budget.getForActiveOrg, {});
  expect(usage).toMatchObject({ enforced: false, caps: null, level: "ok" });
  expect(usage?.totals.egressGb).toBe(PRO_EGRESS * 2);
});

test.each([undefined, "", ",", "auth_pay", `${PAYER}_2`, `x${PAYER}`])(
  "BROODS_UNLIMITED_OWNERS set to %j leaves the owner's limits on",
  async (value) => {
    vi.stubEnv("BROODS_MANAGED_SERVICE", "true");
    vi.stubEnv("BROODS_UNLIMITED_OWNERS", value);
    vi.useFakeTimers({ now: NOW });
    const t = poolTest();
    const { accountId } = await seedOrg(t, PAYER, "pro", "A");

    expect((await status(t, accountId))?.enforced).toBe(true);
  },
);

async function addMember(
  t: T,
  authId: string,
  orgId: Id<"orgs">,
): Promise<void> {
  await t.run(async (ctx) => {
    const memberId = await userId(ctx, authId, "free");
    await ctx.db.insert("orgMembers", {
      orgId: orgId,
      userId: memberId,
      role: "admin",
      createdAt: NOW,
    });
    await ctx.db.patch(memberId, { activeOrgId: orgId });
  });
}

async function activate(
  t: T,
  authId: string,
  orgId: Id<"orgs">,
): Promise<void> {
  await t.run(async (ctx) => {
    await ctx.db.patch(await userId(ctx, authId, "free"), {
      activeOrgId: orgId,
    });
  });
}

async function claim(t: T, accountId: Id<"accounts">): Promise<boolean> {
  return await t.mutation(internal.account.budget.claimWarning, {
    accountId: accountId,
  });
}

async function record(
  t: T,
  accountId: Id<"accounts">,
  usage: { egressGb?: number; storageGbMonths?: number },
): Promise<void> {
  await t.mutation(internal.account.budget.record, {
    accountId: accountId,
    usage: usage,
  });
}

async function seedOrg(
  t: T,
  owner: string,
  plan: Plan,
  name: string,
): Promise<SeededOrg> {
  return await t.run(async (ctx) => {
    const ownerId = await userId(ctx, owner, plan);
    const orgId = await ctx.db.insert("orgs", {
      name: name,
      slug: name.toLowerCase(),
      ownerAuthId: owner,
      plan: plan,
      createdAt: NOW,
    });
    await ctx.db.insert("orgMembers", {
      orgId: orgId,
      userId: ownerId,
      role: "owner",
      createdAt: NOW,
    });
    await ctx.db.patch(ownerId, { activeOrgId: orgId });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: name.toLowerCase(),
      secretHash: `hash-${name}`,
      status: "active",
      createdAt: NOW,
      updatedAt: NOW,
    });

    return { orgId: orgId, accountId: accountId };
  });
}

// What a plan change writes: the owner's row and every org they own.
async function setPlan(t: T, owner: string, plan: Plan): Promise<void> {
  await t.run(async (ctx) => {
    await ctx.db.patch(await userId(ctx, owner, plan), { plan: plan });
    const owned = await ctx.db
      .query("orgs")
      .withIndex("by_ownerAuthId", (q) => q.eq("ownerAuthId", owner))
      .collect();
    for (const org of owned) await ctx.db.patch(org._id, { plan: plan });
  });
}

async function status(
  t: T,
  accountId: Id<"accounts">,
): Promise<Awaited<ReturnType<typeof budgetGet>>> {
  return await budgetGet(t, accountId);
}

const budgetGet = (t: T, accountId: Id<"accounts">) =>
  t.query(internal.account.budget.get, { accountId: accountId });

async function userId(
  ctx: Parameters<Parameters<T["run"]>[0]>[0],
  authId: string,
  plan: Plan,
): Promise<Id<"users">> {
  const user = await ctx.db
    .query("users")
    .withIndex("by_authId", (q) => q.eq("authId", authId))
    .unique();

  return (
    user?._id ??
    (await ctx.db.insert("users", {
      authId: authId,
      email: `${authId}@example.com`,
      name: authId,
      plan: plan,
    }))
  );
}
