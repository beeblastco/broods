import { expect, test, type APIResponse } from "@playwright/test";
import { createHash, randomBytes } from "node:crypto";
import { loginCode } from "../../app/lib/loginCode";
import { hasProbe, MISSING_PROBE } from "../lib/session";

test.skip(!hasProbe(), MISSING_PROBE);

// @rollout: the poll and the approval flag are Convex functions only the merge deploys.
test("approving broods login hands the waiting CLI its login @rollout", async ({
  page,
  request,
}) => {
  const verifier = randomBytes(32).toString("base64url");
  const config = await request.get("/cli-auth/config");
  const { base_url: baseUrl } = (await config.json()) as { base_url: string };
  const poll = async (): Promise<APIResponse> =>
    await request.post(`${baseUrl}/v1/account/auth/exchange`, {
      data: { code_verifier: verifier },
    });
  expect((await poll()).status()).toBe(202);

  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const link = (extra: Record<string, string>): string =>
    `/cli-auth/start?${new URLSearchParams({ code_challenge: challenge, device: "e2e", ...extra })}`;
  const code = page.getByLabel("Code from your terminal");
  const approve = page.getByRole("button", { name: "Approve" });

  await page.goto(link({ code: loginCode(challenge) }));
  await expect(
    page.getByText("This link is from an older broods CLI"),
  ).toBeVisible();

  await page.goto(`/cli-auth/start?code_challenge=${challenge.slice(0, -1)}`);
  await expect(page.getByText("This login link is incomplete")).toBeVisible();

  await page.goto(link({}));
  await expect(page.getByText(loginCode(challenge))).toHaveCount(0);
  await code.fill("BBBB-BBBB");
  await approve.click();
  await expect(page.getByText("Not the code in your terminal")).toBeVisible();
  expect((await poll()).status(), "a wrong code approves nothing").toBe(202);

  await code.fill(loginCode(challenge));
  await approve.click();
  await expect(page.getByRole("heading", { name: "Approved" })).toBeVisible();

  const collected = await poll();
  expect(collected.status()).toBe(200);
  const { token } = (await collected.json()) as { token: string };
  const revoked = await request.delete(`${baseUrl}/v1/account/auth/token`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(revoked.status()).toBe(204);
});
