import { z } from "zod/mini";

import { assertPublicHttpsUrl } from "./agentRules";
import { mergeConfigObjects } from "./configValues";
import {
  nonEmptyString,
  nonEmptyStrings,
  parseInput,
  resourceCreateInput,
  resourceUpdateInput,
  stringRecord,
  wholeValue,
} from "./inputSchema";
import { configObject, stringValues } from "./storedJson";
import { normalizeHeaders } from "./mcp";
import {
  PLATFORM_WORKER_SANDBOX_PROVIDERS,
  SANDBOX_PROVIDERS,
  SERVICE_SANDBOX_PROVIDERS,
  SNAPSHOT_SANDBOX_PROVIDERS,
  STATELESS_SANDBOX_PROVIDERS,
  type SandboxProvider,
} from "./sandboxProviders";
import { ClientError } from "./clientError";

export {
  PLATFORM_WORKER_SANDBOX_PROVIDERS,
  SANDBOX_PROVIDERS,
  SNAPSHOT_SANDBOX_PROVIDERS,
  STATELESS_SANDBOX_PROVIDERS,
  type SandboxProvider,
} from "./sandboxProviders";

export const DEFAULT_SANDBOX_PROVIDER: SandboxProvider = "lambda";

// Core boots each as `<default image name>-<variant>` in the default image's account.
export const SANDBOX_IMAGES = ["browser", "obscura"] as const;

export const SANDBOX_RUNTIMES = ["bash", "python", "node"] as const;
export const SANDBOX_PERMISSION_MODES = ["edit", "ask", "bypass"] as const;

export const SANDBOX_NETWORK_MODES = [
  "allow-all",
  "deny-all",
  "restricted",
] as const;

// What an idle persistent sandbox becomes: suspended (the default) or terminated.
export const SANDBOX_TIMEOUT_ACTIONS = ["suspend", "terminate"] as const;

// Never reachable from a sandbox whose network Broods enforces: cloud metadata, private,
// shared and link-local ranges.
export const ALWAYS_DENIED_CIDRS = [
  "10.0.0.0/8",
  "100.64.0.0/10",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
] as const;

export const SANDBOX_SIZE_NAMES = [
  "tiny",
  "xsmall",
  "small",
  "medium",
  "large",
  "xlarge",
  "2xlarge",
  "4xlarge",
] as const;
// Above it only on `sandbox`, and only up to the operator's BROODS_MAX_SANDBOX_SIZE.
const STANDARD_LARGEST_SIZE = "large";

export const DEFAULT_MAX_OUTPUT_LIMIT_BYTES = 256 * 1024;
export const LAMBDA_MAX_TIMEOUT_SECONDS = 600;
export const PERSISTENT_MAX_TIMEOUT_SECONDS = 600;
export const MAX_IDLE_TIMEOUT_SECONDS = 7 * 24 * 60 * 60;
export const MAX_LIFETIME_SECONDS = 30 * 24 * 60 * 60;
// Cloudflare refuses a Container idle timeout over 6h; Vercel caps a Pro session at 24h.
const PROVIDER_MAX_IDLE_TIMEOUT_SECONDS: Partial<
  Record<SandboxProvider, number>
> = {
  cloudflare: 6 * 60 * 60,
  vercel: 24 * 60 * 60,
};
// Must match MAX_TIMEOUT_MS in apps/cloudflare-worker/src/limits.ts.
export const WORKER_MAX_TIMEOUT_SECONDS = 60;
export const MAX_SANDBOX_LABELS = 32;
export const MAX_SANDBOX_LABEL_VALUE_BYTES = 256;
// A new name through the API; names stored before this rule stay as they are.
export const SANDBOX_NAME = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
// No dot: a list filter reads a label as the field path `labels.<key>`.
export const SANDBOX_LABEL_KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
export const SANDBOX_SERVICE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const MAX_SANDBOX_SERVICES = 10;
const PLATFORM_OPTION_KEYS: ReadonlySet<string> = new Set([
  "reservationKey",
  "workspaceRoot",
]);
const BOOT_HINT = "set config.snapshot to pick what the sandbox boots from";
// Daytona SDK 2.x dropped apiUrl: a stored one must not send its key to Daytona Cloud.
const RETIRED_OPTIONS: Partial<
  Record<SandboxProvider, Readonly<Record<string, string>>>
