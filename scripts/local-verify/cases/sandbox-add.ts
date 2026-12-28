import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertStep,
  cliLogin,
  convexResult,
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

type SandboxAnswer = {
  name?: string;
  config?: { envVars?: Record<string, unknown>; timeout?: number };
};

/** `broods sandbox add` through the edge: one lands, a repeat and a bad agent are refused. */
export async function sandboxAdd(context: VerifyContext): Promise<void> {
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
    asAdmin("org/orgs:create", { name: `sandbox-add-${context.runId}` }),
  );
  const cwd = mkdtempSync(join(tmpdir(), "broods-sandbox-add-"));
  try {
    asAdmin("org/orgs:setActive", { orgId: orgId });
    const { secret } = asAdmin("org/lifecycle:provision", {
      orgId: orgId,
    }) as { secret: string };
    const project = `sandbox-add-${context.runId}`;
    const projectId = asAdmin("project:create", { name: project });
    const token = await cliLogin(context);
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !name.startsWith("BROODS_"),
      ),
    );
    const add = (...args: string[]): { ok: boolean; output: string } => {
      const result = spawnSync("bun", [CLI, "sandbox", "add", ...args], {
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

    const added = await context.measure(
      "broods sandbox add",
      async (): Promise<{ ok: boolean; output: string }> => add("builder"),
    );
    assertStep(
      "broods sandbox add adds builder",
      added.ok && added.output.includes("Added sandbox builder"),
      added.output,
    );
    const [stage] = asAdmin("dashboardReads:stages", {
      projectId: projectId,
    }) as Array<{ _id: string }>;
    const scope = { projectId: projectId, stageId: stage?._id };
    const [card] = (
      asAdmin("canvas:getByProject", scope) as {
        nodes: Array<{ data: Record<string, unknown> }>;
      }
    ).nodes;
    if (!card) throw new Error("broods sandbox add drew no card");
    const sandbox = async (
      method: "GET" | "PATCH",
      body?: Record<string, unknown>,
    ): Promise<SandboxAnswer> => {
      const response = await fetch(
        `${context.edgeUrl}/v1/sandboxes/${String(card.data.resourceId)}`,
        {
          method: method,
          headers: {
            authorization: `Bearer ${secret}`,
            "content-type": "application/json",
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        },
      );

      return (await response.json()) as SandboxAnswer;
    };
    await sandbox("PATCH", {
      config: { envVars: { API_KEY: "kept" }, timeout: 60 },
    });
    asAdmin("canvas:saveLayout", {
      ...scope,
      nodes: [{ ...card, data: { ...card.data, label: "renamed" } }],
      edges: [],
    });
    const renamed = await sandbox("GET");
    assertStep(
      "renaming a sandbox card keeps its variables and timeout",
      renamed.name === "renamed" &&
        renamed.config?.timeout === 60 &&
        "API_KEY" in (renamed.config?.envVars ?? {}),
      JSON.stringify(renamed),
    );
    const repeated = add("renamed");
    assertStep(
      "a second sandbox of the same name is refused",
      !repeated.ok && repeated.output.includes("already exists"),
      repeated.output,
    );
    const unknownAgent = add("tester", "--agent", "missing");
    assertStep(
      "an agent the stage does not have is refused",
      !unknownAgent.ok && unknownAgent.output.includes("not found"),
      unknownAgent.output,
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    if (previous) asAdmin("org/orgs:setActive", { orgId: previous._id });
    asAdmin("org/orgs:remove", { orgId: orgId });
  }
}
