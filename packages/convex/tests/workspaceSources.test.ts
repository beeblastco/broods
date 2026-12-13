import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { normalizeWorkspaceConfig } from "../model/workspaceRules";
import { pullSource, type PulledFile } from "../model/workspaceSources";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const HTTP_SOURCE = {
  name: "site",
  kind: "http" as const,
  url: "https://files.example.com/site.tar.gz",
  folder: "mirror",
  everyMinutes: 60,
};

test("sources keep tokens as env refs, own their folders and need public https", () => {
  expect(
    normalizeWorkspaceConfig({
      sources: [
        { ...HTTP_SOURCE, everyMinutes: undefined, token: "${SITE_TOKEN}" },
        { name: "code", kind: "github", repo: "acme/app", folder: "code" },
      ],
    }).sources,
  ).toEqual([
    { ...HTTP_SOURCE, token: "${SITE_TOKEN}" },
    {
      name: "code",
      kind: "github",
      repo: "acme/app",
      folder: "code",
      everyMinutes: 60,
    },
  ]);
  const refused = (source: Record<string, unknown>): void => {
    expect(() => normalizeWorkspaceConfig({ sources: [source] })).toThrow();
  };
  refused({ ...HTTP_SOURCE, token: "sk-live-abc" });
  refused({ ...HTTP_SOURCE, url: "http://files.example.com/site.tar.gz" });
  refused({ ...HTTP_SOURCE, url: "https://10.0.0.5/site.tar.gz" });
  refused({ ...HTTP_SOURCE, folder: "/" });
  refused({ ...HTTP_SOURCE, everyMinutes: 1 });
  expect(() =>
    normalizeWorkspaceConfig({
      sources: [
        HTTP_SOURCE,
        { ...HTTP_SOURCE, name: "other", folder: "mirror/sub" },
      ],
    }),
  ).toThrow("share a name or a folder");
});

test("an http tar.gz arrives file by file, its ./ prefix and folders dropped", async () => {
  const archive = tarGz({
    "a.txt": "first\n",
    "deep/long-folder-name/b.txt": "second\n",
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async (): Promise<Response> =>
        new Response(archive.slice(), { headers: { ETag: '"v1"' } }),
    ),
  );

  const pull = await pullSource(HTTP_SOURCE, undefined, undefined);

  expect(pull.unchanged).toBe(false);
  if (pull.unchanged) return;
  expect(pull.etag).toBe('"v1"');
  expect(
    (await collect(pull.files)).map((file) => [
      file.path,
      new TextDecoder().decode(file.bytes),
    ]),
  ).toEqual(
    expect.arrayContaining([
      ["a.txt", "first\n"],
      ["deep/long-folder-name/b.txt", "second\n"],
    ]),
  );
});

test("the last ETag skips the download, and the token stays on the first host", async () => {
  const seen: Array<{
    url: string;
    auth: string | null;
    ifNoneMatch: string | null;
  }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      seen.push({
        url: url,
        auth: headers.get("authorization"),
        ifNoneMatch: headers.get("if-none-match"),
      });
      if (url.startsWith("https://files.example.com"))
        return new Response(null, {
          status: 302,
          headers: { Location: "https://cdn.example.net/site.tar.gz" },
        });

      return new Response(null, { status: 304 });
    }),
  );

  expect(await pullSource(HTTP_SOURCE, "secret", '"v1"')).toEqual({
    unchanged: true,
  });
  expect(seen).toEqual([
    { url: HTTP_SOURCE.url, auth: "Bearer secret", ifNoneMatch: '"v1"' },
    {
      url: "https://cdn.example.net/site.tar.gz",
      auth: null,
      ifNoneMatch: '"v1"',
    },
  ]);
});

test("a redirect to a private address is refused", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async (): Promise<Response> =>
        new Response(null, {
          status: 302,
          headers: { Location: "http://169.254.169.254/latest/meta-data" },
        }),
    ),
  );

  await expect(pullSource(HTTP_SOURCE, undefined, undefined)).rejects.toThrow(
    "A source URL",
  );
});

test("a GitHub repo at the commit it synced last is not downloaded again", async () => {
  const fetch = vi.fn(async (): Promise<Response> => new Response("abc123\n"));
  vi.stubGlobal("fetch", fetch);

  const pull = await pullSource(
    {
      name: "code",
      kind: "github",
      repo: "acme/app",
      folder: "code",
      everyMinutes: 60,
    },
    undefined,
    "abc123",
  );

  expect(pull).toEqual({ unchanged: true });
  expect(fetch).toHaveBeenCalledTimes(1);
});

async function collect(
  files: AsyncIterable<PulledFile>,
): Promise<PulledFile[]> {
  const out: PulledFile[] = [];
  for await (const file of files) out.push(file);

  return out;
}

function tarGz(files: Record<string, string>): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), "sources-test-"));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, "src", path)), { recursive: true });
      writeFileSync(join(dir, "src", path), text);
    }
    execFileSync("tar", [
      "-czf",
      join(dir, "a.tar.gz"),
      "-C",
      join(dir, "src"),
      ".",
    ]);

    return new Uint8Array(readFileSync(join(dir, "a.tar.gz")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
