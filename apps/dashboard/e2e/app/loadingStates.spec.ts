import { expect, test, type Page } from "@playwright/test";
import type { FunctionReturnType } from "convex/server";
import type { api } from "../../../../packages/convex/_generated/api";
import { idOf, run, STACK_ADMIN } from "../lib/localStack";
import { probeAccount } from "../lib/session";

test.skip(
  !probeAccount.adminKey,
  "Seeds its own project and keys, so it needs a self-hosted stack's E2E_ADMIN_KEY",
);

interface SyncMessage {
  type: string;
  modifications?: { type: string; queryId: number; udfPath?: string }[];
}

let projectId: string;
let secretHint: string;

test.beforeAll(() => {
  projectId = idOf(
    run(STACK_ADMIN, "project:create", {
      name: `loading-states-${Date.now().toString(36)}`,
    }),
  );
  const stages = run(STACK_ADMIN, "dashboardReads:stages", {
    projectId: projectId,
  }) as FunctionReturnType<typeof api.dashboardReads.stages>;
  const scope = {
    projectId: projectId,
    stageId: idOf(stages.find((stage) => stage.isDefault)?._id),
  };
  run(STACK_ADMIN, "agent/config:create", {
    ...scope,
    name: "loading-probe",
    position: { x: 0, y: 0 },
  });
  run(STACK_ADMIN, "agent/deployments:ensureForStage", scope);
  const minted = run(
    STACK_ADMIN,
    "agent/deployments:rotateUserTokenSecret",
    scope,
  ) as FunctionReturnType<typeof api.agent.deployments.rotateUserTokenSecret>;
  secretHint = minted.hint;
});

test.afterAll(() => {
  if (projectId) run(STACK_ADMIN, "project:remove", { projectId: projectId });
});

test("a signing secret still loading is not offered for generation @rollout", async ({
  page,
}) => {
  const answer = await holdAnswer(
    page,
    "agent/deployments:userTokenSecretForStage",
  );
  await page.goto(`/${projectId}/dashboard?tab=api-key`);
  const row = page.getByRole("row", { name: "User token signing secret" });
  await expect(page.getByRole("button", { name: "New key" })).toBeVisible();
  await expect.poll(answer.held).toBe(true);

  await expect(row).toBeVisible();
  await expect(row.getByRole("button")).toHaveCount(0);
  await expect(row).not.toContainText("Not generated");

  answer.release();
  await page.reload();
  await expect(row).toContainText(secretHint);
  await expect(row.getByRole("button", { name: "Rotate" })).toBeVisible();
});

test("a runtime key still loading is not called missing @rollout", async ({
  page,
}) => {
  const answer = await holdAnswer(page, "agent/deployments:getForStage");
  await page.goto(`/${projectId}`);
  await page.locator(".react-flow__node-agent").click();
  const details = page.getByRole("tabpanel", { name: "Details" });
  const missing = details.getByText("No runtime key yet");
  await expect.poll(answer.held).toBe(true);

  await expect(details.getByText("Loading…").or(missing)).toBeVisible();
  await expect(missing).toHaveCount(0);
  await page.getByRole("tab", { name: "Test" }).click();
  await expect(
    page.getByText("Loading the encrypted runtime key"),
  ).toBeVisible();
});

for (const tab of ["variables", "webhooks", "policies"]) {
  test(`${tab} waits for the stage list before asking for a stage @rollout`, async ({
    page,
  }) => {
    const answer = await holdAnswer(page, "dashboardReads:stages");
    await page.goto(`/${projectId}/settings?tab=${tab}`);
    await expect.poll(answer.held).toBe(true);
    // The panel's own code loads behind the same "Loading…".
    await page.waitForLoadState("networkidle");

    const ask = page.getByText(/^Select a stage/);
    await expect(
      page.getByRole("main").getByText("Loading…").or(ask),
    ).toBeVisible();
    await expect(ask).toHaveCount(0);
  });
}

for (const tab of ["api-key", "monitoring", "tracing"]) {
  test(`${tab} waits for the stage list before offering a key @rollout`, async ({
    page,
  }) => {
    const answer = await holdAnswer(page, "dashboardReads:stages");
    await page.goto(`/${projectId}/dashboard?tab=${tab}`);
    await expect.poll(answer.held).toBe(true);

    const generate = page.getByRole("button", { name: "Generate key" });
    await expect(
      page.getByRole("main").getByText("Loading…").or(generate),
    ).toBeVisible();
    await expect(generate).toHaveCount(0);
  });
}

// Drops one query's answers from the sync socket and passes the rest, until released.
async function holdAnswer(
  page: Page,
  udfPath: string,
): Promise<{ held: () => boolean; release: () => void }> {
  let holding = true;
  let held = false;
  await page.routeWebSocket(/\/sync$/, (socket) => {
    const server = socket.connectToServer();
    const queryIds = new Set<number>();
    socket.onMessage((raw) => {
      const message = JSON.parse(String(raw)) as SyncMessage;
      for (const change of message.modifications ?? []) {
        if (change.udfPath === udfPath) queryIds.add(change.queryId);
      }
      server.send(raw);
    });
    server.onMessage((raw) => {
      const message = JSON.parse(String(raw)) as SyncMessage;
      const kept = message.modifications?.filter(
        (change) => !queryIds.has(change.queryId),
      );
      if (!holding || kept?.length === message.modifications?.length) {
        socket.send(raw);

        return;
      }
      held = true;
      socket.send(JSON.stringify({ ...message, modifications: kept }));
    });
  });

  return {
    held: () => held,
    release: () => {
      holding = false;
    },
  };
}