> = {
  daytona: {
    snapshot: BOOT_HINT,
    apiUrl:
      "Daytona SDK 2.x has no per-sandbox API URL; the deployment sets DAYTONA_V2_API_URL",
    organizationId: "a Daytona API key already belongs to one project",
    target: "set config.options.region instead",
  },
  e2b: { template: BOOT_HINT, templateId: BOOT_HINT },
  vercel: { image: BOOT_HINT, runtime: BOOT_HINT },
};
const MOUNT_HINT = "workspaces mount through the deployment's Byeol server";
const RETIRED_MOUNT_OPTIONS: Readonly<Record<string, string>> = {
  mountAwsS3Buckets: MOUNT_HINT,
  s3Endpoint: MOUNT_HINT,
};

const POSITIVE_INTEGER = z
  .number({ error: "must be a positive integer" })
  .check(
    z.refine((value): boolean => Number.isSafeInteger(value) && value >= 1, {
      error: "must be a positive integer",
    }),
  );
const HOOK_LIST = wholeValue(
  z.array(nonEmptyString).check(z.minLength(1)),
  "must be a non-empty array of non-empty strings",
);
const SANDBOX_CREATE_INPUT = z.extend(resourceCreateInput, {
  name: z.optional(nonEmptyString),
  labels: z.optional(stringRecord("labels must map label keys to strings")),
});
const SANDBOX_UPDATE_INPUT = z.extend(resourceUpdateInput, {
  labels: z.optional(
    z.nullable(stringRecord("labels must map label keys to strings")),
  ),
});

const SANDBOX_CONFIG_INPUT = z.looseObject({
  provider: z.optional(z.enum(SANDBOX_PROVIDERS)),
  fallbackProvider: z.optional(z.enum(SANDBOX_PROVIDERS)),
  permissionMode: z.optional(z.enum(SANDBOX_PERMISSION_MODES)),
  size: z.optional(z.enum(SANDBOX_SIZE_NAMES)),
  persistent: z.optional(z.boolean()),
  snapshot: z.optional(z.string()),
  image: z.optional(z.enum(SANDBOX_IMAGES)),
  network: z.optional(
    z.looseObject({
      mode: z.optional(z.enum(SANDBOX_NETWORK_MODES)),
      allowDomains: z.optional(nonEmptyStrings),
      allowCidrs: z.optional(nonEmptyStrings),
      denyDomains: z.optional(nonEmptyStrings),
      denyCidrs: z.optional(nonEmptyStrings),
    }),
  ),
  lifecycle: z.optional(
    z.object({
      onTimeout: z.optional(z.enum(SANDBOX_TIMEOUT_ACTIONS)),
      idleTimeoutSeconds: z.optional(
        boundedPositiveInteger(MAX_IDLE_TIMEOUT_SECONDS),
      ),
      maxLifetimeSeconds: z.optional(
        boundedPositiveInteger(MAX_LIFETIME_SECONDS),
      ),
    }),
  ),
  onCreate: z.optional(HOOK_LIST),
  onResume: z.optional(HOOK_LIST),
  services: z.optional(
    z.array(
      z.object({
        name: nonEmptyString,
        command: nonEmptyString,
        cwd: z.optional(nonEmptyString),
        port: z.optional(POSITIVE_INTEGER),
        ingress: z.optional(z.boolean()),
      }),
    ),
  ),
  runtimes: z.optional(
    wholeValue(
      z.array(z.enum(SANDBOX_RUNTIMES)).check(z.minLength(1)),
      `must be a non-empty array of: ${SANDBOX_RUNTIMES.join(", ")}`,
    ),
  ),
  timeout: z.optional(POSITIVE_INTEGER),
  outputLimitBytes: z.optional(POSITIVE_INTEGER),
  envVars: z.optional(stringRecord("must be an object with string values")),
  options: z.optional(configObject),
});

type SandboxConfigInput = z.output<typeof SANDBOX_CONFIG_INPUT>;

type PersistentFields = Pick<
  SandboxConfig,
  "lifecycle" | "onCreate" | "onResume" | "services"
>;

export type RuntimeName = (typeof SANDBOX_RUNTIMES)[number];

export type PermissionMode = (typeof SANDBOX_PERMISSION_MODES)[number];

export type NetworkMode = (typeof SANDBOX_NETWORK_MODES)[number];

export type SandboxSize = (typeof SANDBOX_SIZE_NAMES)[number];

export type SandboxImage = (typeof SANDBOX_IMAGES)[number];

export type SandboxTimeoutAction = (typeof SANDBOX_TIMEOUT_ACTIONS)[number];

export interface SandboxLifecycleConfig {
  idleTimeoutSeconds?: number;
  maxLifetimeSeconds?: number;
  onTimeout?: SandboxTimeoutAction;
}

// A long-running command core keeps alive, restarting it with backoff when it exits.
export interface SandboxService {
  name: string;
  command: string;
  cwd?: string;
  port?: number;
  // Exposes `port` through the instance's private port route while the instance lives.
  ingress?: boolean;
}

