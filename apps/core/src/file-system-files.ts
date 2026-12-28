// The file server's API for a worker sandbox, which cannot reach the file server: a files token
// opens its disk.

import { ClientError } from "@broods/convex/model/clientError";
import type { FileSystemRevocation } from "@broods/convex/model/fileSystem";
import {
  usedDisk,
  verifyFileSystemToken,
  type FileSystemTokenClaims,
} from "./harness/sandbox/file-system-mount.ts";
import { optionalEnv } from "./shared/env.ts";
import { errorResponse, methodNotAllowed } from "./shared/http.ts";
import { getStorage } from "./shared/storage.ts";

export const FILE_SYSTEM_FILES_PREFIX = "/v1/file-system";

const ROUTE =
  /^\/v1\/file-system\/v1\/disks\/([a-z0-9-]{1,64})\/(file|files|rename)$/;
const METHODS: Readonly<Record<string, string[]>> = {
  file: ["GET", "HEAD", "PUT", "POST", "PATCH", "DELETE"],
  files: ["GET"],
  rename: ["POST"],
};
// The two modes `FileSystemDisk.write` and `chmod` send; owner ids stay the file server's own.
const FILE_MODES: ReadonlySet<string> = new Set(["438", "511"]);
// A command makes many file calls; a disabled account loses them within this, well inside a token.
const ACCOUNT_CHECK_TTL_MS = 15_000;
const accountChecks = new Map<
  string,
  { active: Promise<boolean>; at: number }
>();
// The file server's own cap on one call's body; past it nothing is forwarded.
export const FILE_SYSTEM_BODY_LIMIT_BYTES = 64 * 1024 * 1024;
// A revoke reaches the files route within this, far inside a files token's one command.
const REVOCATION_CHECK_TTL_MS = 5_000;
const revocations = new Map<
  string,
  { revoked: Promise<FileSystemRevocation | null>; at: number }
>();
/** On every 503 of a file call: a bucket or a mount that is away is soon back. */
export const FILE_RETRY_HEADERS = { "Retry-After": "5" };
const BODY_TOO_LARGE = "A file write takes up to 64 MiB per call";
const PASSED_HEADERS = [
  "accept-ranges",
  "content-length",
  "content-range",
  "content-type",
  "retry-after",
  "x-file-system-version",
];

/** What a body cut off by `byteCap` rejects its fetch with. */
export class BodyTooLargeError extends Error {
  constructor() {
    super(BODY_TOO_LARGE);
  }
}

export function routesToFileSystemFiles(pathname: string): boolean {
  return pathname.startsWith(`${FILE_SYSTEM_FILES_PREFIX}/`);
}

/**
 * Forwards one file call to the file server when the bearer is a live files token for that disk.
 */
