import { expect, test, type Locator, type Page } from "@playwright/test";
import { idOf, run, STACK_ADMIN } from "../lib/localStack";
import { probeAccount } from "../lib/session";
import type { FunctionReturnType } from "convex/server";
import type { api } from "../../../../packages/convex/_generated/api";

test.skip(
  !probeAccount.adminKey,
  "Seeds its own canvas, so it needs a self-hosted stack's E2E_ADMIN_KEY",
);

let projectId: string;

test.beforeAll(() => {
  projectId = idOf(
    run(STACK_ADMIN, "project:create", { name: "canvas-keyboard-probe" }),
  );
  const stages = run(STACK_ADMIN, "dashboardReads:stages", {
    projectId: projectId,
  }) as FunctionReturnType<typeof api.dashboardReads.stages>;
  run(STACK_ADMIN, "agent/config:create", {
    projectId: projectId,
    stageId: stages.find((stage) => stage.isDefault)?._id,
    name: "keyboard-probe",
    position: { x: 0, y: 0 },
  });
});

test.afterAll(() => {
  if (projectId) run(STACK_ADMIN, "project:remove", { projectId: projectId });
});

test("a focused canvas card opens with Enter alone, and Escape goes back to it @rollout", async ({
  page,
}) => {
  const { card, heading } = await openCanvas(page);

  await card.focus();
  await page.keyboard.press("ControlOrMeta+Enter");
  await page.keyboard.press("Enter");
  await expect(heading).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(heading).toBeHidden();
  await expect(card).toBeFocused();
});

test("Escape closes the open card while the Deploys panel is still fading out @rollout", async ({
  page,
}) => {
  await page.clock.install();
  const { card, heading } = await openCanvas(page);
  // The card panel mounts on its first open, so Deploys then claims Escape after it.
  await card.click();
  await expect(heading).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(heading).toBeHidden();
  await page.keyboard.press("h");
  const deploys = page.getByRole("heading", { name: "Deploys", exact: true });
  await expect(deploys).toBeVisible();

  await page.clock.pauseAt(Date.now() + 60_000);
  await card.click();
  await expect(heading).toBeVisible();
  await expect(
    page.locator("[data-slot=side-panel][data-closing]"),
  ).toHaveCount(1);
  await page.keyboard.press("Escape");
  await page.clock.resume();
  await expect(heading).toBeHidden();
  await expect(deploys).toBeHidden();
});

test("the pages menu marks the open page and says nothing about the others @rollout", async ({
  page,
}) => {
  await openCanvas(page);
  const menu = page.getByRole("navigation", { name: "Pages" });

  await expect(menu.locator("a[aria-current=page]")).toHaveCount(1);
  await expect(menu.locator("a[aria-current=false]")).toHaveCount(0);
});

async function openCanvas(
  page: Page,
): Promise<{ card: Locator; heading: Locator }> {
  await page.goto(`/${projectId}`);
  const card = page.locator(".react-flow__node-agent");
  await expect(card).toBeVisible();

  return {
    card: card,
    heading: page.getByRole("heading", { name: "keyboard-probe" }),
  };
}
