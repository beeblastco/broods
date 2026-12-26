// Config holds no secrets (bucket keys are `${NAME}` env refs), so it is stored and returned in
// plaintext. Core runs the same storage access rule, so it needs the same env names.

import { z } from "zod/mini";

import { sha256Hex } from "./accountSecrets";
import type {
  FileSystemPlainCredentials,
  FileSystemPlainStore,
} from "./fileSystem";
import { assertPublicHttpsUrl, isPrivateHostname } from "./agentRules";
import { mergeConfigObjects } from "./configValues";
import {
  ACCOUNT_ENV_PLACEHOLDER_PATTERN,
  ACCOUNT_ENV_REF_PATTERN,
} from "./envRefs";
import { ClientError } from "./clientError";
import {
  nonEmptyString,
  parseInput,
  resourceCreateInput,
  resourceUpdateInput,
} from "./inputSchema";
import { RETIRED_DISK_STORAGE } from "./sandboxProviders";
import { configObject } from "./storedJson";
import {
  WORKSPACE_ISOLATION_LEVELS,
  type WorkspaceIsolation,
} from "./workspaceIsolation";

const FILESYSTEM_NAMESPACE_PREFIX = "fs-";
const HASH_HEX_LENGTH = 40;
const PLATFORM_BUCKET_ENV_NAMES = [
  "FILESYSTEM_BUCKET_NAME",
  "SKILLS_BUCKET_NAME",
  "TOOL_BUNDLES_BUCKET_NAME",
  "MICROVM_ARTIFACTS_BUCKET_NAME",
];
const PLATFORM_ROLE_ARN_ENV_NAMES = [
  "CONVEX_AWS_ROLE_ARN",
  "SANDBOX_MOUNT_ROLE_ARN",
  "MICROVM_EXECUTION_ROLE_ARN",
  "MICROVM_BUILD_ROLE_ARN",
];
const ROLE_ARN_PATTERN = /^arn:[a-z-]+:iam::(\d+):role\/.+$/;
const R2_HOSTNAME_PATTERN =
  /^([a-f0-9]{32})(?:\.(?:eu|fedramp))?\.r2\.cloudflarestorage\.com$/;
