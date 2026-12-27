import { expect, test } from "@playwright/test";

test("the sandbox table keeps loading rows as the list end scrolls into view", async ({
  page,
}) => {
  await page.goto("/ui-gallery?tab=sandbox&rows=146");
  await expect(page.locator("[data-hydrated]")).toBeVisible();
  const rows = page.locator("tbody tr");
  await expect(rows).toHaveCount(50);

  for (const count of [100, 150]) {
    await page.getByText("Loading more rows…").scrollIntoViewIfNeeded();
    await expect(rows).toHaveCount(count);
  }
});
