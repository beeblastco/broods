"use server";

import { isLoginCode } from "@/app/lib/loginCode";
import { convexCaller, signedInAccessToken } from "@/app/lib/serverPage";
import { api } from "@broods/convex/_generated/api";
import { redirect } from "next/navigation";

const FAILED = "/cli-auth/start?outcome=failed";

/** The approve button's submit: checks the typed code, then records what the CLI polls for. */
export async function approveCliLogin(form: FormData): Promise<void> {
  const codeChallenge = form.get("code_challenge");
  const slug = form.get("org");
  const code = form.get("code");
  const device = form.get("device");
  if (
    typeof codeChallenge !== "string" ||
    typeof slug !== "string" ||
    typeof code !== "string"
  ) {
    redirect(FAILED);
  }
  if (!isLoginCode(code, codeChallenge)) {
    redirect(
      `/cli-auth/start?${new URLSearchParams({
        code_challenge: codeChallenge,
        ...(typeof device === "string" ? { device: device } : {}),
        wrong: "1",
      })}`,
    );
  }
  const client = convexCaller(await signedInAccessToken());
  try {
    // The org the page showed, not whichever one another tab made active since.
    const org = (await client.query(api.cli.auth.mcpSignInOrgs, {})).find(
      (candidate) => candidate.slug === slug,
    );
    if (!org) throw new Error(`not a member of ${slug}`);
    await client.mutation(api.cli.auth.approveLogin, {
      codeChallenge: codeChallenge,
      orgId: org.orgId,
    });
  } catch (error) {
    console.error("[cli-auth] broods login approval failed", error);
    redirect(FAILED);
  }

  redirect("/cli-auth/start?outcome=approved");
}
