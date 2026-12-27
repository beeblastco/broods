import { dts } from "rollup-plugin-dts";

// The public types infer from Convex validators, and users do not have `convex` installed.
const options = {
  includeExternal: ["convex"],
  tsconfig: "./tsconfig.dts.json",
};

export default ["index", "mcp-tools", "account"].map((name) => ({
  input: `src/${name}.ts`,
  output: { file: `dist/${name}.d.ts`, format: "es" },
  plugins: [dts(options)],
}));