// A deny entry wins over an allow entry. `*.example.com` matches subdomains, never the apex.
export interface SandboxNetworkConfig {
  mode: NetworkMode;
  allowDomains?: string[];
  allowCidrs?: string[];
  denyDomains?: string[];
  denyCidrs?: string[];
}

export interface SandboxConfig {
  provider: SandboxProvider;
  fallbackProvider?: SandboxProvider;
  size?: SandboxSize;
  image?: SandboxImage;
  snapshot?: string;
  runtimes?: RuntimeName[];
  network?: SandboxNetworkConfig;
  permissionMode?: PermissionMode;
  persistent?: boolean;
  lifecycle?: SandboxLifecycleConfig;
  onCreate?: string[];
  onResume?: string[];
  services?: SandboxService[];
  timeout?: number;
  outputLimitBytes?: number;
  envVars?: Record<string, undefined | string>;
  options?: Record<string, unknown>;
}

/** `GET /v1/sandboxes` filters; a sandbox must match every one given. */
export interface SandboxListFilter {
  name?: string;
  namePrefix?: string;
  labels?: Record<string, string>;
}

export interface WorkspaceSandboxLimits {
  maxTimeoutSeconds: number;
  maxOutputLimitBytes: number;
}

export function workspaceSandboxLimits(
  provider: SandboxProvider = "lambda",
): WorkspaceSandboxLimits {
  return {
    maxTimeoutSeconds:
      provider === "lambda"
        ? positiveIntegerEnv(
            "WORKSPACE_SANDBOX_LAMBDA_MAX_TIMEOUT_SECONDS",
            LAMBDA_MAX_TIMEOUT_SECONDS,
          )
        : provider === "worker"
          ? WORKER_MAX_TIMEOUT_SECONDS
          : positiveIntegerEnv(
              "WORKSPACE_SANDBOX_MAX_TIMEOUT_SECONDS",
              PERSISTENT_MAX_TIMEOUT_SECONDS,
            ),
    maxOutputLimitBytes: positiveIntegerEnv(
      "WORKSPACE_SANDBOX_MAX_OUTPUT_LIMIT_BYTES",
      DEFAULT_MAX_OUTPUT_LIMIT_BYTES,
    ),
  };
}

export function normalizeSandboxConfig(
  value: unknown,
  stored?: SandboxConfig,
): SandboxConfig {
  if (value == null) {
    return {
      provider: DEFAULT_SANDBOX_PROVIDER,
      permissionMode: "ask",
      network: { mode: "deny-all" },
    };
  }
  const config = parseInput(SANDBOX_CONFIG_INPUT, value, "config");
  if ("internet" in config) {
    throw new ClientError(
      "config.internet is no longer supported; use config.network",
    );
  }
  const provider = config.provider ?? DEFAULT_SANDBOX_PROVIDER;
  const { fallbackProvider, image } = config;
  const snapshot = config.snapshot?.trim() || undefined;
  if (
    config.snapshot !== undefined &&
    !SNAPSHOT_SANDBOX_PROVIDERS.has(provider)
  ) {
    throw new ClientError(
      `config.snapshot does not apply to the ${provider} provider`,
    );
  }
  assertImage(image, provider, fallbackProvider);

  if (fallbackProvider === provider) {
    throw new ClientError(
      "config.fallbackProvider must differ from config.provider",
    );
  }
  // A machine is one computer, and a custom server's options do not carry over to a fallback.
  if (fallbackProvider && STATELESS_SANDBOX_PROVIDERS.has(fallbackProvider)) {
    throw new ClientError(
      `config.fallbackProvider cannot be ${fallbackProvider}`,
    );
  }
  if (fallbackProvider !== undefined && config.persistent === true) {
    throw new ClientError(
      "config.fallbackProvider requires config.persistent to be false: a reserved sandbox belongs to one provider",
    );
  }
  assertStatelessProviderFields(config, provider);
  const network = normalizeNetwork(config.network, stored?.network);
  const persistentFields = normalizePersistentFields(config, provider);
  for (const runsOn of fallbackProvider
    ? [provider, fallbackProvider]
    : [provider]) {
    assertNetworkEnforceable(runsOn, network);
    assertResourceLimits(config, runsOn);
  }
  assertEnvVarsAndOptions(config, provider, stored);

  return buildNormalizedConfig(
    config,
    provider,
    fallbackProvider,
    network,
    image,
    snapshot,
    persistentFields,
  );
}

