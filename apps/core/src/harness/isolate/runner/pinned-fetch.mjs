// SSRF guard: validate every resolved address, then connect to the validated one.
// Messages stay neutral: each caller labels them for its audience (runner.mjs adds "ctx.fetch").

import http from "node:http";
import https from "node:https";
import { lookup as defaultLookup } from "node:dns/promises";

export const BODY_LIMIT_BYTES = 5 * 1024 * 1024;
export const FETCH_TIMEOUT_MS = 30_000;
export const REDIRECT_LIMIT = 5;
const BODY_HEADERS = new Set([
  "content-encoding",
  "content-language",
  "content-length",
  "content-location",
  "content-type",
]);
const CREDENTIAL_HEADERS = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
]);
export const DENY_CIDRS = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "169.254.0.0/16",
  "127.0.0.0/8",
  "100.64.0.0/10",
  "192.0.0.0/24",
  "198.18.0.0/15",
  "224.0.0.0/4",
  "240.0.0.0/4",
];

// Each redirect hop is revalidated, but http is a valid hop: redirectLimit 0 keeps a caller on TLS.
export async function guardedFetch(url, init, opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs)
    ? Math.max(0, Number(opts.timeoutMs))
    : FETCH_TIMEOUT_MS;
  const controller = new AbortController();
  const deadlineAt = Date.now() + timeoutMs;
  let timeout;
  const timeoutPromise = new Promise((_, reject) => {
    timeout = setTimeout(() => {
      controller.abort();
      reject(new DOMException("timed out", "TimeoutError"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      guardedFetchWithDeadline(url, sanitizeFetchInit(init), {
        ...opts,
        signal: controller.signal,
        deadlineAt: deadlineAt,
        redirectLimit: Number.isInteger(opts.redirectLimit)
          ? Math.max(0, opts.redirectLimit)
          : REDIRECT_LIMIT,
        redirects: 0,
      }),
      timeoutPromise,
    ]);
  } catch (error) {
    // Whichever clock fires first, socket or deadline, a caller sees one kind of timeout.
    if (controller.signal.aborted || Date.now() >= deadlineAt) {
      throw new DOMException("timed out", "TimeoutError");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function guardedFetchWithDeadline(url, init, state) {
  if (state.redirects > state.redirectLimit) {
    throw new Error("redirect limit exceeded");
  }
  throwIfAborted(state.signal);
  const parsed = validateHttpUrl(url);
  const pinned = await resolveAllowedAddress(parsed.hostname, state);
  const response = await requestPinned(parsed, pinned, init, state);
  if (isRedirect(response.status)) {
    const location = response.headers.location;
    if (!location) throw new Error("redirect missing location");
    const next = new URL(location, parsed);

    return guardedFetchWithDeadline(
      next.toString(),
      redirectInit(response.status, init, next.origin !== parsed.origin),
      {
        ...state,
        redirects: state.redirects + 1,
      },
    );
  }

  return response;
}

function validateHttpUrl(value) {
  if (typeof value !== "string" && !(value instanceof URL)) {
    throw new Error("url must be a string or URL");
  }
  const parsed = new URL(value);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("only http(s) URLs are supported");
  }
  if (!parsed.hostname) {
    throw new Error("URL must include a hostname");
  }

  return parsed;
}

async function resolveAllowedAddress(hostname, state) {
  const resolver = state.lookup ?? defaultLookup;
  const allowed = state.allowAddresses ?? [];
  const addresses = await resolver(hostname, { all: true, verbatim: false });
  const normalized = Array.isArray(addresses) ? addresses : [addresses];
  if (normalized.length === 0) {
    throw new Error(`hostname ${hostname} did not resolve`);
  }
  for (const address of normalized) {
    if (
      !address ||
      typeof address.address !== "string" ||
      (!allowed.includes(address.address) && isDeniedAddress(address.address))
    ) {
      throw new Error(`blocked private or metadata address for ${hostname}`);
    }
  }

  return normalized[0];
}

function requestPinned(parsed, pinned, init, state) {
  return new Promise((resolve, reject) => {
    throwIfAborted(state.signal);
    const client = parsed.protocol === "https:" ? https : http;
    const headers = normalizeRequestHeaders(init.headers);
    headers.Host = parsed.host;
    const request = client.request(
      {
        protocol: parsed.protocol,
        hostname: pinned.address,
        family: pinned.family,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        method: init.method === undefined ? "GET" : String(init.method),
        path: `${parsed.pathname}${parsed.search}`,
        headers: headers,
        servername: parsed.hostname,
        // No agent: Bun fails a pooled socket the server already closed ("socket hang up"),
        // and an agent would bypass an injected createConnection.
        agent: state.createConnection ? undefined : false,
        signal: state.signal,
        createConnection: state.createConnection,
        ca: state.ca,
        timeout: Math.max(1, state.deadlineAt - Date.now()),
      },
      async (response) => {
        try {
          const status = response.statusCode ?? 0;
          const skipBody =
            isRedirect(status) ||
            (state.binary && (status < 200 || status >= 300));
          const body = skipBody
            ? new Uint8Array(0)
            : await readBodyBytes(response, state.bodyLimitBytes);
          if (skipBody) {
            response.resume();
          }
          resolve({
            status: status,
            headers: responseHeadersToRecord(response.headers),
            ...(state.binary
              ? { bodyBytes: body }
              : { bodyText: new TextDecoder().decode(body) }),
          });
        } catch (error) {
          reject(error);
        }
      },
    );
    request.on("timeout", () => {
      request.destroy(new DOMException("timed out", "TimeoutError"));
    });
    request.on("error", reject);
    try {
      writeRequestBody(request, init.body);
    } catch (error) {
      request.destroy(error);
    }
  });
}

function normalizeRequestHeaders(headers) {
  const result = {};
  if (headers == null) return result;
  if (headers instanceof Headers) {
    for (const [key, value] of headers.entries()) {
      if (key.toLowerCase() !== "host") result[key] = value;
    }

    return result;
  }
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const key = String(entry[0]);
      if (key.toLowerCase() !== "host") result[key] = String(entry[1]);
    }

    return result;
  }
  if (typeof headers === "object") {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() !== "host" && value !== undefined)
        result[key] = String(value);
    }

    return result;
  }
  throw new Error("init headers must be an object, array, or Headers");
}

