import { expect, test } from "@playwright/test";
import { openGallery } from "../lib/gallery";

test("a card zoomed far out keeps its name and status dot, and gets the rest back up close", async ({
  page,
}) => {
  await openGallery(page);
  const canvas = page.locator('[data-fixture="canvas-far-zoom"]');
  const card = canvas.locator('[data-slot="card"]');
  const name = card.getByTitle("far-agent");
  const badge = card.getByTitle("Public access off");
  const dot = card.locator('[data-slot="card-status"] .rounded-full').first();

  await expect(name).toHaveCSS("font-size", "18px");
  await expect(badge).toBeHidden();
  await expect(dot).toHaveCSS("width", "10px");

  await card.hover();
  await page.mouse.wheel(0, -400);
  await expect(badge).toBeVisible();
  await expect(name).toHaveCSS("font-size", "14px");
  await expect(dot).toHaveCSS("width", "6px");
});