/** A create body. Without a name the sandbox gets a generated one, `sandbox-<8 letters>`. */
export function normalizeCreateSandboxConfigInput(value: unknown): {
  name: string;
  description?: string;
  labels?: Record<string, string>;
  config: SandboxConfig;
} {
  const input = parseInput(SANDBOX_CREATE_INPUT, value, "");
  const name =
    input.name === undefined
      ? generatedSandboxName()
      : sandboxName(input.name.trim());
  const description = input.description?.trim() || undefined;
  const config = normalizeSandboxConfig(input.config);
  assertOperatorSandboxSize(config.size);

  return {
    name: name,
    ...(description ? { description: description } : {}),
    ...(input.labels ? { labels: normalizeSandboxLabels(input.labels) } : {}),
    config: config,
  };
}

export function generatedSandboxName(): string {
  const letters = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));

  return `sandbox-${Array.from(bytes, (byte): string => letters[byte % letters.length]!).join("")}`;
}

export function normalizeSandboxLabels(
  labels: Record<string, string>,
): Record<string, string> {
  const entries = Object.entries(labels);
  if (entries.length > MAX_SANDBOX_LABELS)
    throw new ClientError(
      `A sandbox has at most ${MAX_SANDBOX_LABELS} labels, not ${entries.length}`,
    );
  for (const [key, value] of entries) {
    if (!SANDBOX_LABEL_KEY.test(key))
      throw new ClientError(
        `Label key "${key}" must be 1 to 63 of A-Z, a-z, 0-9, _ and -, starting with a letter or digit`,
      );
    if (new TextEncoder().encode(value).length > MAX_SANDBOX_LABEL_VALUE_BYTES)
      throw new ClientError(
        `Label "${key}" is over ${MAX_SANDBOX_LABEL_VALUE_BYTES} bytes`,
      );
  }

  return labels;
}

/** `?name=`, `?namePrefix=` and each `?label=key=value` of a list request. */
export function parseSandboxListFilter(
  params: URLSearchParams,
): SandboxListFilter {
  const name = params.get("name") ?? undefined;
  const namePrefix = params.get("namePrefix") ?? undefined;
  const labels: Record<string, string> = {};
  for (const pair of params.getAll("label")) {
    const at = pair.indexOf("=");
    if (at < 1) throw new ClientError("label must be key=value");
    labels[pair.slice(0, at)] = pair.slice(at + 1);
  }
  if (Object.keys(labels).length > 0) normalizeSandboxLabels(labels);

  return {
    ...(name ? { name: name } : {}),
    ...(namePrefix ? { namePrefix: namePrefix } : {}),
    ...(Object.keys(labels).length > 0 ? { labels: labels } : {}),
  };
}

export function sandboxName(name: string): string {
  if (!SANDBOX_NAME.test(name))
    throw new ClientError(
      `Sandbox name "${name}" must be 1 to 63 lowercase letters, digits or hyphens, starting and ending with a letter or digit`,
    );

  return name;
}

export function assertNoRetiredOptions(
  provider: SandboxProvider,
  options: Record<string, unknown>,
): void {
  for (const [key, hint] of Object.entries({
    ...RETIRED_MOUNT_OPTIONS,
    ...RETIRED_OPTIONS[provider],
  })) {
    if (key in options) {
      throw new ClientError(`config.options.${key} was removed; ${hint}`);
    }
  }
}

// Mirrors sandboxSnapshotScopeValidator.
export type SandboxScope = "account" | { projectId: string; stageId: string };

export function sandboxScope<P extends string, S extends string>(row: {
  projectId?: P;
  stageId?: S;
}): "account" | { projectId: P; stageId: S } {
  return row.projectId && row.stageId
    ? { projectId: row.projectId, stageId: row.stageId }
    : "account";
}

export function browserSandboxRefusal(
  sandbox:
    | { provider?: string; image?: unknown; network?: { mode?: unknown } }
    | undefined,
): string | null {
  if (sandbox?.provider === "machine") return null;
  if (sandbox?.provider !== "lambda" || sandbox.image !== "obscura") {
    return 'config.browser needs the agent\'s first sandbox on provider lambda with image: "obscura", or a machine sandbox with obscura installed';
  }
  if (sandbox.network?.mode !== "allow-all") {
    return "config.browser needs the agent's first sandbox to set network.mode to allow-all";
  }

  return null;
}

// A snapshot is a copy of another sandbox's disk: it boots only on its own account and stage.
export function snapshotBootRefusal(
  snapshot: { accountId: string; scope?: SandboxScope },
  sandbox: { accountId: string; scope: SandboxScope },
): string | null {
  if (snapshot.accountId !== sandbox.accountId) {
    return "config.snapshot names a snapshot of another account";
  }
  if (snapshot.scope === undefined) {
    return "config.snapshot names a snapshot taken before snapshots were locked to a stage; take it again from a sandbox on this stage";
  }
  const same =
    snapshot.scope === "account" || sandbox.scope === "account"
      ? snapshot.scope === sandbox.scope
      : snapshot.scope.projectId === sandbox.scope.projectId &&
        snapshot.scope.stageId === sandbox.scope.stageId;

  return same
    ? null
    : "config.snapshot names a snapshot taken on another stage; a sandbox boots only snapshots taken on its own stage";
}

