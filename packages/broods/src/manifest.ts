import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import module from "node:module";
import { tmpdir } from "node:os";
import {
  basename,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import type {
  AgentHookEventName,
  CliManifest,
  CliManifestResource,
} from "./contracts.ts";
import type { BuildFailure, Plugin, StdinOptions } from "esbuild";
import { ACCOUNT_ENV_PLACEHOLDER_PATTERN } from "../../convex/model/envRefs.ts";
import {
  AGENT_PROVIDER_NAMES,
  isAgentProviderName,
} from "../../convex/model/modelProviders.ts";
import { isWorkersSafeBundle } from "../../convex/model/isolateSafety.ts";
import {
  DISK_WORKSPACE_HINT,
  S3_MOUNT_PROVIDER_HINT,
  sandboxHoldsWorkspace,
  supportsS3WorkspaceMount,
} from "../../convex/model/sandboxProviders.ts";
import {
  MAX_CONFIGURED_SKILLS,
  MAX_SKILL_BUNDLE_BYTES,
  MAX_SKILL_FILE_BYTES,
} from "../../convex/model/skillLimits.ts";
import {
  WORKSPACE_ISOLATION_LEVELS,
  isWorkspaceIsolation,
} from "../../convex/model/workspaceIsolation.ts";
import { GENERATED_DIR, PROJECT_DIR } from "./config.ts";
import { loadBroodsRuntimeConfig } from "./runtime-config.ts";
import {
  isConnectionDefinition,
  isBroodsConfig,
  isResource,
  type AnyConnectionDefinition,
  type AnyResource,
  type AgentHooks,
  type BroodsConfigDefinition,
  type BroodsProjectConfig,
  type McpDefinitionConfig,
  type PolicyResource,
  type SandboxResource,
  type WorkspaceResource,
  type ChannelType,
} from "./resources.ts";

const CHANNEL_REACH_WILDCARD = "*";
const OWN_SDK_SOURCES = new Map([
  ["broods", "./index.ts"],
  ["broods/account", "./account.ts"],
  ["broods/mcp", "./mcp-tools.ts"],
]);
const ENV_PLACEHOLDER_GLOBAL_PATTERN = new RegExp(
  ACCOUNT_ENV_PLACEHOLDER_PATTERN.source,
  "g",
);

export interface CompileOptions {
  cwd?: string;
  project?: string;
  stage?: string;
  command?: "dev" | "deploy";
  useRuntimeStage?: boolean;
}

/** What the code declares, without the version and bundles `putManifest` needs. */
export type ManifestOutline = Omit<CliManifest, "version">;

export interface ProjectOutline {
  config: BroodsProjectConfig;
  manifest: ManifestOutline;
}

export interface CompiledProject extends ProjectOutline {
  manifest: CliManifest;
  resources: AnyResource[];
  resourceAliases: ResourceAliases;
  channels: CompiledChannel[];
}

export interface CompiledChannel {
  alias: string;
  type: AnyConnectionDefinition["type"];
  id: string;
  agentName: string;
}

export type ResourceAliases = Partial<
  Record<AnyResource["kind"], Record<string, string>>
>;

type ExportedValue = {
  exportName: string;
  file: string;
  value: unknown;
};

type McpAuth = {
  headers?: Record<string, unknown>;
  oauth?: Record<string, unknown>;
};

export type SkillManifestConfig = {
  source: "files";
  path: string;
  files: SkillBundleFile[];
  // Set by the sync client when it uploads the files instead of sending them inline.
  filesStorageId?: string;
};

type SkillBundleFile = {
  path: string;
  size: number;
  sha256: string;
  contentBase64: string;
  contentType: string;
};

type ExportedResource = {
  exportName: string;
  file: string;
  resource: AnyResource;
};

const SDK_STUB_SOURCE = `const passthrough = (input) => input;
export const defineAgent = passthrough;
export const defineBroods = passthrough;
export const defineCron = passthrough;
export const defineDiscordChannel = passthrough;
export const defineDiscordConnection = passthrough;
export const defineGitHubChannel = passthrough;
export const defineGitHubConnection = passthrough;
export const defineGmailChannel = passthrough;
export const defineGmailConnection = passthrough;
export const defineGoogleChatChannel = passthrough;
export const defineGoogleChatConnection = passthrough;
export const defineHarness = passthrough;
export const defineInstagramChannel = passthrough;
export const defineInstagramConnection = passthrough;
export const defineLinearChannel = passthrough;
export const defineLinearConnection = passthrough;
export const defineMcp = passthrough;
export const defineMessengerChannel = passthrough;
export const defineMessengerConnection = passthrough;
export const defineNotionChannel = passthrough;
export const defineNotionConnection = passthrough;
export const definePancakeChannel = passthrough;
export const definePancakeConnection = passthrough;
export const definePolicy = passthrough;
export const defineSandbox = passthrough;
export const defineSkill = passthrough;
export const defineSlackChannel = passthrough;
export const defineSlackConnection = passthrough;
export const defineTeamsChannel = passthrough;
export const defineTeamsConnection = passthrough;
export const defineTelegramChannel = passthrough;
export const defineTelegramConnection = passthrough;
export const defineTwilioChannel = passthrough;
export const defineTwilioConnection = passthrough;
export const defineWhatsAppChannel = passthrough;
export const defineWhatsAppConnection = passthrough;
export const defineWorkspace = passthrough;
export const defineZaloChannel = passthrough;
export const defineZaloConnection = passthrough;
export const env = (name) => ({ __beeblastEnv: true, name });
export default {};
`;

// MCP limits copy packages/convex/model/mcp.ts, which is not a leaf module the CLI can import.
// Change both or the CLI accepts what the config plane rejects.
const MAX_BUNDLE_FILE_BYTES = 10_000_000;
export const MAX_MCP_BUNDLE_BYTES = 50_000_000;
export const INLINE_MCP_BUNDLE_BYTES = 10_000_000;
const SKIPPED_BUNDLE_DIRECTORIES = new Set(["node_modules", ".git"]);
const UNSAFE_BUNDLE_FILE_NAMES = [
  /^\.env(?:\.|$)/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /\.(?:pem|key|p12|pfx)$/i,
];
const INLINE_AGENT_HOOK_EVENTS: Record<keyof AgentHooks, AgentHookEventName> = {
  onStart: "agent.started",
  onStepFinish: "agent.step.finished",
  onToolCall: "tool.call.started",
  onToolResult: "tool.result",
  onFinish: "agent.finished",
  onApproval: "agent.approval.required",
  onError: "agent.failed",
  onSubagentFinish: "subagent.task.finished",
  onMessageReceived: "channel.message.received",
  onMessageSending: "channel.message.sending",
};

type InlineAgentHookName = keyof typeof INLINE_AGENT_HOOK_EVENTS;

/** The full manifest, every skill, hook and hosted MCP server bundled: to sync or diff. */
export async function compileProject(
  options: CompileOptions = {},
): Promise<CompiledProject> {
  const { manifest, ...project } = await loadProject(options, true);

  return { ...project, manifest: { version: 1, ...manifest } };
}

/** The same project with nothing bundled: for names, agent configs and `env()` references. */
export async function outlineProject(
  options: CompileOptions = {},
): Promise<ProjectOutline> {
  return await loadProject(options, false);
}

async function loadProject(
  options: CompileOptions,
  bundled: boolean,
): Promise<Omit<CompiledProject, "manifest"> & ProjectOutline> {
  const cwd = options.cwd ?? process.cwd();
  loadBroodsRuntimeConfig(cwd);
  const root = resolve(cwd, PROJECT_DIR);
  if (!existsSync(root)) {
    throw new Error(
      `No ${PROJECT_DIR}/ folder in ${cwd}. Run \`broods dev\` to scaffold one.`,
    );
  }
  const files = await listTypeScriptFiles(root);
  const exports = await loadExports(files, cwd);
  const config = await findConfig(exports, cwd, options.project);
  const resourceExports = exports
    .filter((entry): entry is ExportedValue & { value: AnyResource } =>
      isResource(entry.value),
    )
    .map((entry): ExportedResource => ({
      exportName: entry.exportName,
      file: entry.file,
      resource: entry.value,
    }));
  const resources = resourceExports.map((entry): AnyResource => entry.resource);
  assertUniqueResources(resources);
  assertAgentSandboxes(resources);
  const channels = compileChannels(resourceExports, exports);
  const reach = declaredReach(resources);
  for (const resource of resources) assertKnownConfigKeys(resource);
  for (const resource of resources) assertSupportedWorkspaceStorage(resource);
  for (const resource of resources)
    assertSupportedWorkspaceIsolationShape(resource);
  assertWorkspaceIsolationConsistency(resources);
  assertSupportedWorkspaceSandboxMounts(resources);
  assertConnectionReach(resourceExports, reach);
  const resourceAliases = aliasesForResources(resourceExports);
  const stage = resolveStage(
    config,
    options.stage ??
      (options.useRuntimeStage === false
        ? undefined
        : process.env.BROODS_STAGE),
    options.command ?? "dev",
  );
  const sortedResources = (
    await Promise.all(
      resourceExports.map((entry): Promise<CliManifestResource[]> =>
        toManifestResources(entry, root, reach, bundled),
      ),
    )
  )
    .flat()
    .sort((a, b): number =>
      `${a.kind}:${a.name}`.localeCompare(`${b.kind}:${b.name}`),
    );
  const mcpServers = new Map(
    sortedResources
      .filter((resource): boolean => resource.kind === "mcp")
      .map((resource): [string, McpAuth] => [
        resource.name,
        resource.config as McpAuth,
      ]),
  );
  const manifestResources = sortedResources.map(
    (resource): CliManifestResource => withMcpServerAuth(resource, mcpServers),
  );
  assertUniqueResources(manifestResources);

  return {
    config: config,
    resources: resources,
    resourceAliases: resourceAliases,
    channels: channels,
    manifest: {
      project: config.project!,
      stage: stage,
      resources: manifestResources,
    },
  };
}

/**
 * The env vars `dev` syncs: `env("NAME")` anywhere, `${NAME}` only where the sync resolves it
 * (workspace configs, agent mcp entries, MCP server headers). Never unrelated `.env` keys.
 */
export function collectEnvRefNames(manifest: ManifestOutline): string[] {
  const names = new Set<string>();

  for (const resource of manifest.resources) {
    collectEnvRefNamesFromValue(
      resource.config,
      names,
      resource.kind === "workspace",
    );
    const config = resource.config as { headers?: unknown; mcp?: unknown };
    if (resource.kind === "agent")
      collectEnvRefNamesFromValue(config.mcp, names, true);
    if (resource.kind === "mcp")
      collectEnvRefNamesFromValue(config.headers, names, true);
  }

  return [...names].sort();
}

function collectEnvRefNamesFromValue(
  value: unknown,
  names: Set<string>,
  placeholders: boolean,
): void {
  if (placeholders && typeof value === "string") {
    for (const match of value.matchAll(ENV_PLACEHOLDER_GLOBAL_PATTERN))
      names.add(match[1]!);

    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value)
      collectEnvRefNamesFromValue(entry, names, placeholders);

    return;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (record.__beeblastEnv === true && typeof record.name === "string") {
      names.add(record.name);

      return;
    }
    for (const entry of Object.values(record))
      collectEnvRefNamesFromValue(entry, names, placeholders);
  }
}

