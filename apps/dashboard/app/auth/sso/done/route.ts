import type { NextRequest, NextResponse } from "next/server";
import { parseReturnTo } from "@/app/lib/authConfig";
import {
  dropSsoCookies,
  keyPagePath,
  redirectToPath,
  setSessionCookie,
  ssoSessionUser,
} from "@/app/lib/selfHostSession";

// Better Auth lands here after an SSO sign-in: its session becomes the dashboard's.
export async function GET(request: NextRequest): Promise<NextResponse> {
  const returnTo =
    parseReturnTo(request.nextUrl.searchParams.get("returnTo")) ?? "/";
  const user = await ssoSessionUser(request);
  if (!user) return redirectToPath(keyPagePath(returnTo, "sso"));

  const response = redirectToPath(returnTo);
  await setSessionCookie(request, response, user);
  dropSsoCookies(request, response);

  return response;
}
