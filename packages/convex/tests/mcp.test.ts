/// <reference types="vite/client" />

import { convexTest, type TestConvex } from "convex-test";
import { describe, expect, test } from "vitest";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { assertMcpRow, normalizeMcpInput } from "../model/mcp";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const SERVER_NAME = "search";
const SERVER_URL = "https://mcp.example.com/mcp";

type Scope = {
  accountId: Id<"accounts">;
  projectId: Id<"projects">;
  stageId: Id<"stages">;
};

const t = (): TestConvex<typeof schema> => convexTest(schema, modules);
type T = ReturnType<typeof t>;

async function seedScope(tt: T, stage = "Development"): Promise<Scope> {
  return await tt.run(async (ctx) => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "beeblast",
      slug: "beeblast",
      ownerAuthId: "auth_owner@example.com",
      plan: "free" as const,
      createdAt: now,
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "beeblast-dev",
      secretHash: "hash-mcp-scope",
      status: "active" as const,
      createdAt: now,
      updatedAt: now,
    });
    const projectId = await ctx.db.insert("projects", {
      authId: "auth_owner@example.com",
      orgId: orgId,
      name: "mcp-connect",
      slug: "mcp-connect",
      updatedAt: now,
    });
    const stageId = await ctx.db.insert("stages", {
      authId: "auth_owner@example.com",
      projectId: projectId,
      name: stage,
      kind: "development" as const,
      isDefault: true,
      updatedAt: now,
    });

    return {
      accountId: accountId,
      projectId: projectId,
      stageId: stageId,
    };
  });
}

async function seedServer(
  tt: T,
  scope: Scope,
  name = SERVER_NAME,
): Promise<Id<"mcp">> {
  return await tt.mutation(internal.account.mcp.create, {
    accountId: scope.accountId,
    projectId: scope.projectId,
    stageId: scope.stageId,
    name: name,
    url: SERVER_URL,
    headers: { Authorization: "Bearer ${SEARCH_TOKEN}" },
  });
}