function resolveStage(
  config: BroodsProjectConfig,
  explicit: string | undefined,
  command: "dev" | "deploy",
): string {
  if (explicit) return explicit;
  const configured = config.stages?.[command];
  if (configured) return configured;

  return command === "deploy" ? "production" : "development";
}

async function listTypeScriptFiles(root: string): Promise<string[]> {
  const results: string[] = [];

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === GENERATED_DIR || entry.name === "generated")
          continue;
        await walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".ts")) {
        results.push(full);
      }
    }
  }

  await walk(root);

  return results.sort((a, b): number =>
    relative(root, a).localeCompare(relative(root, b)),
  );
}

// Lazy: esbuild takes ~15 ms to load and only a project compile needs it.
function loadEsbuild(): typeof import("esbuild") {
  return module.createRequire(import.meta.url)("esbuild");
}

async function loadExports(
  files: string[],
  cwd: string,
): Promise<ExportedValue[]> {
  registerTypeScriptLoader();
  const values: ExportedValue[] = [];
  for (const file of files) {
    const href = `${pathToFileURL(file).href}?t=${Date.now()}`;
    const mod = (await import(href).catch((error: unknown): never => {
      throw new Error(
        `${relative(cwd, file)} failed to load: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    })) as Record<string, unknown>;
    values.push(
      ...Object.entries(mod).map(([exportName, value]): ExportedValue => ({
        exportName: exportName,
        file: file,
        value: value,
      })),
    );
  }

  return values;
}

// The SDK this CLI ships, for a project with no `broods` install (a global CLI, npx, bunx).
// A source checkout has no built package to resolve by name.
function ownSdkUrl(specifier: string): string | undefined {
  const source = OWN_SDK_SOURCES.get(specifier);
  if (source === undefined) return undefined;

  return import.meta.url.endsWith(".ts")
    ? new URL(source, import.meta.url).href
    : import.meta.resolve(specifier);
}

let typeScriptLoaderRegistered = false;

// Node only strips types, so an enum or decorator in broods/ would throw where Bun loads it;
// esbuild compiles it as Bun would. A load hook keeps each module URL for `import.meta.url`.
// Bun has no `registerHooks`.
function registerTypeScriptLoader(): void {
  if (typeScriptLoaderRegistered) return;
  typeScriptLoaderRegistered = true;
  if (typeof module.registerHooks !== "function") return;
  module.registerHooks({
    resolve: (specifier, context, nextResolve): module.ResolveFnOutput => {
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        const ownSdk =
          error instanceof Error &&
          "code" in error &&
          error.code === "ERR_MODULE_NOT_FOUND"
            ? ownSdkUrl(specifier)
            : undefined;
        if (ownSdk !== undefined) return { url: ownSdk, shortCircuit: true };
        if (!/^\.{1,2}\//.test(specifier)) throw error;
        const candidates =
          extname(specifier) === ".js"
            ? [`${specifier.slice(0, -3)}.ts`]
            : [`${specifier}.ts`, `${specifier}/index.ts`];
        for (const candidate of candidates) {
          try {
            return nextResolve(candidate, context);
          } catch {
            // The original error reports the miss.
          }
        }
        throw error;
      }
    },
    load: (url, context, nextLoad): module.LoadFnOutput => {
      // Drop the cache-busting query `loadExports` adds.
      const [href] = url.split("?");
      if (
        href === undefined ||
        !href.startsWith("file:") ||
        !href.endsWith(".ts")
      )
        return nextLoad(url, context);
      const path = fileURLToPath(href);

      return {
        format: "module",
        shortCircuit: true,
        source: loadEsbuild().transformSync(readFileSync(path, "utf8"), {
          loader: "ts",
          format: "esm",
          sourcefile: path,
          sourcemap: "inline",
        }).code,
      };
    },
  });
}

async function findConfig(
  exports: ExportedValue[],
  cwd: string,
  explicitProject: string | undefined,
): Promise<BroodsProjectConfig> {
  const config = exports.find(
    (entry): entry is ExportedValue & { value: BroodsConfigDefinition } =>
      isBroodsConfig(entry.value),
  )?.value;
  const configValue = config?.config ?? {};
  const project =
    explicitProject ??
    process.env.BROODS_PROJECT ??
    configValue.project ??
    normalizeProjectName(basename(resolve(cwd)));
  if (!project.trim()) {
    throw new Error(
      "Project name is required. Pass --project <name> or set BROODS_PROJECT.",
    );
  }

  return {
    ...configValue,
    project: project,
  };
}

// Keep in sync with `AgentDefinitionConfig` in resources.ts.
const KNOWN_AGENT_CONFIG_KEYS = new Set([
  "agent",
  "harness",
  "model",
  "transcription",
  "provider",
  "session",
  "hooks",
  "connections",
  "tools",
  "mcp",
  "denyTools",
  "sandboxes",
  "workspaces",
  "subagent",
  "skills",
  "scheduler",
  "browser",
  "policies",
  "publicAccess",
  "allowRunOverrides",
  "dreaming",
]);

const AGENT_KEY_SUGGESTIONS: Record<string, string> = {
  workspace: "workspaces",
  skill: "skills",
  policy: "policies",
  tool: "tools",
  mcpServers: "mcp",
  channel: "connections",
  channels: "connections",
  hook: "hooks",
  subagents: "subagent",
  systemPrompt: "agent",
  system: "agent",
};

// Resource files load without a typecheck and sync drops unknown keys, so a typo throws here.
function assertKnownConfigKeys(resource: AnyResource): void {
  if (resource.kind !== "agent") return;
  const config = resource.config as Record<string, unknown>;
  for (const key of Object.keys(config)) {
    if (KNOWN_AGENT_CONFIG_KEYS.has(key)) continue;
    if (key === "sandbox") {
      throw new Error(
        `Agent "${resource.name}" config.sandbox was removed; use sandboxes, the first is the default`,
      );
    }
    const suggestion = AGENT_KEY_SUGGESTIONS[key];
    const hint = suggestion
      ? ` Did you mean "${suggestion}"?`
      : ` Allowed keys: ${[...KNOWN_AGENT_CONFIG_KEYS].sort().join(", ")}.`;
    throw new Error(
      `Agent "${resource.name}" has an unknown config key "${key}".${hint}`,
    );
  }
}

function assertSupportedWorkspaceStorage(resource: AnyResource): void {
  if (resource.kind !== "workspace") return;
  const config = resource.config as unknown as Record<string, unknown>;
  const storage = config.storage;
  if (storage === undefined) return;
  if (!storage || typeof storage !== "object" || Array.isArray(storage)) {
    throw new Error(
      `Workspace "${resource.name}" config.storage must be an object`,
    );
  }
  const provider = (storage as Record<string, unknown>).provider;
  if (provider === undefined || provider === "s3" || provider === "disk")
    return;
  if (provider === "vercel") {
    throw new Error(
      `Workspace "${resource.name}" uses storage.provider "vercel", but Vercel Drive workspace storage is not supported yet. ` +
        `Use storage.provider "s3" or omit storage until Vercel Drive is wired.`,
    );
  }
  throw new Error(
    `Workspace "${resource.name}" config.storage.provider must be one of: s3, disk`,
  );
}

function assertSupportedWorkspaceIsolationShape(resource: AnyResource): void {
  if (resource.kind !== "workspace") return;
  const config = resource.config as unknown as Record<string, unknown>;
  if (
    config.partitioned !== undefined &&
    !isWorkspaceIsolation(config.partitioned)
  ) {
    throw new Error(
      `Workspace "${resource.name}" config.partitioned must be one of: ${WORKSPACE_ISOLATION_LEVELS.join(", ")}`,
    );
  }
  if (config.isolation !== undefined) {
    throw new Error(
      `Workspace "${resource.name}" config.isolation is no longer supported; use partitioned.`,
    );
  }
}

function assertWorkspaceIsolationConsistency(resources: AnyResource[]): void {
  const workspaceResources = new Map(
    resources
      .filter(
        (resource): resource is WorkspaceResource =>
          resource.kind === "workspace",
      )
      .map((resource): [string, WorkspaceResource] => [
        resource.name,
        resource,
      ]),
  );

  for (const resource of resources) {
    if (resource.kind !== "agent") continue;
    const config = resource.config as Record<string, unknown>;
    const channels = config.connections;
    if (channels !== undefined && !Array.isArray(channels)) {
      throw new Error(
        `Agent "${resource.name}" config.connections must be an array of connection definitions`,
      );
    }
    const channelDefinitions = Array.isArray(channels)
      ? channels.filter(isConnectionDefinition)
      : [];
    const channelIds = new Set<string>();
    for (const channel of channelDefinitions) {
      const config = channel.config as Record<string, unknown>;
      const channelId = typeof config.id === "string" ? config.id : undefined;
      if (channelId) {
        if (channelIds.has(channelId))
          throw new Error(`Duplicate channel id: ${channelId}`);
        channelIds.add(channelId);
      }
      if (channel.partition) {
        assertPartitionShape(
          channel.partition,
          `Agent "${resource.name}" connection "${channel.type}"`,
        );
      }
      if (
        channel.config &&
        typeof channel.config === "object" &&
        ("workspaceIsolationScope" in channel.config ||
          "workspaceScope" in channel.config)
      ) {
        throw new Error(
          `Agent "${resource.name}" connection "${channel.type}" uses workspaceScope, which is no longer supported; use partition.`,
        );
      }
    }

    const attachedWorkspaces = Array.isArray(config.workspaces)
      ? config.workspaces
          .map((entry): WorkspaceResource | undefined =>
            resolveLocalWorkspace(entry, workspaceResources),
          )
          .filter((entry): entry is WorkspaceResource => Boolean(entry))
      : [];
    const partitionedWorkspaces = attachedWorkspaces.filter(
      (workspace): boolean => workspace.config.partitioned === "conversation",
    );
    const partitionedChannels = channelDefinitions.filter((channel): boolean =>
      Boolean(channel.partition),
    );

    if (partitionedChannels.length > 0 && partitionedWorkspaces.length === 0) {
      const channel = partitionedChannels[0]!;
      throw new Error(
        `Agent "${resource.name}" connection "${channel.type}" defines partition, but no attached workspace has partitioned: "conversation".`,
      );
    }

    if (partitionedWorkspaces.length > 0) {
      for (const channel of channelDefinitions) {
        if (!channel.partition) {
          throw new Error(
            `Agent "${resource.name}" attaches partitioned workspace "${partitionedWorkspaces[0]!.name}", but connection "${channel.type}" does not define partition.`,
          );
        }
      }
    }
  }
}

function assertPartitionShape(
  partition: AnyConnectionDefinition["partition"],
  name: string,
): void {
  if (!partition) return;
  if (partition.by === "shared") {
    if ("alias" in partition && partition.alias !== undefined) {
      throw new Error(
        `${name} partition.alias is only supported when partition.by is conversation`,
      );
    }

    return;
  }
  if (partition.by !== "conversation") {
    throw new Error(
      `${name} partition.by must be one of: shared, conversation`,
    );
  }
  if (typeof partition.alias !== "string" || partition.alias.length === 0) {
    throw new Error(
      `${name} partition.alias is required when partition.by is conversation`,
    );
  }
  // A path segment under the workspace root: no separators, and not `.` or `..`.
  if (!/^[A-Za-z0-9._-]+$/.test(partition.alias)) {
    throw new Error(
      `${name} partition.alias must use only letters, numbers, dots, underscores, or hyphens`,
    );
  }
  if (partition.alias === "." || partition.alias === "..") {
    throw new Error(`${name} partition.alias must not be "." or ".."`);
  }
}

function resolveLocalWorkspace(
  entry: unknown,
  workspaces: Map<string, WorkspaceResource>,
): WorkspaceResource | undefined {
  if (isResource(entry) && entry.kind === "workspace") return entry;
  if (typeof entry === "string") return workspaces.get(entry);
  if (entry && typeof entry === "object" && "workspace" in entry) {
    const workspace = (entry as { workspace: unknown }).workspace;
    if (isResource(workspace) && workspace.kind === "workspace")
      return workspace;
    if (typeof workspace === "string") return workspaces.get(workspace);
  }

  return undefined;
}

function assertSupportedWorkspaceSandboxMounts(resources: AnyResource[]): void {
  const sandboxes = new Map(
    resources
      .filter(
        (resource): resource is SandboxResource<string> =>
          resource.kind === "sandbox",
      )
      .map((resource): [string, SandboxResource<string>] => [
        resource.name,
        resource,
      ]),
  );
  const localWorkspaces = new Map(
    resources
      .filter(
        (resource): resource is WorkspaceResource<string> =>
          resource.kind === "workspace",
      )
      .map((resource): [string, WorkspaceResource<string>] => [
        resource.name,
        resource,
      ]),
  );
  for (const resource of resources) {
    if (resource.kind !== "agent") continue;
    const config = resource.config as Record<string, unknown>;
    const defaultSandbox = resolveLocalSandbox(
      Array.isArray(config.sandboxes) ? config.sandboxes[0] : undefined,
      sandboxes,
    );
    const workspaces = config.workspaces;
    if (!Array.isArray(workspaces)) continue;
    for (const entry of workspaces) {
      const workspaceName = workspaceNameFor(entry);
      const sandbox = effectiveWorkspaceSandbox(
        entry,
        defaultSandbox,
        sandboxes,
      );
      const storage = workspaceStorageOf(entry, localWorkspaces);
      if (storage === "disk") {
        if (
          sandbox &&
          sandboxHoldsWorkspace("disk", {
            provider: sandboxProvider(sandbox),
            persistent: sandbox.config.persistent,
          })
        )
          continue;
        throw new Error(
          `Agent "${resource.name}" workspace "${workspaceName}": ${DISK_WORKSPACE_HINT}.`,
        );
      }
      if (
        !sandbox ||
        supportsS3WorkspaceMount(
          sandboxProvider(sandbox),
          sandbox.config.options,
        )
      )
        continue;
      throw new Error(
        `Agent "${resource.name}" workspace "${workspaceName}" uses sandbox "${sandbox.name}" (${sandboxProvider(sandbox)}) ` +
          `which does not support S3 workspace mounts. Use ${S3_MOUNT_PROVIDER_HINT}, ` +
          `or set this workspace ref to sandbox: null for read-only S3 access.`,
      );
    }
  }
}

function resolveLocalSandbox(
  value: unknown,
  sandboxes: Map<string, SandboxResource>,
): SandboxResource | undefined {
  if (isResource(value) && value.kind === "sandbox") return value;
  if (typeof value === "string") return sandboxes.get(value);

  return undefined;
}

function effectiveWorkspaceSandbox(
  entry: unknown,
  defaultSandbox: SandboxResource | undefined,
  sandboxes: Map<string, SandboxResource>,
): SandboxResource | undefined {
  if (entry && typeof entry === "object" && "sandbox" in entry) {
    const sandbox = (entry as { sandbox?: unknown }).sandbox;
    if (sandbox === null) return undefined;

    return resolveLocalSandbox(sandbox, sandboxes);
  }

  return defaultSandbox;
}

function workspaceStorageOf(
  entry: unknown,
  workspaces: Map<string, AnyResource>,
): unknown {
  const resource = workspaces.get(workspaceNameFor(entry));

  return resource?.kind === "workspace"
    ? resource.config.storage?.provider
    : undefined;
}

function workspaceNameFor(entry: unknown): string {
  if (isResource(entry) && entry.kind === "workspace") return entry.name;
  if (entry && typeof entry === "object" && "workspace" in entry) {
    const workspace = (entry as { workspace: unknown }).workspace;
    if (isResource(workspace)) return workspace.name;
    if (typeof workspace === "string") return workspace;
  }

  return "<unknown>";
}

function sandboxProvider(sandbox: SandboxResource): string {
  return typeof sandbox.config.provider === "string"
    ? sandbox.config.provider
    : "lambda";
}

function assertAgentSandboxes(resources: AnyResource[]): void {
  const exportedSandboxNames = new Set(
    resources
      .filter(
        (resource): resource is SandboxResource => resource.kind === "sandbox",
      )
      .map((sandbox): string => sandbox.name),
  );
  for (const resource of resources) {
    if (resource.kind !== "agent") continue;
    const value: unknown = resource.config.sandboxes;
    if (value === undefined) continue;
    if (!Array.isArray(value)) {
      throw new Error(
        `Agent "${resource.name}" sandboxes must be an array of sandbox resources or names`,
      );
    }
    const sandboxes: unknown[] = value;
    for (const [index, sandbox] of sandboxes.entries()) {
      const isName = typeof sandbox === "string" && sandbox.trim().length > 0;
      const isSandbox = isResource(sandbox) && sandbox.kind === "sandbox";
      if (!isName && !isSandbox) {
        throw new Error(
          `Agent "${resource.name}" sandboxes[${index}] must be a sandbox resource or a non-empty name`,
        );
      }
      if (isSandbox && !exportedSandboxNames.has(sandbox.name)) {
        throw new Error(
          `Agent "${resource.name}" sandboxes references sandbox "${sandbox.name}", but that sandbox is not exported from broods/`,
        );
      }
    }
  }
}

function assertUniqueResources(
  resources: Array<{ kind: string; name: string }>,
): void {
  const seen = new Set<string>();
  for (const resource of resources) {
    const key = `${resource.kind}:${resource.name}`;
    if (seen.has(key)) {
      throw new Error(`Duplicate resource: ${key}`);
    }
    seen.add(key);
  }
}

function aliasesForResources(resources: ExportedResource[]): ResourceAliases {
  const aliases: ResourceAliases = {};
  const seenAliases = new Set<string>();
  for (const { exportName, resource } of resources) {
    if (exportName === "default" || !isValidIdentifier(exportName)) continue;
    const key = `${resource.kind}:${exportName}`;
    if (seenAliases.has(key)) {
      throw new Error(
        `Duplicate export alias for ${resource.kind}: ${exportName}`,
      );
    }
    seenAliases.add(key);
    aliases[resource.kind] ??= {};
    aliases[resource.kind]![resource.name] = exportName;
  }

  return aliases;
}

function compileChannels(
  resources: ExportedResource[],
  exports: ExportedValue[],
): CompiledChannel[] {
  const exportedAliases = new Map<AnyConnectionDefinition, string>();
  for (const entry of exports) {
    if (
      !isConnectionDefinition(entry.value) ||
      entry.exportName === "default" ||
      !isValidIdentifier(entry.exportName)
    )
      continue;
    const previous = exportedAliases.get(entry.value);
    if (previous && previous !== entry.exportName) {
      throw new Error(
        `Channel is exported more than once: ${previous}, ${entry.exportName}`,
      );
    }
    exportedAliases.set(entry.value, entry.exportName);
  }

  const owners = new Map<AnyConnectionDefinition, string>();
  const aliases = new Set<string>();
  const compiled: CompiledChannel[] = [];

  for (const { exportName, resource } of resources) {
    if (resource.kind !== "agent") continue;
    const value = (resource.config as { connections?: unknown }).connections;
    if (value === undefined) continue;
    if (!Array.isArray(value)) {
      throw new Error(
        `Agent "${resource.name}" config.connections must be an array of connection definitions`,
      );
    }
    const types = new Set<string>();
    for (const entry of value) {
      if (!isConnectionDefinition(entry)) {
        throw new Error(
          `Agent "${resource.name}" config.connections must contain connection definitions`,
        );
      }
      const owner = owners.get(entry);
      if (owner && owner !== resource.name) {
        throw new Error(
          `Channel ${entry.type} is already attached to agent "${owner}" and cannot also attach to "${resource.name}"`,
        );
      }
      if (types.has(entry.type)) {
        throw new Error(
          `Agent "${resource.name}" cannot configure more than one ${entry.type} channel`,
        );
      }
      owners.set(entry, resource.name);
      types.add(entry.type);
      const fallbackAgent =
        exportName !== "default" && isValidIdentifier(exportName)
          ? exportName
          : resource.name;
      const alias =
        exportedAliases.get(entry) ??
        `${fallbackAgent}${capitalize(entry.type)}Channel`;
      if (aliases.has(alias))
        throw new Error(`Duplicate channel export alias: ${alias}`);
      aliases.add(alias);
      compiled.push({
        alias: alias,
        type: entry.type,
        id: alias,
        agentName: resource.name,
      });
    }
  }

  for (const [channel, alias] of exportedAliases) {
    if (!owners.has(channel))
      throw new Error(
        `Channel "${alias}" must be attached to exactly one agent`,
      );
  }

  return compiled.sort((left, right): number =>
    left.alias.localeCompare(right.alias),
  );
}

type DeclaredReach = Map<AnyConnectionDefinition, Set<string>>;

function assertConnectionReach(
  resources: ExportedResource[],
  reach: DeclaredReach,
): void {
  for (const { resource } of resources) {
    if (resource.kind !== "agent") continue;
    const connections = (resource.config as { connections?: unknown })
      .connections;
    if (!Array.isArray(connections)) continue;
    for (const connection of connections) {
      if (!isConnectionDefinition(connection)) continue;
      if (connectionReach(connection, reach).length > 0) continue;
      throw new Error(
        `Agent "${resource.name}" connection "${connection.type}" reaches no rooms: ` +
          `declare a ${connection.type} channel for it, or set allowedChannelIds: ["*"] to answer everywhere`,
      );
    }
  }
}

function connectionReach(
  connection: AnyConnectionDefinition,
  reach: DeclaredReach,
): string[] {
  const named = connection.config.allowedChannelIds ?? [];
  if (named.includes(CHANNEL_REACH_WILDCARD)) return [CHANNEL_REACH_WILDCARD];

  return [...new Set([...(reach.get(connection) ?? []), ...named])];
}

// The adapter's allow list: an undeclared room drops before any record read or policy call.
function declaredReach(resources: AnyResource[]): DeclaredReach {
  const reach: DeclaredReach = new Map();
  for (const resource of resources) {
    if (resource.kind !== "channelRecord") continue;
    const config = resource.config as {
      connection?: unknown;
      externalId?: unknown;
    };
    if (!isConnectionDefinition(config.connection)) continue;
    const ids = channelExternalIds(resource.name, config.externalId);
    if (ids.length === 0) continue;
    const declared = reach.get(config.connection) ?? new Set<string>();
    for (const id of ids) declared.add(id);
    reach.set(config.connection, declared);
  }

  return reach;
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function isValidIdentifier(value: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(value);
}

async function toManifestResources(
  entry: ExportedResource,
  projectRoot: string,
  reach: DeclaredReach,
  bundled: boolean,
): Promise<CliManifestResource[]> {
  const resource = entry.resource;
  if (resource.kind === "agent") {
    const normalized = normalizeAgentConfig(
      resource,
      projectRoot,
      reach,
      bundled,
    );

    return [
      ...(normalized.hookResource ? [normalized.hookResource] : []),
      {
        kind: resource.kind,
        name: resource.name,
        ...(resource.description ? { description: resource.description } : {}),
        config: normalized.config,
      },
    ];
  }

  if (resource.kind === "channelRecord") {
    const config = resource.config as Record<string, unknown>;
    const ids = channelExternalIds(resource.name, config.externalId);

    // Suffix by id, not index, so dropping one id does not rename and recreate the rest.
    return ids.map((id): CliManifestResource => ({
      kind: resource.kind,
      name: ids.length === 1 ? resource.name : `${resource.name}-${id}`,
      ...(resource.description ? { description: resource.description } : {}),
      config: normalizeChannelConfig(resource.name, {
        ...config,
        externalId: id,
      }),
    }));
  }

  return [
    {
      kind: resource.kind,
      name: resource.name,
      ...(resource.description ? { description: resource.description } : {}),
      config: await normalizeConfig(entry, projectRoot, bundled),
    },
  ];
}

function channelExternalIds(name: string, value: unknown): string[] {
  if (value === undefined) return [];
  if (typeof value === "string") {
    assertNotReachWildcard(name, value);

    return [value];
  }
  if (!Array.isArray(value)) {
    throw new Error(
      `Channel "${name}" externalId must be a string or an array`,
    );
  }
  if (value.length === 0) {
    throw new Error(`Channel "${name}" externalId must not be an empty array`);
  }
  const seen = new Set<string>();
  for (const id of value) {
    if (typeof id !== "string" || id.length === 0) {
      throw new Error(
        `Channel "${name}" externalId must be an array of non-empty strings`,
      );
    }
    if (seen.has(id)) {
      throw new Error(`Channel "${name}" externalId lists ${id} twice`);
    }
    assertNotReachWildcard(name, id);
    seen.add(id);
  }

  return value;
}

function assertNotReachWildcard(name: string, id: string): void {
  if (id !== CHANNEL_REACH_WILDCARD) return;

  throw new Error(
    `Channel "${name}" cannot use "${CHANNEL_REACH_WILDCARD}" as its id: a record matches one exact room. ` +
      `To answer everywhere, set allowedChannelIds: ["${CHANNEL_REACH_WILDCARD}"] on the connection; ` +
      `undeclared rooms already fall back to its agent.`,
  );
}

async function normalizeConfig(
  entry: ExportedResource,
  projectRoot: string,
  bundled: boolean,
): Promise<unknown> {
  const resource = entry.resource;
  if (resource.kind === "skill" && bundled) {
    return await normalizeSkillConfig(
      resource.config as { path: string },
      projectRoot,
    );
  }

  if (resource.kind === "workspace") {
    const config = { ...(resource.config as Record<string, unknown>) };
    const isolation = config.partitioned;
    delete config.partitioned;
    if (isolation !== undefined) config.isolation = isolation;

    return rewriteValues(config);
  }

  if (resource.kind === "mcp") {
    return await normalizeMcpConfig(
      entry,
      resource.config as McpDefinitionConfig,
      projectRoot,
      bundled,
    );
  }

  if (resource.kind === "policy") {
    const config = { ...(resource.config as Record<string, unknown>) };
    config.version = config.version ?? 1;

    return rewriteValues(config);
  }

  if (resource.kind === "cron") {
    const config = { ...(resource.config as Record<string, unknown>) };
    const agent = config.agent;
    config.agentId = isResource(agent) ? agent.name : agent;
    config.name = config.name ?? resource.name;
    if (config.status === undefined) config.status = "active";
    delete config.agent;
    // Expand `input` like the direct API does, so local and remote manifests diff equal.
    if (typeof config.input === "string") {
      config.events = [
        { role: "user", content: [{ type: "text", text: config.input }] },
      ];
      delete config.input;
    }

    return rewriteValues(config);
  }

  return rewriteValues(resource.config);
}

const CANONICAL_PROVIDER_KEYS = new Set([
  "apiKey",
  "base_url",
  "baseURL",
  "gatewayId",
]);
const KNOWN_HARNESS_KEYS = new Set([
  "activeTools",
  "debug",
  "inactiveTools",
  "permissionMode",
  "startupTimeoutMs",
  "type",
  "webSearch",
]);
const KNOWN_HARNESS_DEBUG_KEYS = new Set(["enabled", "level", "subsystems"]);

// Unknown settings reach the provider's AI SDK factory as-is; only a slip on a key broods reads
// itself would silently do nothing.
function suggestProviderKey(key: string): string {
  if (CANONICAL_PROVIDER_KEYS.has(key)) {
    return "";
  }
  const canonical = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  if (canonical === "baseurl") return `"base_url" or "baseURL"`;
  if (canonical === "apikey") return `"apiKey"`;
  if (canonical === "gatewayid") return `"gatewayId"`;

  return "";
}

export function validateProviderConfig(
  agentName: string,
  provider: unknown,
): void {
  if (provider === undefined || provider === null) return;
  if (typeof provider !== "object" || Array.isArray(provider)) {
    throw new Error(`Agent "${agentName}" config.provider must be an object`);
  }
  for (const [providerName, settings] of Object.entries(
    provider as Record<string, unknown>,
  )) {
    if (!isAgentProviderName(providerName)) {
      throw new Error(
        `Agent "${agentName}" config.provider.${providerName} is not a supported provider (expected one of: ${AGENT_PROVIDER_NAMES.join(", ")})`,
      );
    }
    if (
      typeof settings !== "object" ||
      settings === null ||
      Array.isArray(settings)
    ) {
      throw new Error(
        `Agent "${agentName}" config.provider.${providerName} must be an object`,
      );
    }
    const record = settings as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      const suggestion = suggestProviderKey(key);
      if (suggestion) {
        throw new Error(
          `Agent "${agentName}" config.provider.${providerName} has unknown option "${key}". Did you mean ${suggestion}?`,
        );
      }
    }
    if (
      providerName === "custom" &&
      record.base_url === undefined &&
      record.baseURL === undefined
    ) {
      throw new Error(
        `Agent "${agentName}" config.provider.custom.base_url is required (use "base_url" or "baseURL")`,
      );
    }
  }
}

function validateHarnessConfig(agentName: string, harness: unknown): void {
  if (harness === undefined || harness === null) return;
  if (typeof harness !== "object" || Array.isArray(harness)) {
    throw new Error(`Agent "${agentName}" config.harness must be an object`);
  }
  const config = harness as Record<string, unknown>;
  if ("sandbox" in config) {
    throw new Error(
      `Agent "${agentName}" harness sandbox was removed; list it first in the agent's sandboxes`,
    );
  }
  for (const key of Object.keys(config)) {
    if (!KNOWN_HARNESS_KEYS.has(key)) {
      throw new Error(
        `Agent "${agentName}" config.harness has unknown option "${key}"`,
      );
    }
  }
  if (
    config.type !== "claude-code" &&
    config.type !== "codex" &&
    config.type !== "deepagents" &&
    config.type !== "opencode" &&
    config.type !== "pi"
  ) {
    throw new Error(
      `Agent "${agentName}" config.harness.type must be claude-code, codex, deepagents, opencode, or pi`,
    );
  }
  if (
    config.permissionMode !== undefined &&
    config.permissionMode !== "allow-reads" &&
    config.permissionMode !== "allow-edits" &&
    config.permissionMode !== "allow-all"
  ) {
    throw new Error(
      `Agent "${agentName}" config.harness.permissionMode must be allow-reads, allow-edits, or allow-all`,
    );
  }
  if (
    config.type === "codex" &&
    config.permissionMode !== undefined &&
    config.permissionMode !== "allow-all"
  ) {
    throw new Error(
      `Agent "${agentName}" config.harness.permissionMode must be allow-all for codex`,
    );
  }
  if (
    config.startupTimeoutMs !== undefined &&
    (typeof config.startupTimeoutMs !== "number" ||
      !Number.isSafeInteger(config.startupTimeoutMs) ||
      config.startupTimeoutMs < 1 ||
      config.startupTimeoutMs > 600_000)
  ) {
    throw new Error(
      `Agent "${agentName}" config.harness.startupTimeoutMs must be an integer from 1 to 600000`,
    );
  }
  if (config.webSearch !== undefined && typeof config.webSearch !== "boolean") {
    throw new Error(
      `Agent "${agentName}" config.harness.webSearch must be a boolean`,
    );
  }
  if (config.type !== "codex" && config.webSearch !== undefined) {
    throw new Error(
      `Agent "${agentName}" config.harness.webSearch is only supported by codex`,
    );
  }
  if (
    config.type !== "deepagents" &&
    config.type !== "opencode" &&
    config.startupTimeoutMs !== undefined
  ) {
    throw new Error(
      `Agent "${agentName}" config.harness.startupTimeoutMs is only supported by deepagents and opencode`,
    );
  }
  validateHarnessStringArray(agentName, config.activeTools, "activeTools");
  validateHarnessStringArray(agentName, config.inactiveTools, "inactiveTools");
  if (config.activeTools !== undefined && config.inactiveTools !== undefined) {
    throw new Error(
      `Agent "${agentName}" config.harness must use either activeTools or inactiveTools, not both`,
    );
  }
  validateHarnessDebugConfig(agentName, config.debug);
}

function validateHarnessDebugConfig(agentName: string, value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(
      `Agent "${agentName}" config.harness.debug must be an object`,
    );
  }
  const config = value as Record<string, unknown>;
  for (const key of Object.keys(config)) {
    if (!KNOWN_HARNESS_DEBUG_KEYS.has(key)) {
      throw new Error(
        `Agent "${agentName}" config.harness.debug has unknown option "${key}"`,
      );
    }
  }
  if (config.enabled !== undefined && typeof config.enabled !== "boolean") {
    throw new Error(
      `Agent "${agentName}" config.harness.debug.enabled must be a boolean`,
    );
  }
  if (
    config.level !== undefined &&
    config.level !== "error" &&
    config.level !== "warn" &&
    config.level !== "info" &&
    config.level !== "debug" &&
    config.level !== "trace"
  ) {
    throw new Error(
      `Agent "${agentName}" config.harness.debug.level must be error, warn, info, debug, or trace`,
    );
  }
  validateHarnessStringArray(agentName, config.subsystems, "debug.subsystems");
}

function validateHarnessStringArray(
  agentName: string,
  value: unknown,
  field: string,
): void {
  if (
    value !== undefined &&
    (!Array.isArray(value) ||
      !value.every(
        (entry): boolean =>
          typeof entry === "string" && entry.trim().length > 0,
      ))
  ) {
    throw new Error(
      `Agent "${agentName}" config.harness.${field} must be an array of non-empty strings`,
    );
  }
}

// Sync keeps JSON only: a needsApproval function would vanish and the tool run unasked, and a
// tool with only an execute would arrive with nothing to run.
function assertToolsSurviveSync(
  resource: Extract<AnyResource, { kind: "agent" }>,
): void {
  for (const [key, entry] of Object.entries(resource.config.tools ?? {})) {
    if (typeof entry.needsApproval === "function") {
      throw new Error(
        `Agent "${resource.name}" config.tools.${key}.needsApproval is a function; only true is kept on sync`,
      );
    }
    if (
      "execute" in entry &&
      typeof entry.execute === "function" &&
      entry.type !== "provider"
    ) {
      throw new Error(
        `Agent "${resource.name}" config.tools.${key} runs your own execute, which sync drops; put it behind an MCP server`,
      );
    }
  }
}

// CLI sync skips the Convex validator, so its checks are mirrored here.
function assertSkillCap(
  resource: Extract<AnyResource, { kind: "agent" }>,
): void {
  const skills = new Set(
    resource.config.skills?.allowed?.map((skill): string =>
      isResource(skill) ? skill.name : skill,
    ),
  );
  if (skills.size <= MAX_CONFIGURED_SKILLS) return;
  throw new Error(
    `Agent "${resource.name}" config.skills.allowed must list at most ${MAX_CONFIGURED_SKILLS} skills`,
  );
}

function normalizeAgentConfig(
  resource: Extract<AnyResource, { kind: "agent" }>,
  _projectRoot: string,
  reach: DeclaredReach,
  bundled: boolean,
): { config: unknown; hookResource?: CliManifestResource } {
  const config = { ...(resource.config as Record<string, unknown>) };
  validateProviderConfig(resource.name, config.provider);
  validateHarnessConfig(resource.name, config.harness);
  const sandboxes = Array.isArray(config.sandboxes)
    ? config.sandboxes.map((sandbox): unknown =>
        isResource(sandbox) ? sandbox.name : sandbox,
      )
    : undefined;
  if (sandboxes) config.sandboxes = sandboxes;
  sandboxes?.forEach((sandbox, index): void => {
    if (sandboxes.indexOf(sandbox) === index) return;
    throw new Error(
      `Agent "${resource.name}" sandboxes[${index}] "${String(sandbox)}" is listed more than once`,
    );
  });
  assertSkillCap(resource);
  assertToolsSurviveSync(resource);
  const inlineHooks = normalizeInlineAgentHooks(
    resource.name,
    config.hooks,
    bundled,
  );
  if (inlineHooks) {
    config.hooks = inlineHooks.agentHooksConfig;
  } else if (config.hooks !== undefined) {
    config.hooks = stripInlineHookKeys(config.hooks, resource.name);
  }
  if (config.connections !== undefined) {
    if (!Array.isArray(config.connections)) {
      throw new Error(
        `Agent "${resource.name}" config.connections must be an array of connection definitions`,
      );
    }
    config.channels = Object.fromEntries(
      config.connections.map(
        (channel): [ChannelType, Record<string, unknown>] => {
          if (!isConnectionDefinition(channel)) {
            throw new Error(
              `Agent "${resource.name}" config.connections must contain connection definitions`,
            );
          }
          const channelId = `${resource.name}${capitalize(channel.type)}Channel`;
          const allowedChannelIds = connectionReach(channel, reach);

          return [
            channel.type,
            {
              id: channelId,
              ...channel.config,
              ...(channel.partition ? { partition: channel.partition } : {}),
              allowedChannelIds: allowedChannelIds,
            },
          ];
        },
      ),
    );
    delete config.connections;
  }
  if (Array.isArray(config.workspaces)) {
    const workspaces = config.workspaces.map(
      (workspace): Record<string, unknown> =>
        normalizeWorkspaceRef(workspace, resource.name),
    );
    // Only the first sandbox mounts workspaces; a later one would expose it unmounted.
    for (const workspace of workspaces) {
      const index = sandboxes?.indexOf(workspace.sandbox) ?? -1;
      if (index >= 1) {
        throw new Error(
          `Agent "${resource.name}" sandboxes[${index}] "${String(workspace.sandbox)}" also backs workspace "${String(workspace.name)}"; only the first sandbox can back a workspace`,
        );
      }
    }
    config.workspaces = workspaces;
  }
  // Same check order as core and Convex.
  if (config.harness && !sandboxes?.length) {
    throw new Error(
      `Agent "${resource.name}" runs a harness, so it needs sandboxes; the first runs the harness`,
    );
  }
  if (config.policies !== undefined) {
    const policies = normalizePolicyRefs(config.policies, resource.name);
    if (policies) config.policies = policies;
    else delete config.policies;
  }

  return {
    config: rewriteValues(config),
    ...(inlineHooks?.hookResource
      ? { hookResource: inlineHooks.hookResource }
      : {}),
  };
}

function normalizeInlineAgentHooks(
  agentName: string,
  hooks: unknown,
  bundled: boolean,
):
  | {
      agentHooksConfig: Record<string, unknown>;
      hookResource: CliManifestResource;
    }
  | undefined {
  if (hooks === undefined || !bundled) return undefined;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) {
    throw new Error(`Agent "${agentName}" config.hooks must be an object`);
  }
  const hookConfig = hooks as Record<string, unknown>;
  const entries = (
    Object.keys(INLINE_AGENT_HOOK_EVENTS) as InlineAgentHookName[]
  ).flatMap(
    (
      name,
    ): {
      name: keyof AgentHooks;
      event: AgentHookEventName;
      source: string;
    }[] => {
      const handler = hookConfig[name];
      if (handler === undefined) return [];
      if (typeof handler !== "function") {
        throw new Error(
          `Agent "${agentName}" config.hooks.${name} must be a function`,
        );
      }

      return [
        {
          name: name,
          event: INLINE_AGENT_HOOK_EVENTS[name],
          source: toHookFunctionExpression(handler.toString()),
        },
      ];
    },
  );

  if (entries.length === 0) return undefined;

  const hookName = `${agentName}-hooks`;
  const bundle = transpileInlineHookBundle(agentName, entries);
  const bundleSize = Buffer.byteLength(bundle);
  if (bundleSize > MAX_BUNDLE_FILE_BYTES) {
    throw new Error(
      `Agent "${agentName}" hook bundle is too large (${bundleSize} bytes, max ${MAX_BUNDLE_FILE_BYTES})`,
    );
  }
  const events = entries.map((entry): AgentHookEventName => entry.event);
  const agentHooksConfig = stripInlineHookKeys(hookConfig, agentName);
  agentHooksConfig.code = [{ hookId: hookName }];

  return {
    agentHooksConfig: agentHooksConfig,
    hookResource: {
      kind: "hook",
      name: hookName,
      description: `Inline hooks for agent ${agentName}`,
      config: {
        events: events,
        bundle: bundle,
        sha256: sha256Hex(bundle),
      },
    },
  };
}

function stripInlineHookKeys(
  hooks: unknown,
  agentName: string,
): Record<string, unknown> {
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) {
    throw new Error(`Agent "${agentName}" config.hooks must be an object`);
  }
  const entries = Object.entries(hooks as Record<string, unknown>);
  for (const [key] of entries) {
    if (key === "webhooks" || key in INLINE_AGENT_HOOK_EVENTS) continue;
    throw new Error(
      `Agent "${agentName}" config.hooks.${key} is not supported. ` +
        `Use inline hook callbacks or hooks.webhooks.`,
    );
  }
  const result = Object.fromEntries(
    entries.filter(([key]): boolean => key === "webhooks"),
  );

  return result;
}

