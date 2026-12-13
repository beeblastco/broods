/// <reference types="vite/client" />
import workosTest from "@convex-dev/workos-authkit/test";
import type { BetterAuthOptions } from "better-auth";
import type { AdapterFactory } from "better-auth/adapters";
import { convexTest, type TestConvex } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { components, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import betterAuthSchema from "../betterAuth/schema";
import type { SsoProviderRow } from "../model/ssoRules";
import schema from "../schema";
import { withClientSecrets } from "../sso/clientSecrets";

const modules = import.meta.glob("../**/*.ts");
const betterAuthModules = import.meta.glob("../betterAuth/**/*.ts");
const OWNER = "owner-auth-id";

afterEach((): void => {
  vi.unstubAllEnvs();
});

// Self-hosted: the sso.test connection lands its people by domain, and a group rule adds
// the second org; an address outside the domain is refused.
test("first SSO sign-in lands by domain and by group rule", async (): Promise<void> => {
  vi.stubEnv("BROODS_AUTH_PROVIDER", "self-host");
  vi.stubEnv("DASHBOARD_ORIGIN", "http://dashboard.test");
  const t = setup();
  const { orgId, otherOrgId } = await twoOrgs(t);

  await t.mutation(internal.sso.settings.addConnectionFor, {
    authId: OWNER,
    orgId: orgId,
    connection: {
      type: "oidc",
      domain: "SSO.test",
      issuer: "https://idp.sso.test/",
      clientId: "broods",
      clientSecret: "secret",
    },
  });
  const settings = await t.mutation(internal.sso.settings.updateFor, {
    authId: OWNER,
    orgId: orgId,
    defaultRole: "member",
    groupRules: [{ group: "research", orgId: otherOrgId, role: "admin" }],
  });
  expect(settings.connections).toEqual([
    {
      id: "sso.test",
      type: "oidc",
      domain: "sso.test",
      issuer: "https://idp.sso.test",
      callbackUrl: "http://dashboard.test/api/auth/sso/callback/sso.test",
    },
  ]);
  await expect(
    t.mutation(internal.sso.settings.addConnectionFor, {
      authId: OWNER,
      orgId: orgId,
      connection: {
        type: "oidc",
        domain: "eng.sso.test",
        issuer: "https://idp.other.test",
        clientId: "x",
        clientSecret: "y",
      },
    }),
  ).rejects.toThrow("sso.test already has an SSO connection");

  await land(t, "alice", "alice@sso.test", []);
  await land(t, "bob", "bob@eng.sso.test", ["research"]);
  expect(await rolesOf(t, "alice")).toEqual([[orgId, "member"]]);
  const expected: Array<[Id<"orgs">, string]> = [
    [orgId, "member"],
    [otherOrgId, "admin"],
  ];
  expect(await rolesOf(t, "bob")).toEqual(expected.sort(byOrg));
  await expect(
    land(t, "mallory", "mallory@elsewhere.test", []),
  ).rejects.toThrow("sso.test cannot sign in mallory@elsewhere.test");

  await t.mutation(internal.sso.settings.removeConnectionFor, {
    authId: OWNER,
    orgId: orgId,
    connectionId: "sso.test",
  });
  await expect(land(t, "carol", "carol@sso.test", [])).rejects.toThrow(
    "This SSO connection is gone",
  );
});

// The client secret is sealed outside Better Auth's row and opened only through the action's
// adapter; adding, changing and removing a connection land in the account's audit ledger.
test("an OIDC client secret is sealed at rest and SSO changes are audited", async (): Promise<void> => {
  vi.stubEnv("BROODS_AUTH_PROVIDER", "self-host");
  vi.stubEnv("DASHBOARD_ORIGIN", "http://dashboard.test");
  const t = setup();
  const { orgId, otherOrgId } = await twoOrgs(t);

  await t.mutation(internal.sso.settings.addConnectionFor, {
    authId: OWNER,
    orgId: orgId,
    connection: {
      type: "oidc",
      domain: "sso.test",
      issuer: "https://idp.sso.test",
      clientId: "broods",
      clientSecret: "plain-client-secret",
    },
  });
  await t.mutation(internal.sso.settings.updateFor, {
    authId: OWNER,
    orgId: orgId,
    defaultRole: "admin",
    groupRules: [{ group: "research", orgId: otherOrgId, role: "member" }],
  });

  const stored = await t.run(
    async (ctx): Promise<{ row: SsoProviderRow | null; sealed: string }> => ({
      row: await ctx.runQuery(components.betterAuth.adapter.findOne, {
        model: "ssoProvider",
        where: [{ field: "providerId", value: "sso.test" }],
      }),
      sealed: JSON.stringify(await ctx.db.query("ssoSecrets").collect()),
    }),
  );
  expect(stored.row?.oidcConfig).not.toContain("plain-client-secret");
  expect(stored.sealed).not.toContain("plain-client-secret");
  expect(stored.sealed).toContain("v2:");

  const factory = ((): unknown => ({
    findOne: async (): Promise<SsoProviderRow | null> => stored.row,
    findMany: async (): Promise<SsoProviderRow[]> =>
      stored.row ? [stored.row] : [],
  })) as unknown as AdapterFactory<BetterAuthOptions>;
  const adapter = withClientSecrets(
    (providerIds) =>
      t.query(internal.sso.settings.sealedSecrets, {
        providerIds: providerIds,
      }),
    factory,
  )({});
  const opened = await adapter.findOne<SsoProviderRow>({
    model: "ssoProvider",
    where: [{ field: "providerId", value: "sso.test" }],
  });
  expect(JSON.parse(opened?.oidcConfig ?? "{}").clientSecret).toBe(
    "plain-client-secret",
  );

  await t.mutation(internal.sso.settings.removeConnectionFor, {
    authId: OWNER,
    orgId: orgId,
    connectionId: "sso.test",
  });
  const after = await t.run(
    async (
      ctx,
    ): Promise<{ secrets: number; ledger: string[]; details: string[] }> => {
      const events = await ctx.db.query("auditEvents").collect();

      return {
        secrets: (await ctx.db.query("ssoSecrets").collect()).length,
        ledger: events.map(
          (event) =>
            `${event.resource.kind} ${event.action} ${event.resource.name ?? ""}`,
        ),
        details: events.map((event) => event.detailsJson ?? ""),
      };
    },
  );
  expect(after.secrets).toBe(0);
  expect(after.ledger).toEqual([
    "sso connection-added sso.test",
    "sso updated ",
    "sso connection-removed sso.test",
  ]);
  expect(after.details.join("")).not.toContain("plain-client-secret");
  expect(JSON.parse(after.details[1])).toEqual({
    defaultRole: "admin",
    groupRules: [{ group: "research", orgId: otherOrgId, role: "member" }],
  });
});

// Managed: a WorkOS directory deleting someone removes them from the linked org, not its owner.
test("a WorkOS directory deletion removes the member", async (): Promise<void> => {
  const t = setup();
  const { orgId, otherOrgId } = await twoOrgs(t);
  await t.mutation(internal.sso.settings.linkWorkos, {
    orgId: orgId,
    workosOrganizationId: "org_workos",
  });
  await t.run(async (ctx): Promise<void> => {
    const userId = await ctx.db.insert("users", {
      authId: "user_dana",
      email: "dana@corp.test",
      name: "Dana",
      plan: "free",
    });
    await ctx.db.insert("orgMembers", {
      orgId: orgId,
      userId: userId,
      role: "member",
      createdAt: 1,
    });
  });

  await t.mutation(internal.sso.settings.workosMemberRemoved, {
    workosOrganizationId: "org_workos",
    email: "Dana@corp.test",
  });
  await t.mutation(internal.sso.settings.workosMemberRemoved, {
    workosOrganizationId: "org_workos",
    authId: OWNER,
  });
  expect(await rolesOf(t, "user_dana")).toEqual([]);
  expect(await rolesOf(t, OWNER)).toEqual([
    [orgId, "owner"],
    [otherOrgId, "owner"],
  ]);

  await t.mutation(internal.sso.settings.workosMemberAdded, {
    workosOrganizationId: "org_workos",
    authId: "user_dana",
    attempt: 0,
  });
  expect(await rolesOf(t, "user_dana")).toEqual([[orgId, "member"]]);
});

type Test = TestConvex<typeof schema>;

function setup(): Test {
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
  const t = convexTest(schema, modules);
  workosTest.register(t);
  t.registerComponent("betterAuth", betterAuthSchema, betterAuthModules);

  return t;
}

async function land(
  t: Test,
  authId: string,
  email: string,
  groups: string[],
): Promise<void> {
  await t.mutation(internal.sso.settings.land, {
    authId: authId,
    email: email,
    name: authId,
    providerId: "sso.test",
    groups: groups,
  });
}

async function rolesOf(
  t: Test,
  authId: string,
): Promise<Array<[Id<"orgs">, string]>> {
  return await t.run(async (ctx): Promise<Array<[Id<"orgs">, string]>> => {
    const user = await ctx.db
      .query("users")
      .withIndex("by_authId", (q) => q.eq("authId", authId))
      .unique();
    if (!user) return [];
    const memberships = await ctx.db
      .query("orgMembers")
      .withIndex("by_userId", (q) => q.eq("userId", user._id))
      .collect();

    return memberships
      .map((membership): [Id<"orgs">, string] => [
        membership.orgId,
        membership.role,
      ])
      .sort(byOrg);
  });
}

async function twoOrgs(
  t: Test,
): Promise<{ orgId: Id<"orgs">; otherOrgId: Id<"orgs"> }> {
  return await t.run(
    async (ctx): Promise<{ orgId: Id<"orgs">; otherOrgId: Id<"orgs"> }> => {
      const ownerId = await ctx.db.insert("users", {
        authId: OWNER,
        email: "owner@sso.test",
        name: "Owner",
        plan: "free",
      });
      const ids: Id<"orgs">[] = [];
      for (const slug of ["corp", "research"]) {
        const orgId = await ctx.db.insert("orgs", {
          name: slug,
          slug: slug,
          ownerAuthId: OWNER,
          plan: "free",
          createdAt: 1,
        });
        await ctx.db.insert("orgMembers", {
          orgId: orgId,
          userId: ownerId,
          role: "owner",
          createdAt: 1,
        });
        await ctx.db.insert("accounts", {
          orgId: orgId,
          username: slug,
          secretHash: `hash-${slug}`,
          status: "active",
          createdAt: 1,
          updatedAt: 1,
        });
        ids.push(orgId);
      }

      return { orgId: ids[0], otherOrgId: ids[1] };
    },
  );
}

function byOrg(left: [string, string], right: [string, string]): number {
  return left[0].localeCompare(right[0]);
}
