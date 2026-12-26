/// <reference types="vite/client" />

import { convexTest, type TestConvex } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Id } from "../_generated/dataModel";
import { sha256Hex } from "../model/accountSecrets";
import schema from "../schema";

const { bucket, s3 } = vi.hoisted(() => ({
  bucket: new Map<string, string>(),
  s3: { lists: 0, reads: 0, delayMs: 0 },
}));

vi.mock("../model/s3", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model/s3")>()),
  listS3Prefix: async (
    _bucket: string,
    prefix: string,
  ): Promise<Array<{ key: string }>> => {
    s3.lists += 1;
    await new Promise((resolve) => setTimeout(resolve, s3.delayMs));

    return [...bucket.keys()]
      .filter((key) => key.startsWith(prefix))
      .map((key) => ({ key: key }));
  },
  readS3Text: async (_bucket: string, key: string): Promise<string> => {
    s3.reads += 1;
    await new Promise((resolve) => setTimeout(resolve, s3.delayMs));
    const body = bucket.get(key);
    if (body === undefined) throw new Error("NoSuchKey");

    return body;
  },
}));

const modules = import.meta.glob("../**/*.ts");
const SECRET = "bask_agent_references";

type T = TestConvex<typeof schema>;
type Seeded = {
  accountId: Id<"accounts">;
  agentIds: Id<"agents">[];
  policyIds: Id<"agentPolicies">[];
};

beforeEach((): void => {
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
  vi.stubEnv("SKILLS_BUCKET_NAME", "skills");
});
afterEach((): void => {
  vi.unstubAllEnvs();
  bucket.clear();
  Object.assign(s3, { lists: 0, reads: 0, delayMs: 0 });
});

test("an agent's skills, subagents and policies are checked at once, without listing skill files", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  // Warm the module graph and the skill action, so the timing below is the S3 waits alone.
  await createAgent(t, { skills: { allowed: ["docs"] } });
  Object.assign(s3, { lists: 0, reads: 0, delayMs: 100 });

  const started = performance.now();
  const response = await createAgent(t, {
    skills: { allowed: ["docs", "search", "notes"] },
    subagent: { allowed: seeded.agentIds },
    policies: seeded.policyIds,
  });
  const elapsedMs = performance.now() - started;

  expect(response.status).toBe(201);
  expect(s3.lists).toBe(0);
  expect(s3.reads).toBe(3);
  // The three SKILL.md reads overlap: one at a time would take at least 300 ms.
  expect(elapsedMs).toBeLessThan(300);
});

test("with two bad references the first one in skills, subagents, policies order is reported", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  const missingPolicy = seeded.policyIds[0];
  await t.run(async (ctx): Promise<void> => {
    await ctx.db.patch(missingPolicy, { status: "deleted" });
  });

  const policyAndSkill = await createAgent(t, {
    skills: { allowed: ["docs", "absent"] },
    policies: [missingPolicy],
  });
  expect(policyAndSkill.status).toBe(404);
  expect(await policyAndSkill.text()).toContain(
    `Skill not found: ${seeded.accountId}/absent`,
  );

  const policyAndSubagent = await createAgent(t, {
    subagent: {
      allowed: [seeded.agentIds[0], "k57missingagent000000000000000000"],
    },
    policies: [missingPolicy],
  });
  expect(policyAndSubagent.status).toBe(404);
  expect(await policyAndSubagent.text()).toContain(
    "Subagent not found: k57missingagent000000000000000000",
  );
});

test("a missing skill outranks a later malformed or foreign skill path", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);

  for (const later of ["foreign/docs", "a/b/c", "Bad_Name"]) {
    const response = await createAgent(t, {
      skills: { allowed: ["absent", later] },
    });
    expect(response.status).toBe(404);
    expect(await response.text()).toContain(
      `Skill not found: ${seeded.accountId}/absent`,
    );
  }

  const foreignFirst = await createAgent(t, {
    skills: { allowed: ["foreign/docs", "absent"] },
  });
  expect(foreignFirst.status).toBe(401);
  // One SKILL.md read per request: only "absent" is looked up, never the bad paths.
  expect(s3.reads).toBe(4);
});

test("a skill named twice is read once", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);

  const response = await createAgent(t, {
    skills: { allowed: ["docs", `${seeded.accountId}/docs`] },
    subagent: { allowed: [seeded.agentIds[0], seeded.agentIds[0]] },
  });

  expect(response.status).toBe(201);
  expect(s3.reads).toBe(1);
});

async function createAgent(t: T, config: object): Promise<Response> {
  return await t.fetch("/v1/agents", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SECRET}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name: `agent-${Math.random()}`, config: config }),
  });
}

async function seed(t: T): Promise<Seeded> {
  const seeded = await t.run(async (ctx): Promise<Seeded> => {
    const orgId = await ctx.db.insert("orgs", {
      name: "refs",
      slug: "refs",
      ownerAuthId: "auth_owner",
      plan: "free",
      createdAt: Date.now(),
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "refs",
      secretHash: await sha256Hex(SECRET),
      status: "active",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const agentIds: Id<"agents">[] = [];
    const policyIds: Id<"agentPolicies">[] = [];
    for (const name of ["one", "two", "three"]) {
      agentIds.push(
        await ctx.db.insert("agents", {
          accountId: accountId,
          name: name,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }),
      );
      policyIds.push(
        await ctx.db.insert("agentPolicies", {
          accountId: accountId,
          name: name,
          document: { version: 1, mode: "enforce", rules: [] },
          status: "active",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }),
      );
    }

    return { accountId: accountId, agentIds: agentIds, policyIds: policyIds };
  });
  for (const name of ["docs", "search", "notes"]) {
    bucket.set(
      `${seeded.accountId}/${name}/SKILL.md`,
      `---\nname: ${name}\ndescription: The ${name} skill.\n---\n`,
    );
    bucket.set(`${seeded.accountId}/${name}/notes.md`, "# Notes\n");
  }

  return seeded;
}
