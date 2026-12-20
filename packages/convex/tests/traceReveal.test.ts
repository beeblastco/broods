/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

interface Seeded {
  accountId: Id<"accounts">;
  projectId: Id<"projects">;
  stageId: Id<"stages">;
  otherStageId: Id<"stages">;
  memberId: Id<"orgMembers">;
  orgId: Id<"orgs">;
}

test("owners and admins reveal, members only where a role grants it, everything is audited", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const seeded = await t.run(async (ctx): Promise<Seeded> => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "acme",
      slug: "acme",
      ownerAuthId: "auth_owner",
      plan: "free",
      createdAt: now,
    });
    const users = await Promise.all(
      ["owner", "admin", "member"].map((name) =>
        ctx.db.insert("users", {
          authId: `auth_${name}`,
          email: `${name}@example.com`,
          name: name,
          plan: "free",
          activeOrgId: orgId,
        }),
      ),
    );
    await ctx.db.insert("orgMembers", {
      orgId: orgId,
      userId: users[1]!,
      role: "admin",
      createdAt: now,
    });
    const memberId = await ctx.db.insert("orgMembers", {
      orgId: orgId,
      userId: users[2]!,
      role: "member",
      createdAt: now,
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "acme",
      secretHash: "hash-acme",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    const projectId = await ctx.db.insert("projects", {
      authId: "auth_owner",
      orgId: orgId,
      name: "demo",
      slug: "demo",
      updatedAt: now,
    });
    const stage = (name: string): Promise<Id<"stages">> =>
      ctx.db.insert("stages", {
        authId: "auth_owner",
        projectId: projectId,
        name: name,
        kind: "development",
        isDefault: false,
        updatedAt: now,
      });

    return {
      accountId: accountId,
      projectId: projectId,
      stageId: await stage("development"),
      otherStageId: await stage("staging"),
      memberId: memberId,
      orgId: orgId,
    };
  });
  const reveal = (
    authId: string | undefined,
    stageId: Id<"stages"> = seeded.stageId,
    opened: string[] = ["tool.output"],
  ): Promise<boolean> =>
    t.mutation(internal.audit.ledger.recordTraceReveal, {
      accountId: seeded.accountId,
      projectId: seeded.projectId,
      stageId: stageId,
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      fields: ["tool.output"],
      opened: opened,
      actor: authId
        ? { kind: "dashboardUser", id: authId }
        : { kind: "role", id: "role_1" },
      ...(authId ? { viewerAuthId: authId } : {}),
    });

  expect(await reveal("auth_owner")).toBe(true);
  expect(await reveal("auth_admin")).toBe(true);
  expect(await reveal("auth_member")).toBe(false);
  expect(await reveal("auth_stranger")).toBe(false);
  expect(await reveal(undefined)).toBe(false);

  // A role scoped to one stage grants it there only.
  await t.run(async (ctx): Promise<void> => {
    const policyId = await ctx.db.insert("agentPolicies", {
      accountId: seeded.accountId,
      projectId: seeded.projectId,
      stageId: seeded.stageId,
      name: "support",
      document: {
        version: 1,
        mode: "enforce",
        rules: [{ id: "r", effect: "allow", actions: ["traces:reveal"] }],
      },
      status: "active",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const roleId = await ctx.db.insert("orgRoles", {
      orgId: seeded.orgId,
      name: "Support",
      policyIds: [policyId],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    await ctx.db.patch(seeded.memberId, { roleId: roleId });
  });
  expect(await reveal("auth_member")).toBe(true);
  expect(await reveal("auth_member", seeded.otherStageId)).toBe(false);
  // `broods trace --reveal`: a member's CLI ticket is judged and audited as the same person.
  const cliReveal = (stageId: Id<"stages">): Promise<boolean> =>
    t.mutation(internal.audit.ledger.recordTraceReveal, {
      accountId: seeded.accountId,
      projectId: seeded.projectId,
      stageId: stageId,
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      fields: ["tool.output"],
      opened: ["tool.output"],
      actor: { kind: "cli", id: "auth_member" },
      viewerAuthId: "auth_member",
    });
  expect(await cliReveal(seeded.stageId)).toBe(true);
  expect(await cliReveal(seeded.otherStageId)).toBe(false);
  expect(await reveal("auth_owner", seeded.stageId, [])).toBe(true);

  const rows = await t.run(
    async (ctx): Promise<Doc<"auditEvents">[]> =>
      await ctx.db.query("auditEvents").collect(),
  );
  expect(
    rows.map((row) => [row.action, row.actor.email ?? row.actor.kind]),
  ).toEqual([
    ["trace.revealed", "owner@example.com"],
    ["trace.revealed", "admin@example.com"],
    ["trace.reveal_refused", "member@example.com"],
    ["trace.reveal_refused", "dashboardUser"],
    ["trace.reveal_refused", "role"],
    ["trace.revealed", "member@example.com"],
    ["trace.reveal_refused", "member@example.com"],
    ["trace.revealed", "member@example.com"],
    ["trace.reveal_refused", "member@example.com"],
    ["trace.revealed", "owner@example.com"],
  ]);
  expect(rows.slice(7, 9).map((row) => row.actor.kind)).toEqual(["cli", "cli"]);
  expect(rows.at(-1)?.summary).toBe(
    "Revealed nothing: no field of this trace step opened",
  );
  expect(JSON.parse(rows[2]?.detailsJson ?? "{}")).toEqual({
    spanId: "b".repeat(16),
    fields: ["tool.output"],
  });
  expect(rows[0]?.traceId).toBe("a".repeat(32));
  expect(JSON.parse(rows[0]?.detailsJson ?? "{}")).toEqual({
    spanId: "b".repeat(16),
    fields: ["tool.output"],
    opened: ["tool.output"],
  });
});