function responseHeadersToRecord(headers) {
  const result = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    result[key] = Array.isArray(value) ? value.join(", ") : String(value);
  }

  return result;
}

function writeRequestBody(request, body) {
  if (body === undefined || body === null) {
    request.end();

    return;
  }
  if (typeof body === "string" || body instanceof Uint8Array) {
    request.end(body);

    return;
  }
  if (body instanceof ArrayBuffer) {
    request.end(new Uint8Array(body));

    return;
  }
  if (ArrayBuffer.isView(body)) {
    request.end(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));

    return;
  }
  throw new Error("init body must be a string or bytes");
}

export function isDeniedAddress(address) {
  if (address.includes(":")) {
    const normalized = address.toLowerCase();
    // A leading "::" parses to NaN: unspecified, loopback, IPv4-mapped and
    // IPv4-compatible. fc00 and up is ULA, link-local, site-local, multicast.
    const firstGroup = Number.parseInt(normalized, 16);

    return (
      !(firstGroup > 0 && firstGroup < 0xfc00) ||
      normalized.startsWith("64:ff9b:") ||
      normalized.startsWith("2002:")
    );
  }
  const numeric = ipv4ToInt(address);
  if (numeric === null) return true;

  return DENY_CIDRS.some((cidr) => ipv4InCidr(numeric, cidr));
}

function ipv4ToInt(address) {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = (value << 8) + octet;
  }

  return value >>> 0;
}

function ipv4InCidr(address, cidr) {
  const [base, bitsRaw] = cidr.split("/");
  const bits = Number(bitsRaw);
  const baseInt = ipv4ToInt(base);
  if (baseInt === null || !Number.isInteger(bits)) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;

  return (address & mask) === (baseInt & mask);
}

function isRedirect(status) {
  return (
    status === 301 ||
    status === 302 ||
    status === 303 ||
    status === 307 ||
    status === 308
  );
}

async function readBodyBytes(response, limitBytes) {
  const limit = Number.isFinite(limitBytes) ? limitBytes : BODY_LIMIT_BYTES;
  const declared = Number(response.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) {
    response.destroy();
    throw new Error(bodyLimitMessage(limit));
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of response) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    total += bytes.byteLength;
    if (total > limit) {
      response.destroy();
      throw new Error(bodyLimitMessage(limit));
    }
    chunks.push(bytes);
  }

  return concatBytes(chunks, total);
}

function bodyLimitMessage(limitBytes) {
  return `response body exceeded ${Math.round(limitBytes / (1024 * 1024))}MB`;
}

function concatBytes(chunks, total) {
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return result;
}

// Fetch's redirect rules: 303 (and 301/302 after a POST) turn into a bodiless GET.
function redirectInit(status, init, crossOrigin) {
  const next = crossOrigin ? withoutHeaders(init, CREDENTIAL_HEADERS) : init;
  const method = (next.method ?? "GET").toUpperCase();
  const asGet =
    status === 303
      ? method !== "HEAD"
      : (status === 301 || status === 302) && method === "POST";
  if (!asGet) return next;

  return {
    ...withoutHeaders(next, BODY_HEADERS),
    method: "GET",
    body: undefined,
  };
}

function withoutHeaders(init, names) {
  const headers = normalizeRequestHeaders(init.headers);
  for (const key of Object.keys(headers)) {
    if (names.has(key.toLowerCase())) delete headers[key];
  }

  return { ...init, headers: headers };
}

function sanitizeFetchInit(init) {
  if (init == null) return {};
  if (typeof init !== "object" || Array.isArray(init)) {
    throw new Error("init must be an object");
  }
  const result = {};
  if (init.method !== undefined) result.method = String(init.method);
  if (init.headers !== undefined) result.headers = init.headers;
  if (init.body !== undefined) result.body = init.body;

  return result;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new Error("timed out");
  }
}
