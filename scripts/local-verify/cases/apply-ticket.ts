import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Doc } from "../../../packages/convex/_generated/dataModel.ts";
import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import { sealApplyTicket } from "../../../packages/convex/model/applyTicket.ts";
import { OK_AGENT, assertStep, type VerifyContext } from "../harness.ts";
import { importRow, seedMember } from "./trace-reveal.ts";

// The compile sandbox's credential: it deploys one stage as the member who applied, nothing else.
export async function applyTicket(context: VerifyContext): Promise<void> {
  const project = `apply-${context.runId}`;
  const manifest = (
    system: string,
    stage = "development",
  ): Parameters<BroodsSyncClient["putManifest"]>[0] => ({
    version: 1,
    project: project,
    stage: stage,
    resources: [
      {
        kind: "agent",
        name: "coder",
        config: { ...context.model, agent: { ...OK_AGENT, system: system } },
      },
    ],
  });
  const owner = new BroodsSyncClient({
    baseUrl: context.edgeUrl,
    token: context.accountSecret,
  });
  const first = await owner.putManifest(manifest("v1"), true);
  await owner.putManifest(manifest("v1", "production"), true);
  const rows = <T>(table: string): T[] => {
    const cli = context.convex([
      "data",
      table,
      "--format",
      "json",
      "--limit",
      "1000",
    ]);

    return JSON.parse(cli.output.slice(cli.output.indexOf("["))) as T[];
  };
  const projectDoc = rows<Doc<"projects">>("projects").find(
    (row): boolean => row.slug === first.deployment?.projectSlug,
  );
  const stages = rows<Doc<"stages">>("stages").filter(
    (row): boolean => row.projectId === projectDoc?._id,
  );
  const ticket = (authId: string, stage = "development"): Promise<string> =>
    sealApplyTicket(
      {
        accountId: first.deployment?.accountId ?? "",
        projectId: projectDoc?._id ?? "",
        stageId:
          stages.find((row): boolean => row.name.toLowerCase() === stage)
            ?._id ?? "",
        authId: authId,
      },
      context.stageTicketSecret,
    );
  const as = async (token: string): Promise<BroodsSyncClient> =>
    new BroodsSyncClient({ baseUrl: context.edgeUrl, token: token });

  const member = await as(await ticket(`local-${context.runId}`));
  const applied = await context.measure("deploy with an apply ticket", () =>
    member.putManifest(manifest("v2"), true),
  );
  const keyRead = await member.getRuntimeKey(project, "development").then(
    (): string => "read",
    (error: unknown): string => String(error),
  );
  const stranger = await (
    await as(await ticket("local-stranger"))
  )
    .putManifest(manifest("v3"), true)
    .then(
      (): string => "synced",
      (error: unknown): string => String(error),
    );
  const after = await owner.getManifest(project, "development");
  assertStep(
    "an apply ticket deploys its stage as its member and opens nothing else",
    applied.manifestHash !== first.manifestHash &&
      keyRead.includes("401") &&
      stranger.includes("401") &&
      after?.manifestHash === applied.manifestHash,
    JSON.stringify({ keyRead: keyRead, stranger: stranger }),
  );
  const dir = mkdtempSync(join(tmpdir(), "broods-apply-ticket-"));
  try {
    const plain = seedMember(
      context,
      dir,
      projectDoc?.orgId ?? "",
      "apply-member",
    );
    const applyAs = async (authId: string, stage: string): Promise<string> =>
      (await as(await ticket(authId, stage)))
        .putManifest(manifest("v4", stage), true)
        .then(
          (): string => "synced",
          (error: unknown): string => String(error),
        );
    const refused = await applyAs(plain, "production");
    const synced = await applyAs(plain, "development");
    const byOwner = await applyAs(`local-${context.runId}`, "production");
    assertStep(
      "a member deploys development, and only an owner or admin production",
      refused.includes("403") &&
        refused.includes("org owner or admin") &&
        synced === "synced" &&
        byOwner === "synced",
      JSON.stringify({ refused: refused, synced: synced, byOwner: byOwner }),
    );
    const hookName = `shared-${context.runId}`;
    importRow(context, dir, "accountHooks", "name", {
      accountId: first.deployment?.accountId ?? "",
      name: hookName,
      events: ["agent.finished"],
      bundleStorageKey: `account-hooks/${hookName}.mjs`,
      sha256: hookName,
      status: "active",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const base = manifest("v5");
    const shared = await (
      await as(await ticket(`local-${context.runId}`))
    )
      .putManifest(
        {
          ...base,
          resources: [
            ...base.resources,
            {
              kind: "hook",
              name: hookName,
              config: {
                events: ["agent.finished"],
                bundle: "export default {};",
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
    assertStep(
      "an apply ticket keeps a hook its stage did not deploy",
      shared.includes("409") &&
        shared.includes(`hook:${hookName} already exists in this account`),
      shared,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const proxied = await fetch(`${context.edgeUrl}/v1/apply-runs`, {
    method: "POST",
    headers: { Authorization: `Bearer ${context.serviceSecret}` },
    body: "{}",
  });
  await proxied.body?.cancel();
  assertStep(
    "the apply run route refuses the service token through the edge",
    proxied.status === 401,
    `status ${proxied.status}`,
  );
}
