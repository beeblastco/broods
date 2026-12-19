import { Buffer } from "node:buffer";
import { createHmac, timingSafeEqual } from "node:crypto";
import { derivedKey } from "../../shared/run-token.ts";
import type { SandboxExecutor, SandboxReservationRef } from "./types.ts";
import { shellQuote } from "./utils.ts";

export const PORT_TOKEN_HEADER = "x-broods-port-token";
// An env value past 128 KiB fails exec on Linux; base64 makes a body 4/3 as large.
export const MAX_RELAY_BODY_BYTES = 96 * 1024;

const PORT_TOKEN_PREFIX = "bpt_";
const HKDF_INFO = "broods-port-token";
const BODY_ENV = "BROODS_PORT_BODY";
const NO_CURL_EXIT = 127;
const DROPPED_REQUEST_HEADERS = new Set([
  "connection",
  "content-length",
  "expect",
  "host",
  "keep-alive",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const DROPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "content-length",
  "keep-alive",
  "transfer-encoding",
]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

const wakesInFlight = new Map<string, Promise<void>>();

interface PortTokenClaims {
  sub: string;
  exp: number;
}

export interface PortRelayRequest {
  port: number;
  // The path and query the sandbox's server sees, starting with `/`.
  target: string;
  method: string;
  headers: Headers;
  body: Uint8Array | null;
  timeoutSeconds: number;
  outputLimitBytes: number;
}

// Signed, not encrypted: the claims are a session id and an expiry, nothing secret.
export function sealPortToken(sub: string, expiresAt: number): string {
  const payload = Buffer.from(
    JSON.stringify({ sub: sub, exp: expiresAt }),
  ).toString("base64url");

  return `${PORT_TOKEN_PREFIX}${payload}.${sign(payload).toString("base64url")}`;
}

// The session a token names, or null when it is forged or expired; revocation is the row's.
export function openPortToken(token: string, now = Date.now()): string | null {
  if (!token.startsWith(PORT_TOKEN_PREFIX)) return null;
  const [payload, signature, ...rest] = token
    .slice(PORT_TOKEN_PREFIX.length)
    .split(".");
  if (!payload || !signature || rest.length > 0) return null;
  const expected = sign(payload);
  const given = Buffer.from(signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected))
    return null;
  let claims: PortTokenClaims;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof claims.sub !== "string" || typeof claims.exp !== "number")
    return null;

  return claims.exp > now ? claims.sub : null;
}

/**
 * Sends one HTTP request to a port inside the sandbox by running curl there through `run`,
 * so it works on every provider that runs commands. The answer is buffered, not streamed.
 */
export async function relayPortRequest(
  executor: SandboxExecutor,
  ref: SandboxReservationRef,
  request: PortRelayRequest,
): Promise<Response> {
  const result = await executor.run({
    ...ref,
    code: relayScript(request),
    timeoutSeconds: request.timeoutSeconds,
    outputLimitBytes: request.outputLimitBytes,
    ...(request.body?.byteLength
      ? { env: { [BODY_ENV]: Buffer.from(request.body).toString("base64") } }
      : {}),
  });
  if (result.exitCode === NO_CURL_EXIT)
    return relayError(502, "The sandbox has no curl to reach its port");
  if (result.truncated)
    return relayError(502, "The port's answer is larger than the relay holds");
  if (!result.ok)
    return relayError(
      502,
      `Nothing answered on port ${request.port}: ${result.stderr.trim() || `exit ${result.exitCode}`}`,
    );

  return parseCurlResponse(Buffer.from(result.stdout.trim(), "base64"));
}

// Resumes a suspended reservation before its port is reached; requests that arrive together
// share one resume. A provider without resume (a machine) only gets its row marked running.
export async function wakeInstance(
  executor: SandboxExecutor,
  ref: SandboxReservationRef & { reservationKey: string },
  markRunning: () => Promise<unknown>,
): Promise<void> {
  const pending =
    wakesInFlight.get(ref.reservationKey) ??
    (async (): Promise<void> => {
      await executor.resume?.(ref);
      await markRunning();
    })().finally((): void => {
      wakesInFlight.delete(ref.reservationKey);
    });
  wakesInFlight.set(ref.reservationKey, pending);

  await pending;
}

export function relayScript(request: PortRelayRequest): string {
  const args = ["-sS", "-i", "--max-time", String(request.timeoutSeconds)];
  args.push(
    ...(request.method === "HEAD" ? ["-I"] : ["-X", request.method]),
    "-H",
    "Expect:",
  );
  request.headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (
      DROPPED_REQUEST_HEADERS.has(lower) ||
      lower === PORT_TOKEN_HEADER ||
      lower.startsWith("x-forwarded-")
    )
      return;
    args.push("-H", `${name}: ${value}`);
  });
  if (request.body?.byteLength) args.push("--data-binary", "@-");
  args.push(`http://127.0.0.1:${request.port}${request.target}`);
  const curl = `curl ${args.map(shellQuote).join(" ")}`;

  return [
    "set -o pipefail",
    `command -v curl >/dev/null 2>&1 || exit ${NO_CURL_EXIT}`,
    request.body?.byteLength
      ? `printf %s "$${BODY_ENV}" | base64 -d | ${curl} | base64 | tr -d '\\n'`
      : `${curl} | base64 | tr -d '\\n'`,
  ].join("\n");
}

// curl -i writes the status line and headers, a blank line, then the body as it came.
export function parseCurlResponse(raw: Buffer): Response {
  let rest = raw;
  for (;;) {
    const end = rest.indexOf("\r\n\r\n");
    if (end < 0) return relayError(502, "The port answered with no HTTP head");
    const head = rest.subarray(0, end).toString("latin1").split("\r\n");
    const status = Number(head[0]?.split(" ")[1]);
    rest = rest.subarray(end + 4);
    if (!Number.isInteger(status) || status < 100 || status > 599)
      return relayError(502, "The port answered with no HTTP status");
    if (status >= 100 && status < 200 && status !== 101) continue;
    const headers = new Headers();
    for (const line of head.slice(1)) {
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      const name = line.slice(0, colon).trim();
      if (DROPPED_RESPONSE_HEADERS.has(name.toLowerCase())) continue;
      headers.append(name, line.slice(colon + 1).trim());
    }

    return new Response(
      NULL_BODY_STATUSES.has(status) ? null : new Uint8Array(rest),
      { status: status, headers: headers },
    );
  }
}

function relayError(status: number, message: string): Response {
  return Response.json({ error: message }, { status: status });
}

function sign(payload: string): Buffer {
  return createHmac("sha256", derivedKey(HKDF_INFO)).update(payload).digest();
}
