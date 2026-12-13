// Config holds no secrets (bucket keys are `${NAME}` env refs), so it is stored and returned in
// plaintext. Core runs the same storage access rule, so it needs the same env names.

import { z } from "zod/mini";

import { sha256Hex } from "./accountSecrets";
import type { ByeolPlainCredentials, ByeolPlainStore } from "./byeol";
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
import { configObject } from "./storedJson";
import {
  WORKSPACE_ISOLATION_LEVELS,
  type WorkspaceIsolation,
} from "./workspaceIsolation";

export const WORKSPACE_SOURCE_KINDS = [
  "http",
  "github",
  "huggingface",
] as const;
const MAX_WORKSPACE_SOURCES = 8;
const SOURCE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SOURCE_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SOURCE_EVERY_MINUTES = { min: 5, max: 10_080, default: 60 };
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
const AZURE_ACCOUNT_PATTERN = /^[a-z0-9]{3,24}$/;
// The auth types each provider takes; `anonymous` reads a public bucket of any of them.
const PROVIDER_AUTH_TYPES = {
  s3: ["assumeRole", "r2", "keys", "anonymous"],
  gcs: ["gcs", "anonymous"],
  azure: ["azure", "anonymous"],
} as const;

export const DOWNLOAD_ROUTE_PREFIX = "/v1/downloads/";
export const UPLOAD_ROUTE_PREFIX = "/v1/uploads/";
export const MAX_WORKSPACE_FILE_BYTES = 512 * 1024;
// Byeol's default `--trash-days`: a deleted workspace can come back for this long.
export const WORKSPACE_TRASH_MS = 7 * 24 * 60 * 60 * 1000;
export const WORKSPACE_STORAGE_PROVIDERS = ["s3", "gcs", "azure"] as const;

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
                ? '"disk" was removed: every workspace is a Byeol disk now, so omit config.storage'
                : undefined,
        }),
      ),
      bucket: optionalString,
      account: optionalString,
      region: optionalString,
      endpoint: optionalString,
      prefix: optionalString,
      auth: z.optional(STORAGE_AUTH),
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
  sources: z.optional(
    z
      .array(
        z.looseObject({
          name: z.string(),
          kind: z.enum(WORKSPACE_SOURCE_KINDS),
          folder: z.string(),
          url: optionalString,
          repo: optionalString,
          ref: optionalString,
          repoType: z.optional(z.enum(["model", "dataset", "space"])),
          everyMinutes: z.optional(z.number()),
          token: optionalString,
        }),
      )
      .check(z.maxLength(MAX_WORKSPACE_SOURCES)),
  ),
  search: z.optional(
    z.looseObject({
      folders: z.optional(
        z.array(z.string()).check(z.minLength(1), z.maxLength(16)),
      ),
      vectors: z.optional(z.boolean()),
    }),
  ),
});

export type WorkspaceStorageProvider =
  (typeof WORKSPACE_STORAGE_PROVIDERS)[number];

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
  // Indexes these folders ("/" = all) for search; vectors needs the operator's embedding model.
  search?: { folders: string[]; vectors?: true };
  // Each pulls into its own folder on a schedule, which then mirrors the source.
  sources?: WorkspaceSource[];
}

/** `token` is one `${NAME}` env ref, sent as a bearer token. */
export type WorkspaceSource = {
  name: string;
  folder: string;
  everyMinutes: number;
  token?: string;
} & (
  | { kind: "http"; url: string }
  | { kind: "github"; repo: string; ref?: string }
  | {
      kind: "huggingface";
      repo: string;
      repoType: "model" | "dataset" | "space";
      ref?: string;
    }
);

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
 * and Convex build it the same way, or Byeol refuses the keys as for another store.
 */
