/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");
const ACTOR = { kind: "apiAccountSecret" as const };
const UPDATE = {
  ref: "refs/heads/main",
  before: "0".repeat(40),
  after: "a".repeat(40),
};

async function account(
  t: ReturnType<typeof convexTest>,
): Promise<Id<"accounts">> {
  return await t.run(async (ctx) => {
    const orgId = await ctx.db.insert("orgs", {
      name: "corp",
      slug: "corp",
      ownerAuthId: "owner",
      plan: "free",
      createdAt: 1,
    });

    return await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "corp",
      secretHash: "hash",
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    });
  });
}

// A token's session opens only its own repo while live; a repo with forks stays until they go.
test("repo tokens and forks", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const accountId = await account(t);
  const create = (name: string, forkOf?: Id<"gitRepos">) =>
    t.mutation(internal.git.repos.create, {
      accountId: accountId,
      name: name,
      defaultBranch: "main",
      diskId: `git-${name}`,
      ...(forkOf ? { forkOf: forkOf } : {}),
      now: 1,
      actor: ACTOR,
    });
  const origin = await create("app");
  await expect(create("app")).rejects.toThrow("already exists");
  const fork = await create("app-fork", origin.repoId);
  expect(
    await t.query(internal.git.repos.get, {
      accountId: accountId,
      repo: "app",
    }),
  ).toEqual(origin);

  const token = await t.mutation(internal.git.repos.createToken, {
    accountId: accountId,
    repoId: origin.repoId,
    name: "ci",
    sub: "gt-1",
    write: true,
    expiresAt: 10_000,
    now: 1_000,
    actor: ACTOR,
  });
  expect(
    await t.query(internal.git.repos.tokenSession, { sub: "gt-1", now: 2_000 }),
  ).toEqual({
    repoId: origin.repoId,
    write: true,
  });
  expect(
    await t.query(internal.git.repos.tokenSession, {
      sub: "gt-1",
      now: 10_000,
    }),
  ).toBeNull();
  await t.mutation(internal.git.repos.revokeToken, {
    accountId: accountId,
    repoId: origin.repoId,
    tokenId: token.tokenId,
    now: 3_000,
    actor: ACTOR,
  });
  expect(
    await t.query(internal.git.repos.tokenSession, { sub: "gt-1", now: 3_001 }),
  ).toBeNull();

  const remove = (repoId: Id<"gitRepos">) =>
    t.mutation(internal.git.repos.remove, {
      accountId: accountId,
      repoId: repoId,
      actor: ACTOR,
    });
  await expect(remove(origin.repoId)).rejects.toThrow("has forks");
  expect(await remove(fork.repoId)).toBe(true);
  expect(await remove(origin.repoId)).toBe(true);
  expect(
    await t.query(internal.git.repos.list, { accountId: accountId }),
  ).toEqual([]);
});

// Events queue only for watching webhooks and go out one at a time, oldest first.
test("push events claim in order and back off on failure", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const accountId = await account(t);
  const repo = await t.mutation(internal.git.repos.create, {
    accountId: accountId,
    name: "app",
    defaultBranch: "main",
    diskId: "git-app",
    now: 1,
    actor: ACTOR,
  });
  const push = (pushedAt: number) =>
    t.mutation(internal.git.webhooks.recordPush, {
      accountId: accountId,
      repoId: repo.repoId,
      repoName: "app",
      updates: [UPDATE],
      pushedAt: pushedAt,
    });
  expect(await push(1)).toBeNull();
  const hook = await t.mutation(internal.git.webhooks.createWebhook, {
    accountId: accountId,
    url: "https://example.com/hook",
    repoIds: [repo.repoId],
    encryptedSecret: "c",
    secretIv: "i",
    secretTag: "t",
    now: 1,
    actor: ACTOR,
  });
  const first = await push(100);
  const second = await push(200);
  if (!first || !second) throw new Error("no event was queued");

  const claimed = await t.mutation(internal.git.webhooks.claimNext, {
    repoId: repo.repoId,
    now: 300,
  });
  expect(claimed?.eventId).toBe(first);
  expect(
    await t.mutation(internal.git.webhooks.claimNext, {
      repoId: repo.repoId,
      now: 301,
    }),
  ).toBeNull();
  const wait = await t.mutation(internal.git.webhooks.settle, {
    eventId: first,
    outcomes: [{ webhookId: hook.webhookId, error: "HTTP 500" }],
    now: 302,
  });
  expect(wait).toBe(5_000);
  expect(await t.query(internal.git.webhooks.dueRepos, { now: 303 })).toEqual([
    repo.repoId,
  ]);
  expect(
    await t.mutation(internal.git.webhooks.claimNext, {
      repoId: repo.repoId,
      now: 303,
    }),
  ).toBeNull();

  const retried = await t.mutation(internal.git.webhooks.claimNext, {
    repoId: repo.repoId,
    now: 5_302,
  });
  expect(retried?.eventId).toBe(first);
  await t.mutation(internal.git.webhooks.settle, {
    eventId: first,
    outcomes: [{ webhookId: hook.webhookId, error: null }],
    now: 5_303,
  });
  const next = await t.mutation(internal.git.webhooks.claimNext, {
    repoId: repo.repoId,
    now: 5_304,
  });
  expect(next?.eventId).toBe(second);
  const [listed] = await t.query(internal.git.webhooks.listWebhooks, {
    accountId: accountId,
  });
  expect(listed?.lastDeliveredAt).toBe(5_303);
  expect(listed?.lastError).toBeUndefined();
});
