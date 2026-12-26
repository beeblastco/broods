// Runs after `next build`: an MCP server must bundle from the files the image ships.
import { build } from "esbuild";
import { resolve } from "node:path";
import { MCP_BUNDLE_PACKAGES } from "./app/lib/mcpBundlePackages";

const STANDALONE = ".next/standalone/";

const { metafile } = await build({
  stdin: {
    contents: MCP_BUNDLE_PACKAGES.map(
      (name) => `export * from "${name}";`,
    ).join("\n"),
    resolveDir: resolve(STANDALONE, "apps/dashboard"),
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  metafile: true,
});
// Inside the repo, a missing package resolves from the parent node_modules.
const missing = Object.keys(metafile.inputs).filter(
  (input) => input !== "<stdin>" && !input.startsWith(STANDALONE),
);
if (missing.length > 0) {
  throw new Error(
    `${STANDALONE} lacks ${missing.length} files that MCP servers import, such as ${missing[0]}. Add them to outputFileTracingIncludes in next.config.ts.`,
  );
}