export async function handleFileSystemFilesRequest(
  request: Request,
): Promise<Response> {
  const url = new URL(request.url);
  const [, disk, route] = ROUTE.exec(url.pathname) ?? [];
  const methods = route ? METHODS[route] : undefined;
  if (!disk || !methods) return errorResponse(404, "Not found");
  if (!methods.includes(request.method)) return methodNotAllowed(methods);
  const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "");
  const claims = bearer ? mintedClaims(bearer) : null;
  const reads = request.method === "GET" || request.method === "HEAD";
  if (
    claims?.disk !== disk ||
    claims.aud !== "files" ||
    (!reads && !claims.write)
  )
    return errorResponse(401, "missing or wrong disk token");
  if (!claims.account || !(await accountActive(claims.account)))
    return errorResponse(401, "the token's account is not active");
  const revoked = await diskRevocation(disk);
  if (!revoked || isRevoked(claims, revoked))
    return errorResponse(401, "the disk token was revoked");
  if (
    Number(request.headers.get("content-length")) > FILE_SYSTEM_BODY_LIMIT_BYTES
  )
    return errorResponse(413, BODY_TOO_LARGE);
  const query = new URLSearchParams();
  const path = url.searchParams.get("path");
  const mode = url.searchParams.get("mode");
  const ifVersion = url.searchParams.get("if_version");
  if (path !== null) query.set("path", path);
  if (mode !== null && FILE_MODES.has(mode)) query.set("mode", mode);
  if (ifVersion !== null) query.set("if_version", ifVersion);
  for (const flag of ["append", "create", "recursive"])
    if (url.searchParams.get(flag) === "1") query.set(flag, "1");
  for (const name of ["limit", "cursor"]) {
    const value = url.searchParams.get(name);
    if (value !== null) query.set(name, value);
  }
  const range = request.headers.get("range");
  const contentType = request.headers.get("content-type");
  const upstream = await usedDisk(disk)
    .forward(request.method, `/${route}?${query.toString()}`, {
      headers: {
        ...(range ? { Range: range } : {}),
        ...(contentType ? { "Content-Type": contentType } : {}),
      },
      ...(request.body
        ? {
            body: request.body.pipeThrough(
              byteCap(FILE_SYSTEM_BODY_LIMIT_BYTES),
            ),
          }
        : {}),
    })
    .catch((error: unknown): Response => {
      if (error instanceof BodyTooLargeError)
        return errorResponse(413, error.message);
      if (error instanceof ClientError)
        return errorResponse(503, error.data.message, {}, FILE_RETRY_HEADERS);
      throw error;
    });
  const headers = new Headers();
  for (const name of PASSED_HEADERS) {
    const value = upstream.headers.get(name);
    if (value !== null) headers.set(name, value);
  }

  return new Response(upstream.body, {
    status: upstream.status,
    headers: headers,
  });
}

function isRevoked(
  { iat_ms: issuedAt, sub = "" }: FileSystemTokenClaims,
  revoked: FileSystemRevocation,
): boolean {
  return (
    issuedAt < (revoked.before ?? 0) ||
    issuedAt < (revoked.sub_before?.[sub] ?? 0) ||
    (revoked.subs ?? []).includes(sub)
  );
}

// While an operator rotates the secret, a running command's token is signed with the previous one.
function mintedClaims(token: string): FileSystemTokenClaims | null {
  for (const name of [
    "FILE_SYSTEM_TOKEN_SECRET",
    "FILE_SYSTEM_TOKEN_SECRET_PREVIOUS",
  ]) {
    const secret = optionalEnv(name);
    const claims = secret ? verifyFileSystemToken(secret, token) : null;
    if (claims) return claims;
  }

  return null;
}

function accountActive(accountId: string): Promise<boolean> {
  const now = Date.now();
  for (const [id, check] of accountChecks)
    if (now - check.at > ACCOUNT_CHECK_TTL_MS) accountChecks.delete(id);
  const known = accountChecks.get(accountId);
  if (known) return known.active;
  const active = getStorage()
    .accounts.getById(accountId)
    .then((account): boolean => account?.status === "active");
  accountChecks.set(accountId, { active: active, at: now });
  // A failed lookup is not kept: the next call asks again.
  active.catch((): void => {
    accountChecks.delete(accountId);
  });

  return active;
}

// A body with no length is counted as it streams, and cut off past the cap.
export function byteCap(max: number): TransformStream<Uint8Array, Uint8Array> {
  let seen = 0;

  return new TransformStream({
    transform: function (chunk, controller): void {
      seen += chunk.byteLength;
      if (seen > max) controller.error(new BodyTooLargeError());
      else controller.enqueue(chunk);
    },
  });
}

// Cached a few seconds: a command makes many file calls on one disk.
function diskRevocation(disk: string): Promise<FileSystemRevocation | null> {
  const now = Date.now();
  for (const [id, check] of revocations)
    if (now - check.at > REVOCATION_CHECK_TTL_MS) revocations.delete(id);
  const known = revocations.get(disk);
  if (known) return known.revoked;
  const revoked = usedDisk(disk).revocation();
  revocations.set(disk, { revoked: revoked, at: now });
  // A failed lookup is not kept: the next call asks again.
  revoked.catch((): void => {
    revocations.delete(disk);
  });

  return revoked;
}
