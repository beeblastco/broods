import type { ObservabilityLogEntry } from "../../../../packages/broods/src/observability-contracts.ts";
import {
  ensureObservabilityStream,
  getSharedNatsConn,
  logsSubject,
} from "./nats.ts";
import { isSecretName } from "@broods/convex/model/secretNames";
import { emitOtelLog, getObservabilityContext } from "./otel.ts";

const BEARER_SECRET_PATTERN = /\bBearer\s+[^\s,;]+/gi;
const BASIC_SECRET_PATTERN = /\bBasic\s+[^\s,;]+/gi;
const QUERY_SECRET_PATTERN =
  /([?&](?:access_token|api_key|apikey|key|secret|token)=)[^&#\s]+/gi;
const SLACK_HOOK_URL_PATTERN = /\bhooks\.slack\.com\/[^\s"'<>\\]+/gi;
// This and the next pattern are copied in apps/lambda/sandbox-log-forwarder.mjs: keep in step.
const BROODS_CREDENTIAL_PATTERN =
  /(?=b)(?<=^|[^A-Za-z0-9_]|\\[nrt]|%[0-9A-Fa-f]{2})b(?:sk|ask|pdk|cli|code|sts|dts|rt|sig|uat|dap|dob|mac)_[A-Za-z0-9_.-]{20,}/g;
// A JWT never starts inside a `-`/`_` run, so its own lookbehind keeps that branch linear.
const PROVIDER_CREDENTIAL_PATTERN =
  /(?=[gsAxey])(?:(?<=^|[^A-Za-z0-9]|\\[nrt]|%[0-9A-Fa-f]{2})(?:gh[oprsu]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,}|sk-[A-Za-z0-9_-]{32,}|A[KS]IA[A-Z0-9]{16}(?![A-Za-z0-9])|xox[abcdeoprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{35}|ya29\.[A-Za-z0-9_-]{20,})|(?<=^|[^A-Za-z0-9_-]|\\[nrt]|%[0-9A-Fa-f]{2})eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g;
// Not every `*_NAME`: a SASL or SMTP user name is often a key.
const PUBLIC_ENV_NAME_PATTERN =
  /(?:^|[^a-z0-9])email$|^GIT_(?:AUTHOR|COMMITTER)_NAME$/i;
const WHITESPACE_PATTERN = /\s/g;
const REGEXP_SPECIAL_CHARS = /[.*+?^${}()|[\]\\]/g;
const AUTH_SCHEME_VALUE = /\b(?:Basic|Bearer)\s+([^,\s]+)/i;
const AUTH_WHITESPACE_HINT = /\b(?:bearer|basic)\s/i;
const ENV_VALUE_CACHE_LIMIT = 256;
const SENSITIVE_NAME_CACHE_LIMIT = 1024;
const ENCODER = new TextEncoder();

interface CompiledSecrets {
  maxLen: number;
  pattern: RegExp | null;
  secrets: readonly string[];
  hasOverlap: boolean;
}

const sensitiveNameCache = new Map<string, boolean>();
const secretKeyCache = new Map<string, boolean>();
const envValueSecretsCache = new Map<string, readonly string[]>();
const compiledSecretsCache = new WeakMap<readonly string[], CompiledSecrets>();
let cachedEnvValues: string[] = [];
let cachedEnvSnapshot = new Map<string, string>();
let lastCompiledInput: readonly string[] | undefined;
let lastCompiledResult: CompiledSecrets | undefined;

export function collectSecretValues(value: unknown): string[] {
  const secrets = new Set<string>();

  const visit = (current: unknown): void => {
    if (!current || typeof current !== "object") return;
    if (Array.isArray(current)) {
      current.forEach(visit);

      return;
    }

    const record = current as Record<string, unknown>;
    const namedKey = entryName(record);
    if (
      namedKey &&
      isSecretName(namedKey) &&
      typeof record.value === "string"
    ) {
      secrets.add(record.value);
    }

    for (const key in record) {
      const nested = record[key];
      const isEnvContainer =
        key === "env" ||
        key === "envVars" ||
        key === "environmentVariables" ||
        key === "runtimeVariables" ||
        ENV_CONTAINER_NAMES.has(key.toLowerCase().replace(/[-_]/g, ""));
      if (isEnvContainer && nested && typeof nested === "object") {
        if (Array.isArray(nested)) {
          for (const entry of nested) {
            if (!entry || typeof entry !== "object" || !("value" in entry)) {
              continue;
            }
            const envName = entryName(entry);
            const envValue = entry.value;
            if (
              typeof envValue === "string" &&
              (!envName ||
                isSecretKey(envName) ||
                !PUBLIC_ENV_NAME_PATTERN.test(envName))
            ) {
              secrets.add(envValue);
            }
          }
        } else {
          for (const [envName, envValue] of Object.entries(nested)) {
            if (
              typeof envValue === "string" &&
              (!envName ||
                isSecretKey(envName) ||
                !PUBLIC_ENV_NAME_PATTERN.test(envName))
            ) {
              secrets.add(envValue);
            }
          }
        }
      }
      if (isSecretKey(key) && typeof nested === "string") secrets.add(nested);
      visit(nested);
    }
  };

  visit(value);

  return [...secrets].filter((secret) => secret.length >= 4);
}

export function redact(
  value: unknown,
  secretValues: readonly string[] = sensitiveEnvValues(),
): unknown {
  return redactValue(value, compileSecrets(secretValues));
}

export function redactSerialized(
  value: unknown,
  secretValues: readonly string[],
  maxChars: number,
): string {
  let text: string;
  try {
    text =
      typeof value === "string"
        ? value
        : (JSON.stringify(value, (key: string, item: unknown): unknown =>
            isSecretName(key) ? "[redacted]" : item,
          ) ?? "");
  } catch {
    text = String(value);
  }
  const compiled =
    secretValues.length === 0
      ? EMPTY_COMPILED_SECRETS
      : compileSerializedSecrets(secretValues);
  // A secret can straddle a window's end, so its last `overlap` chars are never kept, and
  // it ends at whitespace so no pattern token is cut. It doubles if redaction shrank it.
  const overlap = compiled.maxLen;
  for (let size = maxChars + overlap; ; size *= 2) {
    WHITESPACE_PATTERN.lastIndex = size;
    const end = WHITESPACE_PATTERN.exec(text)?.index ?? text.length;
    if (end >= text.length) {
      const scrubbed = scrubSecrets(text, compiled);

      return scrubbed.length <= maxChars
        ? scrubbed
        : `${scrubbed.slice(0, maxChars)}...[truncated]`;
    }
    const scrubbed = scrubSecrets(text.slice(0, end), compiled);
    const kept = scrubbed.slice(0, scrubbed.length - overlap);
    if (kept.length >= maxChars) {
      return `${kept.slice(0, maxChars)}...[truncated]`;
    }
  }
}

// Unlike `redact`, keeps keys and skips the log patterns (`Bearer`, query tokens): this data is
// read back, so prose and a `nextPageToken` must arrive as they were.
export function redactWithRunSecrets(
  value: string,
  secretValues?: readonly string[],
): string;
export function redactWithRunSecrets(
  value: unknown,
  secretValues?: readonly string[],
): unknown;
export function redactWithRunSecrets(
  value: unknown,
  secretValues: readonly string[] = runSecretValues(),
): unknown {
  return redactRunValue(value, compileSecrets(secretValues));
}

let lastMergedEnv: readonly string[] | null = null;
let lastMergedExtra: readonly string[] | null = null;
let lastMergedValues: string[] = [];

function mergeSecretArrays(
  envSecrets: readonly string[],
  extraSecrets: readonly string[] | undefined,
): readonly string[] {
  if (!extraSecrets || extraSecrets.length === 0) return envSecrets;
  if (envSecrets.length === 0) return extraSecrets;
  if (envSecrets === lastMergedEnv && extraSecrets === lastMergedExtra) {
    return lastMergedValues;
  }
  const merged = [...envSecrets, ...extraSecrets];
  lastMergedEnv = envSecrets;
  lastMergedExtra = extraSecrets;
  lastMergedValues = merged;

  return merged;
}

export function runSecretValues(): readonly string[] {
  return mergeSecretArrays(
    sensitiveEnvValues(),
    getObservabilityContext()?.secretValues,
  );
}

export function redactSensitiveText(
  value: string,
  additionalSecretValues: readonly string[] = [],
): string {
  const secrets = mergeSecretArrays(
    sensitiveEnvValues(),
    additionalSecretValues,
  );

  return scrubSecrets(value, compileSecrets(secrets));
}

export function logDebug(
  message: string,
  data?: Record<string, unknown>,
): void {
  emit("DEBUG", message, data);
}

export function logError(
  message: string,
  data?: Record<string, unknown>,
): void {
  emit("ERROR", message, data);
}

export function logInfo(message: string, data?: Record<string, unknown>): void {
  emit("INFO", message, data);
}

export function logWarn(message: string, data?: Record<string, unknown>): void {
  emit("WARN", message, data);
}

function emit(
  level: "INFO" | "WARN" | "ERROR" | "DEBUG",
  message: string,
  data?: Record<string, unknown>,
): void {
  const ctx = getObservabilityContext();
  const ts = Date.now();
  const logId = crypto.randomUUID();
  const service = process.env.SERVICE_NAME ?? "broods-core";
  const compiled = compileSecrets(runSecretValues());

  const redactedMessage = scrubSecrets(message, compiled);
  const redactedData = data ? redactRecord(data, compiled) : undefined;
  const entry: Record<string, unknown> = {
    ...redactedData,
    logId: logId,
    time: new Date(ts).toISOString(),
    level: level,
    message: redactedMessage,
    service: service,
    "service.name": service,
    ...(ctx
      ? {
          traceId: ctx.traceId,
          accountId: ctx.accountId,
          endpointId: ctx.endpointId,
        }
      : {}),
  };

  process.stdout.write(JSON.stringify(entry) + "\n");

  emitOtelLog(level, entry, ts);

  if (level !== "DEBUG" && ctx) {
    const obsEntry: ObservabilityLogEntry = {
      logId: logId,
      ts: ts,
      level: level as "INFO" | "WARN" | "ERROR",
      eventType: (redactedData?.eventType as string) ?? level.toLowerCase(),
      message: redactedMessage,
      traceId: ctx.traceId,
      accountId: ctx.accountId,
      endpointId: ctx.endpointId,
      service: service,
      agentId: ctx.agentId,
      conversationKey: ctx.conversationKey,
      data: redactedData,
    };
    publishNats(level as "INFO" | "WARN" | "ERROR", obsEntry);
  }
}

function entryName(record: object): string | undefined {
  if ("key" in record && typeof record.key === "string") return record.key;

  return "name" in record && typeof record.name === "string"
    ? record.name
    : undefined;
}

const EMPTY_COMPILED_SECRETS: CompiledSecrets = {
  maxLen: 0,
  pattern: null,
  secrets: [],
  hasOverlap: false,
};
const compiledSerializedCache = new WeakMap<
  readonly string[],
  CompiledSecrets
>();

function compileSecrets(secretValues: readonly string[]): CompiledSecrets {
  if (secretValues.length === 0) return EMPTY_COMPILED_SECRETS;
  if (secretValues === lastCompiledInput && lastCompiledResult) {
    return lastCompiledResult;
  }
  const cached = compiledSecretsCache.get(secretValues);
  if (cached) {
    lastCompiledInput = secretValues;
    lastCompiledResult = cached;

    return cached;
  }
  const compiled = buildCompiledSecrets(matchableSecrets(secretValues));
  compiledSecretsCache.set(secretValues, compiled);
  lastCompiledInput = secretValues;
  lastCompiledResult = compiled;

  return compiled;
}

function compileSerializedSecrets(
  secretValues: readonly string[],
): CompiledSecrets {
  const cached = compiledSerializedCache.get(secretValues);
  if (cached) return cached;
  // Inside JSON a secret appears escaped, so match that form too.
  const expanded: string[] = [];
  for (const secret of secretValues) {
    if (secret.length < 4) continue;
    expanded.push(secret);
    const escaped = JSON.stringify(secret).slice(1, -1);
    if (escaped !== secret) expanded.push(escaped);
  }
  const compiled = buildCompiledSecrets(matchableSecrets(expanded));
  compiledSerializedCache.set(secretValues, compiled);

  return compiled;
}

function buildCompiledSecrets(secrets: readonly string[]): CompiledSecrets {
  if (secrets.length === 0) return EMPTY_COMPILED_SECRETS;
  const escaped = secrets.map((secret): string =>
    secret.replace(REGEXP_SPECIAL_CHARS, "\\$&"),
  );

  return {
    maxLen: secrets[0]!.length,
    pattern: new RegExp(escaped.join("|"), "g"),
    secrets: secrets,
    hasOverlap: hasSecretCrossOverlap(secrets),
  };
}

const OVERLAP_CHECK_BUDGET = 4096;
const OVERLAP_CHECK_MAX_SECRET_LEN = 256;

function hasSecretCrossOverlap(secrets: readonly string[]): boolean {
  if (secrets.length > 0 && secrets[0]!.length > OVERLAP_CHECK_MAX_SECRET_LEN) {
    return true;
  }
  let checks = 0;
  for (let i = 0; i < secrets.length; i += 1) {
    const shorter = secrets[i]!;
    for (let j = 0; j < i; j += 1) {
      const longer = secrets[j]!;
      for (let k = 1; k < shorter.length; k += 1) {
        checks += 1;
        if (checks > OVERLAP_CHECK_BUDGET) return true;
        if (longer.startsWith(shorter.slice(k))) return true;
      }
    }
  }

  return false;
}

const ENV_CONTAINER_NAMES: ReadonlySet<string> = new Set([
  "env",
  "envvars",
  "environmentvariables",
  "runtimevariables",
]);

function isSecretKey(name: string): boolean {
  const cached = secretKeyCache.get(name);
  if (cached !== undefined) return cached;
  const secret = isSecretName(name);
  if (secretKeyCache.size >= SENSITIVE_NAME_CACHE_LIMIT) {
    secretKeyCache.clear();
  }
  secretKeyCache.set(name, secret);

  return secret;
}

function isSensitiveEnvName(name: string): boolean {
  const cached = sensitiveNameCache.get(name);
  if (cached !== undefined) return cached;
  const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  const sensitive =
    isSecretName(name) ||
    normalized.includes("credential") ||
    normalized.includes("authorization") ||
    normalized.endsWith("headers") ||
    normalized.endsWith("providerconfigjson") ||
    normalized.endsWith("toolsjson");
  if (sensitiveNameCache.size >= SENSITIVE_NAME_CACHE_LIMIT) {
    sensitiveNameCache.clear();
  }
  sensitiveNameCache.set(name, sensitive);

  return sensitive;
}

// Longest first, so a secret inside another never leaves a tail.
function matchableSecrets(secretValues: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const secret of secretValues) {
    if (secret.length >= 4) unique.add(secret);
  }
  if (unique.size <= 1) return [...unique];

  return [...unique].sort((left, right) => right.length - left.length);
}

function publishNats(
  level: "INFO" | "WARN" | "ERROR",
  entry: ObservabilityLogEntry,
): void {
  const connPromise = getSharedNatsConn();
  if (!connPromise) return;

  const ctx = getObservabilityContext();
  if (!ctx || !ctx.endpointId || !ctx.project || !ctx.stage) return;

  const subject = logsSubject(
    ctx.accountId,
    ctx.project,
    ctx.stage,
    ctx.endpointId,
  );

  connPromise
    .then(async (conn) => {
      await ensureObservabilityStream(conn).catch(() => {});
      conn.publish(subject, ENCODER.encode(JSON.stringify(entry)));
    })
    .catch(() => {});
}

function redactRunValue(value: unknown, compiled: CompiledSecrets): unknown {
  if (typeof value === "string") return replaceSecretValues(value, compiled);
  if (value === null || typeof value !== "object") return value;
  // What JSON.stringify would write: a Date is its ISO string, not `{}`.
  if ("toJSON" in value && typeof value.toJSON === "function") {
    return redactRunValue(value.toJSON(), compiled);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactRunValue(item, compiled));
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      redactRunValue(item, compiled),
    ]),
  );
}

