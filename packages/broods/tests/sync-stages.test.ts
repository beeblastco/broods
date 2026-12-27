import { expect, test } from "bun:test";
import { BroodsSyncClient } from "../src/sync.ts";
import { requestUrl } from "./fixtures/request-url.ts";

function clientWith(handler: (url: string, init: RequestInit) => Response): {
  client: BroodsSyncClient;
  calls: Array<{ url: string; method: string; body?: string }>;
} {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const client = new BroodsSyncClient({
    baseUrl: "https://convex.example.com",
    token: "tok",
    fetch: async (input, init): Promise<Response> => {
      const url = requestUrl(input);
      calls.push({
        url: url,
        method: (init?.method ?? "GET").toUpperCase(),
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
      });

      return handler(url, init ?? {});
    },
  });

  return { client: client, calls: calls };
}

const STAGE = {
  id: "env_1",
  name: "Development",
  kind: "development" as const,
  isDefault: true,
  agentCount: 2,
  variableCount: 3,
  updatedAt: 1,
};

test("listStages passes the project as a query parameter", async (): Promise<void> => {
  const { client, calls } = clientWith(
    (): Response => new Response(JSON.stringify({ stages: [STAGE] })),
  );

  const stages = await client.listStages("client lamy");

  expect(stages).toEqual([STAGE]);
  expect(calls[0]).toEqual({
    url: "https://convex.example.com/v1/account/stages?project=client%20lamy",
    method: "GET",
  });
});

test("createStage posts the project, name and clone source", async (): Promise<void> => {
  const { client, calls } = clientWith(
    (): Response =>
      new Response(JSON.stringify({ stage: STAGE, clonedFrom: "Development" })),
  );

  const created = await client.createStage(
    "demo-app",
    "staging",
    "development",
  );

  expect(created.clonedFrom).toBe("Development");
  expect(calls[0]?.method).toBe("POST");
  expect(calls[0]?.url).toBe("https://convex.example.com/v1/account/stages");
  expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
    project: "demo-app",
    name: "staging",
    from: "development",
  });
});

test("deleteStage deletes by stage id and answers null for a stage that is gone", async (): Promise<void> => {
  let found = true;
  const { client, calls } = clientWith((): Response =>
    found
      ? Response.json({ deleted: STAGE })
      : Response.json({ error: "Stage was not found" }, { status: 404 }),
  );

  const deleted = await client.deleteStage("env 1");
  found = false;

  expect(deleted).toEqual(STAGE);
  expect(await client.deleteStage("env 1")).toBeNull();
  expect(calls[0]).toEqual({
    url: "https://convex.example.com/v1/account/stages?stageId=env%201",
    method: "DELETE",
  });
});

test("listStages rejects a non-JSON 404 as a missing stages route", async (): Promise<void> => {
  const { client } = clientWith(
    (): Response => new Response("Not Found", { status: 404 }),
  );

  await expect(client.listStages("demo-app")).rejects.toThrow(
    /older than your CLI .*no \/v1\/account\/stages route/,
  );
});

test("a network failure names the server and the cause", async (): Promise<void> => {
  const client = new BroodsSyncClient({
    baseUrl: "https://convex.example.com",
    token: "tok",
    fetch: async (): Promise<never> => {
      throw new TypeError("fetch failed", {
        cause: new Error("connect ECONNREFUSED 10.0.0.1:443"),
      });
    },
  });

  await expect(client.listStages("demo-app")).rejects.toThrow(
    "Cannot reach https://convex.example.com: connect ECONNREFUSED 10.0.0.1:443",
  );
});

test("requests time out, except the manifest write", async (): Promise<void> => {
  const signals: Array<AbortSignal | null | undefined> = [];
  const { client } = clientWith((_url, init): Response => {
    signals.push(init.signal);

    return Response.json({ stages: [], manifest: {}, ids: {} });
  });

  await client.listStages("demo-app");
  await client.putManifest(
    { version: 1, project: "demo-app", stage: "development", resources: [] },
    false,
  );

  expect(signals[0]).toBeInstanceOf(AbortSignal);
  expect(signals[1]).toBeUndefined();
});

test("listStages surfaces a JSON 404 as a normal request failure", async (): Promise<void> => {
  const { client } = clientWith(
    (): Response =>
      new Response(
        JSON.stringify({ error: "Project demo-app was not found" }),
        {
          status: 404,
          headers: { "Content-Type": "application/json" },
        },
      ),
  );

  await expect(client.listStages("demo-app")).rejects.toThrow(
    /Project demo-app was not found/,
  );
});

test("a 401 tells the user to log in again", async (): Promise<void> => {
  const { client } = clientWith(
    (): Response =>
      new Response(JSON.stringify({ error: { message: "Unauthorized" } }), {
        status: 401,
      }),
  );

  await expect(client.listStages("demo-app")).rejects.toThrow(
    "List stages failed: 401 Unauthorized\nRun `broods login` to sign in again.",
  );
});

test("addSandbox posts the name and agent to the stage", async (): Promise<void> => {
  const { client, calls } = clientWith(
    (): Response =>
      new Response(JSON.stringify({ sandboxId: "sb_1", name: "builder" }), {
        status: 201,
      }),
  );

  const added = await client.addSandbox("demo-app", "development", {
    name: "builder",
    agent: "support",
  });

  expect(added).toEqual({ sandboxId: "sb_1", name: "builder" });
  expect(calls[0]).toEqual({
    url: "https://convex.example.com/v1/account/projects/demo-app/stages/development/sandboxes",
    method: "POST",
    body: JSON.stringify({ name: "builder", agent: "support" }),
  });
});