export function normalizeUpdateSandboxConfigInput(
  existingConfig: SandboxConfig,
  value: unknown,
): {
  name?: string;
  description?: string | null;
  labels?: Record<string, string> | null;
  config: SandboxConfig;
} {
  const input = parseInput(SANDBOX_UPDATE_INPUT, value, "");
  const config =
    "config" in input
      ? normalizeSandboxConfig(
          mergeConfigObjects(
            existingConfig,
            parseInput(configObject, input.config, "config"),
          ),
          existingConfig,
        )
      : existingConfig;
  if (config.size !== existingConfig.size) {
    assertOperatorSandboxSize(config.size);
  }

  return {
    ...(input.name !== undefined ? { name: input.name.trim() } : {}),
    ...(input.description !== undefined
      ? {
          description:
            input.description === null
              ? null
              : input.description.trim() || undefined,
        }
      : {}),
    ...(input.labels !== undefined
      ? {
          labels:
            input.labels === null ? null : normalizeSandboxLabels(input.labels),
        }
      : {}),
    config: config,
  };
}

function assertCustomOptions(
  options: Record<string, unknown>,
  storedHeaders: unknown,
): void {
  if (typeof options.endpoint !== "string") {
    throw new ClientError(
      "config.options.endpoint is required for the custom provider: the https URL of your sandbox server",
    );
  }
  const endpoint = assertPublicHttpsUrl(
    options.endpoint,
    "config.options.endpoint",
  );
  // Core appends `/exec` to the string, so anything after the path is lost.
  if (endpoint.search || endpoint.hash) {
    throw new ClientError(
      "config.options.endpoint must not carry a query or fragment",
    );
  }
  if (options.token !== undefined) {
    requireString(options.token, "config.options.token");
  }
  if (options.headers !== undefined) {
    const stored = stringValues.safeParse(storedHeaders);
    normalizeHeaders(options.headers, stored.success ? stored.data : undefined);
  }
}

function assertEnvVarsAndOptions(
  config: SandboxConfigInput,
  provider: SandboxProvider,
  stored: SandboxConfig | undefined,
): void {
  if (config.options !== undefined) {
    validateProviderOptions(provider, config.options, config.snapshot);
  }
  if (provider === "custom") {
    assertCustomOptions(config.options ?? {}, stored?.options?.headers);
  }
}

function assertImage(
  image: SandboxImage | undefined,
  provider: SandboxProvider,
  fallbackProvider: SandboxProvider | undefined,
): void {
  if (image === undefined) return;
  if (provider !== "lambda") {
    throw new ClientError("config.image applies to the lambda provider only");
  }
  if (fallbackProvider !== undefined) {
    throw new ClientError(
      "config.image cannot be set with config.fallbackProvider: the fallback provider has no platform image variants",
    );
  }
}

// Providers that enforce deny lists, and how: workdir's host firewall takes domains and CIDRs
// beside allow-all only, Vercel's proxy takes CIDRs in either mode.
const DENY_LIST_PROVIDERS: Partial<
  Record<SandboxProvider, { domains: boolean; allowAllOnly: boolean }>
> = {
  sandbox: { domains: true, allowAllOnly: true },
  vercel: { domains: false, allowAllOnly: false },
};

function assertNetworkEnforceable(
  provider: SandboxProvider,
  network: SandboxNetworkConfig,
): void {
  if (
    (provider === "e2b" || STATELESS_SANDBOX_PROVIDERS.has(provider)) &&
    network.mode !== "allow-all"
  ) {
    throw new ClientError(
      `${provider} cannot enforce egress restrictions; set config.network.mode to allow-all explicitly`,
    );
  }
  if (
    PLATFORM_WORKER_SANDBOX_PROVIDERS.has(provider) &&
    network.mode === "restricted"
  ) {
    throw new ClientError(
      `${provider} can only turn a sandbox's internet on or off; use config.network.mode deny-all or allow-all`,
    );
  }
  if (
    provider === "lambda" &&
    network.mode === "restricted" &&
    (network.allowDomains || network.allowCidrs)
  ) {
    throw new ClientError(
      "lambda (MicroVM) cannot enforce per-sandbox allowlists: its egress connector is fixed at deploy time; use config.network.mode deny-all or allow-all",
    );
  }
  assertDenyListsEnforceable(provider, network);
}

