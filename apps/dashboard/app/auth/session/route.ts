import { NextRequest, NextResponse } from "next/server";
import { parseReturnTo } from "@/app/lib/authConfig";
import {
  SESSION_COOKIE,
  adminKeyMatches,
  currentSession,
  keyPagePath,
  redirectToPath,
  selfHosted,
  setSessionCookie,
} from "@/app/lib/selfHostSession";

// The client's Convex token refresh; `null` once signed out.
export async function GET(): Promise<NextResponse<{ token: string | null }>> {
  const session = selfHosted ? await currentSession() : null;

  return NextResponse.json(
    { token: session?.token ?? null },
    { headers: { "Cache-Control": "no-store" } },
  );
}

// Both end in a full page load, so the root layout renders the new session.
export async function POST(request: NextRequest): Promise<NextResponse> {
  const form = await request.formData();
  const key = form.get("key");
  const returnToValue = form.get("returnTo");
  const returnTo =
    parseReturnTo(typeof returnToValue === "string" ? returnToValue : null) ??
    "/";
  if (!selfHosted || typeof key !== "string" || !adminKeyMatches(key)) {
    return redirectToPath(keyPagePath(returnTo, "key"), 303);
  }

  const response = redirectToPath(returnTo, 303);
  await setSessionCookie(request, response);

  return response;
}

export async function DELETE(): Promise<NextResponse> {
  const response = new NextResponse(null, { status: 204 });
  response.cookies.delete(SESSION_COOKIE);

  return response;
}
