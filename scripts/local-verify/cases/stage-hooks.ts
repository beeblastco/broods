import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import {
  assertStep,
  convexResult,
  OK_AGENT,
  SELF_HOST_IDENTITY,
  type VerifyContext,
} from "../harness.ts";
import { importRow } from "./trace-reveal.ts";

interface Hook {
  hookId: string;
  name: string;
  stageId?: string;
}

/**
 * Two stages list one account-wide hook; the one-time copy gives each its own, and changing
 * one, copying a stage and deleting a stage reach no other. This stack has no S3 to upload to.
 */
export async function stageHooks(context: VerifyContext): Promise<void> {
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
    asAdmin("org/orgs:create", { name: `stage-hooks-${context.runId}` }),
  );
  const dir = mkdtempSync(join(tmpdir(), "broods-stage-hooks-"));
  try {
    asAdmin("org/orgs:setActive", { orgId: orgId });
    const { accountId, secret } = asAdmin("org/lifecycle:provision", {
      orgId: orgId,
    }) as { accountId: string; secret: string };
    const project = `stage-hooks-${context.runId}`;
    const projectId = String(asAdmin("project:create", { name: project }));
    const [defaultStage] = asAdmin("dashboardReads:stages", {
      projectId: projectId,
    }) as { _id: string }[];
    const stageIds = {
      development: defaultStage?._id ?? "",
      staging: String(
        asAdmin("stage:create", { projectId: projectId, name: "staging" }),
      ),
    };
    const request = async (
      method: string,
      path: string,
      body?: unknown,
    ): Promise<Response> =>
      await fetch(`${context.edgeUrl}/v1/hooks${path}`, {
        method: method,
        headers: {
          Authorization: `Bearer ${secret}`,
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10_000),
      });
    const hooksOf = async (stage: string): Promise<Hook[]> => {
      const response = await request(
        "GET",
        `?project=${project}&stage=${stage}`,
      );

      return ((await response.json()) as { hooks?: Hook[] }).hooks ?? [];
    };

    const unscoped = await request("POST", "", {
      name: "guard",
      events: ["agent.finished"],
      bundle: "export default {};",
    });
    assertStep(
      "a hook create without a project and stage answers 400",
      unscoped.status === 400,
      `${unscoped.status} ${(await unscoped.text()).slice(0, 200)}`,
    );

    const name = `guard-${context.runId}`;
    const oldHookId = importRow(context, dir, "accountHooks", "name", {
      accountId: accountId,
      name: name,
      events: ["agent.finished"],
      bundleStorageKey: `account-hooks/${accountId}/bundles/${name}.mjs`,
      sha256: name,
      status: "active",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const deploy = async (
      stage: keyof typeof stageIds,
      hookId: string,
    ): Promise<string> => {
      const key = asAdmin("deployKeys:create", {
        projectId: projectId,
        stageId: stageIds[stage],
        name: "ci",
      }) as { token: string };

      return await new BroodsSyncClient({
        baseUrl: context.edgeUrl,
        token: key.token,
      })
        .putManifest(
          {
            version: 1,
            project: project,
            stage: stage,
            resources: [
              {
                kind: "agent",
                name: "support",
                config: {
                  ...context.model,
                  agent: OK_AGENT,
                  hooks: { code: [{ hookId: hookId }] },
                },
              },
            ],
          },
          true,
        )
        .then(
          (): string => "synced",
          (error: unknown): string => String(error),
        );
    };
    const deployed = [
      await deploy("development", oldHookId),
      await deploy("staging", oldHookId),
    ];
    assertStep(
      "two project keys deploy one agent with an account-wide hook",
      deployed.every((result): boolean => result === "synced"),
      deployed.join("; "),
    );

    const copy = (apply: boolean): { copies: number } =>
      convexResult(
        context,
        "account/hookCopies:run",
        { apply: apply },
        `the one-time hook copy ${apply ? "runs" : "counts"}`,
      );
    const counted = copy(false);
    const untouched = await hooksOf("development");
    const applied = await context.measure(
      "one-time hook copy",
      async (): Promise<{ copies: number }> => copy(true),
    );
    const again = copy(false);
    const [development] = await hooksOf("development");
    const [staging] = await hooksOf("staging");
    assertStep(
      "the count writes nothing, the copy gives each stage its own hook, once",
      counted.copies >= 2 &&
        untouched.length === 0 &&
        applied.copies === counted.copies &&
        again.copies === 0 &&
        development?.name === name &&
        staging?.name === name &&
        development.hookId !== staging.hookId,
      JSON.stringify({ counted: counted, applied: applied, again: again }),
    );
    const old = await request("GET", `/${oldHookId}`);
    await old.body?.cancel();
    assertStep(
      "the copy keeps the account-wide hook",
      old.status === 200,
      `status ${old.status}`,
    );

    const foreign = await deploy("staging", development?.hookId ?? "");
    assertStep(
      "a deploy that lists another stage's hook is refused",
      foreign.includes("belongs to another stage"),
      foreign,
    );
    const renamed = await request("PATCH", `/${development?.hookId}`, {
      name: `${name}-edited`,
    });
    await renamed.body?.cancel();
    const qa = String(
      asAdmin("stage:create", {
        projectId: projectId,
        name: "qa",
        duplicateFromId: stageIds.development,
      }),
    );
    const names = async (stage: string): Promise<string> =>
      (await hooksOf(stage)).map((hook): string => hook.name).join();
    const changed = {
      development: await names("development"),
      staging: await names("staging"),
      qa: await names("qa"),
    };
    assertStep(
      "a change stays on its stage, and a copied stage gets the hooks of its source",
      changed.development === `${name}-edited` &&
        changed.staging === name &&
        changed.qa === `${name}-edited`,
      JSON.stringify(changed),
    );
    asAdmin("stage:remove", { stageId: qa });
    const left = (await (await request("GET", "")).json()) as { hooks: Hook[] };
    assertStep(
      "deleting a stage deletes only its own hooks",
      left.hooks.length === 3 &&
        left.hooks.every((hook): boolean => hook.stageId !== qa),
      JSON.stringify(left.hooks),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (previous) asAdmin("org/orgs:setActive", { orgId: previous._id });
    asAdmin("org/orgs:remove", { orgId: orgId });
  }
}
