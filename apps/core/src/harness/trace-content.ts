import { createHmac, hkdfSync } from "node:crypto";
import { requireEnv } from "../shared/env.ts";

const CONTENT_HASH_PREFIX = "hmac-sha256:";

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