function redactRecord(
  record: Record<string, unknown>,
  compiled: CompiledSecrets,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k in record) {
    out[k] = isSecretKey(k) ? "[redacted]" : redactValue(record[k], compiled);
  }

  return out;
}

function redactValue(value: unknown, compiled: CompiledSecrets): unknown {
  if (typeof value === "string") return scrubSecrets(value, compiled);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value))
    return value.map((item) => redactValue(item, compiled));

  const out: Record<string, unknown> = {};
  for (const [k, entry] of Object.entries(value)) {
    out[k] = isSecretKey(k) ? "[redacted]" : redactValue(entry, compiled);
  }

  return out;
}

function replaceSecretValues(value: string, compiled: CompiledSecrets): string {
  let redacted = value;
  if (compiled.pattern) {
    if (!compiled.hasOverlap) {
      redacted = redacted.replace(compiled.pattern, "[redacted]");
    } else {
      compiled.pattern.lastIndex = 0;
      if (compiled.pattern.test(redacted)) {
        for (const secret of compiled.secrets) {
          redacted = redacted.replaceAll(secret, "[redacted]");
        }
      }
    }
  }
  if (redacted.includes("_")) {
    redacted = redacted.replace(BROODS_CREDENTIAL_PATTERN, "[redacted]");
  }

  return redacted;
}

