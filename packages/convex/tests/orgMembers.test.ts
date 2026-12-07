/// <reference types="vite/client" />
import { convexTest, type TestConvex } from "convex-test";
import { describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { clientErrorData } from "../model/clientError";
import type { OrgRole } from "../model/ownership/org";
import schema from "../schema";

const caller = vi.hoisted(() => ({ authId: "auth_admin" }));

vi.mock("../auth", () => ({
  authKit: { getAuthUser: async () => ({ id: caller.authId }) },
}));

const modules = import.meta.glob("../**/*.ts");

const membersTest = (): TestConvex<typeof schema> =>
  convexTest(schema, modules);

type T = ReturnType<typeof membersTest>;

interface SeededOrg {
  orgId: Id<"orgs">;
  adminMembership: Id<"orgMembers">;
  memberMembership: Id<"orgMembers">;
}

describe("owner role changes", () => {
  test("an admin cannot promote themselves to owner", async () => {
    const t = membersTest();
    const org = await seedOrg(t);
    caller.authId = "auth_admin";

    await expect(
      t.mutation(api.org.members.updateRole, {
        membershipId: org.adminMembership,
        role: "owner",
      }),
    ).rejects.toThrow("Only an owner");
  });

  test("an admin changing the owner is refused with a reason the dashboard shows", async () => {
    const t = membersTest();
    const org = await seedOrg(t);
    const ownerMembership = await t.run(async (ctx) => {
      const owner = await ctx.db
        .query("orgMembers")
        .withIndex("by_orgId_and_userId", (q) => q.eq("orgId", org.orgId))
        .filter((q) => q.eq(q.field("role"), "owner"))
        .first();

      return owner!._id;
    });
    caller.authId = "auth_admin";

    const refusal = await t
      .mutation(api.org.members.remove, { membershipId: ownerMembership })
      .then(
        (): null => null,
        (error: unknown) => clientErrorData(error),
      );

    expect(refusal?.code).toBe("forbidden");
  });

  test("an admin cannot invite a new owner", async () => {
    const t = membersTest();
    const org = await seedOrg(t);
    await seedUser(t, "auth_new", "new@example.com");
    caller.authId = "auth_admin";

    await expect(
      t.mutation(api.org.invitations.create, {
        orgId: org.orgId,
        email: "new@example.com",
        role: "owner",
      }),
    ).rejects.toThrow("Only an owner");
  });

  test("an admin can still manage non-owner roles", async () => {
    const t = membersTest();
    const org = await seedOrg(t);
    caller.authId = "auth_admin";

    await t.mutation(api.org.members.updateRole, {
      membershipId: org.memberMembership,
      role: "admin",
    });

    expect(
      (await t.run(async (ctx) => ctx.db.get(org.memberMembership)))?.role,
    ).toBe("admin");
  });

  test("an owner can grant the owner role", async () => {
    const t = membersTest();
    const org = await seedOrg(t);
    caller.authId = "auth_owner";

    await t.mutation(api.org.members.updateRole, {
      membershipId: org.adminMembership,
      role: "owner",
    });

    expect(
      (await t.run(async (ctx) => ctx.db.get(org.adminMembership)))?.role,
    ).toBe("owner");
  });
});

describe("removing a member", () => {
  test.each(["removed by the owner", "deleted as a user"] as const)(
    "revokes the machine tokens that member registered, and no one else's: %s",
    async (how) => {
      vi.useFakeTimers();
      const t = membersTest();
      const org = await seedOrg(t);
      await t.run(async (ctx) => {
        const accountId = await ctx.db.insert("accounts", {
          orgId: org.orgId,
          username: "beeblast",
          secretHash: "hash",
          status: "active",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
        for (const authId of ["auth_admin", "auth_owner"]) {
          const sandboxConfigId = await ctx.db.insert("sandboxConfigs", {
            accountId: accountId,
            name: `${authId}-mac`,
            managedBy: "api",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });
          await ctx.db.insert("machineTokens", {
            accountId: accountId,
            sandboxConfigId: sandboxConfigId,
            tokenHash: `hash-${authId}`,
            tokenHint: "bmac_…abcd",
            allowedAgents: [],
            createdByAuthId: authId,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });
        }
      });
      caller.authId = "auth_owner";

      if (how === "removed by the owner") {
        await t.mutation(api.org.members.remove, {
          membershipId: org.adminMembership,
        });
      } else {
        await t.mutation(internal.org.workosUserDeletion.finalize, {
          authId: "auth_admin",
        });
      }
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      vi.useRealTimers();

      const tokens = await t.run(async (ctx) =>
        ctx.db.query("machineTokens").collect(),
      );
      expect(tokens.map((token) => token.createdByAuthId)).toEqual([
        "auth_owner",
      ]);
    },
  );
});

async function seedOrg(t: T): Promise<SeededOrg> {
  const orgId = await t.run(async (ctx) => {
    return await ctx.db.insert("orgs", {
      name: "beeblast",
      slug: "beeblast",
      ownerAuthId: "auth_owner",
      plan: "free",
      createdAt: Date.now(),
    });
  });
  await seedMember(t, orgId, "auth_owner", "owner");
  const adminMembership = await seedMember(t, orgId, "auth_admin", "admin");
  const memberMembership = await seedMember(t, orgId, "auth_member", "member");

  return {
    orgId: orgId,
    adminMembership: adminMembership,
    memberMembership: memberMembership,
  };
}

async function seedMember(
  t: T,
  orgId: Id<"orgs">,
  authId: string,
  role: OrgRole,
): Promise<Id<"orgMembers">> {
  const userId = await seedUser(t, authId, `${authId}@example.com`);

  return await t.run(async (ctx) => {
    return await ctx.db.insert("orgMembers", {
      orgId: orgId,
      userId: userId,
      role: role,
      createdAt: Date.now(),
    });
  });
}

async function seedUser(
  t: T,
  authId: string,
  email: string,
): Promise<Id<"users">> {
  return await t.run(async (ctx) => {
    return await ctx.db.insert("users", {
      authId: authId,
      email: email,
      name: authId,
      plan: "free",
    });
  });
}
