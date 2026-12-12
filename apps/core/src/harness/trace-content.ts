import { createHmac, hkdfSync } from "node:crypto";
import { requireEnv } from "../shared/env.ts";

const CONTENT_HASH_PREFIX = "hmac-sha256:";
const ERROR_TYPE = /^[A-Za-z0-9_.-]+$/;
const MAX_ERROR_TYPE_CHARS = 64;

const HKDF_INFO = "broods-trace-content";
const KEY_BYTES = 32;

const keys = new Map<string, { secret: string; key: Buffer }>();

// Keyed per account, so a short value such as a balance cannot be guessed from its hash.
export function hashTraceContent(
  accountId: string | undefined,
  value: unknown,
): string {
  const digest = createHmac("sha256", accountKey(accountId ?? ""))
    .update(canonicalJson(value))
    .digest("hex");

  return `${CONTENT_HASH_PREFIX}${digest}`;
}

// What a marked run records for an error: the type it carries and a hash of its message.
export function hashedErrorText(
  accountId: string | undefined,
  error: unknown,
  message: string,
): string {
  return `${errorType(error)}: ${hashTraceContent(accountId, message)}`;
}

function accountKey(accountId: string): Buffer {
  const secret = requireEnv("STAGE_TICKET_SECRET");
  const cached = keys.get(accountId);
  if (cached?.secret === secret) return cached.key;
  const key = Buffer.from(
    hkdfSync("sha256", secret, accountId, HKDF_INFO, KEY_BYTES),
  );
  keys.set(accountId, { secret: secret, key: key });

  return key;
}

function canonicalJson(value: unknown): string {
  return (
    JSON.stringify(value, (_key, item: unknown): unknown =>
      item !== null && typeof item === "object" && !Array.isArray(item)
        ? Object.fromEntries(
            Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)),
          )
        : item,
    ) ?? "null"
  );
}

// Read from the error's own fields, never from its message.
function errorType(error: unknown): string {
  if (error === null || typeof error !== "object") return "error";
  // A DOMException's numeric code is legacy; its name (TimeoutError) is the type.
  const code =
    "code" in error && !(error instanceof DOMException)
      ? error.code
      : undefined;
  const type = "type" in error ? error.type : undefined;
  const name = "name" in error ? error.name : undefined;
  for (const candidate of [code, type, name]) {
    const text = typeof candidate === "number" ? String(candidate) : candidate;
    if (typeof text === "string" && text !== "Error" && ERROR_TYPE.test(text)) {
      return text.slice(0, MAX_ERROR_TYPE_CHARS);
    }
  }

  return "error";
}