function assertDenyListsEnforceable(
  provider: SandboxProvider,
  network: SandboxNetworkConfig,
): void {
  const denies = DENY_LIST_PROVIDERS[provider];
  if (network.denyDomains && !denies?.domains) {
    throw new ClientError(
      `${provider} cannot enforce config.network.denyDomains${denies ? "; use denyCidrs" : ""}`,
    );
  }
  if (network.denyCidrs && !denies) {
    throw new ClientError(
      `${provider} cannot enforce config.network.denyCidrs`,
    );
  }
  if (
    denies?.allowAllOnly &&
    network.mode === "restricted" &&
    (network.denyDomains || network.denyCidrs)
  ) {
    throw new ClientError(
      `${provider} applies deny lists with config.network.mode allow-all only; a restricted sandbox already reaches nothing it does not allow`,
    );
  }
}

// Every write path calls it; a stored config keeps working after the operator lowers the size.
export function assertOperatorSandboxSize(size: string | undefined): void {
  const largest = operatorLargestSandboxSize();
  if (size !== undefined && sizeRank(size) > sizeRank(largest)) {
    throw new ClientError(
      `config.size ${size} is larger than this deployment allows; the largest size is ${largest}`,
    );
  }
}

function assertResourceLimits(
  config: SandboxConfigInput,
  provider: SandboxProvider,
): void {
  if (
    config.size !== undefined &&
    provider !== "sandbox" &&
    sizeRank(config.size) > sizeRank(STANDARD_LARGEST_SIZE)
  ) {
    throw new ClientError(
      `config.size ${config.size} needs the sandbox provider; the largest size on ${provider} is ${STANDARD_LARGEST_SIZE}`,
    );
  }
  const limits = workspaceSandboxLimits(provider);
  for (const [name, value, max] of [
    ["timeout", config.timeout, limits.maxTimeoutSeconds],
    ["outputLimitBytes", config.outputLimitBytes, limits.maxOutputLimitBytes],
  ] as const) {
    if (value !== undefined && value > max)
      throw new ClientError(
        `config.${name} must be an integer from 1 to ${max}`,
      );
  }
}

function assertStatelessProviderFields(
  config: SandboxConfigInput,
  provider: SandboxProvider,
): void {
  if (!STATELESS_SANDBOX_PROVIDERS.has(provider)) return;
  for (const field of ["persistent", "size"] as const) {
    if (config[field] !== undefined) {
      throw new ClientError(
        `config.${field} does not apply to the ${provider} provider`,
      );
    }
  }
}

function buildNormalizedConfig(
  config: SandboxConfigInput,
  provider: SandboxProvider,
  fallbackProvider: SandboxProvider | undefined,
  network: SandboxNetworkConfig,
  image: SandboxImage | undefined,
  snapshot: string | undefined,
  persistentFields: PersistentFields,
): SandboxConfig {
  return {
    provider: provider,
    ...(fallbackProvider ? { fallbackProvider: fallbackProvider } : {}),
    network: network,
    permissionMode: config.permissionMode ?? "ask",
    ...(config.size !== undefined ? { size: config.size } : {}),
    ...(image ? { image: image } : {}),
    ...(snapshot ? { snapshot: snapshot } : {}),
    ...(config.persistent !== undefined
      ? { persistent: config.persistent }
      : {}),
    ...persistentFields,
    ...(config.runtimes !== undefined
      ? { runtimes: [...config.runtimes] }
      : {}),
    ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
    ...(config.outputLimitBytes !== undefined
      ? { outputLimitBytes: config.outputLimitBytes }
      : {}),
    ...(config.envVars !== undefined ? { envVars: { ...config.envVars } } : {}),
    ...(config.options !== undefined ? { options: { ...config.options } } : {}),
  };
}

