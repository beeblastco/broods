// Re-cuts patches/ for the adapters in ADAPTERS: `bun build --compile` does not embed the v1
// `new URL("./bridge/...")` assets, and two adapters need a fix. Run after bumping one, then
// `bun install` and `bun run format`.

import { $ } from "bun";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const ADAPTERS = [
  "@ai-sdk/harness-claude-code",
  "@ai-sdk/harness-deepagents",
  "@ai-sdk/harness-opencode",
];
// `pipe` does not forward errors, and a stream error nobody listens to ends the whole process.
const CLAUDE_CODE_OUTPUT_FIX: [string, string][] = [
  [
    "\t\tthis.source = source;\n",
    '\t\tthis.source = source;\n\t\tsource.on("error", (error) => {\n\t\t\tthis.kill();\n\t\t\tthis.fail(error);\n\t\t});\n',
  ],
];
// Deep Agents stores messages as deltas on every checkpoint, and the bridge keeps only the last
// one, so each turn forgot the chat. These keep all of them, in memory and in the saved file.
const DEEPAGENTS_MEMORY_FIX: [string, string][] = [
  [
    "function pruneMemorySaver({ saver }) {\n",
    "function pruneMemorySaver({ saver }) {\n\treturn;\n",
  ],
  [
    "\t\t\t\tconst checkpointId = getLatestCheckpointId(checkpoints);\n\t\t\t\tif (checkpointId === void 0) continue;\n",
    "\t\t\t\tfor (const checkpointId of Object.keys(checkpoints)) {\n",
  ],
  [
    "const [checkpoint, metadata] = checkpoints[checkpointId];",
    "const [checkpoint, metadata, parentId] = checkpoints[checkpointId];",
  ],
  [
    '\t\t\t\t\tencodeBytes(metadata),\n\t\t\t\t\t""\n\t\t\t\t].join("\t"));\n',
    '\t\t\t\t\tencodeBytes(metadata),\n\t\t\t\t\tparentId === void 0 ? "" : encodeString(parentId)\n\t\t\t\t].join("\t"));\n\t\t\t\t}\n',
  ],
];
const BRIDGE_ASSET = /new URL\("\.\/bridge\/([^"]+)", import\.meta\.url\)/g;

interface PackageJson {
  dependencies: Record<string, string>;
  patchedDependencies?: Record<string, string>;
}

const core: PackageJson = await Bun.file(
  join(ROOT, "apps/core/package.json"),
).json();
const root: PackageJson = await Bun.file(join(ROOT, "package.json")).json();
const patched: Record<string, string> = {};
for (const [key, path] of Object.entries(root.patchedDependencies ?? {})) {
  if (!ADAPTERS.some((name) => key.startsWith(`${name}@`))) patched[key] = path;
}
for (const name of ADAPTERS) {
  const version = core.dependencies[name];
  if (!version) throw new Error(`apps/core does not depend on ${name}`);
  const path = `patches/${name.replaceAll("/", "%2F")}@${version}.patch`;
  await Bun.write(join(ROOT, path), await adapterPatch(name, version));
  patched[`${name}@${version}`] = path;
  console.log(`${name}@${version}: ${path}`);
}
for (const file of await readdir(join(ROOT, "patches"))) {
  if (
    file.endsWith(".patch") &&
    !Object.values(patched).includes(`patches/${file}`)
  ) {
    await rm(join(ROOT, "patches", file));
  }
}
root.patchedDependencies = patched;
await Bun.write(
  join(ROOT, "package.json"),
  `${JSON.stringify(root, null, 2)}\n`,
);

async function adapterPatch(name: string, version: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "harness-bridge-"));
  try {
    await $`npm pack --silent ${name}@${version} && tar -xzf *.tgz`
      .cwd(dir)
      .quiet();
    const pkg = join(dir, "package");
    await $`git init -q && git add -A && git -c user.name=patch -c user.email=patch@localhost commit -qm pristine`
      .cwd(pkg)
      .quiet();
    const index = join(pkg, "dist/index.js");
    const source = await Bun.file(index).text();
    await Bun.write(
      index,
      name === "@ai-sdk/harness-claude-code"
        ? applyFixes(source, CLAUDE_CODE_OUTPUT_FIX)
        : embedBridgeAssets(source),
    );
    if (name === "@ai-sdk/harness-deepagents") {
      const bridge = join(pkg, "dist/bridge/index.mjs");
      await Bun.write(
        bridge,
        applyFixes(await Bun.file(bridge).text(), DEEPAGENTS_MEMORY_FIX),
      );
    }
    const diff = await $`git add -A && git diff --cached --full-index`
      .cwd(pkg)
      .quiet();

    return diff.stdout.toString();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function applyFixes(source: string, fixes: [string, string][]): string {
  return fixes.reduce((text, [from, to]): string => {
    if (!text.includes(from)) throw new Error(`the adapter changed: ${from}`);

    return text.replace(from, () => to);
  }, source);
}

function embedBridgeAssets(source: string): string {
  const imports: string[] = [];
  const rewritten = source.replace(BRIDGE_ASSET, (_match, file: string) => {
    const binding = `bridgeAsset${imports.length}`;
    imports.push(
      `import ${binding} from "./bridge/${file}" with { type: "file" };`,
    );

    return binding;
  });
  if (imports.length === 0) throw new Error("no bridge assets to embed");

  return `${imports.join("\n")}\n${rewritten}`;
}
