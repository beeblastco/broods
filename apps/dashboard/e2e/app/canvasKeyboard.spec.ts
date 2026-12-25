import { expect, test } from "@playwright/test";
import { idOf, run, STACK_ADMIN } from "../lib/localStack";
import { probeAccount } from "../lib/session";
import type { FunctionReturnType } from "convex/server";
import type { api } from "../../../../packages/convex/_generated/api";

test.skip(
  !probeAccount.adminKey,
  "Seeds its own canvas, so it needs a self-hosted stack's E2E_ADMIN_KEY",
);

test("a focused canvas card opens with Enter, and Escape goes back to it", async ({
  page,
}) => {
  const projectId = idOf(
    run(STACK_ADMIN, "project:create", { name: "canvas-keyboard-probe" }),
  );
  try {
    const stages = run(STACK_ADMIN, "dashboardReads:stages", {
      projectId: projectId,
    }) as FunctionReturnType<typeof api.dashboardReads.stages>;
    run(STACK_ADMIN, "agent/config:create", {
      projectId: projectId,
      stageId: stages.find((stage) => stage.isDefault)?._id,
      name: "keyboard-probe",
      position: { x: 0, y: 0 },
    });
    await page.goto(`/${projectId}`);
    const card = page.locator(".react-flow__node-agent");
    const heading = page.getByRole("heading", { name: "keyboard-probe" });
    await expect(card).toBeVisible();

    await card.focus();
    await page.keyboard.press("Enter");
    await expect(heading).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(heading).toBeHidden();
    await expect(card).toBeFocused();
  } finally {
    run(STACK_ADMIN, "project:remove", { projectId: projectId });
  }
});