// A method-shorthand hook stringifies as `onStart(ctx) {}`, not an expression; prefix `function`.
function toHookFunctionExpression(source: string): string {
  const trimmed = source.trim();
  if (
    /^(async\s+)?function\b/.test(trimmed) || // function expression
    /^(async\s*)?\(/.test(trimmed) || // (args) => arrow
    /^(async\s+)?[A-Za-z_$][\w$]*\s*=>/.test(trimmed) // single-arg arrow
  ) {
    return trimmed;
  }
  if (/^(async\s+)?[A-Za-z_$][\w$]*\s*\(/.test(trimmed)) {
    return trimmed.replace(/^(async\s+)?/, "$1function ");
  }

  return trimmed;
}

function transpileInlineHookBundle(
  agentName: string,
  entries: Array<{ event: AgentHookEventName; source: string }>,
): string {
  const moduleSource = `export default {\n${entries
    .map(
      (entry): string => `  ${JSON.stringify(entry.event)}: ${entry.source},`,
    )
    .join("\n")}\n};\n`;
  // Outside the try: a missing esbuild is not the hook's fault.
  const { transformSync } = loadEsbuild();
  try {
    return transformSync(moduleSource, { loader: "ts" }).code;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Agent "${agentName}" inline hooks failed to transpile: ${message}`,
    );
  }
}

function normalizePolicyRefs(
  refs: unknown,
  agentName: string,
): string[] | undefined {
  if (!Array.isArray(refs)) {
    throw new Error(`Agent "${agentName}" config.policies must be an array`);
  }
  const names = refs.map((entry): string => {
    if (isResource(entry) && entry.kind === "policy")
      return (entry as PolicyResource).name;
    if (typeof entry === "string") return entry;
    throw new Error(
      `Agent "${agentName}" config.policies must contain definePolicy(...) resources or strings`,
    );
  });

  return names.length > 0 ? names : undefined;
}

// Same default-export check as the Lambda child-runner, so an unservable bundle fails at deploy.
async function assertServableMcpBundle(
  manifestPath: string,
  bundle: string,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "broods-mcp-"));
  try {
    const file = join(dir, "server.mjs");
    await writeFile(file, bundle, "utf8");
    let serverModule: Record<string, unknown>;
    try {
      serverModule = (await import(pathToFileURL(file).href)) as Record<
        string,
        unknown
      >;
    } catch (error) {
      throw new Error(
        `MCP server bundle ${manifestPath} failed to import: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const handler = serverModule.default;
    const servable =
      typeof handler === "function" ||
      (typeof handler === "object" &&
        handler !== null &&
        typeof (handler as { fetch?: unknown }).fetch === "function");
    if (!servable) {
      throw new Error(
        `MCP server bundle ${manifestPath} default export must be a fetch handler (createMcpHandler)`,
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function buildBundleModule(options: {
  stdin: StdinOptions;
  label: string;
  manifestPath: string;
  plugins?: Plugin[];
  workers?: boolean;
}): Promise<string> {
  const { build: esbuild } = loadEsbuild();
  const build = await esbuild({
    stdin: options.stdin,
    // esbuild names modules relative to this dir, so the hash ignores the cwd.
    absWorkingDir: options.stdin.resolveDir,
    bundle: true,
    ...(options.workers
      ? { platform: "browser", conditions: ["workerd", "worker", "browser"] }
      : { platform: "node" }),
    format: "esm",
    minify: false,
    write: false,
    logLevel: "silent",
    plugins: options.plugins ?? [],
  }).catch((error: unknown): never => {
    const details = isBuildFailure(error)
      ? error.errors
          .map((entry): string => entry.text)
          .filter(Boolean)
          .join("; ")
      : error instanceof Error
        ? error.message
        : String(error);
    throw new Error(
      `${options.label} ${options.manifestPath} failed to build${details ? `: ${details}` : ""}`,
    );
  });
  if (build.outputFiles.length !== 1) {
    throw new Error(
      `${options.label} ${options.manifestPath} failed to build: expected one output file`,
    );
  }

  return build.outputFiles[0]!.text;
}

async function normalizeSkillConfig(
  config: { path: string },
  projectRoot: string,
): Promise<SkillManifestConfig> {
  const skillRoot = resolveContainedResourcePath(
    projectRoot,
    config.path,
    "Skill",
  );
  const manifestPath = relative(projectRoot, skillRoot).split("\\").join("/");
  const files = await readBundleFiles(skillRoot);
  if (!files.some((file): boolean => file.path === "SKILL.md")) {
    throw new Error(`Skill folder ${config.path} must contain SKILL.md`);
  }

  return {
    source: "files",
    path: manifestPath,
    files: files,
  };
}

async function normalizeMcpConfig(
  entry: ExportedResource,
  config: McpDefinitionConfig,
  projectRoot: string,
  bundled: boolean,
): Promise<Record<string, unknown>> {
  const { handler, ...rest } = config;
  const connections = [handler, config.url, config.sandbox].filter(
    (value): boolean => value !== undefined,
  ).length;
  if (connections > 1) {
    throw new Error(
      `MCP server "${entry.resource.name}" declares more than one of url, handler and sandbox; pick one`,
    );
  }
  if (connections === 0) {
    throw new Error(
      `MCP server "${entry.resource.name}" needs url (external), handler (hosted) or sandbox (on a machine)`,
    );
  }
  if (handler === undefined || !bundled)
    return rewriteValues(rest) as Record<string, unknown>;

  const manifestPath = relative(projectRoot, entry.file).split("\\").join("/");
  assertSafeBundlePath(manifestPath, "MCP server");
  // stdin, not a temp file: a temp path would change the bundle sha256 every build.
  const build = (workers: boolean): Promise<string> =>
    buildBundleModule({
      stdin: {
        contents: mcpShimSource(entry),
        resolveDir: projectRoot,
        sourcefile: "mcp-handler.mjs",
        loader: "js",
      },
      label: "MCP server bundle",
      manifestPath: manifestPath,
      plugins: [sdkStubPlugin()],
      workers: workers,
    });
  // The config plane's Workers placement rules; any other bundle runs on Lambda as a Node build.
  const workersBundle =
    config.runtime === "lambda"
      ? undefined
      : await build(true).catch((): undefined => undefined);
  const bundle =
    workersBundle !== undefined &&
    Buffer.byteLength(workersBundle) <= INLINE_MCP_BUNDLE_BYTES &&
    isWorkersSafeBundle(workersBundle) &&
    (await assertServableMcpBundle(manifestPath, workersBundle).then(
      (): boolean => true,
      (): boolean => false,
    ))
      ? workersBundle
      : await build(false);
  const bundleSize = Buffer.byteLength(bundle);
  if (bundleSize > MAX_MCP_BUNDLE_BYTES) {
    throw new Error(
      `MCP server bundle ${manifestPath} is too large (${bundleSize} bytes, max ${MAX_MCP_BUNDLE_BYTES})`,
    );
  }
  await assertServableMcpBundle(manifestPath, bundle);

  return {
    ...(rewriteValues(rest) as Record<string, unknown>),
    bundle: bundle,
    // For the diff; the server hashes an inline bundle itself.
    sha256: sha256Hex(bundle),
  };
}

// Flat via the SDK stub; nested under `config` when a module imports the SDK source directly.
function mcpShimSource(entry: ExportedResource): string {
  return (
    `import * as __exports from ${JSON.stringify(entry.file)};\n` +
    `const __mcp = __exports[${JSON.stringify(entry.exportName)}];\n` +
    `export default __mcp?.config?.handler ?? __mcp?.handler;\n`
  );
}

function sdkStubPlugin(): Plugin {
  return {
    name: "broods-sdk-stub",
    setup: function (build): void {
      build.onResolve(
        // `broods/account` and `broods/mcp` are runtime code a handler calls, so they ship.
        { filter: /^broods$/ },
        (): { path: string; namespace: string } => ({
          path: "broods",
          namespace: "broods-stub",
        }),
      );
      build.onLoad(
        { filter: /.*/, namespace: "broods-stub" },
        (): { contents: string; loader: "js" } => ({
          contents: SDK_STUB_SOURCE,
          loader: "js",
        }),
      );
    },
  };
}

// Core reads MCP secrets only from the agent config, so copy each server's in; the agent's win.
function withMcpServerAuth(
  resource: CliManifestResource,
  servers: Map<string, McpAuth>,
): CliManifestResource {
  if (resource.kind !== "agent") return resource;
  const mcp = (resource.config as { mcp?: Record<string, McpAuth> }).mcp;
  if (!mcp) return resource;
  const entries = Object.entries(mcp).map(
    ([server, entry]): [string, McpAuth] => {
      const config = servers.get(server);
      const own = new Set(
        Object.keys(entry.headers ?? {}).map((name): string =>
          name.toLowerCase(),
        ),
      );
      const headers = Object.entries(config?.headers ?? {}).filter(
        ([name]): boolean => !own.has(name.toLowerCase()),
      );
      // `tokenUrl` stays on the server row, where registration checked it.
      const { tokenUrl: _tokenUrl, ...oauth } = config?.oauth ?? {};

      return [
        server,
        {
          ...entry,
          ...(headers.length > 0
            ? { headers: { ...Object.fromEntries(headers), ...entry.headers } }
            : {}),
          ...(config?.oauth ? { oauth: { ...oauth, ...entry.oauth } } : {}),
        },
      ];
    },
  );

  return {
    ...resource,
    config: {
      ...(resource.config as Record<string, unknown>),
      mcp: Object.fromEntries(entries),
    },
  };
}

// The name doubles as the `workspaceId` placeholder the backend resolves to a real id.
function normalizeWorkspaceRef(
  entry: unknown,
  agentName: string,
): Record<string, unknown> {
  if (isResource(entry)) {
    return { name: entry.name, workspaceId: entry.name };
  }
  if (entry && typeof entry === "object" && "workspace" in entry) {
    const ref = (entry as { workspace: unknown }).workspace;
    const name = isResource(ref) ? ref.name : ref;
    if (typeof name !== "string") {
      throw new Error(
        `Agent ${agentName} workspace ref must be a defineWorkspace(...) resource or its name`,
      );
    }
    const normalized: Record<string, unknown> = {
      name: name,
      workspaceId: name,
    };
    if ("sandbox" in entry) {
      const sandbox = (entry as { sandbox?: unknown }).sandbox;
      normalized.sandbox =
        sandbox === null ? null : isResource(sandbox) ? sandbox.name : sandbox;
    }

    return normalized;
  }
  throw new Error(
    `Agent ${agentName} workspaces must be defineWorkspace(...) resources or { workspace, sandbox } refs`,
  );
}

function resolveContainedResourcePath(
  projectRoot: string,
  resourcePath: string,
  kind: "Skill" | "MCP server",
): string {
  if (resourcePath.trim().length === 0)
    throw new Error(`${kind} path is required`);
  if (resourcePath.includes("\0"))
    throw new Error(`${kind} path must not contain null bytes`);
  const root = resolve(projectRoot);
  const target = resolve(root, resourcePath);
  const rel = relative(root, target);

  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) return target;

  throw new Error(
    `${kind} path ${resourcePath} must stay inside ${PROJECT_DIR}/`,
  );
}

// Drop `connection` before `rewriteValues`, or its credentials get inlined.
function normalizeChannelConfig(name: string, value: unknown): unknown {
  const config = { ...(value as Record<string, unknown>) };
  const connection = config.connection;
  if (!isConnectionDefinition(connection)) {
    throw new Error(
      `Channel "${name}" config.connection must be a connection definition`,
    );
  }
  delete config.connection;
  config.platform = connection.type;

  assertPartitionShape(
    config.partition as AnyConnectionDefinition["partition"],
    `Channel "${name}"`,
  );

  return rewriteValues(config);
}

function rewriteValues(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry): unknown => rewriteValues(entry));
  }
  if (isResource(value)) {
    return value.name;
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]): [string, unknown] => [
        key,
        rewriteValues(entry),
      ]),
    );
  }

  return value;
}

