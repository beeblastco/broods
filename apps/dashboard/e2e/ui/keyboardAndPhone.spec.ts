import { expect, test, type Locator } from "@playwright/test";
import { openGallery } from "../lib/gallery";
import { answerObservabilitySocket, NOW_MS } from "../lib/observabilitySocket";

const PHONE = { width: 390, height: 844 };
const READABLE_PX = 120;

test("a log row opens from the keyboard, and Escape closes it back to that row", async ({
  page,
}) => {
  await answerObservabilitySocket(page, { logs: LOGS });
  await page.goto("/ui-gallery?tab=monitoring");
  const row = page.locator("tbody tr", { hasText: "second line" });
  const opener = row.getByRole("button");
  const close = page.getByRole("button", { name: "Close details" });

  await opener.press("Enter");
  await expect(close).toBeVisible();
  await expect(opener).toHaveAttribute("aria-expanded", "true");

  await page.keyboard.press("Escape");
  await expect(close).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test("on a phone a log line shows its message", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await answerObservabilitySocket(page, { logs: LOGS });
  await page.goto("/ui-gallery?tab=monitoring");

  const message = page.locator("tbody td", { hasText: "second line" });
  expect(await width(message)).toBeGreaterThan(READABLE_PX);
});

test("on a phone every resource has the full width for its heading", async ({
  page,
}) => {
  await page.setViewportSize(PHONE);
  await page.goto("/ui-gallery?tab=resources");

  for (const name of ["Sandbox time", "Hosted MCP time", "Egress"]) {
    const region = page.getByRole("region", { name: name, exact: true });
    expect(await width(region), name).toBeGreaterThan(PHONE.width * 0.8);
  }
});

test("the shortcuts list fits a phone", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await openGallery(page, "shortcuts");
  await page.keyboard.press("?");

  const labels = page.locator("[data-shortcut-row] > span:last-child");
  await expect(labels.first()).toBeVisible();
  const cut = await labels.evaluateAll((elements) =>
    elements
      .filter((element) => element.scrollWidth > element.clientWidth)
      .map((element) => element.textContent),
  );
  expect(cut).toEqual([]);
});

test.describe("touch", () => {
  test.use({ hasTouch: true, viewport: PHONE });

  test("a tap on a help mark shows its text", async ({ page }) => {
    await page.goto("/ui-gallery?tab=resources");
    const region = page.getByRole("region", { name: "Egress", exact: true });

    await region.getByRole("button", { name: "Help" }).tap();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(page.getByRole("dialog")).not.toBeEmpty();
  });
});

const LOGS = ["first line", "second line", "third line"].map(
  (message, index) => ({
    logId: `log-${index}`,
    eventType: "log",
    ts: NOW_MS - index * 1_000,
    level: "INFO" as const,
    service: "broods-core",
    message: message,
  }),
);

async function width(target: Locator): Promise<number> {
  await expect(target).toBeVisible();

  return (await target.boundingBox())!.width;
}