export function ownBucketStore(
  storage: WorkspaceStorageConfig,
  prefix: string,
  keys: WorkspaceBucketKeys | undefined,
): ByeolPlainStore {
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
    ...(keys ? { credentials: byeolKeys(keys) } : {}),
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
    ...sourcesSetting(config.sources),
    ...searchSetting(config.search),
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

// Platform credentials only ever reach the managed bucket: a named bucket brings its own.
// Runs on save and on every resolve, so a stored row that breaks the rule fails closed.
export function workspaceStorageOwnAuth(
  storage: WorkspaceStorageConfig,
): WorkspaceStorageOwnAuth | undefined {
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

// Byte for byte core's normalizeFilesystemNamespace: S3 and reservation keys live under it.
export async function workspaceNamespace(
  accountId: string,
  workspaceId: string,
): Promise<string> {
  const hex = await sha256Hex(
    `filesystem-namespace\0${accountId}:${workspaceId}`,
  );

  return `${FILESYSTEM_NAMESPACE_PREFIX}${hex.slice(0, HASH_HEX_LENGTH)}`;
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

function byeolKeys(keys: WorkspaceBucketKeys): ByeolPlainCredentials {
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

function searchSetting(
  search: z.output<typeof WORKSPACE_CONFIG>["search"],
): Pick<WorkspaceConfig, "search"> {
  return search
    ? {
        search: {
          folders: searchFolders(search.folders),
          ...(search.vectors ? { vectors: true as const } : {}),
        },
      }
    : {};
}

function sourcesSetting(
  sources: z.output<typeof WORKSPACE_CONFIG>["sources"],
): Pick<WorkspaceConfig, "sources"> {
  return sources && sources.length > 0
    ? { sources: workspaceSources(sources) }
    : {};
}

function workspaceSources(
  sources: NonNullable<z.output<typeof WORKSPACE_CONFIG>["sources"]>,
): WorkspaceSource[] {
  const normalized = sources.map((source): WorkspaceSource => {
    if (!SOURCE_NAME.test(source.name))
      throw new ClientError(
        "config.sources[].name must be 1 to 63 lowercase letters, digits or '-'",
      );
    const every = source.everyMinutes ?? SOURCE_EVERY_MINUTES.default;
    if (
      !Number.isInteger(every) ||
      every < SOURCE_EVERY_MINUTES.min ||
      every > SOURCE_EVERY_MINUTES.max
    )
      throw new ClientError(
        `config.sources[].everyMinutes must be ${SOURCE_EVERY_MINUTES.min} to ${SOURCE_EVERY_MINUTES.max}`,
      );
    if (
      source.token !== undefined &&
      !ACCOUNT_ENV_REF_PATTERN.test(source.token)
    )
      throw new ClientError(
        "config.sources[].token must be one ${NAME} env reference, never the token itself",
      );
    const common = {
      name: source.name,
      folder: normalizeFilePath(source.folder),
      everyMinutes: every,
      ...(source.token ? { token: source.token } : {}),
    };
    if (source.kind === "http") {
      if (!source.url) throw new ClientError("An http source needs url");
      assertStorageEndpoint(source.url, "config.sources[].url");

      return { ...common, kind: "http", url: source.url };
    }
    if (!source.repo || !SOURCE_REPO.test(source.repo))
      throw new ClientError(`A ${source.kind} source needs repo as owner/name`);
    const ref = source.ref ? { ref: source.ref } : {};

    return source.kind === "github"
      ? { ...common, kind: "github", repo: source.repo, ...ref }
      : {
          ...common,
          kind: "huggingface",
          repo: source.repo,
          repoType: source.repoType ?? "model",
          ...ref,
        };
  });
  for (const [index, source] of normalized.entries())
    for (const other of normalized.slice(index + 1))
      if (
        source.name === other.name ||
        inFolder(source.folder, other.folder) ||
        inFolder(other.folder, source.folder)
      )
        throw new ClientError(
          `config.sources ${source.name} and ${other.name} share a name or a folder`,
        );

  return normalized;
}

function inFolder(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder}/`);
}

function searchFolders(folders: string[] | undefined): string[] {
  const paths = (folders ?? ["/"]).map((folder): string =>
    folder.trim().replace(/^\/+|\/+$/g, "") ? normalizeFilePath(folder) : "/",
  );

  return paths.includes("/") ? ["/"] : [...new Set(paths)].sort();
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
