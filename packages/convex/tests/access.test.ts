/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { dashboardPermissions, policiesAllow } from "../model/access";
import { sha256Hex } from "../model/accountSecrets";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const ACCOUNT_SECRET = "bask_test-owner-secret";

let currentAuthId = "auth_owner";

vi.mock(
  "../auth",
  (): {
    authKit: {
      getAuthUser: () => Promise<{ id: string }>;
      registerRoutes: () => void;
    };
  } => ({
    authKit: {
      getAuthUser: async (): Promise<{ id: string }> => ({
        id: currentAuthId,
      }),
      // The config plane's HTTP router mounts the auth routes on import.
      registerRoutes: (): void => undefined,
    },
  }),
);

test("policies grant and refuse in the same order core's OPA uses, where they are scoped", (): void => {
  const allow = {
    version: 1 as const,
    mode: "enforce" as const,
    rules: [{ id: "a", effect: "allow" as const, actions: ["keys:read"] }],
  };
  const deny = {
    version: 1 as const,
    mode: "enforce" as const,
    rules: [{ id: "d", effect: "deny" as const, actions: ["keys:read"] }],
  };
  const grant = { document: allow };
  const refuse = { document: deny };
  expect(policiesAllow([grant], "keys:read")).toBe(true);
  expect(policiesAllow([grant, refuse], "keys:read")).toBe(false);
  expect(policiesAllow([grant], "keys:write")).toBe(false);
  const write = {
    document: {
      ...allow,
      rules: [{ id: "w", effect: "allow" as const, actions: ["keys:write"] }],
    },
  };
  const refuseWrite = {
    document: {
      ...deny,
      rules: [{ id: "x", effect: "deny" as const, actions: ["keys:write"] }],
    },
  };
  // A granted keys:write reads; a rule on either action still wins.
  expect(policiesAllow([write], "keys:read")).toBe(false);
  expect(dashboardPermissions({ tier: "member", policies: [write] })).toEqual([
    "keys:read",
    "keys:write",
  ]);
  expect(
    dashboardPermissions({ tier: "member", policies: [write, refuseWrite] }),
  ).toEqual([]);
  expect(
    dashboardPermissions({ tier: "member", policies: [write, refuse] }),
  ).toEqual(["keys:write"]);
  expect(
    policiesAllow([{ document: { ...allow, mode: "audit" } }], "keys:read"),
  ).toBe(false);
  expect(dashboardPermissions({ tier: "member", policies: [grant] })).toEqual([
    "keys:read",
  ]);
  expect(dashboardPermissions({ tier: "admin", policies: [] })).toContain(
    "access:write",
  );
});

