// Same esbuild flags as the CLI's deploy bundle. AuthKit's proxy gates this path.
import { limitEsbuild } from "@/app/lib/limitEsbuild";
import { MCP_BUNDLE_PACKAGES } from "@/app/lib/mcpBundlePackages";
import { currentSession, selfHosted } from "@/app/lib/selfHostSession";
import { withAuth } from "@workos-inc/authkit-nextjs";
import type { BuildFailure, Plugin } from "esbuild";
import { builtinModules } from "node:module";

const BUILD_TIMEOUT_MS = 10_000;
// Running and waiting, over all users.
const MAX_BUILDS = 5;
const MAX_SOURCE_BYTES = 32 * 1024;
const MAX_REPORTED_ERRORS = 10;
// A server with every allowed package takes under 2 MiB. JSON can make a bundle six times larger.
const MAX_ANSWER_LENGTH = 4 * 1024 * 1024;
// JSON escapes one source byte into six at most.
const MAX_BODY_BYTES = 6 * MAX_SOURCE_BYTES + 1024;
const ALLOWED_PACKAGES = new Set(MCP_BUNDLE_PACKAGES);
const NODE_BUILTINS = new Set(builtinModules);
const SOURCE_FILE = "mcp-server.ts";
const SOURCE_NAMESPACE = "source";
// How esbuild names the submitted source in its metafile and messages.
const SOURCE_INPUT = `${SOURCE_NAMESPACE}:${SOURCE_FILE}`;
const TIMED_OUT = new Error("MCP server took too long to build");
const TOO_COMPLEX =
  "MCP server is too complex to build here, simplify the code or deploy it with broods deploy";
const TOO_LARGE = `sourceCode must be at most ${MAX_SOURCE_BYTES} bytes, deploy a larger server with broods deploy`;
const IMPORT_RULE = `hosted MCP source may import ${[...ALLOWED_PACKAGES].join(", ")} and node builtins`;

limitEsbuild(process.cwd());

// Users with a build running or waiting. Builds run one at a time, in order.
const building = new Set<string>();
let lastBuild: Promise<unknown> = Promise.resolve();

// Default resolution would inline any file the server can read; imports from inside
// node_modules stay open so allowed packages reach their own deps.
const importAllowlist = (sourceCode: string): Plugin => ({
  name: "import-allowlist",
  setup: function (builder): void {
    builder.onLoad({ filter: /.*/, namespace: SOURCE_NAMESPACE }, () => ({
      contents: sourceCode,
      loader: "ts",
      // No such folder, so a computed path fails at once.
      resolveDir: "/-".repeat(sourceCode.length / 3),
    }));
    // Only packages load from disk.
    builder.onLoad({ filter: /.*/, namespace: "file" }, (args) =>
      args.path.includes("/node_modules/")
        ? null
        : { contents: "", loader: "empty" },
    );
    builder.onResolve({ filter: /.*/ }, (args) => {
      if (args.kind === "entry-point") {
        return { path: args.path, namespace: SOURCE_NAMESPACE };
      }
      if (args.namespace !== SOURCE_NAMESPACE) return null;
      const bare = args.path.replace(/^node:/, "");
      // "zod/../../secret" would escape node_modules and inline server files.
      const traverses =
        args.path.includes("\\") ||
        args.path
          .split("/")
          .some((segment) => segment === "." || segment === "..");
      if (
        !traverses &&
        (NODE_BUILTINS.has(bare) ||
          ALLOWED_PACKAGES.has(packageRoot(args.path)))
      ) {
        return builder.resolve(args.path, {
          kind: args.kind,
          resolveDir: process.cwd(),
        });
      }

      return {
        errors: [
          {
            text: `import "${args.path}" is not allowed here: ${IMPORT_RULE}`,
          },
        ],
      };
    });
  },
});