async function readBundleFiles(root: string): Promise<SkillBundleFile[]> {
  const files: SkillBundleFile[] = [];
  let totalBytes = 0;

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = join(dir, entry.name);
      const rel = relative(root, absolute).split("\\").join("/");
      if (entry.isDirectory()) {
        if (shouldSkipBundleEntry(entry.name)) continue;
        await walk(absolute);
      } else if (entry.isFile()) {
        if (shouldSkipBundleEntry(entry.name) || isUnsafeBundlePath(rel))
          continue;
        const bytes = await readFile(absolute);
        if (bytes.byteLength > MAX_SKILL_FILE_BYTES) {
          throw new Error(
            `Skill bundle file ${rel} is too large (${bytes.byteLength} bytes, max ${MAX_SKILL_FILE_BYTES})`,
          );
        }
        totalBytes += bytes.byteLength;
        if (totalBytes > MAX_SKILL_BUNDLE_BYTES) {
          throw new Error(
            `Skill bundle at ${root} is too large (over ${totalBytes} bytes, max ${MAX_SKILL_BUNDLE_BYTES})`,
          );
        }
        files.push({
          path: rel,
          size: bytes.byteLength,
          sha256: sha256Hex(bytes),
          contentBase64: bytes.toString("base64"),
          contentType: contentTypeForPath(rel),
        });
      }
    }
  }

  await walk(root);

  return files.sort((a, b): number =>
    String(a.path).localeCompare(String(b.path)),
  );
}

