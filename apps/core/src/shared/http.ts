import type { LookupFunction } from "node:net";
import { dns } from "bun";
import { apiErrorBody, type ApiErrorInit } from "@broods/convex/model/apiError";
import { ClientError } from "@broods/convex/model/clientError";
export { methodNotAllowed } from "@broods/convex/model/httpJson";
import {
  isDeniedAddress,
  type GuardedFetchOptions,
} from "../harness/isolate/runner/pinned-fetch.mjs";

const COMPRESSED_ENCODING = /\b(?:br|compress|deflate|gzip|zstd)\b/i;
const PUBLIC_HOST_TTL_MS = 30_000;
const PUBLIC_HOSTS_MAX = 1_024;

const publicHosts = new Map<string, PublicHost & { expiresAt: number }>();

/** `publicHostFetch` for an SDK option typed as the global `fetch`. */
export const PUBLIC_HOST_FETCH: typeof fetch = Object.assign(
  (
    input: string | URL | Request,
    init?: BunFetchRequestInit,
  ): Promise<Response> => publicHostFetch(input, init),
  { preconnect: fetch.preconnect },
);
// Reads the global per call, so a fetch stubbed in later (tests) still applies.
const GLOBAL_FETCH: typeof fetch = Object.assign(
  (
    input: string | URL | Request,
    init?: BunFetchRequestInit,
  ): Promise<Response> => fetch(input, init),
  { preconnect: fetch.preconnect },
);

export interface CoreRequest {
  method: string;
  path: string;
  search: string;
  query: URLSearchParams;
  /** Keys lowercased. */
  headers: Record<string, string>;
  body: string;
  /** Rightmost X-Forwarded-For hop or the socket address, never the spoofable leftmost. */
  clientIp: string;
}

export interface RequestContext {
  requestId: string;
  deadlineMs: number;
  waitUntil(promise: Promise<unknown>): void;
  /** Aborted when the pod's worker pool reclaims this run's slot. */
  abortSignal?: AbortSignal;
  // Resolves once the run holds a slot again, `deadlineMs` moved to it. The lease is the
  // harness's `LiveOwner`, spelled out so the SDK, which typechecks this file, skips the harness.
  yieldSlot?(
    lease:
      | {
          conversationKey: string;
          ownerEventId: string;
          ownerGeneration: number;
        }
      | undefined,
  ): Promise<void>;
}

export interface PublicHost {
  address: string;
  family: 4 | 6;
}

/** Test seam: `guardedFetch`'s injectable options, never its switches. Production passes none. */
export type PinnedFetchTransport = Pick<
  GuardedFetchOptions,
  "allowAddresses" | "ca" | "lookup"
>;

export function errorResponse(
  status: number,
  message: string,
  init: ApiErrorInit = {},
  headers: Record<string, string> = {},
): Response {
  return jsonResponse(status, apiErrorBody(status, message, init), headers);
}

export function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: status,
    headers: {
      "content-type": "application/json",
      ...headers,
    },
  });
}

/** For a body a tenant-chosen host sends: null past `maxBytes`, without buffering the rest. */
export async function readCappedBody(
  response: Response,
  maxBytes: number,
): Promise<Buffer | null> {
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();

    return null;
  }
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const read = await reader?.read();
    if (!read || read.done) break;
    size += read.value.byteLength;
    if (size > maxBytes) {
      await reader?.cancel();

      return null;
    }
    chunks.push(read.value);
  }

  return Buffer.concat(chunks, size);
}