test("a member with a custom role sees the keys its policy allows", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const seeded = await t.run(
    async (
      ctx,
    ): Promise<{
      orgId: Id<"orgs">;
      memberId: Id<"orgMembers">;
      accountId: Id<"accounts">;
    }> => {
      const now = Date.now();
      const orgId = await ctx.db.insert("orgs", {
        name: "beeblast",
        slug: "beeblast",
        ownerAuthId: "auth_owner",
        plan: "free",
        createdAt: now,
      });
      const ownerId = await ctx.db.insert("users", {
        authId: "auth_owner",
        email: "owner@example.com",
        name: "Owner",
        plan: "free",
        activeOrgId: orgId,
      });
      const memberUserId = await ctx.db.insert("users", {
        authId: "auth_member",
        email: "ada@example.com",
        name: "Ada",
        plan: "free",
        activeOrgId: orgId,
      });
      await ctx.db.insert("orgMembers", {
        orgId: orgId,
        userId: ownerId,
        role: "owner",
        createdAt: now,
      });
      const memberId = await ctx.db.insert("orgMembers", {
        orgId: orgId,
        userId: memberUserId,
        role: "member",
        createdAt: now,
      });
      const accountId = await ctx.db.insert("accounts", {
        orgId: orgId,
        username: "beeblast",
        secretHash: "hash-beeblast",
        status: "active",
        createdAt: now,
        updatedAt: now,
      });

      return { orgId: orgId, memberId: memberId, accountId: accountId };
    },
  );

  currentAuthId = "auth_member";
  expect(await t.query(api.access.viewerPermissions, {})).toEqual([]);
  expect(await t.query(api.apiKeys.listForOrg, {})).toBeNull();

  currentAuthId = "auth_owner";
  const policyId = await t.mutation(api.access.createPolicy, {
    name: "Read-only ops",
    mode: "enforce",
  });
  await t.mutation(api.access.addRule, {
    policyId: policyId,
    permission: "keys:read",
    scope: {},
  });
  const roleId = await t.mutation(api.access.createRole, {
    name: "Engineer",
    description: "Sees keys",
    policyIds: [policyId],
  });
  await t.mutation(api.org.members.updateRole, {
    membershipId: seeded.memberId,
    role: "member",
    roleId: roleId,
  });

  currentAuthId = "auth_member";
  expect(await t.query(api.access.viewerPermissions, {})).toEqual([
    "keys:read",
  ]);
  expect(await t.query(api.apiKeys.listForOrg, {})).not.toBeNull();
  await expect(
    t.mutation(api.access.createPermission, {
      name: "tool.stripe.refund",
      resource: "tool",
    }),
  ).rejects.toThrow(/No permission/);
  await expect(
    t.mutation(api.org.invitations.create, {
      orgId: seeded.orgId,
      email: "owner@example.com",
    }),
  ).rejects.toThrow(/No permission/);

  const [projectA, projectB] = await t.run(
    async (ctx): Promise<[Id<"projects">, Id<"projects">]> => [
      await ctx.db.insert("projects", {
        authId: "auth_owner",
        orgId: seeded.orgId,
        name: "a",
        slug: "a",
        updatedAt: Date.now(),
      }),
      await ctx.db.insert("projects", {
        authId: "auth_owner",
        orgId: seeded.orgId,
        name: "b",
        slug: "b",
        updatedAt: Date.now(),
      }),
    ],
  );
  currentAuthId = "auth_owner";
  await t.mutation(api.access.addRule, {
    policyId: policyId,
    permission: "keys:write",
    scope: { projectId: projectA },
  });
  currentAuthId = "auth_member";
  expect(await t.query(api.access.viewerPermissions, {})).toEqual([
    "keys:read",
  ]);
  expect(
    await t.query(api.access.viewerPermissions, { projectId: projectA }),
  ).toEqual(["keys:read", "keys:write"]);
  expect(
    await t.query(api.access.viewerPermissions, { projectId: projectB }),
  ).toEqual(["keys:read"]);

  const stageId = await t.run(
    async (ctx): Promise<Id<"stages">> =>
      await ctx.db.insert("stages", {
        authId: "auth_owner",
        projectId: projectA,
        name: "Production",
        kind: "production",
        isDefault: false,
        updatedAt: Date.now(),
      }),
  );
  const stagePolicy = await t.run(
    async (ctx): Promise<Id<"agentPolicies">> =>
      await ctx.db.insert("agentPolicies", {
        accountId: seeded.accountId,
        projectId: projectA,
        stageId: stageId,
        name: "stage only",
        document: {
          version: 1,
          mode: "enforce",
          rules: [{ id: "s", effect: "allow", actions: ["access:write"] }],
        },
        status: "active",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
  );
  currentAuthId = "auth_owner";
  await t.mutation(api.access.updateRole, {
    roleId: roleId,
    policyIds: [policyId, stagePolicy],
  });
  currentAuthId = "auth_member";
  expect(await t.query(api.access.viewerPermissions, {})).toEqual([
    "keys:read",
  ]);
  const keys = await t.query(api.apiKeys.listForProject, {
    projectId: projectA,
  });
  expect(keys?.writable).toEqual([{ _id: stageId, name: "Production" }]);

  const [productionB] = await t.run(
    async (ctx): Promise<[Id<"stages">, Id<"stages">]> => [
      await ctx.db.insert("stages", {
        authId: "auth_owner",
        projectId: projectB,
        name: "Production",
        kind: "production",
        isDefault: false,
        updatedAt: Date.now(),
      }),
      await ctx.db.insert("stages", {
        authId: "auth_owner",
        projectId: projectB,
        name: "Staging",
        kind: "custom",
        isDefault: true,
        updatedAt: Date.now(),
      }),
    ],
  );
  currentAuthId = "auth_owner";
  await t.mutation(api.access.addRule, {
    policyId: policyId,
    permission: "keys:write",
    scope: { projectId: projectB, stageId: productionB },
  });
  currentAuthId = "auth_member";
  expect(
    (await t.query(api.apiKeys.listForProject, { projectId: projectB }))
      ?.writable,
  ).toEqual([{ _id: productionB, name: "Production" }]);

  // Holding members:write is not a way up: no admin tier, no role beyond one's own.
  currentAuthId = "auth_owner";
  await t.mutation(api.access.addRule, {
    policyId: policyId,
    permission: "members:write",
    scope: {},
  });
  const bossPolicy = await t.mutation(api.access.createPolicy, {
    name: "Boss",
    mode: "enforce",
  });
  await t.mutation(api.access.addRule, {
    policyId: bossPolicy,
    permission: "access:write",
    scope: {},
  });
  const bossRole = await t.mutation(api.access.createRole, {
    name: "Boss",
    policyIds: [bossPolicy],
  });
  currentAuthId = "auth_member";
  await expect(
    t.mutation(api.org.members.updateRole, {
      membershipId: seeded.memberId,
      role: "admin",
    }),
  ).rejects.toThrow(/Only an admin/);
  await expect(
    t.mutation(api.org.members.updateRole, {
      membershipId: seeded.memberId,
      role: "member",
      roleId: bossRole,
    }),
  ).rejects.toThrow(/which you do not hold/);
  // Nor is access:write: a rule or a role may not grant what the caller lacks.
  currentAuthId = "auth_owner";
  await t.mutation(api.access.addRule, {
    policyId: policyId,
    permission: "access:write",
    scope: {},
  });
  currentAuthId = "auth_member";
  await expect(
    t.mutation(api.access.addRule, {
      policyId: policyId,
      permission: "keys:write",
      scope: {},
    }),
  ).rejects.toThrow(/which you do not hold/);
  await expect(
    t.mutation(api.access.createRole, {
      name: "Boss too",
      policyIds: [bossPolicy],
    }),
  ).resolves.toBeDefined();

  currentAuthId = "auth_owner";
  const roles = await t.query(api.access.listRoles, {});
  const engineer = roles.find((role) => role.name === "Engineer");
  expect(engineer?.members).toEqual([{ name: "Ada", avatarUrl: undefined }]);
  expect(engineer?.permissions).toEqual([
    "keys:read",
    "members:write",
    "access:write",
  ]);
  await expect(
    t.mutation(api.access.removeRole, { roleId: roleId }),
  ).rejects.toThrow(/holds this role/);
});

test("access:write may not reach past its ceiling by switching a policy to enforce or dropping a deny", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const memberId = await t.run(async (ctx): Promise<Id<"orgMembers">> => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "beeblast",
      slug: "beeblast",
      ownerAuthId: "auth_owner",
      plan: "free",
      createdAt: now,
    });
    const ownerId = await ctx.db.insert("users", {
      authId: "auth_owner",
      email: "owner@example.com",
      name: "Owner",
      plan: "free",
      activeOrgId: orgId,
    });
    const memberUserId = await ctx.db.insert("users", {
      authId: "auth_member",
      email: "ada@example.com",
      name: "Ada",
      plan: "free",
      activeOrgId: orgId,
    });
    await ctx.db.insert("orgMembers", {
      orgId: orgId,
      userId: ownerId,
      role: "owner",
      createdAt: now,
    });
    await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "beeblast",
      secretHash: "hash-beeblast",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });

    return await ctx.db.insert("orgMembers", {
      orgId: orgId,
      userId: memberUserId,
      role: "member",
      createdAt: now,
    });
  });

  currentAuthId = "auth_owner";
  const accessPolicy = await t.mutation(api.access.createPolicy, {
    name: "Access",
    mode: "enforce",
  });
  await t.mutation(api.access.addRule, {
    policyId: accessPolicy,
    permission: "access:write",
    scope: {},
  });
  const roleId = await t.mutation(api.access.createRole, {
    name: "Access admin",
    policyIds: [accessPolicy],
  });
  await t.mutation(api.org.members.updateRole, {
    membershipId: memberId,
    role: "member",
    roleId: roleId,
  });

  // An audit policy grants nothing: turning it on is where the ceiling must hold.
  currentAuthId = "auth_member";
  const audit = await t.mutation(api.access.createPolicy, {
    name: "Sleeper",
    mode: "audit",
  });
  await t.mutation(api.access.addRule, {
    policyId: audit,
    permission: "keys:write",
    scope: {},
  });
  await t.mutation(api.access.updateRole, {
    roleId: roleId,
    policyIds: [accessPolicy, audit],
  });
  await expect(
    t.mutation(api.access.updatePolicy, { policyId: audit, mode: "enforce" }),
  ).rejects.toThrow(/keys:write, which you do not hold/);
  expect(await t.query(api.access.viewerPermissions, {})).toEqual([
    "access:write",
  ]);

  // A deny masking an allow in the same policy passes; dropping it may not.
  const masked = await t.mutation(api.access.createPolicy, {
    name: "Masked",
    mode: "enforce",
  });
  const denyId = await t.mutation(api.access.addRule, {
    policyId: masked,
    permission: "keys:write",
    effect: "deny",
    scope: {},
  });
  await t.mutation(api.access.addRule, {
    policyId: masked,
    permission: "keys:write",
    scope: {},
  });
  await t.mutation(api.access.updateRole, {
    roleId: roleId,
    policyIds: [accessPolicy, masked],
  });
  await expect(
    t.mutation(api.access.removeRule, { policyId: masked, ruleId: denyId }),
  ).rejects.toThrow(/keys:write, which you do not hold/);
  expect(await t.query(api.access.viewerPermissions, {})).toEqual([
    "access:write",
  ]);

  // The CLI and /mcp honor API actions, so the member may not hand themselves one either.
  await expect(
    t.mutation(api.access.addRule, {
      policyId: accessPolicy,
      permission: "runs:write",
      scope: {},
    }),
  ).rejects.toThrow(/runs:write, which you do not hold/);
  currentAuthId = "auth_owner";
  await t.mutation(api.access.addRule, {
    policyId: masked,
    permission: "runs:write",
    scope: {},
  });
  currentAuthId = "auth_member";
  await t.mutation(api.access.addRule, {
    policyId: accessPolicy,
    permission: "runs:write",
    scope: {},
  });

  // Narrowing stays open: a rename, dropping an allow, back to audit.
  await t.mutation(api.access.updatePolicy, {
    policyId: audit,
    name: "Renamed",
    mode: "audit",
  });
  const allowId = (await t.query(api.access.listPolicies, {}))
    .find((policy) => policy._id === masked)
    ?.rules.find((rule) => rule.effect === "allow")?.id;
  expect(allowId).toBeDefined();
  await t.mutation(api.access.removeRule, {
    policyId: masked,
    ruleId: allowId ?? "",
  });

  currentAuthId = "auth_owner";
  await t.mutation(api.access.updatePolicy, {
    policyId: audit,
    mode: "enforce",
  });
  await t.mutation(api.access.removeRule, { policyId: masked, ruleId: denyId });

  // The edit answers only for what it adds: a no-op deny comes off a wider policy.
  const wide = await t.mutation(api.access.createPolicy, {
    name: "Wide",
    mode: "enforce",
  });
  await t.mutation(api.access.addRule, {
    policyId: wide,
    permission: "keys:write",
    scope: {},
  });
  const unrelated = await t.mutation(api.access.addRule, {
    policyId: wide,
    permission: "members:write",
    effect: "deny",
    scope: {},
  });
  currentAuthId = "auth_member";
  await t.mutation(api.access.removeRule, {
    policyId: wide,
    ruleId: unrelated,
  });

  // A stage rule is weighed with its project's grants.
  const { projectId, stageId } = await t.run(
    async (
      ctx,
    ): Promise<{ projectId: Id<"projects">; stageId: Id<"stages"> }> => {
      const projectId = await ctx.db.insert("projects", {
        authId: "auth_owner",
        orgId: (await ctx.db.query("orgs").first())!._id,
        name: "a",
        slug: "a",
        updatedAt: Date.now(),
      });
      const stageId = await ctx.db.insert("stages", {
        authId: "auth_owner",
        projectId: projectId,
        name: "Production",
        kind: "production",
        isDefault: false,
        updatedAt: Date.now(),
      });

      return { projectId: projectId, stageId: stageId };
    },
  );
  currentAuthId = "auth_owner";
  await t.mutation(api.access.addRule, {
    policyId: accessPolicy,
    permission: "keys:write",
    scope: { projectId: projectId },
  });
  currentAuthId = "auth_member";
  const staged = await t.mutation(api.access.createPolicy, {
    name: "Stage keys",
    mode: "audit",
  });
  await t.mutation(api.access.addRule, {
    policyId: staged,
    permission: "keys:write",
    scope: { stageId: stageId },
  });
  await t.mutation(api.access.updatePolicy, {
    policyId: staged,
    mode: "enforce",
  });

  // A deny can mask another policy's allow in the same role: weigh every role holding it.
  currentAuthId = "auth_owner";
  const granting = await t.mutation(api.access.createPolicy, {
    name: "Grants keys",
    mode: "enforce",
  });
  await t.mutation(api.access.addRule, {
    policyId: granting,
    permission: "keys:write",
    scope: {},
  });
  currentAuthId = "auth_member";
  const masking = await t.mutation(api.access.createPolicy, {
    name: "Masks keys",
    mode: "enforce",
  });
  const maskId = await t.mutation(api.access.addRule, {
    policyId: masking,
    permission: "keys:write",
    effect: "deny",
    scope: {},
  });
  await t.mutation(api.access.updateRole, {
    roleId: roleId,
    policyIds: [accessPolicy, granting, masking],
  });
  await expect(
    t.mutation(api.access.removeRule, { policyId: masking, ruleId: maskId }),
  ).rejects.toThrow(/keys:write, which you do not hold/);
  expect(await t.query(api.access.viewerPermissions, {})).toEqual([
    "access:write",
  ]);
});