function scrubSecrets(value: string, compiled: CompiledSecrets): string {
  let redacted = replaceSecretValues(value, compiled);
  if (AUTH_WHITESPACE_HINT.test(redacted)) {
    redacted = redacted.replace(BEARER_SECRET_PATTERN, "Bearer [redacted]");
    redacted = redacted.replace(BASIC_SECRET_PATTERN, "Basic [redacted]");
  }
  if (redacted.includes("=")) {
    redacted = redacted.replace(QUERY_SECRET_PATTERN, "$1[redacted]");
  }
  if (redacted.includes(".") && redacted.includes("/")) {
    redacted = redacted.replace(
      SLACK_HOOK_URL_PATTERN,
      "hooks.slack.com/[redacted]",
    );
  }
  redacted = redacted.replace(PROVIDER_CREDENTIAL_PATTERN, "[redacted]");

  return redacted;
}

function extractEnvSecretValues(value: string): readonly string[] {
  const cached = envValueSecretsCache.get(value);
  if (cached) return cached;
  const extracted: string[] = [];
  if (value.length >= 4) extracted.push(value);
  const authValue = AUTH_SCHEME_VALUE.exec(value)?.[1];
  if (authValue && authValue.length >= 4) extracted.push(authValue);
  const trimmed = value.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      extracted.push(...collectSecretValues(JSON.parse(value)));
    } catch {
      // Invalid JSON is still redacted as one opaque value above.
    }
  }
  if (envValueSecretsCache.size >= ENV_VALUE_CACHE_LIMIT) {
    envValueSecretsCache.clear();
  }
  envValueSecretsCache.set(value, extracted);

  return extracted;
}

function sensitiveEnvValues(): string[] {
  const env = process.env;
  let matched = 0;
  let unchanged = true;
  for (const name in env) {
    const value = env[name];
    if (!value || !isSensitiveEnvName(name)) continue;
    matched += 1;
    if (unchanged && cachedEnvSnapshot.get(name) !== value) {
      unchanged = false;
    }
  }
  if (unchanged && matched === cachedEnvSnapshot.size) {
    return cachedEnvValues;
  }
  const nextSnapshot = new Map<string, string>();
  const values: string[] = [];
  for (const name in env) {
    const value = env[name];
    if (!value || !isSensitiveEnvName(name)) continue;
    nextSnapshot.set(name, value);
    values.push(...extractEnvSecretValues(value));
  }
  cachedEnvSnapshot = nextSnapshot;
  cachedEnvValues = values;

  return values;
}
