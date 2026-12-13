import {
  SELF_HOST_ADMIN,
  SELF_HOST_ALGORITHM,
  SELF_HOST_AUDIENCE,
  SELF_HOST_ISSUER,
  SELF_HOST_KEY_ID,
  publicJwk,
} from "@broods/convex/model/selfHostAuth";
import { SignJWT, importJWK, jwtVerify, type JWK } from "jose";
import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import { createHash, timingSafeEqual } from "node:crypto";
import type { SessionUser } from "@/app/lib/session";

export const SESSION_COOKIE = "broods-session";
export const SESSION_TTL_SECONDS = 12 * 60 * 60;
// Convex trusts only SELF_HOST_AUDIENCE, so the cookie's token is useless to it.
const SESSION_AUDIENCE = "broods-dashboard-session";
// A Convex token copied before sign-out dies within this.
const CONVEX_TOKEN_TTL_SECONDS = 15 * 60;
const MIN_ADMIN_SECRET_LENGTH = 32;

export const selfHosted = Boolean(process.env.BROODS_SESSION_SIGNING_KEY);

const ADMIN: SessionUser = {
  email: SELF_HOST_ADMIN.email,
  firstName: SELF_HOST_ADMIN.firstName,
  id: SELF_HOST_ADMIN.subject,
  lastName: null,
  profilePictureUrl: null,
};

const ADMIN_SECRET = process.env.ADMIN_ACCOUNT_SECRET?.trim() ?? "";
// Better Auth's SSO routes live on the Convex deployment (`packages/convex/sso/auth.ts`).
const CONVEX_SITE_URL = process.env.CONVEX_SITE_URL?.replace(/\/$/, "") ?? "";
const SSO_COOKIE_PREFIXES = ["better-auth.", "__Secure-better-auth."];

// Checked at startup, so a bad key or a guessable secret fails the server, not each sign-in.
const SIGNING_JWK: JWK | null = selfHosted
  ? JSON.parse(process.env.BROODS_SESSION_SIGNING_KEY ?? "")
  : null;
if (selfHosted && ADMIN_SECRET.length < MIN_ADMIN_SECRET_LENGTH) {
  throw new Error(
    `ADMIN_ACCOUNT_SECRET must be at least ${MIN_ADMIN_SECRET_LENGTH} characters on a self-hosted dashboard`,
  );
}

type SigningKey = Awaited<ReturnType<typeof importJWK>>;

let signingKeys:
  | Promise<{ privateKey: SigningKey; publicKey: SigningKey }>
  | undefined;

export function adminKeyMatches(key: string): boolean {
  if (!ADMIN_SECRET) return false;

  return timingSafeEqual(digest(key.trim()), digest(ADMIN_SECRET));
}

export async function currentSession(): Promise<{
  token: string;
  user: SessionUser;
} | null> {
  const user = await verifySessionToken(
    (await cookies()).get(SESSION_COOKIE)?.value,
  );
  if (!user) return null;

  return {
    token: await signToken(user, SELF_HOST_AUDIENCE, CONVEX_TOKEN_TTL_SECONDS),
    user: user,
  };
}

// Sets the dashboard session on `response`: the admin's after the key, a person's after SSO.
export async function setSessionCookie(
  request: NextRequest,
  response: NextResponse,
  user: SessionUser = ADMIN,
): Promise<void> {
  response.cookies.set({
    httpOnly: true,
    maxAge: SESSION_TTL_SECONDS,
    name: SESSION_COOKIE,
    path: "/",
    sameSite: "lax",
    // Behind a TLS-terminating proxy the request itself arrives over http.
    secure:
      request.nextUrl.protocol === "https:" ||
      request.headers.get("x-forwarded-proto") === "https",
    value: await signToken(user, SESSION_AUDIENCE, SESSION_TTL_SECONDS),
  });
}

export function ssoConfigured(): boolean {
  return CONVEX_SITE_URL.length > 0;
}

