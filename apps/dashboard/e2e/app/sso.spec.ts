/**
 * The org SSO tab on a self-hosted stack: add an OIDC connection, read its callback URL,
 * set a group rule and the default role, then remove it. Screenshots go to test-results/sso.
 */
import { expect, test, type Page } from "@playwright/test";
import { hasProbe, MISSING_PROBE, probeAccount } from "../lib/session";

const SHOTS = "test-results/sso";

test.skip(!hasProbe(), MISSING_PROBE);
test.skip(
  !probeAccount.adminKey,
  "self-hosted SSO connections need the local stack (E2E_ADMIN_KEY)",
);

// @rollout: needs the sso functions, which the merge deploys.
test("the SSO tab adds a connection, sets roles and removes it @rollout", async ({
  page,
}) => {
  const domain = `sso-${Date.now().toString(36)}.test`;
  const group = `e2e-${Date.now().toString(36)}`;

  await page.goto("/settings/org?tab=sso");
  await expect(
    page.getByRole("heading", { level: 2, name: "Connections" }),
  ).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/empty.png`, fullPage: true });

  await page.getByRole("button", { name: "Add connection" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Domain").fill(domain);
  await dialog.getByLabel("Issuer").fill("https://idp.example.test");
  await dialog.getByLabel("Client ID").fill("e2e-client");
  await dialog.getByLabel("Client secret", { exact: true }).fill("e2e-secret");
  await page.screenshot({ path: `${SHOTS}/add-dialog.png`, fullPage: true });
  await dialog.getByRole("tab", { name: "SAML" }).click();
  await expect(dialog.getByLabel("Certificate")).toBeVisible();
  await page.screenshot({
    path: `${SHOTS}/add-dialog-saml.png`,
    fullPage: true,
  });
  await dialog.getByRole("tab", { name: "OIDC" }).click();
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  const row = page.getByRole("row").filter({ hasText: domain });
  await expect(row).toContainText(`/api/auth/sso/callback/${domain}`);
  await expect(row).toContainText("OIDC");

  await page.getByLabel("New rule group").fill(group);
  await pickOption(page, "New rule role", "Admin");
  await page.getByRole("button", { name: "Add rule" }).click();
  const rule = page.getByRole("row").filter({ hasText: group });
  await expect(rule.getByLabel(`Role for ${group}`)).toContainText("Admin");

  await pickOption(page, "Default role", "Admin");
  await page.reload();
  await expect(page.getByLabel("Default role")).toContainText("Admin");
  await expect(rule).toBeVisible();
  await page.screenshot({
    path: `${SHOTS}/with-connection.png`,
    fullPage: true,
  });

  // Leave the org as it was: no rule, Member by default, no connection.
  await page.getByRole("button", { name: `Remove rule ${group}` }).click();
  await expect(rule).toHaveCount(0);
  await pickOption(page, "Default role", "Member");
  await expect(page.getByLabel("Default role")).toContainText("Member");

  await page.getByRole("button", { name: `Remove ${domain}` }).click();
  const confirm = page.getByRole("dialog");
  await confirm.getByLabel("Confirmation text").fill(`remove ${domain}`);
  await confirm.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(row).toHaveCount(0);
});

async function pickOption(
  page: Page,
  label: string,
  option: string,
): Promise<void> {
  await page.getByLabel(label, { exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}
