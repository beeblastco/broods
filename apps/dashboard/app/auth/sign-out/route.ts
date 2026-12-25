import { signOut } from "@workos-inc/authkit-nextjs";
import type { NextRequest } from "next/server";
import { redirectToPath } from "@/app/lib/selfHostSession";

// WorkOS sign-out as a page load. The session cookie goes along on a link from another site,
// which must not sign anyone out.
export async function GET(request: NextRequest): Promise<Response> {
  const from = request.headers.get("sec-fetch-site");
  if (from !== "cross-site" && from !== "same-site") await signOut();

  return redirectToPath("/");
}