// Forwards a Better Auth request to the Convex deployment, as the browser sent it.
export async function ssoFetch(
  path: string,
  init: { method: string; headers: Headers; body?: ArrayBuffer },
): Promise<Response> {
  const headers = new Headers(init.headers);
  for (const name of ["host", "connection", "content-length"]) {
    headers.delete(name);
  }
  // Only Better Auth's own cookies go along; the dashboard session stays here.
  const cookie = (headers.get("cookie") ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) =>
      SSO_COOKIE_PREFIXES.some((prefix) => part.startsWith(prefix)),
    )
    .join("; ");
  headers.set("cookie", cookie);

  return await fetch(`${CONVEX_SITE_URL}${path}`, {
    method: init.method,
    headers: headers,
    body: init.body,
    redirect: "manual",
  });
}

// The person Better Auth signed in through SSO, read once to start the dashboard session.
export async function ssoSessionUser(
  request: NextRequest,
): Promise<SessionUser | null> {
  const response = await ssoFetch("/api/auth/get-session", {
    method: "GET",
    headers: new Headers({ cookie: request.headers.get("cookie") ?? "" }),
  });
  if (!response.ok) return null;
  const session: { user?: { id: string; email: string; name: string } } | null =
    await response.json();
  if (!session?.user) return null;

  return {
    email: session.user.email,
    firstName: session.user.name || null,
    id: session.user.id,
    lastName: null,
    profilePictureUrl: null,
  };
}

// The dashboard cookie carries the session from here on; Better Auth's own cookies go.
export function dropSsoCookies(
  request: NextRequest,
  response: NextResponse,
): void {
  for (const cookie of request.cookies.getAll()) {
    if (SSO_COOKIE_PREFIXES.some((prefix) => cookie.name.startsWith(prefix))) {
      response.cookies.delete(cookie.name);
    }
  }
}

export function keyPagePath(returnTo: string, error?: "key" | "sso"): string {
  const query = new URLSearchParams({ returnTo: returnTo });
  // Better Auth appends its own `error` to a failed SSO return, so SSO keeps a separate flag.
  if (error === "key") query.set("error", "1");
  if (error === "sso") query.set("sso", "failed");

  return `/auth/key?${query}`;
}

// Relative Location: behind a proxy the request URL can carry the bind host, not the public one.
export function redirectToPath(path: string, status = 307): NextResponse {
  return new NextResponse(null, {
    headers: { Location: path },
    status: status,
  });
}

export async function verifySessionToken(
  token: string | undefined,
): Promise<SessionUser | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, (await keys()).publicKey, {
      audience: SESSION_AUDIENCE,
      issuer: SELF_HOST_ISSUER,
    });
    if (!payload.sub || typeof payload.email !== "string") return null;

    return {
      email: payload.email,
      firstName:
        typeof payload.given_name === "string" ? payload.given_name : null,
      id: payload.sub,
      lastName: null,
      profilePictureUrl: null,
    };
  } catch {
    return null;
  }
}

// `timingSafeEqual` throws on unequal lengths, so compare fixed-size digests.
function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function keys(): Promise<{ privateKey: SigningKey; publicKey: SigningKey }> {
  signingKeys ??= (async () => {
    const jwk = SIGNING_JWK ?? {};

    return {
      privateKey: await importJWK(jwk, SELF_HOST_ALGORITHM),
      publicKey: await importJWK(publicJwk(jwk), SELF_HOST_ALGORITHM),
    };
  })();

  return signingKeys;
}

async function signToken(
  user: SessionUser,
  audience: string,
  ttlSeconds: number,
): Promise<string> {
  return new SignJWT({
    email: user.email,
    ...(user.firstName ? { given_name: user.firstName } : {}),
  })
    .setProtectedHeader({ alg: SELF_HOST_ALGORITHM, kid: SELF_HOST_KEY_ID })
    .setIssuer(SELF_HOST_ISSUER)
    .setAudience(audience)
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .sign((await keys()).privateKey);
}
