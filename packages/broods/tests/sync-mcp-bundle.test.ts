import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import type { CliManifest } from "../src/contracts.ts";
import { BroodsSyncClient } from "../src/sync.ts";
import { requestUrl } from "./fixtures/request-url.ts";

interface SentRequest {
  url: string;
  method: string;
  body: string;
}

function manifestWithBundle(bundle: string): CliManifest {
  return {
    version: 1 as const,
    project: "demo-app",
    stage: "staging",
    resources: [
      {
        kind: "mcp",
        name: "search",
        config: { bundle: bundle, allowedTools: ["find"] },
      },
    ],
  };
}

function sha(bundle: string): string {
  return createHash("sha256").update(bundle).digest("hex");
}

function recordingClient(): { client: BroodsSyncClient; sent: SentRequest[] } {
  const sent: SentRequest[] = [];
  const client = new BroodsSyncClient({
    baseUrl: "https://convex.example.com",
    token: "tok",
    fetch: async (input, init): Promise<Response> => {
      const url = requestUrl(input);
      sent.push({
        url: url,
        method: (init?.method ?? "GET").toUpperCase(),
        body: typeof init?.body === "string" ? init.body : "",
      });
      if (url.endsWith("/mcp-bundle-uploads")) {
        return new Response(
          JSON.stringify({ uploadUrl: "https://storage.example.com/upload" }),
        );
      }
      if (url === "https://storage.example.com/upload") {
        return new Response(JSON.stringify({ storageId: "st_123" }));
      }

      return new Response(
        JSON.stringify({ manifest: {}, ids: {}, deployment: null }),
      );
    },
  });

  return { client: client, sent: sent };
}

test("a bundle past the inline threshold is uploaded and referenced by storage id", async (): Promise<void> => {
  const bundle = `export default () => new Response("${"x".repeat(10_000_001)}")`;
  const { client, sent } = recordingClient();

  await client.putManifest(manifestWithBundle(bundle), false);

  expect(sent.map((request): string => request.url)).toEqual([
    "https://convex.example.com/v1/account/projects/demo-app/stages/staging/manifest",
    "https://convex.example.com/v1/account/projects/demo-app/stages/staging/mcp-bundle-uploads",
    "https://storage.example.com/upload",
    "https://convex.example.com/v1/account/projects/demo-app/stages/staging/manifest",
  ]);
  expect(sent[2]?.body).toBe(bundle);
  const synced = JSON.parse(sent[3]!.body) as {
    manifest: {
      resources: Array<{ config: Record<string, unknown> }>;
    };
  };
  expect(synced.manifest.resources[0]?.config).toEqual({
    allowedTools: ["find"],
    bundleStorageId: "st_123",
    sha256: sha(bundle),
  });
});

test("a bundle the stage holds is left out, and only the ones the server refuses are sent again", async (): Promise<void> => {
  const bundle = "x".repeat(100_000);
  const manifest = {
    ...manifestWithBundle(bundle),
    resources: ["search", "files", "edited"].map(
      (name): CliManifest["resources"][number] => ({
        kind: "mcp",
        name: name,
        config: { bundle: bundle, sha256: sha(bundle) },
      }),
    ),
  };
  const sent: Array<string | string[]> = [];
  const client = new BroodsSyncClient({
    baseUrl: "https://convex.example.com",
    token: "tok",
    fetch: async (_input, init): Promise<Response> => {
      if (init?.method !== "PUT") {
        sent.push("GET");

        return Response.json({
          manifest: manifest,
          ids: {},
          heldMcpBundles: {
            search: sha(bundle),
            files: sha(bundle),
            edited: sha("before the edit"),
          },
        });
      }
      const { resources } = (
        JSON.parse(init.body as string) as { manifest: CliManifest }
      ).manifest;
      const whole = resources
        .filter((resource): boolean => "bundle" in (resource.config as object))
        .map((resource): string => resource.name);
      sent.push(whole);

      return whole.includes("files")
        ? Response.json({ manifest: manifest, ids: {} })
        : Response.json(
            {
              error: { message: "not held", code: "mcp_upload_required" },
              skills: [],
              mcp: ["files"],
            },
            { status: 409 },
          );
    },
  });

  await client.getManifest("demo-app", "staging");
  await client.putManifest(manifest, false);

  expect(sent).toEqual(["GET", ["edited"], ["files", "edited"]]);
});

test.each([
  ["held", `export default () => new Response("ok")`],
  ["over the inline limit", "x".repeat(10 * 1024 * 1024 + 1)],
])(
  "a bundle %s beside another connection is still sent, so the server can refuse the pair",
  async (_size, bundle): Promise<void> => {
    const resources = [
      { url: "https://mcp.example.com" },
      { sandbox: "machine" },
      { bundleStorageId: "st_123" },
    ].map((other, index): CliManifest["resources"][number] => ({
      kind: "mcp",
      name: `server-${index}`,
      config: { bundle: bundle, sha256: sha(bundle), ...other },
    }));
    const manifest = { ...manifestWithBundle(bundle), resources: resources };
    let synced = "";
    const client = new BroodsSyncClient({
      baseUrl: "https://convex.example.com",
      token: "tok",
      fetch: async (_input, init): Promise<Response> => {
        if (init?.method === "PUT") synced = init.body as string;

        return Response.json({
          manifest: manifest,
          ids: {},
          heldMcpBundles: Object.fromEntries(
            resources.map(({ name }): [string, string] => [name, sha(bundle)]),
          ),
        });
      },
    });

    await client.getManifest("demo-app", "staging");
    await client.putManifest(manifest, false);

    expect(JSON.parse(synced)).toMatchObject({ manifest: manifest });
  },
);

test("a server that does not say what it holds gets every bundle whole, once", async (): Promise<void> => {
  const manifest = manifestWithBundle("x".repeat(100_000));
  const { client, sent } = recordingClient();

  // What `deploy` reads first, so it costs the sync no read of its own.
  await client.handChanges("demo-app", "staging");
  await client.putManifest(manifest, false);

  expect(sent.map((request): string => request.method)).toEqual(["GET", "PUT"]);
  expect(JSON.parse(sent[1]!.body)).toMatchObject({ manifest: manifest });
});

test("a small bundle stays inline in one request", async (): Promise<void> => {
  const bundle = `export default () => new Response("ok")`;
  const { client, sent } = recordingClient();

  await client.putManifest(manifestWithBundle(bundle), false);

  expect(sent).toHaveLength(1);
  expect(sent[0]?.url).toBe(
    "https://convex.example.com/v1/account/projects/demo-app/stages/staging/manifest",
  );
  const synced = JSON.parse(sent[0]!.body) as {
    manifest: { resources: Array<{ config: Record<string, unknown> }> };
  };
  expect(synced.manifest.resources[0]?.config).toEqual({
    bundle: bundle,
    allowedTools: ["find"],
  });
});