export async function POST(request: Request): Promise<Response> {
  const mediaType = request.headers.get("content-type")?.split(";")[0];
  if (mediaType?.trim().toLowerCase() !== "application/json") {
    return Response.json(
      { error: "Content-Type must be application/json" },
      { status: 415 },
    );
  }

  const session = selfHosted ? await currentSession() : await withAuth();
  const userId = session?.user?.id;
  if (!userId) {
    return Response.json({ error: "Not signed in" }, { status: 401 });
  }

  const body = await readBody(request);
  if (body === null) {
    return Response.json({ error: TOO_LARGE }, { status: 413 });
  }
  let sourceCode: unknown;
  try {
    sourceCode = (JSON.parse(body) as { sourceCode?: unknown }).sourceCode;
  } catch {
    return Response.json({ error: "Body must be JSON" }, { status: 400 });
  }
  if (typeof sourceCode !== "string" || !sourceCode.trim()) {
    return Response.json(
      { error: "sourceCode must be a non-empty string" },
      { status: 400 },
    );
  }
  if (Buffer.byteLength(sourceCode) > MAX_SOURCE_BYTES) {
    return Response.json({ error: TOO_LARGE }, { status: 413 });
  }
  if (building.has(userId) || building.size >= MAX_BUILDS) {
    return Response.json(
      { error: "The bundler is busy, try again in a moment" },
      { status: 429 },
    );
  }

  building.add(userId);
  const source = sourceCode;
  const answer = lastBuild
    .then(() =>
      request.signal.aborted
        ? new Response(null, { status: 499 })
        : bundle(source),
    )
    .finally(() => building.delete(userId));
  lastBuild = answer.catch(() => undefined);

  return answer;
}

async function bundle(sourceCode: string): Promise<Response> {
  // Lazy: esbuild reads the path of its program once, on load.
  const { build, stop } = await import("esbuild");
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(timeout.reject, BUILD_TIMEOUT_MS, TIMED_OUT);
  try {
    const result = await Promise.race([
      build({
        entryPoints: [SOURCE_FILE],
        bundle: true,
        platform: "node",
        format: "esm",
        minify: false,
        write: false,
        logLevel: "silent",
        metafile: true,
        plugins: [importAllowlist(sourceCode)],
      }),
      timeout.promise,
    ]).finally(async () => {
      clearTimeout(timer);
      // The limits count per process, so each build gets a fresh one.
      await stop();
    });
    // esbuild records a computed path as an external import with a `*` in it.
    const { imports } = result.metafile.inputs[SOURCE_INPUT]!;
    if (imports.some(({ external, path }) => external && path.includes("*"))) {
      return Response.json(
        {
          error: `MCP server failed to build: import paths must be literal, ${IMPORT_RULE}`,
        },
        { status: 422 },
      );
    }
    if (result.outputFiles.length !== 1) {
      return Response.json(
        { error: "Build produced no output" },
        { status: 422 },
      );
    }

    const answer = JSON.stringify({ bundle: result.outputFiles[0]!.text });
    if (answer.length > MAX_ANSWER_LENGTH) {
      return Response.json({ error: TOO_COMPLEX }, { status: 422 });
    }

    return new Response(answer, {
      headers: { "content-type": "application/json" },
    });
  } catch (error) {
    if (error === TIMED_OUT) {
      return Response.json({ error: TIMED_OUT.message }, { status: 504 });
    }
    if (!isBuildFailure(error)) {
      console.error("MCP bundler stopped", error);

      return Response.json({ error: TOO_COMPLEX }, { status: 422 });
    }
    // Messages located outside the submitted source can carry server paths.
    const details = error.errors
      .flatMap((entry) =>
        entry.location?.file === SOURCE_INPUT
          ? [`${entry.location.line}:${entry.location.column} ${entry.text}`]
          : [],
      )
      .slice(0, MAX_REPORTED_ERRORS)
      .join("; ");

    return Response.json(
      {
        error: details
          ? `MCP server failed to build: ${details}`
          : "MCP server failed to build",
      },
      { status: 422 },
    );
  }
}

async function readBody(request: Request): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString();
}

function isBuildFailure(error: unknown): error is BuildFailure {
  return (
    error instanceof Error && Array.isArray((error as BuildFailure).errors)
  );
}

function packageRoot(specifier: string): string {
  return specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : specifier.split("/")[0]!;
}
