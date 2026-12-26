import { dts } from "rollup-plugin-dts";

// The public types infer from Convex validators, and users do not have `convex` installed.
const options = {
  includeExternal: ["convex"],
  tsconfig: "./tsconfig.dts.json",
};

export default [
  {
    input: "src/index.ts",
    output: {
      file: "dist/index.d.ts",
      format: "es",
    },
    plugins: [dts(options)],
  },
  {
    input: "src/mcp-tools.ts",
    output: {
      file: "dist/mcp-tools.d.ts",
      format: "es",
    },
    plugins: [dts(options)],
  },
  {
    input: "src/account.ts",
    output: {
      file: "dist/account.d.ts",
      format: "es",
    },
    plugins: [dts(options)],
  },
];