test("access:write and members:write may not drop a deny by switching it to audit, narrowing its scope away, or touching a stronger member", async (): Promise<void> => {
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
  const t = convexTest(schema, modules);
  const seeded = await t.run(
    async (
      ctx,
    ): Promise<{
      memberId: Id<"orgMembers">;
      bobId: Id<"orgMembers">;
      projectId: Id<"projects">;
    }> => {
      const now = Date.now();
      const orgId = await ctx.db.insert("orgs", {
        name: "beeblast",
        slug: "beeblast",
        ownerAuthId: "auth_owner",
        plan: "free",
        createdAt: now,
      });
      const user = (authId: string, name: string): Promise<Id<"users">> =>
        ctx.db.insert("users", {
          authId: authId,
          email: `${name}@example.com`,
          name: name,
          plan: "free",
          activeOrgId: orgId,
        });
      const membership = async (
        userId: Id<"users">,
        role: "owner" | "member",
      ): Promise<Id<"orgMembers">> =>
        await ctx.db.insert("orgMembers", {
          orgId: orgId,
          userId: userId,
          role: role,
          createdAt: now,
        });
      await membership(await user("auth_owner", "owner"), "owner");
      const memberId = await membership(
        await user("auth_member", "ada"),
        "member",
      );
      const bobId = await membership(await user("auth_bob", "bob"), "member");
      await ctx.db.insert("accounts", {
        orgId: orgId,
        username: "beeblast",
        secretHash: await sha256Hex(ACCOUNT_SECRET),
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
      const projectId = await ctx.db.insert("projects", {
        authId: "auth_owner",
        orgId: orgId,
        name: "prod",
        slug: "prod",
        updatedAt: now,
      });

      return { memberId: memberId, bobId: bobId, projectId: projectId };
    },
  );

  // Ada: access, members and keys:write, except keys:write in prod (a scoped deny).
  currentAuthId = "auth_owner";
  const policy = async (
    name: string,
    permission: string,
    effect: "allow" | "deny",
    scope: { projectId?: Id<"projects"> },
  ): Promise<{ policyId: Id<"agentPolicies">; ruleId: string }> => {
    const policyId = await t.mutation(api.access.createPolicy, {
      name: name,
      mode: "enforce",
    });
    const ruleId = await t.mutation(api.access.addRule, {
      policyId: policyId,
      permission: permission,
      effect: effect,
      scope: scope,
    });

    return { policyId: policyId, ruleId: ruleId };
  };
  const access = await policy("Access", "access:write", "allow", {});
  await t.mutation(api.access.addRule, {
    policyId: access.policyId,
    permission: "members:write",
    scope: {},
  });
  const keys = await policy("Keys", "keys:write", "allow", {});
  const prodDeny = await policy("No prod keys", "keys:write", "deny", {
    projectId: seeded.projectId,
  });
  const roleId = await t.mutation(api.access.createRole, {
    name: "Ops",
    policyIds: [access.policyId, keys.policyId, prodDeny.policyId],
  });
  await t.mutation(api.org.members.updateRole, {
    membershipId: seeded.memberId,
    role: "member",
    roleId: roleId,
  });
  const strongId = await t.mutation(api.access.createRole, {
    name: "Prod keys",
    policyIds: [keys.policyId],
  });
  await t.mutation(api.org.members.updateRole, {
    membershipId: seeded.bobId,
    role: "member",
    roleId: strongId,
  });

  currentAuthId = "auth_member";
  await expect(
    t.mutation(api.access.updatePolicy, {
      policyId: prodDeny.policyId,
      mode: "audit",
    }),
  ).rejects.toThrow(/keys:write, which you do not hold/);
  await expect(
    t.mutation(api.access.removeRule, {
      policyId: prodDeny.policyId,
      ruleId: prodDeny.ruleId,
    }),
  ).rejects.toThrow(/keys:write, which you do not hold/);
  await expect(
    t.mutation(api.access.updateRole, {
      roleId: roleId,
      policyIds: [access.policyId, keys.policyId],
    }),
  ).rejects.toThrow(/keys:write, which you do not hold/);
  await expect(
    t.mutation(api.org.members.updateRole, {
      membershipId: seeded.bobId,
      role: "member",
    }),
  ).rejects.toThrow(/keys:write, which you do not hold/);
  await expect(
    t.mutation(api.org.members.remove, { membershipId: seeded.bobId }),
  ).rejects.toThrow(/keys:write, which you do not hold/);

  // The account key may not edit a policy a role holds past the dashboard.
  const patched = await t.fetch(`/v1/policies/${prodDeny.policyId}`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${ACCOUNT_SECRET}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ status: "deleted" }),
  });
  expect(patched.status).toBe(409);
  const unchanged = await t.fetch(`/v1/policies/${prodDeny.policyId}`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${ACCOUNT_SECRET}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name: "No prod keys", status: "active" }),
  });
  expect(unchanged.status).toBe(200);
  const deleted = await t.fetch(`/v1/policies/${prodDeny.policyId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${ACCOUNT_SECRET}` },
  });
  expect(deleted.status).toBe(409);

  const stored = await t.run(
    async (ctx) => await ctx.db.get(prodDeny.policyId),
  );
  expect(stored?.status).toBe("active");
  expect(stored?.document.mode).toBe("enforce");
  expect(stored?.document.rules).toHaveLength(1);
});