describe("MCP servers are scoped to a stage", () => {
  test("create and listForStage round-trip", async () => {
    const tt = t();
    const scope = await seedScope(tt);
    const serverId = await seedServer(tt, scope);

    const listed = await tt.query(internal.account.mcp.listForStage, {
      stageId: scope.stageId,
    });
    expect(listed).toHaveLength(1);
    expect(listed[0]?._id).toBe(serverId);
    expect(listed[0]?.transport).toBe("http");
    expect(listed[0]?.url).toBe(SERVER_URL);
  });

  test("an active name cannot be claimed twice on one stage", async () => {
    const tt = t();
    const scope = await seedScope(tt);
    await seedServer(tt, scope);

    await expect(seedServer(tt, scope)).rejects.toThrow(
      "name must be unique per stage",
    );
  });

  test("the same name in two stages stays two rows", async () => {
    const tt = t();
    const first = await seedScope(tt);
    const secondStageId = await tt.run(async (ctx) => {
      return await ctx.db.insert("stages", {
        authId: "auth_owner@example.com",
        projectId: first.projectId,
        name: "Production",
        kind: "production" as const,
        isDefault: false,
        updatedAt: Date.now(),
      });
    });
    await seedServer(tt, first);
    await seedServer(tt, { ...first, stageId: secondStageId });

    const firstListed = await tt.query(internal.account.mcp.listForStage, {
      stageId: first.stageId,
    });
    const secondListed = await tt.query(internal.account.mcp.listForStage, {
      stageId: secondStageId,
    });
    expect(firstListed).toHaveLength(1);
    expect(secondListed).toHaveLength(1);
    expect(firstListed[0]?._id).not.toBe(secondListed[0]?._id);
  });

  test("soft delete frees the name and hides the row", async () => {
    const tt = t();
    const scope = await seedScope(tt);
    const serverId = await seedServer(tt, scope);
    await tt.mutation(internal.account.mcp.remove, {
      accountId: scope.accountId,
      serverId: serverId,
    });

    const listed = await tt.query(internal.account.mcp.listForStage, {
      stageId: scope.stageId,
    });
    expect(listed).toHaveLength(0);
    const fetched = await tt.query(internal.account.mcp.getById, {
      accountId: scope.accountId,
      serverId: serverId,
    });
    expect(fetched).toBeNull();
    await expect(seedServer(tt, scope)).resolves.toBeDefined();
  });

  test("soft delete releases the canvas node so a redeploy is visible", async () => {
    const tt = t();
    const scope = await seedScope(tt);
    const serverId = await seedServer(tt, scope);
    const nodeId = `cli-mcp-${SERVER_NAME}`;
    await tt.run(async (ctx) => {
      await ctx.db.patch(serverId, { nodeId: nodeId });
    });

    await tt.mutation(internal.account.mcp.remove, {
      accountId: scope.accountId,
      serverId: serverId,
    });

    // The tombstone must not keep the node id: the row a redeploy creates
    // claims the same deterministic id, and the canvas resolves by that pair.
    const deleted = await tt.run(async (ctx) => await ctx.db.get(serverId));
    expect(deleted?.status).toBe("deleted");
    expect(deleted?.nodeId).toBeUndefined();

    const recreatedId = await seedServer(tt, scope);
    await tt.run(async (ctx) => {
      await ctx.db.patch(recreatedId, { nodeId: nodeId });
    });
    const sharingNode = await tt.run(async (ctx) => {
      return await ctx.db
        .query("mcp")
        .withIndex("by_stageId_and_nodeId", (q) =>
          q.eq("stageId", scope.stageId).eq("nodeId", nodeId),
        )
        .collect();
    });
    expect(sharingNode).toHaveLength(1);
    expect(sharingNode[0]?._id).toBe(recreatedId);
  });

  test("update renames within the stage uniqueness guard", async () => {
    const tt = t();
    const scope = await seedScope(tt);
    const serverId = await seedServer(tt, scope);
    await seedServer(tt, scope, "docs");

    await expect(
      tt.mutation(internal.account.mcp.update, {
        accountId: scope.accountId,
        serverId: serverId,
        name: "docs",
      }),
    ).rejects.toThrow("name must be unique per stage");
    await tt.mutation(internal.account.mcp.update, {
      accountId: scope.accountId,
      serverId: serverId,
      name: "search-v2",
      disabled: true,
    });
    const updated = await tt.query(internal.account.mcp.getById, {
      accountId: scope.accountId,
      serverId: serverId,
    });
    expect(updated?.name).toBe("search-v2");
    expect(updated?.disabled).toBe(true);
  });
});