// A hostname, or `*.` and a hostname; never a URL, a port or a bare `*`.
function assertDomainRule(field: string, entry: string): void {
  const host = entry.startsWith("*.") ? entry.slice(2) : entry;
  if (
    !/^(?=.{1,253}$)([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i.test(
      host,
    )
  ) {
    throw new ClientError(
      `config.network.${field} entry ${JSON.stringify(entry)} must be a hostname or *.hostname`,
    );
  }
}

// An IPv4 or IPv6 address, with or without a prefix length.
function assertCidrRule(field: string, entry: string): void {
  const [address = "", prefix, extra] = entry.split("/");
  const family = ipFamily(address);
  const bits = prefix === undefined ? 0 : Number(prefix);
  if (
    family === 0 ||
    extra !== undefined ||
    (prefix !== undefined && !/^\d{1,3}$/.test(prefix)) ||
    bits > (family === 4 ? 32 : 128)
  ) {
    throw new ClientError(
      `config.network.${field} entry ${JSON.stringify(entry)} must be an IP address or CIDR`,
    );
  }
}

// The Convex runtime has no node:net, so this stands in for its `isIP`.
function ipFamily(address: string): 0 | 4 | 6 {
  if (
    /^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(
      address,
    )
  )
    return 4;
  if (!address.includes(":") || !URL.canParse(`http://[${address}]/`)) return 0;

  return 6;
}

// An entry already stored predates these checks, so an unrelated update keeps it.
function assertNewNetworkRules(
  lists: Omit<SandboxNetworkConfig, "mode">,
  stored: SandboxNetworkConfig | undefined,
): void {
  for (const field of [
    "allowDomains",
    "allowCidrs",
    "denyDomains",
    "denyCidrs",
  ] as const) {
    const check = field.endsWith("Domains") ? assertDomainRule : assertCidrRule;
    for (const entry of lists[field] ?? [])
      if (!stored?.[field]?.includes(entry)) check(field, entry);
  }
}

function normalizeNetwork(
  value: SandboxConfigInput["network"],
  stored: SandboxNetworkConfig | undefined,
): SandboxNetworkConfig {
  if (value === undefined) {
    return { mode: "deny-all" };
  }
  const mode = value.mode ?? "deny-all";
  const lists = {
    allowDomains: value.allowDomains?.map((entry) => entry.trim()),
    allowCidrs: value.allowCidrs?.map((entry) => entry.trim()),
    denyDomains: value.denyDomains?.map((entry) => entry.trim().toLowerCase()),
    denyCidrs: value.denyCidrs?.map((entry) => entry.trim()),
  };
  if (mode !== "restricted" && (lists.allowDomains || lists.allowCidrs)) {
    throw new ClientError(
      "config.network.allowDomains and config.network.allowCidrs are only valid when config.network.mode is restricted",
    );
  }
  if (mode === "deny-all" && (lists.denyDomains || lists.denyCidrs)) {
    throw new ClientError(
      "config.network.denyDomains and config.network.denyCidrs need config.network.mode allow-all or restricted",
    );
  }
  assertNewNetworkRules(lists, stored);

  return {
    mode: mode,
    ...Object.fromEntries(
      Object.entries(lists).filter(
        (entry): entry is [string, string[]] => entry[1] !== undefined,
      ),
    ),
  };
}

function assertWorkerLifecycle(
  config: SandboxConfigInput,
  provider: SandboxProvider,
  lifecycle: SandboxConfig["lifecycle"],
): void {
  if (!PLATFORM_WORKER_SANDBOX_PROVIDERS.has(provider)) return;
  for (const field of ["onCreate", "onResume"] as const) {
    if (config[field] !== undefined)
      throw new ClientError(
        `config.${field} is not supported by the ${provider} provider; the Worker sets the machine`,
      );
  }
  if (provider === "worker") {
    if (lifecycle !== undefined)
      throw new ClientError(
        "config.lifecycle is not supported by the worker provider: nothing runs between commands, and stored files stay until the sandbox is terminated",
      );

    return;
  }
  if (lifecycle?.maxLifetimeSeconds !== undefined)
    throw new ClientError(
      "config.lifecycle.maxLifetimeSeconds is not supported by the cloudflare provider",
    );
}

function normalizePersistentFields(
  config: SandboxConfigInput,
  provider: SandboxProvider,
): PersistentFields {
  const { lifecycle } = config;
  if (lifecycle && config.persistent !== true) {
    throw new ClientError(
      "config.lifecycle requires config.persistent to be true",
    );
  }
  const onCreate = config.onCreate?.map((entry) => entry.trim());
  const onResume = config.onResume?.map((entry) => entry.trim());
  if ((onCreate || onResume) && config.persistent !== true) {
    throw new ClientError(
      "config.onCreate and config.onResume require config.persistent to be true",
    );
  }
  assertWorkerLifecycle(config, provider, lifecycle);
  const maxIdle = PROVIDER_MAX_IDLE_TIMEOUT_SECONDS[provider];
  if (maxIdle !== undefined && (lifecycle?.idleTimeoutSeconds ?? 0) > maxIdle) {
    throw new ClientError(
      `config.lifecycle.idleTimeoutSeconds must be at most ${maxIdle} on the ${provider} provider`,
    );
  }
  if (provider === "e2b" && (onCreate || onResume)) {
    throw new ClientError(
      "config.onCreate and config.onResume are not supported by the e2b provider; use an E2B template or run setup commands explicitly",
    );
  }

  const services = normalizeServices(config, provider);

  return {
    ...(lifecycle ? { lifecycle: lifecycle } : {}),
    ...(onCreate ? { onCreate: onCreate } : {}),
    ...(onResume ? { onResume: onResume } : {}),
    ...(services ? { services: services } : {}),
  };
}

// A machine is always on, so it takes services without `persistent`.
function normalizeServices(
  config: SandboxConfigInput,
  provider: SandboxProvider,
): SandboxService[] | undefined {
  if (config.services === undefined) return undefined;
  if (!SERVICE_SANDBOX_PROVIDERS.has(provider))
    throw new ClientError(
      `config.services is not supported by the ${provider} provider; use one of ${[...SERVICE_SANDBOX_PROVIDERS].join(", ")}`,
    );
  if (config.persistent !== true && provider !== "machine")
    throw new ClientError(
      "config.services requires config.persistent to be true",
    );
  if (config.services.length > MAX_SANDBOX_SERVICES)
    throw new ClientError(
      `config.services takes at most ${MAX_SANDBOX_SERVICES} services`,
    );
  const names = new Set<string>();
  const ports = new Set<number>();

  return config.services.map((service, index): SandboxService => {
    const at = `config.services[${index}]`;
    if (!SANDBOX_SERVICE_NAME.test(service.name) || names.has(service.name))
      throw new ClientError(
        `${at}.name must be unique, lowercase letters, digits and dashes, at most 63 characters`,
      );
    names.add(service.name);
    if (service.port !== undefined && service.port > 65_535)
      throw new ClientError(`${at}.port must be at most 65535`);
    if (service.ingress === true) {
      if (service.port === undefined)
        throw new ClientError(`${at}.ingress requires ${at}.port`);
      if (ports.has(service.port))
        throw new ClientError(
          `${at}.port is already another service's ingress`,
        );
      ports.add(service.port);
    }

    return {
      name: service.name,
      command: service.command.trim(),
      ...(service.cwd ? { cwd: service.cwd.trim() } : {}),
      ...(service.port !== undefined ? { port: service.port } : {}),
      ...(service.ingress === true ? { ingress: true } : {}),
    };
  });
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string")
    throw new ClientError(`${name} must be a string`);
  const trimmed = value.trim();

  return trimmed.length > 0 ? trimmed : undefined;
}

function positiveIntegerEnv(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined || value === "") {
    return fallback;
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new ClientError(`${name} must be a positive integer`);
  }

  return parsed;
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ClientError(`${name} must be a non-empty string`);
  }

  return value.trim();
}

