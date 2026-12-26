/// <reference types="vite/client" />
import { convexTest, type TestConvex } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { sha256Hex } from "../model/accountSecrets";
import { sealApplyTicket } from "../model/applyTicket";
import { openStageSessionTicket } from "../model/stageSessionTicket";
import schema from "../schema";

const TICKET_SECRET = "stage-ticket-secret";
const REFUSAL = "Only an org owner or admin can change Production.";
const NO_SOURCE = "This stage has no stored source to sync.";

const caller = vi.hoisted(() => ({ authId: "auth_member" }));

vi.mock("../auth", () => ({
  authKit: {
    getAuthUser: async () => ({ id: caller.authId }),
    registerRoutes: () => undefined,
  },
}));

const modules = import.meta.glob("../**/*.ts");

const rolesTest = (): TestConvex<typeof schema> => convexTest(schema, modules);

type T = ReturnType<typeof rolesTest>;

interface Seeded {
  accountId: Id<"accounts">;
  developmentId: Id<"stages">;
  orgId: Id<"orgs">;
  productionId: Id<"stages">;
  projectId: Id<"projects">;
  stagingId: Id<"stages">;
}

beforeEach(() => {
  vi.stubEnv("STAGE_TICKET_SECRET", TICKET_SECRET);
  caller.authId = "auth_member";
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("deploying a stage from the dashboard", () => {
  test("a member is refused on production and told who can", async () => {
    const t = rolesTest();
    const ids = await seed(t);
    const production = {
      projectId: ids.projectId,
      stageId: ids.productionId,
    };

    await expect(t.action(api.agentDock.sync, production)).rejects.toThrow(
      REFUSAL,
    );
    await expect(
      t.action(api.agentDock.apply, {
        ...production,
        baseRevision: null,
        files: [{ path: "broods/agent.ts", content: "export {};" }],
        message: "edit",
      }),
    ).rejects.toThrow(REFUSAL);
    await expect(
      t.action(api.agentDock.commitChange, {
        ...production,
        baseSha: "sha",
        branch: "main",
        files: [{ path: "broods/agent.ts", content: "export {};" }],
        fullName: "acme/app",
        message: "edit",
      }),
    ).rejects.toThrow(REFUSAL);
  });

  test("a member still reads which branch production deploys from", async () => {
    const t = rolesTest();
    const ids = await seed(t);
    const branch = {
      authId: "auth_member",
      projectId: ids.projectId,
      stageId: ids.productionId,
    };

    expect(
      await t.query(internal.agentDock.linkedBranch, {
        ...branch,
        write: false,
      }),
    ).toMatchObject({ branch: "main" });
  });

  test("a custom role does not open production, nor does renaming the stage", async () => {
    const t = rolesTest();
    const ids = await seed(t);
    await t.run(async (ctx) => {
      const roleId = await ctx.db.insert("orgRoles", {
        orgId: ids.orgId,
        name: "Engineer",
        policyIds: [],
        createdAt: 0,
        updatedAt: 0,
      });
      const member = (await ctx.db.query("orgMembers").collect()).find(
        (row) => row.role === "member",
      );
      if (member) await ctx.db.patch(member._id, { roleId: roleId });
      await ctx.db.patch(ids.productionId, { name: "Live" });
    });

    await expect(
      writeTarget(t, ids, ids.productionId, "auth_member"),
    ).rejects.toThrow(REFUSAL);
  });

  test("a member still deploys development and custom stages", async () => {
    const t = rolesTest();
    const ids = await seed(t);
    expect(
      await t.query(internal.agentDock.linkedBranch, {
        authId: "auth_member",
        projectId: ids.projectId,
        stageId: ids.developmentId,
        write: true,
      }),
    ).toMatchObject({ branch: "dev" });

    for (const stageId of [ids.developmentId, ids.stagingId]) {
      expect(await writeTarget(t, ids, stageId, "auth_member")).toMatchObject({
        project: "app",
      });
    }
  });

  test.each(["auth_admin", "auth_owner"])(
    "%s deploys production",
    async (authId) => {
      const t = rolesTest();
      const ids = await seed(t);

      expect(await writeTarget(t, ids, ids.productionId, authId)).toMatchObject(
        { stage: "production" },
      );
      expect(
        await t.query(internal.agentDock.linkedBranch, {
          authId: authId,
          projectId: ids.projectId,
          stageId: ids.productionId,
          write: true,
        }),
      ).toMatchObject({ branch: "main" });
    },
  );

  test("the only person in an organization deploys production", async () => {
    const t = rolesTest();
    const ids = await seed(t, []);
    caller.authId = "auth_owner";
    await t.run(async (ctx) =>
      ctx.db.patch(ids.projectId, { repo: undefined }),
    );

    // Past the role check: only the missing source stops it.
    await expect(
      t.action(api.agentDock.sync, {
        projectId: ids.projectId,
        stageId: ids.productionId,
      }),
    ).rejects.toThrow(NO_SOURCE);
  });

  test("someone outside the organization learns nothing about the stage", async () => {
    const t = rolesTest();
    const ids = await seed(t);

    expect(
      await writeTarget(t, ids, ids.productionId, "auth_stranger"),
    ).toBeNull();
  });
});

describe("the ticket an Apply deploys with", () => {
  test("is judged by its member's role at each use", async () => {
    const t = rolesTest();
    const ids = await seed(t);
    const read = async (
      authId: string,
      stage: "development" | "production",
    ): Promise<Response> => {
      const ticket = await sealApplyTicket(
        {
          accountId: ids.accountId,
          projectId: ids.projectId,
          stageId:
            stage === "production" ? ids.productionId : ids.developmentId,
          authId: authId,
        },
        TICKET_SECRET,
      );

      return await t.fetch(
        `/v1/account/projects/app/stages/${stage}/manifest`,
        { method: "GET", headers: { Authorization: `Bearer ${ticket}` } },
      );
    };

    const refused = await read("auth_member", "production");
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain(REFUSAL);
    expect((await read("auth_member", "development")).status).toBe(200);
    expect((await read("auth_admin", "production")).status).toBe(200);
    expect((await read("auth_stranger", "production")).status).toBe(401);
  });
});

describe("what a member keeps on production", () => {
  test("a stage session, without admin rights, to read logs and test agents", async () => {
    const t = rolesTest();
    const ids = await seed(t);
    const session = await t.mutation(api.agent.deployments.mintStageSession, {
      projectId: ids.projectId,
      stageId: ids.productionId,
    });
    const ticket = await openStageSessionTicket(
      session?.token ?? "",
      TICKET_SECRET,
    );

    expect(ticket).toMatchObject({ stageId: ids.productionId });
    expect(ticket?.admin).toBeUndefined();

    caller.authId = "auth_admin";
    const adminSession = await t.mutation(
      api.agent.deployments.mintStageSession,
      { projectId: ids.projectId, stageId: ids.productionId },
    );
    expect(
      await openStageSessionTicket(adminSession?.token ?? "", TICKET_SECRET),
    ).toMatchObject({ admin: true });
  });
});

describe("production project keys", () => {
  test("a member cannot make one, an admin can, and it opens production", async () => {
    const t = rolesTest();
    const ids = await seed(t);
    const key = {
      projectId: ids.projectId,
      stageId: ids.productionId,
      name: "ci",
    };

    await expect(t.mutation(api.deployKeys.create, key)).rejects.toThrow(
      "No permission",
    );
    caller.authId = "auth_admin";
    const { token } = await t.mutation(api.deployKeys.create, key);

    expect(
      await t.query(internal.cli.sync.resolveCliAuth, {
        tokenHash: await sha256Hex(token),
        keyKind: "project",
        project: "app",
        stage: "production",
      }),
    ).toMatchObject({ accountId: ids.accountId, scoped: true });
  });
});

async function writeTarget(
  t: T,
  ids: Seeded,
  stageId: Id<"stages">,
  authId: string,
): Promise<{ project: string; stage: string } | null> {
  return await t.query(internal.agentDock.applyTarget, {
    authId: authId,
    projectId: ids.projectId,
    stageId: stageId,
  });
}

async function seed(
  t: T,
  others: readonly ("admin" | "member")[] = ["admin", "member"],
): Promise<Seeded> {
  return await t.run(async (ctx) => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "acme",
      slug: "acme",
      ownerAuthId: "auth_owner",
      plan: "free",
      createdAt: now,
    });
    for (const role of ["owner", ...others] as const) {
      const userId = await ctx.db.insert("users", {
        authId: `auth_${role}`,
        email: `${role}@example.com`,
        name: role,
        plan: "free",
      });
      await ctx.db.insert("orgMembers", {
        orgId: orgId,
        userId: userId,
        role: role,
        createdAt: now,
      });
    }
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "acme",
      secretHash: "hash",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    const projectId = await ctx.db.insert("projects", {
      authId: "auth_owner",
      orgId: orgId,
      name: "App",
      slug: "app",
      updatedAt: now,
      repo: {
        deployKeyIds: [],
        developmentBranch: "dev",
        fullName: "acme/app",
        installationId: 1,
        productionBranch: "main",
        protectedSecrets: true,
        repoId: 1,
        rootDirectory: "",
      },
    });
    const stage = async (
      name: string,
      kind: "custom" | "development" | "production",
    ): Promise<Id<"stages">> => {
      const stageId = await ctx.db.insert("stages", {
        authId: "auth_owner",
        projectId: projectId,
        name: name,
        kind: kind,
        isDefault: kind === "development",
        updatedAt: now,
      });
      await ctx.db.insert("agentDeployments", {
        accountId: accountId,
        apiKeyCiphertext: "sealed",
        apiKeyHash: `hash-${name}`,
        apiKeyIv: "iv",
        apiKeyTag: "tag",
        authId: "auth_owner",
        createdAt: now,
        endpointId: `ep-${name}`,
        keyHint: "bsk_…",
        projectId: projectId,
        projectSlug: "app",
        stageId: stageId,
        stageSlug: name.toLowerCase(),
        status: "active",
        updatedAt: now,
      });

      return stageId;
    };

    return {
      accountId: accountId,
      developmentId: await stage("Development", "development"),
      orgId: orgId,
      productionId: await stage("Production", "production"),
      projectId: projectId,
      stagingId: await stage("staging", "custom"),
    };
  });
}
