import { z } from "zod/mini";
import { internal } from "../../_generated/api";
import type { ActionCtx } from "../../_generated/server";
import {
  ACCOUNT_KEY_PREFIX,
  createAccountSecret,
  keyHint,
  randomToken,
  sha256Hex,
} from "../../model/accountSecrets";
import { nonEmptyString, parseInput } from "../../model/inputSchema";
import {
  authFailureKey,
  json,
  jsonError,
  methodNotAllowed,
  parseJsonRequest,
  requireSelfAccount,
} from "./shared";

const CLAIM_PREFIX = "bclaim_";
const SIGNUP_INPUT = z.object(
  { name: z.optional(nonEmptyString) },
  { error: "Request body must be an object" },
);
const CLAIM_INPUT = z.object(
  { code: nonEmptyString },
  { error: "Request body must be an object" },
);

export type SignupRoute = "signup" | "claim";

// `signup` takes no credential: an agent gets its own capped account and a claim code. `claim`
// takes a person's own CLI login, never a key, a role or a login lent to an agent.
export async function handleSignupRoute(
  ctx: ActionCtx,
  req: Request,
  route: SignupRoute,
): Promise<Response> {
  if (req.method !== "POST") return methodNotAllowed(["POST"]);
  if (route === "signup") {
    const input = parseInput(SIGNUP_INPUT, await parseJsonRequest(req), "");
    const secret = createAccountSecret();
    const claimCode = randomToken(CLAIM_PREFIX);
    const created = await ctx.runMutation(internal.account.signup.create, {
      ...(input.name ? { name: input.name } : {}),
      sourceKey: await authFailureKey(req),
      secretHash: await sha256Hex(secret),
      secretHint: keyHint(ACCOUNT_KEY_PREFIX, secret),
      claimHash: await sha256Hex(claimCode),
    });

    return json(
      {
        accountId: created.accountId,
        secret: secret,
        claimCode: claimCode,
        expiresAt: created.expiresAt,
        claim: `A person runs \`broods login\`, then \`broods signup claim ${claimCode}\`, before the account is disabled at expiresAt.`,
      },
      201,
    );
  }
  const auth = await requireSelfAccount(ctx, req);
  if (auth instanceof Response) return auth;
  if (auth.kind !== "account" || !auth.cliLogin || auth.cliLogin.lentToAgent)
    return jsonError(403, "Claiming needs a person's own `broods login`");
  const { code } = parseInput(CLAIM_INPUT, await parseJsonRequest(req), "");

  return json(
    await ctx.runMutation(internal.account.signup.claim, {
      authId: auth.cliLogin.authId,
      claimHash: await sha256Hex(code),
    }),
  );
}

export function parseSignupRoute(pathname: string): SignupRoute | null {
  if (pathname === "/v1/account/signup") return "signup";

  return pathname === "/v1/account/claim" ? "claim" : null;
}
