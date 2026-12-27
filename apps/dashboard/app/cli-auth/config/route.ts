// Read by `broods login` before anyone is signed in: where the CLI collects its login,
// and that the page asks for the code, so the link must not carry it.

import { advertisedBaseUrl } from "@/app/lib/serverPage";

export const dynamic = "force-dynamic";

export function GET(): Response {
  try {
    return Response.json({ base_url: advertisedBaseUrl(), typed_code: true });
  } catch (error) {
    console.error("[cli-auth] no usable BROODS_BASE_URL", error);

    return new Response("this dashboard has no usable BROODS_BASE_URL", {
      status: 500,
    });
  }
}
