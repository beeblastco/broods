import { GIT_TOKEN_PREFIX } from "@broods/convex/model/gitRepos";
import { createHmac, timingSafeEqual } from "node:crypto";
import { adminQuery, internal } from "../shared/convex/client.ts";
import { derivedKey } from "../shared/run-token.ts";

const HKDF_INFO = "broods-git-token";
// A revoke reaches git within this.
const SESSION_CHECK_TTL_MS = 5_000;
const SESSION_CACHE_MAX = 1_024;

export interface GitTokenClaims {
  sub: string;
  repoId: string;
  write: boolean;
  /** Unix seconds. */
  exp: number;
}

const sessions = new Map<
  string,
  { live: Promise<{ repoId: string; write: boolean } | null>; at: number }
>();

export function mintGitToken(claims: GitTokenClaims): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");

  return `${GIT_TOKEN_PREFIX}${payload}.${sign(payload).toString("base64url")}`;
}

/** The token's claims when it is signed, unexpired and its session still live; else null. */
export async function openGitToken(
  token: string,
  now = Date.now(),
): Promise<GitTokenClaims | null> {
  if (!token.startsWith(GIT_TOKEN_PREFIX)) return null;
  const [payload, signature, ...rest] = token
    .slice(GIT_TOKEN_PREFIX.length)
    .split(".");
  if (!payload || !signature || rest.length > 0) return null;
  const expected = sign(payload);
  const given = Buffer.from(signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected))
    return null;
  let claims: GitTokenClaims;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof claims.exp !== "number" || claims.exp * 1000 <= now) return null;
  const session = await liveSession(claims.sub, now);
  if (!session || session.repoId !== claims.repoId) return null;

  return { ...claims, write: claims.write && session.write };
}

async function liveSession(
  sub: string,
  now: number,
): Promise<{ repoId: string; write: boolean } | null> {
  const cached = sessions.get(sub);
  if (cached && now - cached.at < SESSION_CHECK_TTL_MS) return cached.live;
  if (sessions.size >= SESSION_CACHE_MAX) sessions.clear();
  const live = adminQuery(internal.git.repos.tokenSession, {
    sub: sub,
    now: now,
  });
  sessions.set(sub, { live: live, at: now });
  live.catch((): void => {
    sessions.delete(sub);
  });

  return await live;
}

function sign(payload: string): Buffer {
  return createHmac("sha256", derivedKey(HKDF_INFO)).update(payload).digest();
}
