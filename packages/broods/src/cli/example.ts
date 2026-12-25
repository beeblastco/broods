import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { cliFetch } from "../sync.ts";

const API_URL = "https://api.github.com/repos/beeblastco/broods/git/trees";
const RAW_URL = "https://raw.githubusercontent.com/beeblastco/broods";
const DEMOS_PATH = "packages/demos";
const EXAMPLE_NAME = /^[a-z][a-z0-9-]*$/;
// Locks the repo's own SDK build, which the copy replaces with the published one.
const LOCKFILE = "bun.lock";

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
  scripts: Record<string, string>;
}

interface TsConfig {
  compilerOptions?: Record<string, unknown>;
  extends?: string;
}

/**
 * Copies one demo into `<cwd>/<name>`, as it was when this CLI version was released, and makes it
 * run outside the repo. Nothing is written unless every file was read.
 */
export async function copyExample(options: {
  cwd: string;
  name: string | undefined;
  version: string;
  force: boolean;
}): Promise<CopiedExample> {
  const { cwd, name, version, force } = options;
  const ref = `broods-v${version}`;
  if (!name || !EXAMPLE_NAME.test(name)) {
    throw new Error(`Pick an example: ${await exampleNames(ref)}`);
  }
  const target = join(cwd, name);
  if (existsSync(target) && !force) {
    throw new Error(`${name}/ already exists. Pass --force to overwrite it.`);
  }
  const listed = await githubTree(`${ref}:${DEMOS_PATH}/${name}`);
  if (!listed) {
    throw new Error(
      `No example ${name} in broods ${version}. Pick one of: ${await exampleNames(ref)}`,
    );
  }
  const paths = listed.tree
    .filter(
      (entry): boolean => entry.type === "blob" && entry.path !== LOCKFILE,
    )
    .map((entry): string => entry.path);
  const files = await Promise.all(
    paths.map(async (path): Promise<[string, string]> => [
      path,
      await standalone(
        path,
        await rawFile(ref, `${DEMOS_PATH}/${name}/${path}`),
        { ref: ref, version: version },
      ),
    ]),
  );
  for (const [path, content] of files) {
    await mkdir(dirname(join(target, path)), { recursive: true });
    await writeFile(join(target, path), content);
  }

  const manifest = files.find(([path]): boolean => path === "package.json");
  if (!manifest) throw new Error(`Example ${name} has no package.json`);

  return {
    files: paths,
    scripts: Object.keys((JSON.parse(manifest[1]) as PackageJson).scripts),
  };
}

async function exampleNames(ref: string): Promise<string> {
  const demos = await githubTree(`${ref}:${DEMOS_PATH}`);
  if (!demos) throw new Error(`GitHub has no release tag ${ref}`);

  return demos.tree
    .filter((entry): boolean => entry.path.endsWith("/package.json"))
    .map((entry): string => dirname(entry.path))
    .join(", ");
}

// Null when the release has no such folder.
async function githubTree(tree: string): Promise<GitTree | null> {
  const response = await cliFetch(
    `${API_URL}/${encodeURIComponent(tree)}?recursive=1`,
    {},
  );
  if (response.status === 404) return null;
  if (!response.ok) throw await githubError(response);

  return (await response.json()) as GitTree;
}

async function rawFile(ref: string, path: string): Promise<string> {
  const response = await cliFetch(`${RAW_URL}/${ref}/${path}`, {});
  if (!response.ok) throw await githubError(response);

  return response.text();
}

async function githubError(response: Response): Promise<Error> {
  return new Error(
    `GitHub answered ${response.status}: ${(await response.text()).slice(0, 200)}`,
  );
}

// In the repo a demo links the SDK by path and extends the root tsconfig; a copy has neither.
async function standalone(
  path: string,
  content: string,
  release: { ref: string; version: string },
): Promise<string> {
  if (path === "package.json") {
    const manifest = JSON.parse(content) as PackageJson;
    manifest.dependencies.broods = `^${release.version}`;

    return `${JSON.stringify(manifest, null, 2)}\n`;
  }
  if (path === "tsconfig.json") {
    const { extends: base, ...config } = JSON.parse(content) as TsConfig;
    if (!base) return content;
    const root = JSON.parse(
      await rawFile(release.ref, "tsconfig.base.json"),
    ) as TsConfig;

    return `${JSON.stringify(
      {
        ...config,
        compilerOptions: { ...root.compilerOptions, ...config.compilerOptions },
      },
      null,
      2,
    )}\n`;
  }

  return content;
}