test("a rule may scope only to the caller's own projects and stages", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const seeded = await t.run(
    async (
      ctx,
    ): Promise<{
      ownProject: Id<"projects">;
      ownStage: Id<"stages">;
      foreignProject: Id<"projects">;
      foreignStage: Id<"stages">;
    }> => {
      const now = Date.now();
      const org = async (slug: string, authId: string): Promise<Id<"orgs">> => {
        const orgId = await ctx.db.insert("orgs", {
          name: slug,
          slug: slug,
          ownerAuthId: authId,
          plan: "free",
          createdAt: now,
        });
        const userId = await ctx.db.insert("users", {
          authId: authId,
          email: `${authId}@example.com`,
          name: authId,
          plan: "free",
          activeOrgId: orgId,
        });
        await ctx.db.insert("orgMembers", {
          orgId: orgId,
          userId: userId,
          role: "owner",
          createdAt: now,
        });
        await ctx.db.insert("accounts", {
          orgId: orgId,
          username: slug,
          secretHash: `hash-${slug}`,
          status: "active",
          createdAt: now,
          updatedAt: now,
        });

        return orgId;
      };
      const project = async (
        orgId: Id<"orgs">,
        name: string,
      ): Promise<[Id<"projects">, Id<"stages">]> => {
        const projectId = await ctx.db.insert("projects", {
          authId: "auth_owner",
          orgId: orgId,
          name: name,
          slug: name,
          updatedAt: now,
        });
        const stageId = await ctx.db.insert("stages", {
          authId: "auth_owner",
          projectId: projectId,
          name: "Production",
          kind: "production",
          isDefault: true,
          updatedAt: now,
        });

        return [projectId, stageId];
      };
      const [ownProject, ownStage] = await project(
        await org("beeblast", "auth_owner"),
        "mine",
      );
      const [foreignProject, foreignStage] = await project(
        await org("elsewhere", "auth_other"),
        "theirs",
      );

      return {
        ownProject: ownProject,
        ownStage: ownStage,
        foreignProject: foreignProject,
        foreignStage: foreignStage,
      };
    },
  );

  currentAuthId = "auth_owner";
  const policyId = await t.mutation(api.access.createPolicy, {
    name: "Tools",
    mode: "enforce",
  });
  for (const scope of [
    { projectId: seeded.foreignProject },
    { stageId: seeded.foreignStage },
    { projectId: seeded.ownProject, stageId: seeded.foreignStage },
  ]) {
    await expect(
      t.mutation(api.access.addRule, {
        policyId: policyId,
        permission: "tool.call",
        scope: scope,
      }),
    ).rejects.toThrow(/not found/);
  }
  await t.mutation(api.access.addRule, {
    policyId: policyId,
    permission: "tool.call",
    scope: { projectId: seeded.ownProject, stageId: seeded.ownStage },
  });

  const [listed] = await t.query(api.access.listPolicies, {});
  expect(listed?.rules.map((rule) => rule.scope)).toEqual([
    "stage mine / Production",
  ]);

  await t.run(async (ctx): Promise<void> => {
    const policy = await ctx.db.get(policyId);
    if (!policy) throw new Error("policy missing");
    const [rule] = policy.document.rules;
    if (!rule) throw new Error("rule missing");
    await ctx.db.patch(policyId, {
      document: {
        ...policy.document,
        rules: [
          {
            ...rule,
            resources: {
              toolNames: ["bash", "read"],
              filePaths: ["/src/**"],
              resourceIds: ["*"],
            },
            conditions: [
              {
                attribute: "project.id",
                operator: "equals",
                value: seeded.foreignProject,
              },
            ],
          },
        ],
      },
    });
  });
  const [stored] = await t.query(api.access.listPolicies, {});
  expect(stored?.rules.map((rule) => rule.scope)).toEqual(["organization"]);
  expect(stored?.rules.map((rule) => rule.target)).toEqual([
    "tools bash, read · files /src/**",
  ]);
});