// A store's bucket and region end up in the URL the file server calls, so neither may hold URL
// syntax.
const BUCKET_PATTERNS = {
  s3: /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/,
  gcs: /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/,
  azure: /^(?=.{3,63}$)[a-z0-9]+(?:-[a-z0-9]+)*$/,
};
const REGION_PATTERN = /^[a-z0-9-]{1,32}$/;
// A prefix is a path in that URL and a resource in the AWS policy: no URL syntax, no path that
// normalizes to another one, no policy wildcard.
const UNSAFE_PREFIX = /[*?#\\\p{Cc}]|%[0-9a-f]{2}|(?:^|\/)\.{1,2}(?:\/|$)/iu;
const AZURE_ACCOUNT_PATTERN = /^[a-z0-9]{3,24}$/;
// A tenant is part of the token URL the file server calls: an id or a domain name, never a path.
const AZURE_TENANT_PATTERN = /^(?!.*\.\.)[A-Za-z0-9.-]{1,128}$/;
const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// The auth types each provider takes; `anonymous` reads a public bucket of any of them.
const PROVIDER_AUTH_TYPES = {
  s3: ["assumeRole", "r2", "keys", "anonymous"],
  gcs: ["gcs", "anonymous"],
  azure: ["azure", "anonymous"],
} as const;

export const DOWNLOAD_ROUTE_PREFIX = "/v1/downloads/";
export const UPLOAD_ROUTE_PREFIX = "/v1/uploads/";
export const MAX_WORKSPACE_FILE_BYTES = 512 * 1024;
// How long a deleted workspace can come back; the file server's `--trash-days` is a day more.
export const WORKSPACE_TRASH_MS = 7 * 24 * 60 * 60 * 1000;
/** How long after a workspace's delete its disks are first looked for again. */
export const PURGE_FIRST_RETRY_MS = 60_000;
/** A restore or a fork not over by then is dead: longer than any Convex action lives. */
export const ATTEMPT_MS = 15 * 60 * 1000;
export const WORKSPACE_STORAGE_PROVIDERS = ["s3", "gcs", "azure"] as const;
export const WORKSPACE_SAVES = ["safe", "fast"] as const;

const optionalString = z.optional(z.string());
const HARNESS_FEATURE = z.optional(
  z.looseObject({ enabled: z.optional(z.boolean()) }),
);
const STORAGE_AUTH = z.discriminatedUnion(
  "type",
  [
    z.looseObject({ type: z.literal("managed") }),
    z.looseObject({
      type: z.literal("r2"),
      accessKeyId: nonEmptyString,
      secretAccessKey: nonEmptyString,
    }),
    z.looseObject({
      type: z.literal("keys"),
      accessKeyId: nonEmptyString,
      secretAccessKey: nonEmptyString,
    }),
    z.looseObject({
      type: z.literal("gcs"),
      serviceAccountKey: nonEmptyString,
    }),
    z.looseObject({
      type: z.literal("azure"),
      accountKey: optionalString,
      tenantId: optionalString,
      clientId: optionalString,
      clientSecret: optionalString,
    }),
    z.looseObject({ type: z.literal("anonymous") }),
    z
      .looseObject({ type: z.literal("assumeRole"), roleArn: nonEmptyString })
      .check(
        z.superRefine((auth, ctx): void => {
          // Broods assigns it per account: one a customer picked could be replayed elsewhere.
          if (auth.externalId !== undefined)
            ctx.addIssue({
              code: "custom",
              path: ["externalId"],
              message:
                "is no longer accepted: Broods assigns the external id for your account. Remove it from the config (send null in a PATCH) and require the id from GET /v1/account/storage-trust in your role's trust policy",
            });
        }),
      ),
  ],
  {
    error: (issue): string | undefined =>
      issue.code === "invalid_union"
        ? "must be one of: managed, assumeRole, r2, keys, gcs, azure, anonymous"
        : undefined,
  },
);
const WORKSPACE_CONFIG = z.looseObject({
  storage: z.optional(
    z.looseObject({
      provider: z.optional(
        z.enum(WORKSPACE_STORAGE_PROVIDERS, {
          error: (issue): string | undefined =>
            issue.input === "vercel"
              ? '"vercel" is not supported yet; Vercel Drive workspace storage is not wired. Use "s3", "gcs" or "azure", or omit config.storage.'
              : issue.input === "disk"
                ? RETIRED_DISK_STORAGE
                : undefined,
        }),
      ),
      bucket: optionalString,
      account: optionalString,
      region: optionalString,
      endpoint: optionalString,
      prefix: optionalString,
      auth: z.optional(STORAGE_AUTH),
      saves: z.optional(z.enum(WORKSPACE_SAVES)),
    }),
  ),
  isolation: z.optional(z.enum(WORKSPACE_ISOLATION_LEVELS)),
  harness: z.optional(
    z.looseObject({ workspace: HARNESS_FEATURE, memory: HARNESS_FEATURE }),
  ),
  checkpoints: z.optional(
    z.looseObject({
      tool: z.optional(z.boolean()),
      eachTurn: z.optional(z.boolean()),
    }),
  ),
});

export type WorkspaceStorageProvider =
  (typeof WORKSPACE_STORAGE_PROVIDERS)[number];

export type WorkspaceSaves = (typeof WORKSPACE_SAVES)[number];

// Every secret is one `${NAME}` env reference: `keys` is any S3-compatible store's static keys
// (GCS HMAC keys too), `anonymous` reads a public bucket and writes nothing.
export type WorkspaceStorageAuth =
  | { type: "managed" }
  | { type: "assumeRole"; roleArn: string }
  | { type: "r2"; accessKeyId: string; secretAccessKey: string }
  | { type: "keys"; accessKeyId: string; secretAccessKey: string }
  | { type: "gcs"; serviceAccountKey: string }
  | { type: "azure"; accountKey: string }
  | { type: "azure"; tenantId: string; clientId: string; clientSecret: string }
  | { type: "anonymous" };

export type WorkspaceStorageOwnAuth = Exclude<
  WorkspaceStorageAuth,
  { type: "managed" }
>;

export interface WorkspaceStorageConfig {
  provider: WorkspaceStorageProvider;
  /** A bucket, or on Azure a container. */
  bucket?: string;
  /** The Azure storage account; Azure only. */
  account?: string;
  region?: string;
  endpoint?: string;
  prefix?: string;
  auth?: WorkspaceStorageAuth;
  /**
   * When a save is answered: `safe`, the default, once it is in the bucket; `fast` once it is on
   * the file server's own disk. Your own bucket has only `fast`.
   */
  saves?: WorkspaceSaves;
}

/** An own bucket's keys as Convex hands them out: R2's expire, the others are the stored ones. */
export type WorkspaceBucketKeys =
  | {
      accessKeyId: string;
      secretAccessKey: string;
      sessionToken?: string;
      expiration?: string;
    }
  | { serviceAccountKey: string }
  | { accountKey: string }
  | { tenantId: string; clientId: string; clientSecret: string };

export interface WorkspaceConfig {
  storage: WorkspaceStorageConfig;
  isolation?: WorkspaceIsolation;
  // workspace = the <workspace> prompt, memory = structured memory; each defaults on.
  harness?: {
    workspace?: { enabled?: boolean };
    memory?: { enabled?: boolean };
  };
  // tool = the agent's checkpoint tool, eachTurn = a checkpoint before every turn; each off.
  checkpoints?: { tool?: true; eachTurn?: true };
}

// Disks are keyed by workspace, not by store: a changed store would leave the disk on the old one.
export function assertWorkspaceStoreUnchanged(
  before: WorkspaceConfig | undefined,
  after: WorkspaceConfig,
): void {
  if (
    workspaceStoreIdentity(before?.storage) ===
    workspaceStoreIdentity(after.storage)
  )
    return;
  throw new ClientError(
    "A workspace's storage cannot change (bucket, prefix, endpoint, region, or your own bucket instead of the managed one): its files stay where they are. Create a new workspace for the new storage",
    "conflict",
  );
}

/** Where a workspace's files live: two configs with the same identity share one disk's files. */
export function workspaceStoreIdentity(
  storage: WorkspaceStorageConfig | undefined,
): string {
  if (!storage?.bucket) return "managed";

  return JSON.stringify([
    storage.bucket,
    normalizeWorkspacePrefix(storage.prefix),
    storage.endpoint ?? "",
    storage.region ?? "",
    ...(storage.provider === "s3"
      ? []
      : [storage.provider, storage.account ?? ""]),
  ]);
}

/**
 * Where an own-bucket workspace's disk keeps the files of `prefix`, and with which keys. Core
 * and Convex build it the same way, or the file server refuses the keys as for another store.
 */
export function ownBucketStore(
  storage: WorkspaceStorageConfig,
  prefix: string,
  keys: WorkspaceBucketKeys | undefined,
): FileSystemPlainStore {
  const auth = workspaceStorageOwnAuth(storage);
  if (!auth || !storage.bucket)
    throw new Error("Workspace storage is not a bucket of its own");
  const region =
    auth.type === "r2"
      ? "auto"
      : auth.type === "assumeRole"
        ? (storage.region ??
          process.env.AWS_REGION ??
          process.env.AWS_DEFAULT_REGION)
        : storage.region;

  return {
    scheme:
      storage.provider === "gcs"
        ? "gs"
        : storage.provider === "azure"
          ? "az"
          : "s3",
    bucket:
      storage.provider === "azure"
        ? `${storage.account}/${storage.bucket}`
        : storage.bucket,
    prefix: prefix,
    ...(region ? { region: region } : {}),
    ...(storage.endpoint ? { endpoint: storage.endpoint } : {}),
    ...(keys ? { credentials: fileSystemKeys(keys) } : {}),
  };
}

export function platformAwsAccountId(): string | undefined {
  if (process.env.AWS_ACCOUNT_ID) return process.env.AWS_ACCOUNT_ID;
  for (const name of PLATFORM_ROLE_ARN_ENV_NAMES) {
    const accountId = ROLE_ARN_PATTERN.exec(process.env[name] ?? "")?.[1];
    if (accountId) return accountId;
  }

  return undefined;
}

export function assertStorageEndpoint(value: string, label: string): void {
  if (/[?#@\\]/.test(value))
    throw new ClientError(
      `${label} must be a host with an optional port and path: no user, query or fragment`,
    );
  if (
    process.env.ALLOW_PRIVATE_STORAGE_ENDPOINTS === "true" &&
    isClusterEndpoint(value)
  )
    return;
  assertPublicHttpsUrl(value, label);
}

export function normalizeWorkspacePrefix(prefix: string | undefined): string {
  const trimmed = (prefix ?? "").replace(/^\/+/, "").replace(/\/+$/, "");

  return trimmed.length > 0 ? `${trimmed}/` : "";
}

export function r2AccountId(endpoint: string): string | undefined {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return undefined;
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    return undefined;

  return R2_HOSTNAME_PATTERN.exec(url.hostname)?.[1];
}

export function normalizeWorkspaceConfig(value: unknown): WorkspaceConfig {
  if (value == null) {
    return { storage: { provider: "s3" } };
  }
  const config = parseInput(WORKSPACE_CONFIG, value, "config");
  const storage = normalizeWorkspaceStorage(config.storage);
  const workspacePrompt = disabledFeature(config.harness?.workspace);
  const memory = disabledFeature(config.harness?.memory);
  const harness =
    workspacePrompt || memory
      ? {
          ...(workspacePrompt ? { workspace: workspacePrompt } : {}),
          ...(memory ? { memory: memory } : {}),
        }
      : undefined;
  const checkpoints = {
    ...(config.checkpoints?.tool ? { tool: true as const } : {}),
    ...(config.checkpoints?.eachTurn ? { eachTurn: true as const } : {}),
  };
  const checkpointed = Object.keys(checkpoints).length > 0;
  if (checkpointed && storage.bucket)
    throw new ClientError(
      "config.checkpoints is not available on a workspace in your own bucket: its files are plain objects, with no checkpoints",
    );

  return {
    storage: storage,
    ...(config.isolation ? { isolation: config.isolation } : {}),
    ...(harness ? { harness: harness } : {}),
    ...(checkpointed ? { checkpoints: checkpoints } : {}),
  };
}

export function normalizeCreateWorkspaceConfigInput(value: unknown): {
  name: string;
  description?: string;
  config: WorkspaceConfig;
} {
  const input = parseInput(resourceCreateInput, value, "");
  const name = input.name.trim();
  const description = input.description?.trim() || undefined;
  const config = normalizeWorkspaceConfig(input.config);

  return {
    name: name,
    ...(description ? { description: description } : {}),
    config: config,
  };
}

export function normalizeUpdateWorkspaceConfigInput(
  existingConfig: WorkspaceConfig,
  value: unknown,
): { name?: string; description?: string | null; config: WorkspaceConfig } {
  const input = parseInput(resourceUpdateInput, value, "");
  const config =
    "config" in input
      ? normalizeWorkspaceConfig(
          mergeConfigObjects(
            existingConfig,
            parseInput(configObject, input.config, "config"),
          ),
        )
      : existingConfig;
  assertWorkspaceStoreUnchanged(existingConfig, config);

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
    config: config,
  };
}

/** Whether a reservation key is the workspace's own, one of its folders' or one of its configs'. */
export function isKeyOfNamespace(key: string, namespace: string): boolean {
  return (
    key === namespace ||
    key.startsWith(`${namespace}/`) ||
    key.startsWith(`${namespace}@`)
  );
}

/** Whether the workspace's only files sit in its old worker sandbox: only a purge deletes it. */
export function isRetiredDisk(
  config: { storage?: { provider: string } } | undefined,
): boolean {
  return config?.storage?.provider === "disk";
}

// Platform credentials only ever reach the managed bucket: a named bucket brings its own.
// Runs on save and on every resolve, so a stored row that breaks the rule fails closed.
export function workspaceStorageOwnAuth(
  storage: WorkspaceStorageConfig,
): WorkspaceStorageOwnAuth | undefined {
  const provider: string = storage.provider;
  if (provider === "disk")
    throw new ClientError(`config.storage.provider ${RETIRED_DISK_STORAGE}`);
  if (storage.region !== undefined && !REGION_PATTERN.test(storage.region))
    throw new ClientError(
      "config.storage.region must be 1 to 32 lowercase letters, digits and hyphens",
    );
  if (storage.endpoint) {
    if (!storage.bucket) {
      throw new ClientError(
        "config.storage.endpoint requires config.storage.bucket; the managed bucket has no custom endpoint",
      );
    }
    assertStorageEndpoint(storage.endpoint, "config.storage.endpoint");
  }
  if (!storage.bucket) {
    if (storage.auth && storage.auth.type !== "managed") {
      throw new ClientError(
        `config.storage.auth.type "${storage.auth.type}" requires config.storage.bucket; only the managed bucket needs none`,
      );
    }
    if (storage.provider !== "s3" || storage.account) {
      throw new ClientError(
        `config.storage.provider "${storage.provider}" requires config.storage.bucket; the managed bucket is "s3"`,
      );
    }

    return undefined;
  }
  const bucket = storage.bucket.toLowerCase();
  if (
    PLATFORM_BUCKET_ENV_NAMES.some(
      (name) => process.env[name]?.toLowerCase() === bucket,
    )
  ) {
    throw new ClientError(
      "config.storage.bucket must be a bucket you own; omit it to use the managed bucket",
    );
  }
  if (!BUCKET_PATTERNS[storage.provider].test(storage.bucket))
    throw new ClientError(
      `config.storage.bucket must be a ${storage.provider === "azure" ? "container" : "bucket"} name as provider "${storage.provider}" allows it: lowercase letters, digits and hyphens, at least 3`,
    );
  const allowed: readonly string[] = PROVIDER_AUTH_TYPES[storage.provider];
  const auth = storage.auth;
  if (!auth || auth.type === "managed" || !allowed.includes(auth.type)) {
    throw new ClientError(
      `config.storage.auth.type ${allowed.map((type) => `"${type}"`).join(", ")} is required when config.storage.bucket is set on provider "${storage.provider}"; a named bucket is only reached with its own credentials`,
    );
  }
  assertProviderFields(storage);
  if (auth.type === "r2") {
    if (!storage.endpoint || !r2AccountId(storage.endpoint)) {
      throw new ClientError(
        'config.storage.auth.type "r2" requires config.storage.endpoint to be your account R2 endpoint, https://<account id>.r2.cloudflarestorage.com',
      );
    }
    if (storage.region !== undefined && storage.region !== "auto") {
      throw new ClientError(
        'config.storage.region must be "auto" or omitted for R2',
      );
    }

    return auth;
  }
  if (auth.type === "assumeRole") assertCustomerRole(auth.roleArn);

  return auth;
}

/** The `${NAME}` env references an own bucket's auth holds its secrets in, in a fixed order. */
export function workspaceStorageSecretRefs(
  auth: WorkspaceStorageAuth | undefined,
): string[] {
  switch (auth?.type) {
    case "r2":
    case "keys":
      return [auth.accessKeyId, auth.secretAccessKey];
    case "gcs":
      return [auth.serviceAccountKey];
    case "azure":
      return ["accountKey" in auth ? auth.accountKey : auth.clientSecret];
    default:
      return [];
  }
}

// Stored beside the config so an env var delete finds it by index; undefined clears on patch.
// The field names predate every key type but R2: they hold the first and second reference.
export function workspaceEnvRefFields(config: WorkspaceConfig | undefined): {
  r2AccessKeyEnv: string | undefined;
  r2SecretAccessKeyEnv: string | undefined;
} {
  const [first, second] = workspaceStorageSecretRefs(config?.storage?.auth).map(
    (reference): string | undefined =>
      ACCOUNT_ENV_REF_PATTERN.exec(reference)?.[1],
  );

  return { r2AccessKeyEnv: first, r2SecretAccessKeyEnv: second };
}

// Byte for byte core's: S3 and reservation keys live under it.
export async function normalizeFilesystemNamespace(
  key: string,
): Promise<string> {
  const hex = await sha256Hex(`filesystem-namespace\0${key}`);

  return `${FILESYSTEM_NAMESPACE_PREFIX}${hex.slice(0, HASH_HEX_LENGTH)}`;
}

export async function workspaceNamespace(
  accountId: string,
  workspaceId: string,
): Promise<string> {
  return await normalizeFilesystemNamespace(`${accountId}:${workspaceId}`);
}

// Here, not in workspaceFs, so default-runtime HTTP routes need not bundle the S3 client.
export function normalizeFilePath(value: unknown): string {
  if (typeof value !== "string") throw new ClientError("path is required");
  const path = value.trim().replace(/^\/+|\/+$/g, "");
  const parts = path.split("/");
  if (
    !path ||
    parts.some((part) => part.length === 0 || part === "." || part === "..")
  )
    throw new ClientError("Invalid workspace file path");

  return path;
}

function isClusterEndpoint(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }

  return (
    ["http:", "https:"].includes(url.protocol) &&
    (isPrivateHostname(url.hostname) || !/[.:]/.test(url.hostname))
  );
}

function assertCustomerRole(roleArn: string): void {
  const roleAccountId = ROLE_ARN_PATTERN.exec(roleArn)?.[1];
  if (!roleAccountId) {
    throw new ClientError(
      "config.storage.auth.roleArn must be an IAM role ARN",
    );
  }
  if (
    process.env.AWS_ACCOUNT_ID === roleAccountId ||
    PLATFORM_ROLE_ARN_ENV_NAMES.some((name) =>
      process.env[name]?.includes(`::${roleAccountId}:`),
    )
  ) {
    throw new ClientError(
      "config.storage.auth.roleArn must not be a role in the platform AWS account",
    );
  }
}

function assertProviderFields(storage: WorkspaceStorageConfig): void {
  if (storage.provider === "azure") {
    if (!storage.account || !AZURE_ACCOUNT_PATTERN.test(storage.account))
      throw new ClientError(
        "config.storage.account must be the Azure storage account name, 3 to 24 lowercase letters and digits",
      );
    const auth = storage.auth;
    if (auth?.type === "azure" && "tenantId" in auth) {
      if (!AZURE_TENANT_PATTERN.test(auth.tenantId))
        throw new ClientError(
          "config.storage.auth.tenantId must be a tenant id or its domain name",
        );
      if (!UUID_PATTERN.test(auth.clientId))
        throw new ClientError(
          "config.storage.auth.clientId must be the application's client id, a UUID",
        );
    }
  } else if (storage.account) {
    throw new ClientError(
      'config.storage.account is only for provider "azure"',
    );
  }
  if (storage.provider !== "s3" && storage.region !== undefined) {
    throw new ClientError(
      `config.storage.region is only for provider "s3"; ${storage.provider} buckets need none`,
    );
  }
}

function fileSystemKeys(keys: WorkspaceBucketKeys): FileSystemPlainCredentials {
  if (!("accessKeyId" in keys)) return keys;
  const { expiration, ...rest } = keys;

  return {
    ...rest,
    ...(expiration ? { expiresAt: new Date(expiration) } : {}),
  };
}

function disabledFeature(
  feature: { enabled?: boolean } | undefined,
): { enabled: false } | undefined {
  return feature?.enabled === false ? { enabled: false } : undefined;
}

function normalizeWorkspaceStorage(
  value: z.output<typeof WORKSPACE_CONFIG>["storage"],
): WorkspaceStorageConfig {
  if (value === undefined) {
    return { provider: "s3" };
  }
  const [bucket, account, region, endpoint, prefix] = [
    value.bucket,
    value.account,
    value.region,
    value.endpoint,
    value.prefix,
  ].map((field): string | undefined => field?.trim() || undefined);
  if (bucket && !prefix?.replace(/^\/+|\/+$/g, "")) {
    throw new ClientError(
      "config.storage.prefix is required when config.storage.bucket is set; the sandbox mount is scoped to that prefix",
    );
  }
  if (prefix && UNSAFE_PREFIX.test(prefix))
    throw new ClientError(
      "config.storage.prefix must not hold *, ?, #, \\, control characters, percent-encoding or . and .. segments",
    );
  if (bucket && value.saves === "safe")
    throw new ClientError(
      'config.storage.saves "safe" is not available on your own bucket: a save there is answered from the file server\'s own disk and reaches your bucket after that',
    );
  const auth = normalizeWorkspaceStorageAuth(value.auth);
  const literals = {
    "config.storage.bucket": bucket,
    "config.storage.account": account,
    "config.storage.region": region,
    "config.storage.endpoint": endpoint,
    "config.storage.prefix": prefix,
    ...(auth?.type === "assumeRole"
      ? { "config.storage.auth.roleArn": auth.roleArn }
      : {}),
    ...(auth?.type === "azure" && "tenantId" in auth
      ? {
          "config.storage.auth.tenantId": auth.tenantId,
          "config.storage.auth.clientId": auth.clientId,
        }
      : {}),
  };
  for (const [name, literal] of Object.entries(literals)) {
    if (literal && ACCOUNT_ENV_PLACEHOLDER_PATTERN.test(literal)) {
      throw new ClientError(
        `${name} cannot be an env reference; only bucket keys take env()`,
      );
    }
  }
  const storage: WorkspaceStorageConfig = {
    provider: value.provider ?? "s3",
    ...(bucket ? { bucket: bucket } : {}),
    ...(account ? { account: account } : {}),
    ...(region ? { region: region } : {}),
    ...(endpoint ? { endpoint: endpoint } : {}),
    ...(prefix ? { prefix: prefix } : {}),
    ...(auth ? { auth: auth } : {}),
    ...(value.saves === "fast" ? { saves: value.saves } : {}),
  };
  workspaceStorageOwnAuth(storage);

  return storage;
}

function normalizeWorkspaceStorageAuth(
  value: z.output<typeof STORAGE_AUTH> | undefined,
): WorkspaceStorageAuth | undefined {
  switch (value?.type) {
    case undefined:
      return undefined;
    case "managed":
    case "anonymous":
      return { type: value.type };
    case "assumeRole":
      return { type: "assumeRole", roleArn: value.roleArn.trim() };
    case "r2":
    case "keys":
      return {
        type: value.type,
        accessKeyId: envReference(value.accessKeyId, "accessKeyId"),
        secretAccessKey: envReference(value.secretAccessKey, "secretAccessKey"),
      };
    case "gcs":
      return {
        type: "gcs",
        serviceAccountKey: envReference(
          value.serviceAccountKey,
          "serviceAccountKey",
        ),
      };
    case "azure":
      return normalizeAzureAuth(value);
  }
}

function normalizeAzureAuth(value: {
  accountKey?: string;
  tenantId?: string;
  clientId?: string;
  clientSecret?: string;
}): WorkspaceStorageAuth {
  const [accountKey, tenantId, clientId, clientSecret] = [
    value.accountKey,
    value.tenantId,
    value.clientId,
    value.clientSecret,
  ].map((field): string | undefined => field?.trim() || undefined);
  if (accountKey && !tenantId && !clientId && !clientSecret)
    return {
      type: "azure",
      accountKey: envReference(accountKey, "accountKey"),
    };
  if (!accountKey && tenantId && clientId && clientSecret)
    return {
      type: "azure",
      tenantId: tenantId,
      clientId: clientId,
      clientSecret: envReference(clientSecret, "clientSecret"),
    };

  throw new ClientError(
    'config.storage.auth.type "azure" takes accountKey, or tenantId, clientId and clientSecret',
  );
}

function envReference(value: string, field: string): string {
  const reference = value.trim();
  if (!ACCOUNT_ENV_REF_PATTERN.test(reference))
    throw new ClientError(
      `config.storage.auth.${field} must be one \${NAME} env reference; workspace config never stores key values`,
    );

  return reference;
}
