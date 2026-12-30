import { expect, test } from "@playwright/test";

test("a sandbox that has never run shows once, as not started", async ({
  page,
}) => {
  await page.goto("/ui-gallery?tab=sandbox");
  await expect(page.locator("[data-hydrated]")).toBeVisible();
  const fresh = page.locator("tbody tr", { hasText: "fresh-box" });

  await expect(fresh).toHaveCount(1);
  await expect(fresh).toContainText("not started");
  await expect(fresh).toContainText("lambda");
  await expect(
    page.locator("tbody tr", { hasText: "code-runner" }),
  ).toHaveCount(1);
  await expect(
    page.locator("tbody tr", { hasText: "not started" }),
  ).toHaveCount(1);

  const trigger = fresh.getByRole("button", { name: "fresh-box" });
  await trigger.focus();
  await page.keyboard.press("Shift+F10");
  await expect(page.getByRole("menuitem", { name: "Copy name" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});
