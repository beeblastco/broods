import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "file-system-preflight.sh");
const SERVER = { FILE_SYSTEM_URL: "http://fs", FILE_SYSTEM_ADMIN_SECRET: "s" };
const OLD_BUCKET = { LEGACY_WORKSPACE_BUCKET: "platform-files" };
let bin: string;

// A `bunx convex` that answers as the CLI does: what it does not find goes to stderr, with exit 0.
beforeEach(async (): Promise<void> => {
  bin = await mkdtemp(join(tmpdir(), "file-system-preflight-"));
  const path = join(bin, "bunx");
  await writeFile(
    path,
    `#!/usr/bin/env bash
[ -z "$FAIL" ] || exit 1
case "$2" in
  data) printf %s "$ROWS" ;;
  run) printf %s "$PROBE" >&2; exit 1 ;;
  env) value="HAS_$4"; printf %s "\${!value}" ;;
esac
`,
  );
  await chmod(path, 0o755);
});

afterEach(async (): Promise<void> => {
  await rm(bin, { recursive: true });
});

test.each([
  ["a deployment with no workspace", "", "", {}, []],
  [
    "the cutover with every setting",
    "{}",
    "",
    { ...SERVER, ...OLD_BUCKET },
    [],
  ],
  [
    "the cutover with none",
    "{}",
    "",
    {},
    [...Object.keys(SERVER), "LEGACY_WORKSPACE_BUCKET"],
  ],
  [
    "the cutover without the old bucket",
    "{}",
    "",
    SERVER,
    ["LEGACY_WORKSPACE_BUCKET"],
  ],
  [
    "a later push, the old bucket unset",
    "{}",
    "ArgumentValidationError: Object is missing a field",
    SERVER,
    [],
  ],
])("%s", async (_name, rows, probe, settings, missing) => {
  const { exitCode, stderr } = await preflight({
    ROWS: rows,
    PROBE: probe,
    ...Object.fromEntries(
      Object.entries(settings).map(([name, value]) => [`HAS_${name}`, value]),
    ),
  });

  expect(exitCode).toBe(missing.length > 0 ? 1 : 0);
  const named = [...stderr.matchAll(/\b[A-Z]+(?:_[A-Z]+)+\b/g)];
  expect(named.map(([name]) => name)).toEqual(missing);
});

test("a backend that cannot be read stops the push", async () => {
  expect((await preflight({ FAIL: "1" })).exitCode).not.toBe(0);
});

async function preflight(
  env: Record<string, string>,
): Promise<{ exitCode: number; stderr: string }> {
  const run = Bun.spawn(["bash", SCRIPT], {
    env: { PATH: `${bin}:/usr/bin:/bin`, ...env },
    stderr: "pipe",
  });
  const stderr = await new Response(run.stderr).text();

  return { exitCode: await run.exited, stderr: stderr };
}
