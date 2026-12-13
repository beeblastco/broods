import { chmod, readFile, rm, writeFile } from "node:fs/promises";

await rm("dist", { recursive: true, force: true });
await rm(".dts-temp", { recursive: true, force: true });

const shared: Partial<Bun.BuildConfig> = {
  target: "node",
  loader: { ".md": "text", ".sh": "text", ".swift": "text" },
  minify: true,
  sourcemap: "none",
  // Not bundled: the MCP client alone would double the CLI, and `ai` is the project's peer.
  // `@ai-sdk/tui` stays bundled: its exact `ai` pin would install a second copy.
  external: ["esbuild", "@modelcontextprotocol/client", "ai"],
};
const builds = [
  await Bun.build({
    ...shared,
    entrypoints: [
      "src/index.ts",
      "src/account.ts",
      "src/mcp-tools.ts",
      "src/tools.ts",
      "src/cli/index.ts",
    ],
    outdir: "dist",
    format: "esm",
    splitting: true,
  }),
  // For `require("broods")`; the CLI stays ESM.
  await Bun.build({
    ...shared,
    entrypoints: [
      "src/index.ts",
      "src/account.ts",
      "src/mcp-tools.ts",
      "src/tools.ts",
    ],
    outdir: "dist/cjs",
    format: "cjs",
    naming: "[name].cjs",
  }),
];

for (const result of builds) {
  if (result.success) continue;
  for (const log of result.logs) {
    console.error(log.message);
  }
  process.exit(1);
}

const cliPath = "dist/cli/index.js";
const cliSource = await readFile(cliPath, "utf8");
if (!cliSource.startsWith("#!")) {
  await writeFile(cliPath, `#!/usr/bin/env node\n${cliSource}`, "utf8");
}
await chmod(cliPath, 0o755);