function validateProviderOptions(
  provider: SandboxProvider,
  options: Record<string, unknown>,
  snapshot: unknown,
): void {
  if ("docker" in options) {
    if (typeof options.docker !== "boolean") {
      throw new ClientError("config.options.docker must be a boolean");
    }
    if (provider !== "sandbox") {
      throw new ClientError(
        "config.options.docker is only supported by the sandbox provider",
      );
    }
  }
  if (
    provider === "lambda" ||
    PLATFORM_WORKER_SANDBOX_PROVIDERS.has(provider)
  ) {
    for (const key of Object.keys(options)) {
      if (!PLATFORM_OPTION_KEYS.has(key)) {
        throw new ClientError(
          `config.options.${key} is not supported in account sandbox config`,
        );
      }
    }
  }
  if ("networkId" in options) {
    requireString(options.networkId, "config.options.networkId");
    if (provider !== "vercel") {
      throw new ClientError(
        "config.options.networkId is only supported by the vercel provider",
      );
    }
  }
  if (provider === "machine" && "cwd" in options) {
    requireString(options.cwd, "config.options.cwd");
  }
  assertNoRetiredOptions(provider, options);
  if (
    provider === "daytona" &&
    optionalString(options.image, "config.options.image") !== undefined &&
    snapshot !== undefined
  ) {
    throw new ClientError(
      "config.snapshot and config.options.image cannot both be set: Daytona boots a snapshot or builds one from an image",
    );
  }
}

function boundedPositiveInteger(max: number): z.ZodMiniNumber {
  return POSITIVE_INTEGER.check(
    z.refine((value): boolean => value <= max, {
      error: `must be an integer from 1 to ${max}`,
    }),
  );
}

function operatorLargestSandboxSize(): SandboxSize {
  const value = process.env.BROODS_MAX_SANDBOX_SIZE?.trim();
  if (!value) return STANDARD_LARGEST_SIZE;
  const size = SANDBOX_SIZE_NAMES.find((name) => name === value);
  if (!size) {
    throw new Error(
      `BROODS_MAX_SANDBOX_SIZE must be one of: ${SANDBOX_SIZE_NAMES.join(", ")}`,
    );
  }

  return size;
}

function sizeRank(size: string): number {
  return SANDBOX_SIZE_NAMES.findIndex((name) => name === size);
}