describe("normalizeMcpInput", () => {
  test("accepts a full registration", async () => {
    const input = await normalizeMcpInput(
      {
        name: "search",
        description: "Company search backend.",
        url: SERVER_URL,
        headers: { Authorization: "Bearer ${SEARCH_TOKEN}" },
        allowedTools: ["query", "fetch_doc"],
      },
      { requireConnection: true },
    );
    expect(input.name).toBe("search");
    expect(input.allowedTools).toEqual(["query", "fetch_doc"]);
  });

  test("takes sensitive as a switch or a list of tool names", async () => {
    const sensitive = async (value: unknown): Promise<unknown> =>
      (
        await normalizeMcpInput(
          { sensitive: value },
          { requireConnection: false },
        )
      ).sensitive;

    expect(await sensitive(true)).toBe(true);
    expect(await sensitive(false)).toBe(false);
    expect(await sensitive(["get_balance"])).toEqual(["get_balance"]);
    expect(await sensitive("hash-only")).toBe("hash-only");
    await expect(sensitive("yes")).rejects.toThrow(
      'sensitive must be a boolean, "hash-only" or an array of tool names',
    );
    await expect(sensitive(["a b"])).rejects.toThrow("sensitive entries");
  });

  test("requires name and url on create", async () => {
    await expect(
      normalizeMcpInput({ url: SERVER_URL }, { requireConnection: true }),
    ).rejects.toThrow("name must be provided");
    await expect(
      normalizeMcpInput({ name: "search" }, { requireConnection: true }),
    ).rejects.toThrow("url must be provided");
  });

  test("a sandbox makes a machine row, alone and without headers or oauth", async () => {
    const input = await normalizeMcpInput(
      { name: "blender", sandbox: "my-mac" },
      { requireConnection: true },
    );
    expect(input.transport).toBe("machine");
    expect(input.sandbox).toBe("my-mac");
    await expect(
      normalizeMcpInput(
        { name: "blender", sandbox: "my-mac", url: SERVER_URL },
        { requireConnection: true },
      ),
    ).rejects.toThrow("mutually exclusive");
    await expect(
      normalizeMcpInput(
        { name: "blender", sandbox: "my-mac", headers: { "X-A": "b" } },
        { requireConnection: true },
      ),
    ).rejects.toThrow("headers do not apply to a machine server");
    await expect(
      normalizeMcpInput(
        { name: "blender", sandbox: "" },
        { requireConnection: true },
      ),
    ).rejects.toThrow("sandbox must be the name of the sandbox that serves it");
  });

  test("command is a bounded argv, only for a server on a sandbox", async () => {
    const input = await normalizeMcpInput(
      { name: "obscura", sandbox: "web", command: ["obscura", "mcp"] },
      { requireConnection: true },
    );
    expect(input.command).toEqual(["obscura", "mcp"]);
    for (const command of [
      [],
      "obscura mcp",
      ["obscura", ""],
      [42],
      Array.from({ length: 33 }, () => "a"),
      ["a".repeat(4097)],
    ]) {
      await expect(
        normalizeMcpInput(
          { name: "obscura", sandbox: "web", command: command },
          { requireConnection: true },
        ),
      ).rejects.toThrow("command must be 1-32 non-empty strings");
    }
    // Every write checks the row it produces, so a url row or a patch carrying
    // command alone is refused there.
    expect(() =>
      assertMcpRow({
        transport: "http",
        url: SERVER_URL,
        command: ["obscura", "mcp"],
      }),
    ).toThrow("command applies to a server on a sandbox");
  });

  test("headers cannot reach a machine row through a patch", () => {
    // A patch carrying headers alone leaves transport unset, so the body
    // normalizer above never fires; the row invariant is what refuses it.
    expect(() =>
      assertMcpRow({ transport: "machine", sandbox: "my-mac" }),
    ).not.toThrow();
    expect(() =>
      assertMcpRow({
        transport: "machine",
        sandbox: "my-mac",
        headers: { "X-A": "b" },
      }),
    ).toThrow("headers do not apply to a machine server");
  });

  test("rejects names that break the server__tool namespace", async () => {
    for (const name of ["Search", "se_arch", "1search", "a".repeat(33), ""]) {
      await expect(
        normalizeMcpInput(
          { name: name, url: SERVER_URL },
          { requireConnection: true },
        ),
      ).rejects.toThrow("name must be");
    }
  });

  test("rejects inline secrets in credential headers", async () => {
    await expect(
      normalizeMcpInput(
        {
          name: "search",
          url: SERVER_URL,
          headers: { Authorization: "Bearer sk-live-1234" },
        },
        { requireConnection: true },
      ),
    ).rejects.toThrow("headers values for Authorization must reference");
    await expect(
      normalizeMcpInput(
        {
          name: "search",
          url: SERVER_URL,
          headers: { "X-Api-Key": "raw-secret" },
        },
        { requireConnection: true },
      ),
    ).rejects.toThrow("headers values for X-Api-Key must reference");
    await expect(
      normalizeMcpInput(
        {
          name: "search",
          url: SERVER_URL,
          headers: { Key: "raw-secret" },
        },
        { requireConnection: true },
      ),
    ).rejects.toThrow("headers values for Key must reference");
    await expect(
      normalizeMcpInput(
        {
          name: "search",
          url: SERVER_URL,
          headers: { aUtHoRiZaTiOn: "Bearer sk-live-1234" },
        },
        { requireConnection: true },
      ),
    ).rejects.toThrow("headers values for aUtHoRiZaTiOn must reference");
  });

  test("rejects an inline secret sitting beside a ref", async () => {
    await expect(
      normalizeMcpInput(
        {
          name: "search",
          url: SERVER_URL,
          headers: { Authorization: "Bearer sk-live-1234 ${SEARCH_TOKEN}" },
        },
        { requireConnection: true },
      ),
    ).rejects.toThrow("headers values for Authorization must reference");
  });

  test("any credential-named header needs a ref, other headers stay inline", async () => {
    await expect(
      normalizeMcpInput(
        {
          name: "search",
          url: SERVER_URL,
          headers: { "X-Service-Token": "raw-secret" },
        },
        { requireConnection: true },
      ),
    ).rejects.toThrow("headers values for X-Service-Token must reference");

    const input = await normalizeMcpInput(
      {
        name: "search",
        url: SERVER_URL,
        headers: { "X-Region": "eu-west-1" },
      },
      { requireConnection: true },
    );

    expect(input.headers).toEqual({ "X-Region": "eu-west-1" });
  });

  test("rejects an oauth secret with inline content beside a ref", async () => {
    await expect(
      normalizeMcpInput(
        {
          name: "search",
          url: SERVER_URL,
          oauth: {
            clientId: "client",
            clientSecret: "inline${CLIENT_SECRET}",
            refreshToken: "${REFRESH_TOKEN}",
          },
        },
        { requireConnection: true },
      ),
    ).rejects.toThrow("oauth.clientSecret must reference");
  });

  test("rejects urls embedding credentials", async () => {
    await expect(
      normalizeMcpInput(
        { name: "search", url: "https://user:pass@mcp.example.com/mcp" },
        { requireConnection: true },
      ),
    ).rejects.toThrow("url must not embed credentials");
  });

  test("rejects non-http urls and header injection", async () => {
    await expect(
      normalizeMcpInput(
        { name: "search", url: "ftp://mcp.example.com" },
        { requireConnection: true },
      ),
    ).rejects.toThrow("url must use http or https");
    await expect(
      normalizeMcpInput(
        { name: "search", url: "not a url" },
        { requireConnection: true },
      ),
    ).rejects.toThrow("url must be a valid absolute URL");
    await expect(
      normalizeMcpInput(
        {
          name: "search",
          url: SERVER_URL,
          headers: { Authorization: "Bearer x\r\nHost: evil" },
        },
        { requireConnection: true },
      ),
    ).rejects.toThrow("headers values must be single-line");
  });

  test("accepts oauth whose secret fields are env refs", async () => {
    const input = await normalizeMcpInput(
      {
        name: "gmail",
        url: SERVER_URL,
        oauth: {
          clientId: "client-1.apps.googleusercontent.com",
          clientSecret: "${GMAIL_CLIENT_SECRET}",
          refreshToken: "${GMAIL_REFRESH_TOKEN}",
          tokenUrl: "https://oauth2.googleapis.com/token",
        },
      },
      { requireConnection: true },
    );
    expect(input.oauth).toEqual({
      clientId: "client-1.apps.googleusercontent.com",
      clientSecret: "${GMAIL_CLIENT_SECRET}",
      refreshToken: "${GMAIL_REFRESH_TOKEN}",
      tokenUrl: "https://oauth2.googleapis.com/token",
    });
  });

  test("rejects inline secrets in oauth fields", async () => {
    for (const field of ["clientSecret", "refreshToken"]) {
      await expect(
        normalizeMcpInput(
          {
            name: "gmail",
            url: SERVER_URL,
            oauth: {
              clientId: "client-1",
              clientSecret: "${GMAIL_CLIENT_SECRET}",
              refreshToken: "${GMAIL_REFRESH_TOKEN}",
              [field]: "raw-secret-value",
            },
          },
          { requireConnection: true },
        ),
      ).rejects.toThrow(`oauth.${field} must reference an account env var`);
    }
  });

  test("rejects a plain-http oauth token endpoint", async () => {
    await expect(
      normalizeMcpInput(
        {
          name: "gmail",
          url: SERVER_URL,
          oauth: {
            clientId: "client-1",
            clientSecret: "${GMAIL_CLIENT_SECRET}",
            refreshToken: "${GMAIL_REFRESH_TOKEN}",
            tokenUrl: "http://oauth.example.com/token",
          },
        },
        { requireConnection: true },
      ),
    ).rejects.toThrow("oauth.tokenUrl must use https");
  });

  test("update checks oauth against the row the patch produces", async () => {
    const tt = t();
    const scope = await seedScope(tt);
    const serverId = await seedServer(tt, scope);
    const oauth = {
      clientId: "client-1",
      clientSecret: "${GMAIL_CLIENT_SECRET}",
      refreshToken: "${GMAIL_REFRESH_TOKEN}",
    };

    // The seeded row carries an Authorization header; oauth alone conflicts.
    await expect(
      tt.mutation(internal.account.mcp.update, {
        accountId: scope.accountId,
        serverId: serverId,
        oauth: oauth,
      }),
    ).rejects.toThrow("oauth mints the Authorization header itself");
    await tt.mutation(internal.account.mcp.update, {
      accountId: scope.accountId,
      serverId: serverId,
      headers: {},
      oauth: oauth,
    });
    // Now the stored oauth conflicts with a header the patch brings back.
    await expect(
      tt.mutation(internal.account.mcp.update, {
        accountId: scope.accountId,
        serverId: serverId,
        headers: { authorization: "Bearer ${SEARCH_TOKEN}" },
      }),
    ).rejects.toThrow("drop the explicit authorization header");
  });

  test("a command lives on a sandbox row and leaves with a transport switch", async () => {
    const tt = t();
    const scope = await seedScope(tt);
    const serverId = await seedServer(tt, scope);

    await expect(
      tt.mutation(internal.account.mcp.update, {
        accountId: scope.accountId,
        serverId: serverId,
        command: ["obscura", "mcp"],
      }),
    ).rejects.toThrow("command applies to a server on a sandbox");
    await tt.mutation(internal.account.mcp.update, {
      accountId: scope.accountId,
      serverId: serverId,
      transport: "machine",
      sandbox: "web",
      command: ["obscura", "mcp"],
    });
    // A PATCH that only moves the server to another sandbox keeps its command.
    await tt.mutation(internal.account.mcp.update, {
      accountId: scope.accountId,
      serverId: serverId,
      ...(await normalizeMcpInput(
        { sandbox: "web-2" },
        { requireConnection: false },
      )),
    });
    const moved = await tt.query(internal.account.mcp.getById, {
      accountId: scope.accountId,
      serverId: serverId,
    });
    expect(moved?.sandbox).toBe("web-2");
    expect(moved?.command).toEqual(["obscura", "mcp"]);
    // A sync whose definition dropped the command names it to clear.
    await tt.mutation(internal.account.mcp.update, {
      accountId: scope.accountId,
      serverId: serverId,
      transport: "machine",
      sandbox: "web",
      clear: ["command"],
    });
    const cleared = await tt.query(internal.account.mcp.getById, {
      accountId: scope.accountId,
      serverId: serverId,
    });
    expect(cleared?.command).toBeUndefined();
    await tt.mutation(internal.account.mcp.update, {
      accountId: scope.accountId,
      serverId: serverId,
      transport: "machine",
      sandbox: "web",
      command: ["obscura", "mcp"],
    });
    await tt.mutation(internal.account.mcp.update, {
      accountId: scope.accountId,
      serverId: serverId,
      transport: "http",
      url: SERVER_URL,
    });
    const row = await tt.query(internal.account.mcp.getById, {
      accountId: scope.accountId,
      serverId: serverId,
    });
    expect(row?.command).toBeUndefined();
  });

  test("create checks the oauth invariants on the row it writes", async () => {
    const tt = t();
    const scope = await seedScope(tt);
    const oauth = {
      clientId: "client-1",
      clientSecret: "${GMAIL_CLIENT_SECRET}",
      refreshToken: "${GMAIL_REFRESH_TOKEN}",
    };
    const create = (args: Record<string, unknown>): Promise<Id<"mcp">> =>
      tt.mutation(internal.account.mcp.create, {
        accountId: scope.accountId,
        projectId: scope.projectId,
        stageId: scope.stageId,
        name: "gmail",
        oauth: oauth,
        ...args,
      });

    await expect(
      create({ url: SERVER_URL, headers: { authorization: "Bearer x" } }),
    ).rejects.toThrow("oauth mints the Authorization header itself");
    await expect(
      create({ url: "http://gmail.example.com/mcp" }),
    ).rejects.toThrow("oauth needs an https url");
    await expect(
      create({
        transport: "hosted",
        bundleStorageKey: "account-mcp/acct/bundles/x.mjs",
        sha256: "a".repeat(64),
      }),
    ).rejects.toThrow("oauth applies to external (url) servers");
    await create({ url: SERVER_URL });
  });

  test("a bundle makes a hosted server; url and bundle never mix", async () => {
    const hosted = await normalizeMcpInput(
      { name: "hosted", bundle: "export default () => new Response()" },
      { requireConnection: true },
    );
    expect(hosted.transport).toBe("hosted");
    expect(hosted.url).toBeUndefined();
    expect(hosted.sha256).toMatch(/^[0-9a-f]{64}$/);
    await expect(
      normalizeMcpInput(
        { name: "both", url: SERVER_URL, bundle: "export default 1" },
        { requireConnection: true },
      ),
    ).rejects.toThrow("mutually exclusive");
    await expect(
      normalizeMcpInput({ name: "neither" }, { requireConnection: true }),
    ).rejects.toThrow("url must be provided, or bundle for a hosted server");
  });

  test("a bundleStorageId makes a hosted server and requires its sha256", async () => {
    const sha = "a".repeat(64);
    const input = await normalizeMcpInput(
      { name: "big", bundleStorageId: "st_123", sha256: sha },
      { requireConnection: true },
    );
    expect(input.transport).toBe("hosted");
    expect(input.bundleStorageId).toBe("st_123");
    expect(input.sha256).toBe(sha);
    await expect(
      normalizeMcpInput(
        { name: "big", bundleStorageId: "st_123" },
        { requireConnection: true },
      ),
    ).rejects.toThrow("bundleStorageId needs sha256");
    await expect(
      normalizeMcpInput(
        { name: "big", bundleStorageId: "st_123", sha256: "not-hex" },
        { requireConnection: true },
      ),
    ).rejects.toThrow("bundleStorageId needs sha256");
    await expect(
      normalizeMcpInput(
        {
          name: "both",
          bundle: "export default 1",
          bundleStorageId: "st_123",
          sha256: sha,
        },
        { requireConnection: true },
      ),
    ).rejects.toThrow("mutually exclusive");
  });
});

