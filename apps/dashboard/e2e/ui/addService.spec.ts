import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

const DIALOG = '[data-slot="dialog-content"]';

async function open(page: Page, kind: string): Promise<void> {
  await page.goto("/ui-gallery?tab=add-service");
  await page.locator('main[data-hydrated="true"]').waitFor();
  await page.getByRole("button", { name: `Add ${kind}` }).click();
}

test("a server that does not answer is refused under its URL, then added once it does", async ({
  page,
}) => {
  await open(page, "mcp");
  const dialog = page.locator(DIALOG);
  await expect(dialog.getByLabel("Name")).toBeFocused();
  await dialog.getByLabel("Name").fill("taken");
  await dialog.getByLabel("URL").fill("https://down.example.com/mcp");
  await dialog.getByRole("button", { name: "Add server" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "That name is already on the canvas.",
  );
  await dialog.getByLabel("Name").fill("search");
  await dialog.getByRole("button", { name: "Add server" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "The server did not answer at that URL.",
  );
  await expect(dialog.getByLabel("URL")).toHaveAttribute(
    "aria-invalid",
    "true",
  );

  await dialog.getByLabel("URL").fill("https://mcp.example.com/mcp");
  await dialog.getByLabel("Token (optional)").fill("s3cret");
  await dialog.getByRole("button", { name: "Add server" }).click();
  await expect(dialog).toContainText("search added");
  await expect(dialog).toContainText("Connected, 12 tools. Linked to support.");
  const code = dialog.getByLabel("code", { exact: true });
  await expect(code).toHaveValue(/Bearer \$\{SEARCH_TOKEN\}/);
  await expect(code).not.toHaveValue(/s3cret/);

  await dialog.getByRole("tab", { name: "Prompt for agent" }).click();
  await expect(
    dialog.getByRole("textbox", { name: "prompt for agent" }),
  ).toHaveValue(/broods env set SEARCH_TOKEN/);
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toBeHidden();
});

test("a service set up in its panel opens that panel instead of a quickstart", async ({
  page,
}) => {
  await open(page, "skill");
  const dialog = page.locator(DIALOG);
  await dialog.getByLabel("Name").fill("Triage");
  await dialog.getByRole("button", { name: "Add skill" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator("[data-opened-node]")).toHaveText("7");
});
