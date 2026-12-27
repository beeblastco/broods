import { expect, test, type Locator, type Page } from "@playwright/test";
import { openGallery } from "../lib/gallery";

// Every Details field `broods deploy` and the config API write; the runtime key stays plain.
const CODE_SET_FIELDS = [
  "Name",
  "Description",
  "Provider & model",
  "Reasoning",
  "Budget tokens",
  "Effort",
  "Public access",
  "Web browsing",
  "Google Search",
  "Needs approval",
  "Structured output",
  "Bot token",
  "Webhook secret",
  "Allowed chat IDs",
  "Reaction emoji",
  "API URL",
];

function fixture(page: Page, name: string): Locator {
  return page.locator(`[data-fixture="${name}"]`);
}

test("a code-managed agent's deployed fields read as code-set and take no input", async ({
  page,
}) => {
  await openGallery(page, "code-set");
  const rows = fixture(page, "details-code").locator("[data-code-set]");

  await expect(rows).toHaveCount(CODE_SET_FIELDS.length);
  for (const field of CODE_SET_FIELDS) {
    await expect(
      rows.filter({ hasText: field }).getByTitle("Set in code").first(),
    ).toBeVisible();
  }
  // Show/hide on a secret only reads; the buttons that write are asserted gone below.
  const editable = await rows
    .locator("input, textarea, [role=switch], [role=combobox]")
    .evaluateAll((controls) =>
      controls
        .filter(
          (control) =>
            control.checkVisibility() &&
            !control.matches(":disabled, [data-disabled], [readonly]"),
        )
        .map((control) => control.outerHTML.slice(0, 80)),
    );
  expect(editable).toEqual([]);
  const code = fixture(page, "details-code");
  await expect(code.getByTitle("Remove Telegram")).toHaveCount(0);
  await expect(code.getByRole("button", { name: "Google Chat" })).toHaveCount(
    0,
  );
  await expect(code.getByRole("button", { name: "Save schema" })).toHaveCount(
    0,
  );
});

test("a dashboard agent's Details fields stay plain and editable", async ({
  page,
}) => {
  await openGallery(page, "code-set");
  const plain = fixture(page, "details-dashboard");

  await expect(plain.locator("[data-code-set]")).toHaveCount(0);
  await expect(plain.getByTitle("Set in code")).toHaveCount(0);
  await expect(plain.getByRole("textbox").first()).toBeEnabled();
  await expect(plain.getByTitle("Remove Telegram")).toBeVisible();
  await expect(
    plain.getByRole("button", { name: "Google Chat" }),
  ).toBeVisible();
});

test("a refused channel save shows its error", async ({ page }) => {
  const uncaught: string[] = [];
  page.on("pageerror", (error) => uncaught.push(error.message));
  await openGallery(page, "code-set");
  const plain = fixture(page, "details-dashboard");

  await plain.getByRole("button", { name: "Google Chat" }).click();
  await expect(plain.getByRole("alert")).toHaveText("Channel config refused.");
  const token = plain.getByLabel("Bot token", { exact: true });
  await token.fill("123:abc");
  await token.blur();
  await expect(plain.getByRole("alert")).toHaveText("Channel config refused.");
  expect(uncaught).toEqual([]);
});
