import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  adminRun,
  assertStep,
  cliLogin,
  convexResult,
  pollUntil,
  SELF_HOST_IDENTITY,
  type VerifyContext,
} from "../harness.ts";

const CLI = join(
  import.meta.dir,
  "..",
  "..",
  "..",
  "packages",
  "broods",
  "src",
  "cli",
  "index.ts",
);

/**
 * `broods stage delete` through the edge: a cloned stage goes, the default stage is refused.
 * Deleting the org then has core remove its account.
 */
export async function stageDelete(context: VerifyContext): Promise<void> {
  const asAdmin = (fn: string, args: Record<string, unknown>): unknown =>
    convexResult(
      context,
      fn,
      args,
      `${fn} answers the admin`,
      SELF_HOST_IDENTITY,
    );
  asAdmin("user:ensureSynced", {});
  const previous = asAdmin("dashboardReads:activeOrg", {}) as {
    _id: string;
  } | null;
  const orgId = String(
    asAdmin("org/orgs:create", { name: `stage-delete-${context.runId}` }),
  );
  const cwd = mkdtempSync(join(tmpdir(), "broods-stage-delete-"));
  try {
    asAdmin("org/orgs:setActive", { orgId: orgId });
    // It prints an audit log line after its result, so nothing is parsed.
    context.convex(adminRun("org/lifecycle:provision", { orgId: orgId }));
    const project = `stage-delete-${context.runId}`;
    asAdmin("project:create", { name: project });
    const token = await cliLogin(context);
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !name.startsWith("BROODS_"),
      ),
    );
    const stage = (...args: string[]): { ok: boolean; output: string } => {
      const result = spawnSync("bun", [CLI, "stage", ...args], {
        cwd: cwd,
        encoding: "utf8",
        env: {
          ...env,
          BROODS_BASE_URL: context.edgeUrl,
          BROODS_PROJECT: project,
          BROODS_TOKEN: token,
          NO_COLOR: "1",
        },
      });

      return {
        ok: result.status === 0,
        output: `${result.stdout}${result.stderr}`.slice(-600),
      };
    };

    const created = stage("create", "qa", "--from", "development");
    assertStep("broods stage create makes qa", created.ok, created.output);
    const before = stage("list");
    assertStep(
      "broods stage list shows qa",
      before.ok && before.output.includes("qa (custom"),
      before.output,
    );
    const unconfirmed = stage("delete", "qa");
    assertStep(
      "broods stage delete without --yes and without a terminal keeps qa",
      unconfirmed.output.includes("Left it alone") &&
        stage("list").output.includes("qa (custom"),
      unconfirmed.output,
    );
    const deleted = await context.measure(
      "broods stage delete",
      async (): Promise<{ ok: boolean; output: string }> =>
        stage("delete", "qa", "--yes"),
    );
    assertStep(
      "broods stage delete --yes deletes qa",
      deleted.ok && deleted.output.includes("Deleted stage qa"),
      deleted.output,
    );
    const after = stage("list");
    assertStep(
      "qa is gone and Development is still there",
      after.ok &&
        !after.output.includes("qa (custom") &&
        after.output.includes("Development (development"),
      after.output,
    );
    const refused = stage("delete", "development", "--yes");
    assertStep(
      "broods stage delete refuses the default stage",
      !refused.ok &&
        refused.output.includes("The default stage cannot be deleted.") &&
        stage("list").output.includes("Development (development"),
      refused.output,
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    if (previous) asAdmin("org/orgs:setActive", { orgId: previous._id });
    const account = convexResult<{ _id: string }>(
      context,
      "account/accounts:getByOrgId",
      { orgId: orgId },
      "read the org's account",
    );
    asAdmin("org/orgs:remove", { orgId: orgId });
    const removed = await pollUntil(
      { initialIntervalMs: 250, maxIntervalMs: 2_000, timeoutMs: 30_000 },
      async (): Promise<true | null> =>
        convexResult(
          context,
          "account/accounts:getById",
          { accountId: account._id },
          "read the deleted org's account",
        ) === null
          ? true
          : null,
    );
    assertStep(
      "core removes a deleted org's account",
      removed === true,
      "the account is still there after 30 seconds",
    );
  }
}
