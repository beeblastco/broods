// Runs after `next build`: an MCP server must bundle from the files the image ships.
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { limitEsbuild } from "./app/lib/limitEsbuild";
import { MCP_BUNDLE_PACKAGES } from "./app/lib/mcpBundlePackages";

const STANDALONE = ".next/standalone/";
const DASHBOARD = resolve(STANDALONE, "apps/dashboard");
const BUILD_TIMEOUT_MS = 60_000;

limitEsbuild(DASHBOARD);
const program = process.env.MCP_ESBUILD;
if (
  program &&
  !realpathSync(program).startsWith(`${realpathSync(STANDALONE)}/`)
) {
  throw new Error(
    `${STANDALONE} lacks esbuild, which bundles MCP servers. Add it to outputFileTracingIncludes in next.config.ts.`,
  );
}
// Lazy: esbuild reads the path of its program once, on load.
const { build, stop } = await import("esbuild");

const timer = setTimeout(() => {
  throw new Error(`esbuild gave no answer in ${BUILD_TIMEOUT_MS / 1000} s`);
}, BUILD_TIMEOUT_MS);
const { metafile } = await build({
  stdin: {
    contents: MCP_BUNDLE_PACKAGES.map(
      (name) => `export * from "${name}";`,
    ).join("\n"),
    resolveDir: DASHBOARD,
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  metafile: true,
});
clearTimeout(timer);
await stop();
// Inside the repo, a missing package resolves from the parent node_modules.
const missing = Object.keys(metafile.inputs).filter(
  (input) => input !== "<stdin>" && !input.startsWith(STANDALONE),
);
if (missing.length > 0) {
  throw new Error(
    `${STANDALONE} lacks ${missing.length} files that MCP servers import, such as ${missing[0]}. Add them to outputFileTracingIncludes in next.config.ts.`,
  );
}
