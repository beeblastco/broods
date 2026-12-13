import { ClientError } from "@broods/convex/model/clientError";
import { z } from "zod/mini";
import { setSandboxInstanceSpecs } from "../../shared/convex/sandbox-instances.ts";
import {
  findSandboxSnapshot,
  type SandboxSnapshotRecord,
} from "../../shared/convex/sandbox-snapshots.ts";
import type { SandboxExecResponse } from "../../shared/domain/sandbox-config.ts";
import { configObject, parseOr } from "@broods/convex/model/storedJson";
import {
  CONFIGURED_SIZE_PROVIDERS,
  type SandboxControlPlane,
  type SandboxRunMetadata,
  type SandboxSpecs,
} from "../../shared/sandbox-sizes.ts";
import {
  sandboxScope,
  snapshotBootRefusal,
} from "@broods/convex/model/sandboxRules";
import {
  queueMirrorRemove,
  queueMirrorUpsert,
  queueMirrorWrite,
} from "./mirror-writes.ts";
import type {
  SandboxEnvLayers,
  SandboxExecutorConfig,
  SandboxProvider,
  SandboxRunPrincipal,
  SandboxRunRequest,
  SandboxRunMount,
  SandboxRunResult,
  SandboxWorkspaceMount,
} from "./types.ts";

// A provider SDK's thrown error, read leniently: any of these fields may be missing.
const ERROR_FIELDS = z.looseObject({
  message: z.optional(z.unknown()),
  statusCode: z.optional(z.unknown()),
  status: z.optional(z.unknown()),
  code: z.optional(z.unknown()),
});

const textEncoder = new TextEncoder();

const PREFIX_SLUG_LENGTH = 31;

const IDENTITY_ENV_KEYS: ReadonlySet<string> = new Set([
  "BROODS_ACCOUNT_ID",
  "BROODS_AGENT_ID",
  "BROODS_BASE_URL",
  "BROODS_RUN_TOKEN",
]);

export const RESERVED_SANDBOX_ENV_KEYS: ReadonlySet<string> = new Set([
  ...IDENTITY_ENV_KEYS,
  "BASH_ENV",
  "ENV",
  "HOME",
  "LD_AUDIT",
  "LD_LIBRARY_PATH",
  "LD_PRELOAD",
  "LOGNAME",
  "NODE_OPTIONS",
  "PATH",
  "PROMPT_COMMAND",
  "PYTHONHOME",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "SHELL",
  "TMPDIR",
  "USER",
  "__CB_CODE",
  "__CB_LOG",
  "__CB_TOKEN",
  "__CB_URL",
]);

// Thrown only at create, so nothing ran and the request may go to another provider.
export class SandboxCapacityError extends Error {}

export class SandboxGoneError extends Error {}

// The server answers `timed_out` itself; this only catches a server that never answers.
export const EXEC_GRACE_MS = 15_000;

export function execRunResult(
  request: SandboxRunRequest,
  response: SandboxExecResponse,
  provider: SandboxProvider,
  startedAt: number,
): SandboxRunResult {
  const stdout = truncateText(response.stdout, request.outputLimitBytes);
  const stderr = truncateText(response.stderr, request.outputLimitBytes);

  return {
    ok: response.ok,
    runtime: "bash",
    exitCode: response.exit_code ?? null,
    stdout: stdout.value,
    stderr: stderr.value,
    durationMs: response.duration_ms || Date.now() - startedAt,
    timedOut: response.timed_out,
    truncated:
      response.truncated === true || stdout.truncated || stderr.truncated,
    provider: provider,
    ...(typeof response.cpu_usec === "number" && response.cpu_usec > 0
      ? { cpuUsec: response.cpu_usec }
      : {}),
  };
}

