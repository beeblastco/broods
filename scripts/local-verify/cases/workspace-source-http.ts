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

import { BroodsAccountApiError } from "../../../packages/broods/src/account.ts";
import { assertStep, pollUntil, type VerifyContext } from "../harness.ts";

const SYNCED_WITHIN_MS = 20_000;

// BR-41: a workspace with an http archive source shows its files after a sync, mirrors the
// source's next version, skips an unchanged one, and sends a token only from an env ref.
export async function workspaceSourceHttp(
  context: VerifyContext,
): Promise<void> {
  const account = context.account;
  const token = `source-${context.runId}`;
  const tokenName = `SOURCE_TOKEN_${context.runId.replace(/\W/g, "_").toUpperCase()}`;
  await account.setEnvVar(tokenName, token);
  const site = archiveServer(context.identityProviderPort, token);
  site.serve("v1", { "a.txt": "first\n", "sub/b.txt": "dropped later\n" });
  const config = {
    storage: { provider: "s3" as const },
    sources: [
      {
        name: "site",
        kind: "http" as const,
        url: `http://host.docker.internal:${site.port}/site.tar.gz`,
        folder: "mirror",
        everyMinutes: 5,
        token: `\${${tokenName}}`,
      },
    ],
  };
  const { workspaceId } = await account.createWorkspace({
    name: `source-${context.runId}`,
    config: config,
  });
  const paths = async (): Promise<string[]> =>
    (await account.listWorkspaceFiles(workspaceId))
      .filter((file) => !file.isFolder)
      .map((file) => file.path)
      .sort();
  const read = async (path: string): Promise<string> =>
    (await (await account.readWorkspaceFile(workspaceId, path))?.text()) ?? "";
  const waitFor = async (
    step: string,
    ok: () => Promise<boolean>,
  ): Promise<void> => {
    const found = await context.measure(step, () =>
      pollUntil(
        {
          initialIntervalMs: 250,
          maxIntervalMs: 1000,
          timeoutMs: SYNCED_WITHIN_MS,
        },
        async (): Promise<true | null> => ((await ok()) ? true : null),
      ),
    );
    assertStep(step, found === true, JSON.stringify(await paths()));
  };
  try {
    await waitFor(
      "the archive's files appear in the source's folder",
      async () => (await paths()).join() === "mirror/a.txt,mirror/sub/b.txt",
    );
    const status = (await account.getWorkspace(workspaceId))?.sources?.[0];
    assertStep(
      "the workspace reports the sync, and the token came from the env ref",
      (await read("mirror/a.txt")) === "first\n" &&
        status?.files === 2 &&
        site.authorized &&
        JSON.stringify(
          (await account.getWorkspace(workspaceId))?.config,
        ).includes(`\${${tokenName}}`),
      JSON.stringify(status),
    );

    await account.writeWorkspaceFile(
      workspaceId,
      "notes.md",
      "outside the source\n",
    );
    site.serve("v2", { "a.txt": "second\n", "c.txt": "new\n" });
    await account.updateWorkspace(workspaceId, { config: config });
    await waitFor(
      "the folder mirrors the next version: changed, added and dropped",
      async () =>
        (await paths()).join() === "mirror/a.txt,mirror/c.txt,notes.md" &&
        (await read("mirror/a.txt")) === "second\n",
    );

    const before = site.unchanged;
    await account.updateWorkspace(workspaceId, { config: config });
    await waitFor(
      "an unchanged source answers 304 and nothing is written",
      async () => site.unchanged > before,
    );

    const literal = await account
      .createWorkspace({
        name: `source-literal-${context.runId}`,
        config: {
          ...config,
          sources: [{ ...config.sources[0]!, token: "sk-live-secret" }],
        },
      })
      .catch((error: unknown) => error);
    assertStep(
      "a token that is not an env ref is refused",
      literal instanceof BroodsAccountApiError && literal.status === 400,
      String(literal),
    );
  } finally {
    await site.stop();
    await account.deleteWorkspace(workspaceId, { purge: true });
    await account.deleteEnvVar(tokenName);
  }
}

// Serves the current version as a tar.gz with its ETag, at a port the backend can reach.
function archiveServer(
  port: number,
  token: string,
): {
  port: number;
  authorized: boolean;
  unchanged: number;
  serve: (version: string, files: Record<string, string>) => void;
  stop: () => Promise<void>;
} {
  let current = { version: "", archive: new Uint8Array() };
  const state = {
    port: port,
    authorized: false,
    unchanged: 0,
    serve: (version: string, files: Record<string, string>): void => {
      current = { version: version, archive: tarGz(files) };
    },
    stop: async (): Promise<void> => {
      await server.stop(true);
    },
  };
  const server = Bun.serve({
    port: port,
    hostname: "0.0.0.0",
    fetch: (request: Request): Response => {
      if (request.headers.get("authorization") !== `Bearer ${token}`)
        return new Response("unauthorized", { status: 401 });
      state.authorized = true;
      const etag = `"${current.version}"`;
      if (request.headers.get("if-none-match") === etag) {
        state.unchanged += 1;

        return new Response(null, { status: 304 });
      }

      return new Response(current.archive.slice(), { headers: { ETag: etag } });
    },
  });

  return state;
}

function tarGz(files: Record<string, string>): Uint8Array<ArrayBuffer> {
  const dir = mkdtempSync(join(tmpdir(), "broods-source-"));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, "src", path)), { recursive: true });
      writeFileSync(join(dir, "src", path), text);
    }
    execFileSync("tar", [
      "-czf",
      join(dir, "site.tar.gz"),
      "-C",
      join(dir, "src"),
      ".",
    ]);

    return new Uint8Array(readFileSync(join(dir, "site.tar.gz")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
