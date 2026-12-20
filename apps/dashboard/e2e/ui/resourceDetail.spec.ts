import { expect, test } from "@playwright/test";

test("opens one service's resource breakdown and returns to the map", async ({
  page,
}): Promise<void> => {
  await page.goto("/ui-gallery?tab=resources");
  const tile = page.getByRole("button", { name: /^research-box,/ }).first();
  await tile.click();
  const detail = page.getByRole("region", { name: "Resource details" });
  await expect(
    detail.getByRole("heading", { name: /research-box/ }),
  ).toBeVisible();
  await expect(detail.getByText("research", { exact: true })).toBeVisible();
  await detail.getByRole("button", { name: "Map", exact: true }).click();
  await expect(tile).toBeVisible();
});