function shouldSkipBundleEntry(name: string): boolean {
  return name.startsWith(".") || SKIPPED_BUNDLE_DIRECTORIES.has(name);
}

function assertSafeBundlePath(
  path: string,
  kind: "Skill" | "MCP server",
): void {
  if (isUnsafeBundlePath(path)) {
    throw new Error(
      `${kind} bundle path ${path} looks like a hidden file or secret and will not be bundled`,
    );
  }
}

function isBuildFailure(error: unknown): error is BuildFailure {
  return (
    error instanceof Error && Array.isArray((error as BuildFailure).errors)
  );
}

function isUnsafeBundlePath(path: string): boolean {
  const parts = path.split("/");

  return parts.some(
    (part): boolean =>
      part.startsWith(".") ||
      UNSAFE_BUNDLE_FILE_NAMES.some((pattern): boolean => pattern.test(part)),
  );
}

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function contentTypeForPath(path: string): string {
  if (path.endsWith(".md")) return "text/markdown; charset=utf-8";
  if (path.endsWith(".json")) return "application/json";
  if (path.endsWith(".js") || path.endsWith(".mjs"))
    return "application/javascript";
  if (path.endsWith(".ts")) return "text/typescript; charset=utf-8";
  if (path.endsWith(".txt")) return "text/plain; charset=utf-8";

  return "application/octet-stream";
}

function normalizeProjectName(name: string): string {
  return name
    .replace(/^@/, "")
    .replace(/\//g, "-")
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
