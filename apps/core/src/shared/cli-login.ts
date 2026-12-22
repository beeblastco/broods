import {
  CLI_TOKEN_PREFIX,
  sha256Hex,
} from "@broods/convex/model/accountSecrets";
import { type AuthContext, extractBearerToken } from "./auth.ts";
import { adminMutation, internal } from "./convex/client.ts";
import { errorResponse } from "./http.ts";
import { getStorage } from "./storage.ts";

const ADMIN_ONLY_REFUSAL =
  "Only an org owner or admin can do this from the CLI. Ask one, or use the dashboard.";
const LENT_REFUSAL =
  "A login lent to the agent cannot mint or manage credentials; use the dashboard or an account key";

/**
 * A `broods login` token as the account it administers, for the few core routes the CLI calls
 * (sandbox lifecycle, raw workspace files). A login that read logs may only read, as on the
 * config plane, one lent to the agent may not touch credentials (`managesCredentials`), and a
 * member below admin is refused. Null when the bearer is no live login.
 */
export async function resolveCliLoginAuth(
  authorization: string | undefined,
  method: string,
  managesCredentials = false,
): Promise<AuthContext | Response | null> {
  const token = extractBearerToken(authorization);
  if (!token?.startsWith(CLI_TOKEN_PREFIX)) return null;
  const login = await adminMutation(internal.cli.auth.resolveAccountLogin, {
    tokenHash: await sha256Hex(token),
  });
  if (!login) return null;
  if (login.lentToAgent && managesCredentials)
    return errorResponse(403, LENT_REFUSAL);
  if (login.memberPolicies) return errorResponse(403, ADMIN_ONLY_REFUSAL);
  if (login.observed && method !== "GET" && method !== "HEAD")
    return errorResponse(
      403,
      "This conversation read logs, so it is read-only. Propose the change for the user to apply.",
      { code: "read_only_after_logs" },
    );
  const account = await getStorage().accounts.getById(login.account._id);

  return account?.status === "active"
    ? { kind: "account", account: account }
    : null;
}
