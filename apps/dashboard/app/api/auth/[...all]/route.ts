import { NextResponse, type NextRequest } from "next/server";
import { selfHosted, ssoConfigured, ssoFetch } from "@/app/lib/selfHostSession";

// Self-hosted SSO: Better Auth's sign-in, callback and SAML routes, served by the Convex
// deployment under the dashboard's own origin so its cookies and redirect URLs stay here.
export async function GET(request: NextRequest): Promise<NextResponse> {
  return await forward(request);
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  return await forward(request);
}

async function forward(request: NextRequest): Promise<NextResponse> {
  if (!selfHosted || !ssoConfigured()) {
    return new NextResponse(null, { status: 404 });
  }
  const response = await ssoFetch(
    request.nextUrl.pathname + request.nextUrl.search,
    {
      method: request.method,
      headers: request.headers,
      body: request.method === "GET" ? undefined : await request.arrayBuffer(),
    },
  );

  return new NextResponse(response.body, {
    headers: response.headers,
    status: response.status,
  });
}