describe("hosted rows", () => {
  test("create enforces the per-transport connection fields", async () => {
    const tt = t();
    const scope = await seedScope(tt);

    await expect(
      tt.mutation(internal.account.mcp.create, {
        accountId: scope.accountId,
        projectId: scope.projectId,
        stageId: scope.stageId,
        name: "hosted",
        transport: "hosted",
      }),
    ).rejects.toThrow("hosted MCP servers need bundleStorageKey and sha256");

    const serverId = await tt.mutation(internal.account.mcp.create, {
      accountId: scope.accountId,
      projectId: scope.projectId,
      stageId: scope.stageId,
      name: "hosted",
      transport: "hosted",
      bundleStorageKey: "account-mcp/acct/bundles/x.mjs",
      sha256: "a".repeat(64),
    });
    const listed = await tt.query(internal.account.mcp.listForStage, {
      stageId: scope.stageId,
    });
    expect(listed[0]?._id).toBe(serverId);
    expect(listed[0]?.transport).toBe("hosted");
    expect(listed[0]?.url).toBeUndefined();
  });

  test("runtime is auto or lambda, and only a hosted row picks one", async () => {
    await expect(
      normalizeMcpInput({ runtime: "workers" }, { requireConnection: false }),
    ).rejects.toThrow('runtime must be "auto" or "lambda"');
    expect(
      (
        await normalizeMcpInput(
          { runtime: "lambda" },
          { requireConnection: false },
        )
      ).runtime,
    ).toBe("lambda");

    const tt = t();
    const scope = await seedScope(tt);
    const httpId = await seedServer(tt, scope);
    await expect(
      tt.mutation(internal.account.mcp.update, {
        accountId: scope.accountId,
        serverId: httpId,
        runtime: "lambda",
      }),
    ).rejects.toThrow("runtime applies to hosted (bundle) servers, not http");

    const hostedId = await tt.mutation(internal.account.mcp.create, {
      accountId: scope.accountId,
      projectId: scope.projectId,
      stageId: scope.stageId,
      name: "hosted",
      transport: "hosted",
      bundleStorageKey: "account-mcp/acct/bundles/x.mjs",
      sha256: "a".repeat(64),
      runtime: "lambda",
    });
    await tt.mutation(internal.account.mcp.update, {
      accountId: scope.accountId,
      serverId: hostedId,
      transport: "http",
      url: SERVER_URL,
    });
    const row = await tt.query(internal.account.mcp.getById, {
      accountId: scope.accountId,
      serverId: hostedId,
    });
    expect(row?.runtime).toBeUndefined();
  });
});
