/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { purgeOrg } from "../model/cascade";
import schema from "../schema";
import { stubCoreAccountDelete } from "./coreAccountDelete";

const modules = import.meta.glob("../**/*.ts");

afterEach((): void => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("org deletion has core remove the account, and retries until core answers", async () => {
  vi.useFakeTimers();

  try {
    const t = convexTest(schema, modules);
    const core = stubCoreAccountDelete(t);
    const { orgId, accountId, memberId, projectId } = await t.run(
      async (ctx) => {
        const now = Date.now();
        const orgId = await ctx.db.insert("orgs", {
          name: "beeblast",
          slug: "beeblast",
          ownerAuthId: "auth_owner",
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
        const userId = await ctx.db.insert("users", {
          authId: "auth_owner",
          email: "owner@example.com",
          name: "Owner",
          plan: "free",
        });
        const memberId = await ctx.db.insert("orgMembers", {
          orgId: orgId,
          userId: userId,
          role: "owner",
          createdAt: now,
        });
        await ctx.db.insert("orgRoles", {
          orgId: orgId,
          name: "Support",
          policyIds: [],
          createdAt: now,
          updatedAt: now,
        });
        await ctx.db.insert("permissions", {
          accountId: accountId,
          name: "Read agents",
          resource: "agents",
          createdAt: now,
          updatedAt: now,
        });
        await ctx.db.insert("projects", {
          authId: "auth_owner",
          orgId: orgId,
          name: "Second bot",
          slug: "second-bot",
          updatedAt: now,
        });
        await ctx.db.insert("accountRoles", {
          accountId: accountId,
          roleId: "brole_test",
          name: "reader",
          status: "active",
          policy: { version: 1, rules: [] },
          createdAt: now,
          updatedAt: now,
        });
        await ctx.db.insert("usageMeters", {
          accountId: accountId,
          month: "2026-09",
          sandboxVcpuSeconds: 1,
          sandboxGbSeconds: 2,
          sandboxSnapshotGb: 0,
          hostedMcpGbSeconds: 0,
          hostedMcpRequests: 0,
          storageGbMonths: 0,
          egressGb: 0,
          updatedAt: now,
        });
        await ctx.db.insert("usageDays", {
          accountId: accountId,
          day: "2026-09-01",
          sandboxVcpuSeconds: 1,
          sandboxGbSeconds: 2,
          sandboxSnapshotGb: 0,
          hostedMcpGbSeconds: 0,
          hostedMcpRequests: 0,
          storageGbMonths: 0,
          egressGb: 0,
          ingressGb: 0,
          updatedAt: now,
        });
        const projectId = await ctx.db.insert("projects", {
          authId: "auth_owner",
          orgId: orgId,
          name: "Support bot",
          slug: "support-bot",
          repo: {
            installationId: 42,
            repoId: 7,
            fullName: "octo/support-bot",
            rootDirectory: "",
            productionBranch: "main",
            deployKeyIds: [],
            protectedSecrets: true,
          },
          updatedAt: now,
        });
        await ctx.db.insert("usageProjectDays", {
          accountId: accountId,
          projectId: projectId,
          day: "2026-09-01",
          sandboxVcpuSeconds: 1,
          sandboxGbSeconds: 2,
          sandboxSnapshotGb: 0,
          sandboxSnapshotGbMonths: 0,
          hostedMcpGbSeconds: 0,
          hostedMcpRequests: 0,
          storageGbMonths: 0,
          egressGb: 0,
          ingressGb: 0,
          updatedAt: now,
        });
        await ctx.db.insert("accountKeys", {
          accountId: accountId,
          keyId: "key_1",
          kekId: "kek_1",
          wrappedKey: "iv.sealed",
          createdAt: now,
        });
        // More account rows than one deletion batch holds: the drain must reschedule.
        for (let index = 0; index < 150; index += 1) {
          await ctx.db.insert("accountEnvVars", {
            accountId: accountId,
            name: `VAR_${index}`,
            ciphertext: "ct",
            iv: "iv",
            tag: "tag",
            updatedAt: now,
          });
        }

        return {
          orgId: orgId,
          accountId: accountId,
          memberId: memberId,
          projectId: projectId,
        };
      },
    );

    // Core needs the projects' configs, so they must still be there on each of its calls.
    const projectsAtCall: number[] = [];
    const refuse = async (body: string, status: number): Promise<Response> => {
      const projects = await t.run((ctx) => ctx.db.query("projects").collect());
      projectsAtCall.push(projects.length);

      return new Response(body, { status: status });
    };
    core.mockImplementationOnce(() => refuse("down", 503));
    // A wrong address answers 404 too, and must not pass for a deleted account.
    core.mockImplementationOnce(() => refuse("Not found", 404));

    await t.run(async (ctx) => {
      await purgeOrg(ctx, orgId);
    });

    await t.run(async (ctx) => {
      expect(await ctx.db.get(orgId)).toBeNull();
      expect(await ctx.db.get(memberId)).toBeNull();
      expect((await ctx.db.get(accountId))?.status).toBe("disabled");
      expect(await ctx.db.get(projectId)).not.toBeNull();
      // Another org can link the repo at once, however long core takes.
      const linked = await ctx.db
        .query("projects")
        .withIndex("by_repoId", (q) => q.eq("repo.repoId", 7))
        .collect();
      expect(linked).toEqual([]);
    });

    await t.finishAllScheduledFunctions(() => vi.runAllTimers());

    const url = `https://core.test/v1/accounts/${accountId}`;
    expect(core.mock.calls.map(([called]) => called)).toEqual([url, url, url]);
    expect(projectsAtCall).toEqual([2, 2]);

    await t.run(async (ctx) => {
      expect(await ctx.db.get(accountId)).toBeNull();
      expect(await ctx.db.query("projects").collect()).toEqual([]);
      expect(await ctx.db.query("orgRoles").collect()).toEqual([]);
      expect(await ctx.db.query("permissions").collect()).toEqual([]);
      const envVars = await ctx.db
        .query("accountEnvVars")
        .withIndex("by_accountId_and_name", (q) => q.eq("accountId", accountId))
        .collect();
      expect(envVars).toHaveLength(0);
      expect(await ctx.db.query("accountKeys").collect()).toEqual([]);
      expect(await ctx.db.query("accountRoles").collect()).toEqual([]);
      expect(await ctx.db.query("usageMeters").collect()).toEqual([]);
      expect(await ctx.db.query("usageDays").collect()).toEqual([]);
      expect(await ctx.db.query("usageProjectDays").collect()).toEqual([]);
    });
  } finally {
    vi.useRealTimers();
  }
});