test("a renamed role or policy keeps the names creating one allows", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx): Promise<void> => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "beeblast",
      slug: "beeblast",
      ownerAuthId: "auth_owner",
      plan: "free",
      createdAt: now,
    });
    const userId = await ctx.db.insert("users", {
      authId: "auth_owner",
      email: "owner@example.com",
      name: "Owner",
      plan: "free",
      activeOrgId: orgId,
    });
    await ctx.db.insert("orgMembers", {
      orgId: orgId,
      userId: userId,
      role: "owner",
      createdAt: now,
    });
    await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "beeblast",
      secretHash: "hash-beeblast",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
  });

  currentAuthId = "auth_owner";
  const policyId = await t.mutation(api.access.createPolicy, {
    name: "Ops",
    mode: "audit",
  });
  const roleId = await t.mutation(api.access.createRole, {
    name: "Engineer",
    policyIds: [policyId],
  });

  await expect(
    t.mutation(api.access.updatePolicy, { policyId: policyId, name: "  " }),
  ).rejects.toThrow("A policy needs a name");
  await expect(
    t.mutation(api.access.updateRole, { roleId: roleId, name: " " }),
  ).rejects.toThrow("A role needs a name");
  await expect(
    t.mutation(api.access.updateRole, { roleId: roleId, name: "Owner" }),
  ).rejects.toThrow("Owner is a built-in role");
  await t.mutation(api.access.updateRole, { roleId: roleId, name: " SRE " });

  expect(
    (await t.query(api.access.listRoles, {})).find(
      (role) => role.kind === "custom",
    )?.name,
  ).toBe("SRE");
});
