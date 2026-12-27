import { expect, test } from "@playwright/test";
import { openGallery } from "../lib/gallery";

test("a panel with fade-block leaves when another tab opens", async ({
  page,
}) => {
  await openGallery(page);
  const fixture = page.locator('[data-fixture="tab-panels"]');
  for (const tab of ["Config", "Settings", "Details"]) {
    await fixture.getByRole("tab", { name: tab }).click();
    await expect(fixture.getByRole("tabpanel")).toHaveText(`${tab} panel`);
  }
});