// A custom exec server is a third party, so its answer is checked, not assumed.
export function parseExecResponse(
  bodyText: string,
  label: string,
): SandboxExecResponse {
  if (!bodyText) throw new Error(`${label} returned an empty response`);
  const parsed: unknown = JSON.parse(bodyText);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} response must be a JSON object`);
  }
  if (!isExecResponse(parsed)) {
    throw new Error(`${label} response is not a sandbox exec response`);
  }

  return parsed;
}

// IPv4 `cidrs` with each IPv4 address in `cut` taken out, as the fewest CIDRs that remain.
export function cidrsWithout(
  cidrs: readonly string[],
  cut: readonly string[],
): string[] {
  let ranges = cidrs.map((cidr): [number, number] => {
    const [address = "", prefix = "32"] = cidr.split("/");

    return [ipv4Number(address), Number(prefix)];
  });
  for (const address of cut) {
    const ip = ipv4Number(address.split("/")[0] ?? "");
    if (Number.isNaN(ip)) continue;
    ranges = ranges.flatMap((range): [number, number][] =>
      splitAround(range, ip),
    );
  }

  return ranges.map(
    ([base, prefix]): string =>
      `${[24, 16, 8, 0].map((shift): number => (base >>> shift) & 255).join(".")}/${prefix}`,
  );
}

export function configString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

export function configuredSandboxSpecs(
  config: Pick<SandboxExecutorConfig, "provider" | "controlPlane">,
): SandboxSpecs | undefined {
  return CONFIGURED_SIZE_PROVIDERS.has(config.provider)
    ? config.controlPlane?.specs
    : undefined;
}

export function isSandboxGoneError(error: unknown): boolean {
  if (error instanceof SandboxGoneError) return true;
  const fields = parseOr(ERROR_FIELDS, error);
  if (!fields) {
    return (
      typeof error === "string" &&
      /not ?found|does not exist|no such/i.test(error)
    );
  }
  const status = fields.statusCode ?? fields.status ?? fields.code;
  if (status === 404 || status === 410) {
    return true;
  }
  const message = typeof fields.message === "string" ? fields.message : "";

  return /not ?found|does not exist|no such|already (deleted|destroyed)/i.test(
    message,
  );
}

export function mergeSandboxEnv(
  accountEnv: Record<string, string | undefined> | undefined,
  layers: SandboxEnvLayers = {},
): Record<string, string> {
  const account = Object.entries(stringRecord(accountEnv)).filter(
    ([key]) => !IDENTITY_ENV_KEYS.has(key),
  );
  const overrides = Object.entries(layers.requestEnv ?? {}).filter(
    ([key]) => !RESERVED_SANDBOX_ENV_KEYS.has(key),
  );

  return {
    ...Object.fromEntries(account),
    ...Object.fromEntries(overrides),
    ...(layers.principal ? principalEnv(layers.principal) : {}),
  };
}

// Call the returned remover only once the provider confirms the sandbox is gone:
// a failed teardown keeps billing until the stale-row sweep.
export function meterEphemeralSandbox(
  controlPlane: SandboxControlPlane | undefined,
  provider: SandboxProvider,
  sandboxId: string,
  metadata: SandboxRunMetadata | undefined,
  readSpecs?: () =>
    | SandboxSpecs
    | Promise<SandboxSpecs | undefined>
    | undefined,
): () => void {
  const accountId = controlPlane?.ownCredentials
    ? undefined
    : controlPlane?.accountId;
  if (!accountId) return (): void => {};
  const specs = readSpecs?.();
  void queueMirrorUpsert({
    controlPlane: controlPlane,
    provider: provider,
    reservationKey: sandboxId,
    externalId: sandboxId,
    metadata: metadata,
    options: {
      ephemeral: true,
      specs: specs instanceof Promise ? undefined : specs,
    },
  });
  if (specs instanceof Promise) {
    void specs.then((reported): void => {
      if (!reported) return;
      void queueMirrorWrite(accountId, sandboxId, {
        kind: "specs",
        externalId: sandboxId,
        send: (): Promise<void> =>
          setSandboxInstanceSpecs(accountId, sandboxId, sandboxId, reported),
      });
    });
  }

  return (): void => {
    void queueMirrorRemove(accountId, sandboxId, sandboxId);
  };
}

export function requiredWorkspacePath(
  request: {
    workspaceRoot?: string;
    namespace?: string;
    mount?: SandboxWorkspaceMount;
  },
  fallbackRoot: string,
): string {
  return workspacePath(request, fallbackRoot)!;
}

// Not a name: a key-derived name would let a compare-and-swap match a machine the caller
// never created, so callers append a per-machine suffix, which the slug budget leaves room for.
export function sandboxNamePrefix(reservationKey: string): string {
  return `fp-p-${slugFor(reservationKey, undefined, PREFIX_SLUG_LENGTH)}-${shortHash(reservationKey)}`;
}

// The command mounts a workspace: its own or ones it mounts itself, so egress opens to Byeol.
export function reachesByeol(request: {
  namespace?: string;
  mounts?: SandboxRunMount[];
}): boolean {
  return !!request.namespace || (request.mounts?.length ?? 0) > 0;
}

export function sandboxReservationKey(request: {
  reservationKey?: string;
  namespace?: string;
}): string | undefined {
  return request.reservationKey ?? request.namespace;
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function shortHash(value: string): string {
  let hash = 5381;
  for (let i = 0; i < value.length; i++) {
    hash = ((hash << 5) + hash + value.charCodeAt(i)) >>> 0;
  }

  return hash.toString(36).slice(0, 6);
}

// Trimmed after the cut, so a caller appending to it never gets a dangling separator.
export function slugFor(
  value: string | undefined,
  fallback = "sandbox",
  maxLength = 40,
): string {
  return (
    (value ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "-")
      .replace(/-+/g, "-")
      .slice(0, maxLength)
      .replace(/^-|-$/g, "") || fallback
  );
}

export function stringRecord(value: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(parseOr(configObject, value, {})).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

export function truncateText(
  value: string,
  limit: number,
): { value: string; truncated: boolean } {
  const bytes = textEncoder.encode(value);
  if (bytes.byteLength <= limit) {
    return { value: value, truncated: false };
  }

  return {
    // A streaming decode holds back a character the cut split instead of replacing it.
    value: `${new TextDecoder().decode(bytes.subarray(0, limit), { stream: true })}\n[output truncated]`,
    truncated: true,
  };
}

export function workspacePath(
  request: {
    workspaceRoot?: string;
    namespace?: string;
    mount?: SandboxWorkspaceMount;
  },
  fallbackRoot?: string,
): string | undefined {
  if (request.namespace && request.mount?.path) return request.mount.path;
  const root = (request.workspaceRoot ?? fallbackRoot)?.replace(/\/+$/, "");
  if (!root) {
    return undefined;
  }

  return request.namespace ? `${root}/${request.namespace}` : root;
}

function isExecResponse(value: object): value is SandboxExecResponse {
  const fields: Record<
    Exclude<keyof SandboxExecResponse, "burst">,
    [type: string, required: boolean]
  > = {
    ok: ["boolean", true],
    runtime: ["string", false],
    exit_code: ["number", false],
    timed_out: ["boolean", true],
    duration_ms: ["number", true],
    stdout: ["string", true],
    stderr: ["string", true],
    truncated: ["boolean", false],
    cpu_usec: ["number", false],
  };
  const record: Record<string, unknown> = { ...value };

  return Object.entries(fields).every(
    ([field, [type, required]]): boolean =>
      typeof record[field] === type ||
      (!required && (record[field] === undefined || record[field] === null)),
  );
}

// A snapshot copies another sandbox's disk, so every create from one checks it first.
// Null for an image no account registered (a provider image or template).
export async function assertSnapshotBootable(
  controlPlane: SandboxControlPlane | undefined,
  snapshot: string | undefined,
): Promise<SandboxSnapshotRecord | null> {
  if (!snapshot) return null;
  const row = await findSandboxSnapshot(controlPlane?.accountId, snapshot);
  if (!row) return null;
  const refusal = controlPlane
    ? snapshotBootRefusal(row, {
        accountId: controlPlane.accountId,
        scope: sandboxScope(controlPlane),
      })
    : "config.snapshot names a snapshot, which boots only from a sandbox config of its own account and stage";
  if (refusal) throw new ClientError(refusal);

  return row;
}

function principalEnv(principal: SandboxRunPrincipal): Record<string, string> {
  return {
    BROODS_ACCOUNT_ID: principal.accountId,
    BROODS_AGENT_ID: principal.agentId,
    ...(principal.baseUrl ? { BROODS_BASE_URL: principal.baseUrl } : {}),
    BROODS_RUN_TOKEN: principal.runToken,
  };
}

function ipv4Number(address: string): number {
  const parts = address.split(".").map(Number);
  if (
    parts.length !== 4 ||
    parts.some((part): boolean => !(part >= 0 && part <= 255))
  )
    return Number.NaN;

  return parts.reduce((sum, part): number => sum * 256 + part, 0);
}

function splitAround(
  [base, prefix]: [number, number],
  ip: number,
): [number, number][] {
  const size = 2 ** (32 - prefix);
  if (ip < base || ip >= base + size) return [[base, prefix]];
  if (prefix === 32) return [];
  const half = size / 2;

  return [
    ...splitAround([base, prefix + 1], ip),
    ...splitAround([base + half, prefix + 1], ip),
  ];
}
