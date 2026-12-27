import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { cliFetch } from "../sync.ts";
import packageJson from "../../package.json" with { type: "json" };

const API_URL = "https://api.github.com/repos/beeblastco/broods/git/trees";
const RAW_URL = "https://raw.githubusercontent.com/beeblastco/broods";
// A demo is copied as it was when this CLI version was released, so it always fits its SDK.
const REF = `broods-v${packageJson.version}`;
const DEMOS_PATH = "packages/demos";
const EXAMPLE_NAME = /^[a-z][a-z0-9-]*$/;
// Locks the repo's own SDK build, which the copy replaces with the published one.
const LOCKFILE = "bun.lock";
// One reference of every demo's settings, kept beside the demos.
const ENV_REFERENCE = ".env.example";

export interface CopiedExample {
  files: string[];
  /** Names of the demo's own package.json scripts. */
  scripts: string[];
}

interface GitEntry {
  path: string;
  type: "blob" | "commit" | "tree";
}

interface GitTree {
  tree: GitEntry[];
}

interface PackageJson {
  dependencies: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts: Record<string, string>;
}

interface TsConfig {
  compilerOptions?: Record<string, unknown>;
  extends?: string;
}

/** Copies one demo into `<cwd>/<name>`. Nothing is written unless every file was read. */
export async function copyExample(options: {
  cwd: string;
  name: string;
  force: boolean;
}): Promise<CopiedExample> {
  const { cwd, name, force } = options;
  const target = join(cwd, name);
  const listed = EXAMPLE_NAME.test(name)
    ? await githubTree(`${DEMOS_PATH}/${name}`)
    : null;
  if (!listed) {
    throw new Error(
      `No example ${name} in broods ${packageJson.version}. Pick one of: ${(await exampleNames()).join(", ")}`,
    );
  }
  if (existsSync(target) && !force) {
    throw new Error(`${name}/ already exists. Pass --force to overwrite it.`);
  }
  const paths = listed.tree
    .filter(
      (entry): boolean => entry.type === "blob" && entry.path !== LOCKFILE,
    )
    .map((entry): string => entry.path);
  const [manifest, settings, ...files] = await Promise.all([
    rawFile(`${DEMOS_PATH}/${name}/package.json`),
    rawFile(`${DEMOS_PATH}/${ENV_REFERENCE}`),
    ...paths.map(async (path): Promise<[string, string]> => [
      path,
      await standalone(path, await rawFile(`${DEMOS_PATH}/${name}/${path}`)),
    ]),
  ]);
  files.push([ENV_REFERENCE, settings]);
  if (!paths.includes(".gitignore"))
    files.push([".gitignore", "node_modules\n"]);
  for (const [path, content] of files) {
    await mkdir(dirname(join(target, path)), { recursive: true });
    await writeFile(join(target, path), content);
  }

  return {
    files: files.map(([path]): string => path),
    scripts: Object.keys((JSON.parse(manifest) as PackageJson).scripts),
  };
}

export async function exampleNames(): Promise<string[]> {
  const demos = await githubTree(DEMOS_PATH);
  if (!demos) throw new Error(`GitHub has no release tag ${REF}`);

  return demos.tree
    .filter((entry): boolean => entry.path.endsWith("/package.json"))
    .map((entry): string => dirname(entry.path));
}

// Null when the release has no such folder.
async function githubTree(folder: string): Promise<GitTree | null> {
  const response = await cliFetch(
    `${API_URL}/${encodeURIComponent(`${REF}:${folder}`)}?recursive=1`,
    {},
  );
  if (response.status === 404) return null;
  if (!response.ok) throw await githubError(response);

  return (await response.json()) as GitTree;
}

async function rawFile(path: string): Promise<string> {
  const response = await cliFetch(`${RAW_URL}/${REF}/${path}`, {});
  if (!response.ok) throw await githubError(response);

  return response.text();
}

async function githubError(response: Response): Promise<Error> {
  return new Error(
    `GitHub answered ${response.status}: ${(await response.text()).slice(0, 200)}`,
  );
}

// In the repo a demo takes the SDK, TypeScript and the base tsconfig from the root.
async function standalone(path: string, content: string): Promise<string> {
  if (path === "package.json") {
    const manifest = JSON.parse(content) as PackageJson;
    manifest.dependencies.broods = `^${packageJson.version}`;
    manifest.devDependencies = {
      typescript: packageJson.devDependencies.typescript,
      ...manifest.devDependencies,
    };

    return `${JSON.stringify(manifest, null, 2)}\n`;
  }
  if (path === "tsconfig.json") {
    const { extends: base, ...config } = JSON.parse(content) as TsConfig;
    if (!base) return content;
    const root = JSON.parse(await rawFile("tsconfig.base.json")) as TsConfig;
    const options = { ...root.compilerOptions, ...config.compilerOptions };

    return `${JSON.stringify({ ...config, compilerOptions: options }, null, 2)}\n`;
  }

  return content;
}
