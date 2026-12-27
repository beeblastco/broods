import { expect, test } from "@playwright/test";
import { hasProbe, MISSING_PROBE } from "../lib/session";

test.skip(!hasProbe(), MISSING_PROBE);

test("the page stays up while the New project dialog loads", async ({
  page,
}) => {
  await page.goto("/projects");
  const open = page.getByRole("main").getByRole("button", {
    name: "New project",
  });
  await open.waitFor();
  let release = (): void => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/\/_next\/static\/chunks\//, async (route) => {
    await held;
    await route.continue();
  });

  const asked = page.waitForRequest(/\/_next\/static\/chunks\//);
  await open.click();
  await asked;
  await expect(open).toBeVisible();
  release();
  await expect(
    page.getByRole("dialog").getByRole("heading", { name: "New project" }),
  ).toBeVisible();
});
