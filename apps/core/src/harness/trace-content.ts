import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import {
  SEALED_ERROR,
  SEALED_SUFFIX,
} from "../../../../packages/broods/src/observability-contracts.ts";
import { requireEnv } from "../shared/env.ts";

const CONTENT_HASH_PREFIX = "hmac-sha256:";
const SEALED_PREFIX = "aes-256-gcm:";
const ERROR_TYPE = /^[A-Za-z0-9_.-]+$/;
const MAX_ERROR_TYPE_CHARS = 64;

const HASH_INFO = "broods-trace-content";
const SEAL_INFO = "broods-trace-content-seal";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
// One sealed chunk fits the 2048 bytes Tempo keeps of an attribute by default.
const SEALED_CHUNK_BYTES = 1480;
const CHUNK_SEPARATOR = ",";

const keys = new Map<string, { secret: string; key: Buffer }>();

// `true` is revealable by a permitted reader; `"hash-only"` keeps only the hash, and wins.
export type SensitiveContent = true | "hash-only";

export type TraceAttributes = Record<
  string,
  string | number | boolean | undefined
>;

// Where one sealed attribute lives: its ciphertext opens nowhere else.
export interface TraceSealScope {
  accountId: string;
  // `stage-<stage id>`: a renamed stage keeps it, a recreated one never gets it back.
  endpointId: string;
  traceId: string;
  spanId: string;
}

// A different HKDF info per purpose, so the hash key never opens a sealed value.
export function accountKey(accountId: string, info: string): Buffer {
  const secret = requireEnv("STAGE_TICKET_SECRET");
  const cacheKey = `${info}:${accountId}`;
  const cached = keys.get(cacheKey);
  if (cached?.secret === secret) return cached.key;
  const key = Buffer.from(
    hkdfSync("sha256", secret, accountId, info, KEY_BYTES),
  );
  keys.set(cacheKey, { secret: secret, key: key });

  return key;
}

// Keyed per account, so a short value such as a balance cannot be guessed from its hash.
export function hashTraceContent(
  accountId: string | undefined,
  value: unknown,
): string {
  const digest = createHmac("sha256", accountKey(accountId ?? "", HASH_INFO))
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

// Null when nothing opens: another scope, or sealed under a rotated key. Storage that cut the
// value short leaves its first chunks, which still open and end in a truncation mark.
export function openTraceContent(
  scope: TraceSealScope,
  attribute: string,
  sealed: string,
): string | null {
  if (!sealed.startsWith(SEALED_PREFIX)) return null;
  const chunks = sealed.slice(SEALED_PREFIX.length).split(CHUNK_SEPARATOR);
  const opened: Buffer[] = [];
  for (const [index, chunk] of chunks.entries()) {
    const bytes = openChunk(scope, attribute, index, chunk);
    if (!bytes) break;
    opened.push(bytes);
  }
  if (opened.length === 0) return null;
  const isCut = opened.length < chunks.length;
  // `stream` drops a character the cut split in two.
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
    Buffer.concat(opened),
    {
      stream: isCut,
    },
  );

  return isCut ? `${text}...[truncated]` : text;
}

// Adds `<key>.sealed` beside each hash whose text the run kept, then forgets that text. A
// recorded `error` seals as `error.sealed`; its text is kept, as orphaned spans share it.
export function sealHashedAttributes<T extends TraceAttributes>(
  scope: TraceSealScope,
  attributes: T,
  pending: Map<string, string>,
  error?: string,
): T {
  const sealed: Record<string, string> = {};
  for (const [key, value] of [
    ...Object.entries(attributes),
    ...(error === undefined ? [] : [[SEALED_ERROR, error] as const]),
  ]) {
    const plaintext =
      typeof value === "string" ? pending.get(value) : undefined;
    if (plaintext !== undefined) {
      sealed[`${key}${SEALED_SUFFIX}`] = sealTraceContent(
        scope,
        key,
        plaintext,
      );
    }
  }
  for (const value of Object.values(attributes)) {
    if (typeof value === "string") pending.delete(value);
  }

  return { ...attributes, ...sealed };
}

// Sealed in chunks that open on their own, so a value storage cuts short keeps its start.
export function sealTraceContent(
  scope: TraceSealScope,
  attribute: string,
  plaintext: string,
): string {
  const bytes = Buffer.from(plaintext, "utf8");
  const chunks = [sealChunk(scope, attribute, 0, bytes)];
  while (chunks.length * SEALED_CHUNK_BYTES < bytes.length) {
    chunks.push(sealChunk(scope, attribute, chunks.length, bytes));
  }

  return `${SEALED_PREFIX}${chunks.join(CHUNK_SEPARATOR)}`;
}

// Hash-only wins: once a run held such content, nothing it records is revealable again.
export function strictestSensitive(
  held: SensitiveContent | false,
  next: SensitiveContent | false | undefined,
): SensitiveContent | false {
  return held === "hash-only" || !next ? held : next;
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

function openChunk(
  scope: TraceSealScope,
  attribute: string,
  index: number,
  chunk: string,
): Buffer | null {
  const [iv, body, ...rest] = chunk.split(".");
  if (!iv || !body || rest.length > 0) return null;
  const ciphertext = Buffer.from(body, "base64url");
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      accountKey(scope.accountId, SEAL_INFO),
      Buffer.from(iv, "base64url"),
      { authTagLength: TAG_BYTES },
    );
    decipher.setAAD(sealAad(scope, attribute, index));
    decipher.setAuthTag(ciphertext.subarray(-TAG_BYTES));

    return Buffer.concat([
      decipher.update(ciphertext.subarray(0, -TAG_BYTES)),
      decipher.final(),
    ]);
  } catch {
    return null;
  }
}

// The first chunk binds no index, so a value sealed before chunks opens as one chunk.
function sealAad(
  scope: TraceSealScope,
  attribute: string,
  index: number,
): Buffer {
  return Buffer.from(
    JSON.stringify([
      scope.accountId,
      scope.endpointId,
      scope.traceId,
      scope.spanId,
      attribute,
      ...(index > 0 ? [index] : []),
    ]),
    "utf8",
  );
}

function sealChunk(
  scope: TraceSealScope,
  attribute: string,
  index: number,
  bytes: Buffer,
): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(
    "aes-256-gcm",
    accountKey(scope.accountId, SEAL_INFO),
    iv,
  );
  cipher.setAAD(sealAad(scope, attribute, index));
  const start = index * SEALED_CHUNK_BYTES;
  const sealed = Buffer.concat([
    cipher.update(bytes.subarray(start, start + SEALED_CHUNK_BYTES)),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  return `${iv.toString("base64url")}.${sealed.toString("base64url")}`;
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
