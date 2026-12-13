// BR-46: one workspace's storage on each sandbox provider the local stack runs. Timings only warn.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { workspaceNamespace } from "../../packages/convex/model/workspaceRules.ts";
import { mountDisk, readText } from "./cases/workspace-sharing.ts";
import { unmountWorkspace, type VerifyContext } from "./harness.ts";
import { percentile } from "./percentile.ts";

const FSYNC_FILES = 100;
const MOUNTS = 10;
const VISIBILITY_ROUNDS = 10;
const VISIBLE_WITHIN_MS = 10_000;
// Pinned so each run installs the same tree: one large package and two small ones.
const NPM_PACKAGE = JSON.stringify({
  name: "bench",
  version: "1.0.0",
  private: true,
  dependencies: { typescript: "5.6.3", kleur: "4.1.5", ms: "2.1.3" },
});

/** A provider's sandbox config the bench runs `workspace exec` on. */
export interface BenchProvider {
  name: string;
  sandboxId: string;
}

/** Runs the bench on each provider and answers its markdown table. */
export async function storageBench(
  context: VerifyContext,
  providers: readonly BenchProvider[],
): Promise<string> {
  const rows: string[] = [];
  for (const provider of providers)
    rows.push(await benchProvider(context, provider));

  return [
    "### workspace storage per sandbox provider (local providers only)",
    "",
    "| provider | exec mount p50 ms | cold byeol mount ms | 4 KiB create+fsync p50 / p90 ms | npm ci ms | seen on another mount p50 / p90 ms |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

async function benchProvider(
  context: VerifyContext,
  provider: BenchProvider,
): Promise<string> {
  const account = context.account;
  const { accountId } = await account.getAccount();
  const { workspaceId } = await account.createWorkspace({
    name: `bench-${provider.name}-${context.runId}`,
  });
  const exec = (command: string): ReturnType<typeof account.execWorkspace> =>
    account.execWorkspace(workspaceId, command, {
      sandbox: provider.sandboxId,
      timeoutSeconds: 300,
    });
  const scratch = mkdtempSync(join(tmpdir(), "broods-bench-"));
  const other = join(scratch, "other");
  try {
    const mounts: number[] = [];
    for (let index = 0; index < MOUNTS; index += 1) {
      const result = await exec("true");
      if (result.timing.mountMs !== undefined)
        mounts.push(result.timing.mountMs);
    }
    const fsync = await exec(
      `for i in $(seq ${FSYNC_FILES}); do s=$(date +%s%N); head -c 4096 /dev/urandom | dd of=f$i bs=4096 conv=fsync status=none; e=$(date +%s%N); echo $(( (e - s) / 1000 )); done`,
    );
    const fsyncMs = numbers(fsync.stdout).map((micros) => micros / 1000);
    const npm = await exec(
      `command -v npm >/dev/null || { echo "no npm"; exit 3; }; mkdir -p npm && cd npm && printf '%s' '${NPM_PACKAGE}' > package.json && npm install --package-lock-only --no-audit --no-fund >/dev/null 2>&1 && s=$(date +%s%N) && npm ci --no-audit --no-fund --prefer-offline >/dev/null 2>&1 && e=$(date +%s%N) && echo $(( (e - s) / 1000000 ))`,
    );
    const disk = await workspaceNamespace(accountId, workspaceId);
    const coldStart = performance.now();
    const mounted = mountDisk(context.byeol, disk, other);
    const coldMs = performance.now() - coldStart;
    const seen: number[] = [];
    for (let round = 0; mounted.ok && round < VISIBILITY_ROUNDS; round += 1)
      seen.push(await visibleAfter(other, round, exec));

    return [
      provider.name,
      cell(mounts, [0.5]),
      mounted.ok ? coldMs.toFixed(1) : "no mount",
      fsyncMs.length === FSYNC_FILES ? cell(fsyncMs, [0.5, 0.9]) : "failed",
      npm.ok
        ? npm.stdout.trim()
        : `n/a: ${npm.stdout.trim() || `exit ${npm.exitCode}`}`,
      mounted.ok
        ? cell(
            seen.filter((ms) => ms >= 0),
            [0.5, 0.9],
          )
        : "no mount",
    ]
      .join(" | ")
      .replace(/^/, "| ")
      .concat(" |");
  } finally {
    unmountWorkspace(other);
    rmSync(scratch, { recursive: true, force: true });
    await account.deleteWorkspace(workspaceId, { purge: true });
  }
}

function cell(values: number[], quantiles: number[]): string {
  if (values.length === 0) return "-";

  return quantiles
    .map((quantile) => percentile(values, quantile).toFixed(1))
    .join(" / ");
}

function numbers(text: string): number[] {
  return text
    .split("\n")
    .map((line) => Number(line.trim()))
    .filter((value) => Number.isFinite(value) && value > 0);
}

// Milliseconds from the fsync returning in the sandbox until a second mount reads the bytes;
// 0 when that mount read them before the fsync had returned.
async function visibleAfter(
  mountPath: string,
  round: number,
  exec: (command: string) => Promise<{ stdout: string }>,
): Promise<number> {
  const path = join(mountPath, `seen-${round}`);
  const content = `round ${round}`;
  let seenAt = 0;
  const watching = (async (): Promise<void> => {
    const deadline = Date.now() + VISIBLE_WITHIN_MS;
    while (Date.now() < deadline && readText(path) !== content)
      await Bun.sleep(5);
    seenAt = readText(path) === content ? Date.now() : 0;
  })();
  const written = await exec(
    `printf '%s' '${content}' | dd of=seen-${round} conv=fsync status=none; echo $(( $(date +%s%N) / 1000000 )); sleep 1`,
  );
  await watching;
  const writtenAt = numbers(written.stdout)[0] ?? 0;

  return seenAt && writtenAt ? Math.max(0, seenAt - writtenAt) : -1;
}