export function normalizePath(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

export function parseJsonBody(request: Pick<CoreRequest, "body">): unknown {
  if (!request.body.trim()) {
    return {};
  }

  try {
    return JSON.parse(request.body);
  } catch (err) {
    throw new ClientError(
      `Invalid request JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// A config-time string check that cannot catch DNS rebinding: fetch with `redirect: "error"`.
export function assertPublicHttpsUrl(value: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ClientError(`${label} must be a valid URL`);
  }
  if (url.protocol !== "https:") {
    throw new ClientError(`${label} must use https`);
  }
  if (isPrivateHostname(url.hostname)) {
    throw new ClientError(
      `${label} must not point to a private or internal address`,
    );
  }

  return url;
}

export function channelApiFetch(apiUrl: string | undefined): typeof fetch {
  return apiUrl ? PUBLIC_HOST_FETCH : GLOBAL_FETCH;
}

/** The checked address of a tenant-chosen host, kept 30 s. Throws when any record is private. */
export async function publicHostAddress(
  hostname: string,
  signal?: AbortSignal | null,
): Promise<PublicHost> {
  if (isPrivateHostname(hostname)) {
    throw new Error(`Refusing to reach private address ${hostname}`);
  }
  const known = publicHosts.get(hostname);
  if (known && known.expiresAt > Date.now()) return known;
  // The resolver knows an IPv6 literal only without its brackets.
  const addresses = await lookupUntilAborted(
    hostname.replace(/^\[|\]$/g, ""),
    signal,
  );
  // One address is pinned, and a cluster often has no IPv6 route.
  const pinned = addresses.find((entry) => entry.family === 4) ?? addresses[0];
  if (!pinned) {
    throw new Error(`${hostname} did not resolve`);
  }
  if (addresses.some((entry): boolean => isDeniedAddress(entry.address))) {
    throw new Error(`${hostname} resolves to a private address`);
  }
  const validated = {
    address: pinned.address,
    family: pinned.family,
    expiresAt: Date.now() + PUBLIC_HOST_TTL_MS,
  };
  if (publicHosts.size >= PUBLIC_HOSTS_MAX) {
    publicHosts.clear();
  }
  publicHosts.set(hostname, validated);

  return validated;
}

/**
 * For tenant-chosen hosts: refuses any private or metadata address, then connects to the validated
 * one with the name in SNI and `Host`, so nothing can rebind inward. Not `guardedFetch`: the AI
 * SDK needs Bun's streaming `Response`. No redirects: they would leave the pinned address.
 * Only uncompressed replies, so callers cap what they read.
 */
export async function publicHostFetch(
  input: string | URL | Request,
  init?: BunFetchRequestInit,
): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const hostname = url.hostname;
  const host = url.host;
  const request = input instanceof Request ? input : undefined;
  const { address, family } = await publicHostAddress(
    hostname,
    init?.signal ?? request?.signal,
  );
  url.hostname = family === 6 ? `[${address}]` : address;
  const headers = new Headers(init?.headers ?? request?.headers);
  headers.set("accept-encoding", "identity");
  headers.set("host", host);
  const response = await fetch(url, {
    ...(request
      ? { method: request.method, body: request.body, signal: request.signal }
      : {}),
    ...init,
    decompress: false,
    headers: headers,
    // Manual hands the 3xx back unfollowed, for a caller that checks each hop itself.
    redirect: init?.redirect === "manual" ? "manual" : "error",
    tls: { serverName: hostname },
  }).catch((error: unknown): never => {
    // Unpin an address that will not connect, so the next call can reach another record.
    publicHosts.delete(hostname);
    throw error;
  });

  return uncompressed(response, hostname);
}

/** `publicHostAddress` as a node `lookup`. Node skips it for an IP literal: check those first. */
export const publicHostLookup: LookupFunction = async (
  hostname,
  options,
  callback,
): Promise<void> => {
  let host: PublicHost;
  try {
    host = await publicHostAddress(hostname);
  } catch (error) {
    callback(error as Error, []);

    return;
  }
  if (options.all) callback(null, [host]);
  else callback(null, host.address, host.family);
};

/** Sends an axios client's requests through `publicHostFetch`; use as a request interceptor. */
export function withPublicHostFetch<T extends object>(config: T): T {
  return Object.assign(config, {
    adapter: "fetch",
    // No `Request`, so axios passes the url and init instead of a streaming body.
    env: { fetch: PUBLIC_HOST_FETCH, Request: null },
  });
}

export function resetPublicHostsForTests(): void {
  publicHosts.clear();
}

function isPrivateHostname(hostname: string): boolean {
  // A trailing DNS dot names the same host: `localhost.` is `localhost`.
  const bare = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const host = bare.endsWith(".") ? bare.slice(0, -1) : bare;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }

  // The URL parser turns `::ffff:10.0.0.1` into hex groups `isDeniedAddress` cannot read.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) {
    return host.startsWith("::ffff:") || isDeniedAddress(host);
  }

  return false;
}

async function lookupUntilAborted(
  hostname: string,
  signal: AbortSignal | null | undefined,
): Promise<Awaited<ReturnType<typeof dns.lookup>>> {
  if (!signal) return dns.lookup(hostname);
  signal.throwIfAborted();
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const onAbort = (): void => reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([dns.lookup(hostname), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

// Refuses a compressed reply; an error or an empty one keeps its status and headers, not the body.
async function uncompressed(
  response: Response,
  hostname: string,
): Promise<Response> {
  const encoding = response.headers.get("content-encoding") ?? "";
  if (response.status === 204 || !COMPRESSED_ENCODING.test(encoding)) {
    return response;
  }
  const body = await readCappedBody(response, 0);
  if (response.ok && !body) {
    throw new Error(`${hostname} sent a compressed reply`);
  }
  const headers = new Headers(response.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");

  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: headers,
  });
}
