import { createRequire } from "node:module";
import { join } from "node:path";

/** Call before the first import of esbuild: starts it with the limits in `esbuild-limited.sh`. */
export function limitEsbuild(dashboardFolder: string): void {
  // No sh to run the script with.
  if (process.platform === "win32") return;
  const dashboard = createRequire(join(dashboardFolder, "package.json"));
  process.env.MCP_ESBUILD = createRequire(dashboard.resolve("esbuild")).resolve(
    `@esbuild/${process.platform}-${process.arch}/bin/esbuild`,
  );
  process.env.ESBUILD_BINARY_PATH = join(dashboardFolder, "esbuild-limited.sh");
}
