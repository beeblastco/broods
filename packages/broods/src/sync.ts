import type {
  CliManifest,
  CliPruneTarget,
  DeploymentRegion,
  GeneratedIds,
  CliManifestResource,
} from "./contracts.ts";
import { errorEnvelope } from "./api-error.ts";
import { stripTrailingSlash } from "./config.ts";
import { headerCredential } from "./credential.ts";
import {
  INLINE_MCP_BUNDLE_BYTES,
  sha256Hex,
  type SkillManifestConfig,
} from "./manifest.ts";
import { snapshotResource } from "../../convex/model/manifestSnapshot.ts";
import type {
  StageDeployChange,
  StageDeployInfo,
} from "../../convex/model/stageDeploy.ts";
import type { StageSource } from "../../convex/model/stageSource.ts";
import { stableJson } from "../../convex/model/objects.ts";
import { MAX_CLI_SKILL_SYNC_BYTES } from "../../convex/model/skillLimits.ts";
import { StageSessionRefusedError } from "./observability-client.ts";

const REQUEST_TIMEOUT_MS = 30_000;
// Below this a bundle costs less to send than a read that could skip it.
const MIN_HELD_MCP_BUNDLE_BYTES = 64 * 1024;

export interface SyncClientOptions {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
}

export interface RemoteManifestResponse {
  manifest: CliManifest;
  ids: GeneratedIds;
  revision?: number;
  /** sha256 of the stage's manifest as `broods diff` compares it. */
  manifestHash?: string;
  /** sha256 of the bundle the stage holds per MCP server; absent on an older server. */
  heldMcpBundles?: Record<string, string>;
  /** This deploy's number in the stage's history, when the sync was a deploy. */
  deployNumber?: number;
  /** The stored source revision the stage now runs, when the sync carried source. */
  sourceRevision?: number;
  warnings?: { missingPolicies?: string[]; reservedResources?: string[] };
  deployment?: {
    accountId: string;
    endpointId: string;
    projectSlug: string;
    stageSlug: string;
    stageKind?: "development" | "production" | "custom";
    keyHint: string;
    apiKey: string;
    userTokenSecretHint?: string;
  } | null;
}

export interface CliOnboardingOrg {
  id: string;
  name: string;
  slug: string;
  role: "owner" | "admin" | "member";
  plan?: "free" | "pro";
  accountStatus: "active" | "missing" | "disabled";
}

export interface CliOnboardingProject {
  id: string;
  name: string;
  slug: string;
}

export interface CliOnboardingAccount {
  id: string;
  username: string;
  status: "active" | "disabled";
}

export interface CliOnboardingUser {
  authId: string;
  email: string;
  name: string;
}

export interface CliOnboardingContext {
  currentOrgId: string;
  orgs: CliOnboardingOrg[];
  projects: CliOnboardingProject[];
  account?: CliOnboardingAccount | null;
  user?: CliOnboardingUser;
}

export interface CliStageSession {
  token: string;
  expiresAt: number;
  projectSlug: string;
  stageSlug: string;
}

export interface CliStage {
  id: string;
  name: string;
  kind: "development" | "production" | "custom";
  isDefault: boolean;
  deploymentRegion?: DeploymentRegion;
  agentCount: number;
  variableCount: number;
  updatedAt: number;
}

export interface CliProject {
  id: string;
  name: string;
  slug: string;
  empty: boolean;
  stageCount: number;
  agentCount: number;
  variableCount: number;
  deploymentCount: number;
  fileCount: number;
  updatedAt: number;
}

/** `created` is false when a project of that name already existed: the call returns it. */
export interface CliCreatedProject {
  created: boolean;
  project: CliProject;
  /** The default stage; null only for an older project that has none. */
  stageId: string | null;
}

/** A project's link to a GitHub repo; each stage with a branch deploys on push to it. */
export interface CliGitHubLink {
  fullName: string;
  /** The folder holding `broods/`; "" is the repo root. */
  rootDirectory: string;
  productionBranch?: string;
  developmentBranch?: string;
  /** False on a plan without environments: the keys are repo secrets any branch can read. */
  protectedSecrets: boolean;
  /** The PR carrying the workflow, when a protected branch refused a direct commit. */
  setupPullRequestUrl?: string;
}

/** What `broods github` shows: the org's GitHub accounts, the project's link and latest runs. */
export interface CliGitHubStatus {
  /** False when the server has no GitHub App. */
  configured: boolean;
  /** Whether the caller may connect accounts (an org admin). */
  canConnect: boolean;
  /** Whether the caller may link or unlink this project (`keys:write`). */
  canLink: boolean;
  webUrl?: string;
  installations: Array<{
    installationId: number;
    login: string;
    accountType: "User" | "Organization";
  }>;
  repo?: CliGitHubLink;
  deploys: Array<{
    branch: string;
    runId: number;
    sha: string;
    status: string;
    conclusion?: string;
    url: string;
    updatedAt: number;
  }>;
}

/** A repo a connected GitHub account lets this org link. */
export interface CliGitHubRepo {
  installationId: number;
  repoId: number;
  fullName: string;
  private: boolean;
  defaultBranch: string;
}

/**
 * A link request. A branch left out takes its default (the repo's default
 * branch for Production, `dev` for Development); `null` deploys no such stage.
 */
export interface CliGitHubLinkInput {
  /** `owner/name`. */
  repo: string;
  /** The folder holding `broods/`, needed when the repo has several. */
  folder?: string;
  /** The Broods API the workflow deploys to. */
  baseUrl: string;
  productionBranch?: string | null;
  developmentBranch?: string | null;
}

export interface CliHandChange {
  change: "added" | "changed" | "removed";
  kind: "agent" | "sandbox" | "workspace";
  name: string;
  /** Who made it: a person's name, or `dashboard` / `API` when none is recorded. */
  by: string;
  at: number;
}

/** One `broods deploy`, Apply or CI deploy of a stage. */
export interface CliStageDeploy {
  id: string;
  number: number;
  /** `live` is the newest deploy that worked; a `failed` one lists what it changed first. */
  status: "live" | "replaced" | "failed";
  /** Where it ran: a laptop (`cli`), the dashboard's Apply, or CI (`github`). */
  origin: "cli" | "apply" | "github";
  by: string;
  title?: string;
  commitSha?: string;
  branch?: string;
  /** The checkout had uncommitted changes. */
  dirty?: boolean;
  error?: string;
  changes: StageDeployChange[];
  createdAt: number;
}

export interface CliHandChanges {
  /** When the stage last took a sync; `null` when it never has. */
  syncedAt: number | null;
  changes: CliHandChange[];
  /** Set when the list may miss changes: too many records since the last sync, or too old. */
  unchecked: "busy" | "old" | null;
}

export interface CliAddedSandbox {
  sandboxId: string;
  name: string;
}

/** A stored environment variable as listed by the CLI (name only; value is write-only). */
export interface CliEnvVar {
  name: string;
  updatedAt: number;
  valueDigest: string;
}

// A refused sync: what the first try sent, and the names the server needs the bytes of.
interface UploadRetry {
  sent: CliManifest;
  stale: ReadonlySet<string>;
}

export type DiffOperation = "create" | "update" | "delete" | "rename";

export interface DiffEntry {
  operation: DiffOperation;
  kind: CliManifestResource["kind"];
  name: string;
  previousName?: string;
}

export class ManifestConflictError extends Error {}

export class RouteNotMountedError extends Error {}

export class BroodsSyncClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  // `heldMcpBundles` as each stage's last read answered it, until a sync uses it.
  private readonly heldMcp = new Map<string, Record<string, string>>();

  constructor(options: SyncClientOptions) {
    this.baseUrl = stripTrailingSlash(options.baseUrl);
    this.token = headerCredential(options.token);
    this.fetchImpl = options.fetch ?? fetch;
  }

  async getManifest(
    project: string,
    stage: string,
  ): Promise<RemoteManifestResponse | null> {
    const response = await this.request(project, stage, "/manifest", {
      method: "GET",
    });
    if (response.status === 404) {
      this.heldMcp.set(stageKey(project, stage), {});

      return null;
    }
    await assertOk(response, "Fetch manifest failed");
    const remote = (await response.json()) as RemoteManifestResponse;
    this.heldMcp.set(stageKey(project, stage), remote.heldMcpBundles ?? {});

    return remote;
  }

  /** `prune` true removes every undeclared resource; a list removes only those. */
  async putManifest(
    manifest: CliManifest,
    prune: boolean | CliPruneTarget[],
    rotateRuntimeKey = false,
    revision?: number,
    source?: StageSource,
    deploy?: StageDeployInfo,
  ): Promise<RemoteManifestResponse> {
    const bundled = await this.externalizeMcpBundles(manifest);
    const put = async (uploaded: CliManifest): Promise<Response> =>
      await this.request(
        manifest.project,
        manifest.stage,
        "/manifest",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            manifest: uploaded,
            prune: prune,
            rotateRuntimeKey: rotateRuntimeKey,
            ...(revision !== undefined ? { revision: revision } : {}),
            ...(source ? { source: source } : {}),
            ...(deploy ? { deploy: deploy } : {}),
          }),
        },
        // A sync deploys MCP bundles and can hold the connection for minutes.
        null,
      );
    const first = await this.externalizeLargeSkills(bundled);
    let response = await put(first);
    const refusal =
      response.status === 409 ? await response.clone().text() : "";
    const { code } = errorEnvelope(refusal);
    if (code === "skill_upload_required" || code === "mcp_upload_required") {
      const { skills, mcp = [] } = JSON.parse(refusal) as {
        skills: string[];
        mcp?: string[];
      };
      response = await put(
        await this.externalizeLargeSkills(
          await this.externalizeMcpBundles(manifest, {
            sent: first,
            stale: new Set(mcp),
          }),
          { sent: first, stale: new Set(skills) },
        ),
      );
    }
    await assertOk(response, "Sync manifest failed");

    return (await response.json()) as RemoteManifestResponse;
  }

  // Leaves out a bundle the stage holds, and uploads one too large for a request body near 20 MB.
  // After a refusal: send the `stale` servers whole, the rest as `sent` did.
  private async externalizeMcpBundles(
    manifest: CliManifest,
    retry?: UploadRetry,
  ): Promise<CliManifest> {
    const held = retry ? {} : await this.takeHeldMcpBundles(manifest);
    const resources = await Promise.all(
      manifest.resources.map(
        async (resource, index): Promise<CliManifestResource> => {
          const bundle = mcpBundleOf(resource);
          if (bundle === null) return resource;
          const { bundle: _bundle, ...rest } = resource.config as Record<
            string,
            unknown
          >;
          // The server refuses a second connection, which it sees only beside the bundle.
          const others = [rest.url, rest.sandbox, rest.bundleStorageId];
          if (others.some((value): boolean => value !== undefined))
            return resource;
          if (retry && !retry.stale.has(resource.name)) {
            return retry.sent.resources[index] ?? resource;
          }
          const config = { ...rest, sha256: sha256Hex(bundle) };
          if (held[resource.name] === config.sha256) {
            return { ...resource, config: config };
          }
          if (Buffer.byteLength(bundle) <= INLINE_MCP_BUNDLE_BYTES) {
            return resource;
          }
          const storageId = await this.upload(
            manifest.project,
            manifest.stage,
            "/mcp-bundle-uploads",
            bundle,
            "application/javascript",
            `MCP server ${resource.name}`,
          );

          return {
            ...resource,
            config: { ...config, bundleStorageId: storageId },
          };
        },
      ),
    );

    return { ...manifest, resources: resources };
  }

  // Reads the stage only when nothing did since the last sync and a bundle is worth it.
  private async takeHeldMcpBundles(
    manifest: CliManifest,
  ): Promise<Record<string, string>> {
    const { project, stage, resources } = manifest;
    const key = stageKey(project, stage);
    if (
      !this.heldMcp.has(key) &&
      resources.some(
        (resource): boolean =>
          Buffer.byteLength(mcpBundleOf(resource) ?? "") >
          MIN_HELD_MCP_BUNDLE_BYTES,
      )
    ) {
      await this.getManifest(project, stage);
    }
    const held = this.heldMcp.get(key) ?? {};
    this.heldMcp.delete(key);

    return held;
  }

  // One upload per skill that does not fit inline, but for one this stage last synced unchanged.
  // After a refusal: upload the `stale` skills, send the rest as `sent` did.
  private async externalizeLargeSkills(
    manifest: CliManifest,
    retry?: UploadRetry,
  ): Promise<CliManifest> {
    const large = skillsToUpload(manifest.resources);
    if (large.size === 0) return manifest;
    const remote = retry
      ? null
      : await this.getManifest(manifest.project, manifest.stage);

    const resources = await Promise.all(
      manifest.resources.map(
        async (resource, index): Promise<CliManifestResource> => {
          if (resource.kind !== "skill" || !large.has(resource.name)) {
            return resource;
          }
          if (retry && !retry.stale.has(resource.name)) {
            return retry.sent.resources[index] ?? resource;
          }
          const held = remote?.manifest.resources.find(
            (entry): boolean =>
              entry.kind === "skill" && entry.name === resource.name,
          );

          return held &&
            stableJson(snapshotResource(held)) ===
              stableJson(snapshotResource(resource))
            ? withoutSkillContent(resource)
            : await this.uploadSkill(manifest, resource);
        },
      ),
    );

    return { ...manifest, resources: resources };
  }

  private async upload(
    project: string,
    stage: string,
    route: "/mcp-bundle-uploads" | "/skill-uploads",
    body: string | Buffer<ArrayBuffer>,
    contentType: string,
    label: string,
  ): Promise<string> {
    const minted = await this.request(project, stage, route, {
      method: "POST",
    });
    await assertOk(minted, `Mint upload URL for ${label} failed`);
    const { uploadUrl } = (await minted.json()) as { uploadUrl?: string };
    if (!uploadUrl)
      throw new Error(
        `Mint upload URL for ${label} failed: response omitted uploadUrl`,
      );
    // Uploads run to tens of MB, so no fixed timeout fits a slow uplink.
    const stored = await this.send(
      uploadUrl,
      {
        method: "POST",
        headers: { "Content-Type": contentType },
        body: body,
      },
      null,
    );
    await assertOk(stored, `Upload of ${label} failed`);
    const { storageId } = (await stored.json()) as { storageId?: string };
    if (!storageId)
      throw new Error(`Upload of ${label} failed: response omitted storageId`);

    return storageId;
  }

  private async uploadSkill(
    manifest: CliManifest,
    resource: CliManifestResource,
  ): Promise<CliManifestResource> {
    const config = resource.config as SkillManifestConfig;
    const storageId = await this.upload(
      manifest.project,
      manifest.stage,
      "/skill-uploads",
      Buffer.concat(
        config.files.map((file): Buffer =>
          Buffer.from(file.contentBase64, "base64"),
        ),
      ),
      "application/octet-stream",
      `skill ${resource.name}`,
    );

    return withoutSkillContent(resource, storageId);
  }

  async getRuntimeKey(
    project: string,
    stage: string,
  ): Promise<{
    apiKey: string;
    keyHint: string;
    endpointId?: string;
    projectSlug?: string;
    stageSlug?: string;
  } | null> {
    const response = await this.request(project, stage, "/runtime-key", {
      method: "GET",
    });
    if (response.status === 404) return null;
    await assertOk(response, "Fetch runtime key failed");
    const payload = (await response.json()) as {
      apiKey?: string;
      keyHint?: string;
      endpointId?: string;
      projectSlug?: string;
      stageSlug?: string;
    };

    if (!payload.apiKey)
      throw new Error("Fetch runtime key failed: response omitted apiKey");

    return {
      apiKey: payload.apiKey,
      keyHint: payload.keyHint ?? "",
      ...(payload.endpointId ? { endpointId: payload.endpointId } : {}),
      ...(payload.projectSlug ? { projectSlug: payload.projectSlug } : {}),
      ...(payload.stageSlug ? { stageSlug: payload.stageSlug } : {}),
    };
  }

  async rotateUserTokenSecret(
    project: string,
    stage: string,
  ): Promise<{ secret: string; hint: string } | null> {
    const response = await this.request(project, stage, "/user-token-secret", {
      method: "POST",
    });
    if (response.status === 404) return null;
    await assertOk(response, "Rotate user token signing secret failed");
    const payload = (await response.json()) as {
      secret?: string;
      hint?: string;
    };
    if (!payload.secret || !payload.hint) {
      throw new Error(
        "Rotate user token signing secret failed: response omitted the secret",
      );
    }

    return { secret: payload.secret, hint: payload.hint };
  }

  async setEnv(
    project: string,
    stage: string,
    name: string,
    value: string,
  ): Promise<void> {
    const response = await this.request(
      project,
      stage,
      `/env/${encodeURIComponent(name)}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: value }),
      },
    );
    await assertOk(response, "Set environment variable failed");
  }

  async listEnv(project: string, stage: string): Promise<CliEnvVar[]> {
    const response = await this.request(project, stage, "/env", {
      method: "GET",
    });
    await assertOk(response, "List environment variables failed");
    const payload = (await response.json()) as { variables?: CliEnvVar[] };

    return payload.variables ?? [];
  }

  async getEnv(
    project: string,
    stage: string,
    name: string,
  ): Promise<string | null> {
    const response = await this.request(
      project,
      stage,
      `/env/${encodeURIComponent(name)}`,
      { method: "GET" },
    );
    if (response.status === 404) return null;
    await assertOk(response, "Read environment variable failed");
    const payload = (await response.json()) as { value?: string };

    return payload.value ?? null;
  }

  async removeEnv(project: string, stage: string, name: string): Promise<void> {
    const response = await this.request(
      project,
      stage,
      `/env/${encodeURIComponent(name)}`,
      {
        method: "DELETE",
      },
    );
    await assertOk(response, "Remove environment variable failed");
  }

  /** Adds a sandbox the dashboard owns: it shows on Architecture, outside the manifest. */
  async addSandbox(
    project: string,
    stage: string,
    input: { name: string; agent?: string; config?: Record<string, unknown> },
  ): Promise<CliAddedSandbox> {
    const response = await this.request(project, stage, "/sandboxes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    await assertOk(response, "Add sandbox failed");

    return (await response.json()) as CliAddedSandbox;
  }

  /** The stage's deploys, newest first; empty on an older server. */
  async listDeploys(project: string, stage: string): Promise<CliStageDeploy[]> {
    const response = await this.request(project, stage, "/deploys", {
      method: "GET",
    });
    if (response.status === 404) return [];
    await assertOk(response, "List deploys failed");
    const payload = (await response.json()) as { deploys?: CliStageDeploy[] };

    return payload.deploys ?? [];
  }

  /** What people changed in the stage since its last sync; `null` on an older server. */
  async handChanges(
    project: string,
    stage: string,
  ): Promise<CliHandChanges | null> {
    const response = await this.request(project, stage, "/hand-changes", {
      method: "GET",
    });
    if (response.status === 404) return null;
    await assertOk(response, "Read hand changes failed");
    const payload = (await response.json()) as Partial<CliHandChanges> &
      Pick<RemoteManifestResponse, "heldMcpBundles">;
    this.heldMcp.set(stageKey(project, stage), payload.heldMcpBundles ?? {});

    return {
      syncedAt: payload.syncedAt ?? null,
      changes: payload.changes ?? [],
      unchecked: payload.unchecked ?? null,
    };
  }

  async getOnboarding(): Promise<CliOnboardingContext> {
    const response = await this.send(`${this.baseUrl}/v1/account/onboarding`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${this.token}`,
      },
    });
    assertRouteMounted(response, "/v1/account/onboarding", "broods org");
    await assertOk(response, "Fetch CLI onboarding context failed");

    return (await response.json()) as CliOnboardingContext;
  }

  async selectOnboardingOrg(orgId: string): Promise<CliOnboardingContext> {
    const response = await this.send(`${this.baseUrl}/v1/account/onboarding`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ orgId: orgId }),
    });
    await assertOk(response, "Select CLI org failed");

    return (await response.json()) as CliOnboardingContext;
  }

  async listStages(project: string): Promise<CliStage[]> {
    const response = await this.send(
      `${this.baseUrl}/v1/account/stages?project=${encodeURIComponent(project)}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.token}`,
        },
      },
    );
    assertRouteMounted(response, "/v1/account/stages", "broods stage");
    await assertOk(response, "List stages failed");
    const payload = (await response.json()) as { stages?: CliStage[] };

    return payload.stages ?? [];
  }

  async createStage(
    project: string,
    name: string,
    duplicateFrom?: string,
  ): Promise<{ stage: CliStage; clonedFrom: string | null }> {
    const response = await this.send(`${this.baseUrl}/v1/account/stages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        project: project,
        name: name,
        ...(duplicateFrom ? { from: duplicateFrom } : {}),
      }),
    });
    assertRouteMounted(response, "/v1/account/stages", "broods stage");
    await assertOk(response, "Create stage failed");

    return (await response.json()) as {
      stage: CliStage;
      clonedFrom: string | null;
    };
  }

  async deleteStage(stageId: string): Promise<CliStage | null> {
    const response = await this.send(
      `${this.baseUrl}/v1/account/stages?stageId=${encodeURIComponent(stageId)}`,
      {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${this.token}`,
        },
      },
    );
    assertRouteMounted(response, "/v1/account/stages", "broods stage");
    if (response.status === 404) return null;
    await assertOk(response, "Delete stage failed");
    const payload = (await response.json()) as { deleted?: CliStage };

    return payload.deleted ?? null;
  }

  async mintStageSession(
    project: string,
    stage: string,
  ): Promise<CliStageSession> {
    const response = await this.send(
      `${this.baseUrl}/v1/account/stage-session`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ project: project, stage: stage }),
      },
    );
    assertRouteMounted(response, "/v1/account/stage-session", "broods logs");
    try {
      await assertOk(response, "Open stage session failed");
    } catch (error) {
      // No login or no deployment: a retry gets the same answer.
      if (response.status === 401 || response.status === 404) {
        throw new StageSessionRefusedError(
          error instanceof Error ? error.message : String(error),
        );
      }
      throw error;
    }

    return (await response.json()) as CliStageSession;
  }

  async listProjects(): Promise<CliProject[]> {
    const response = await this.send(`${this.baseUrl}/v1/account/projects`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${this.token}`,
      },
    });
    assertRouteMounted(response, "/v1/account/projects", "broods project");
    await assertOk(response, "List projects failed");
    const payload = (await response.json()) as { projects?: CliProject[] };

    return payload.projects ?? [];
  }

  async createProject(name: string): Promise<CliCreatedProject> {
    const response = await this.send(`${this.baseUrl}/v1/account/projects`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: name }),
    });
    assertRouteMounted(response, "/v1/account/projects", "create-project");
    await assertOk(response, "Create project failed");

    return (await response.json()) as CliCreatedProject;
  }

  async deleteProject(projectId: string): Promise<CliProject | null> {
    const response = await this.send(
      `${this.baseUrl}/v1/account/projects?projectId=${encodeURIComponent(projectId)}`,
      {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${this.token}`,
        },
      },
    );
    assertRouteMounted(response, "/v1/account/projects", "broods project");
    if (response.status === 404) return null;
    await assertOk(response, "Delete project failed");
    const payload = (await response.json()) as { deleted?: CliProject };

    return payload.deleted ?? null;
  }

  /** The project's GitHub link and the org's connected accounts. */
  async githubStatus(project: string): Promise<CliGitHubStatus> {
    return await this.github<CliGitHubStatus>("GET", "", project);
  }

  /** The repos the project may link, across the org's connected accounts. */
  async githubRepos(project: string): Promise<CliGitHubRepo[]> {
    const payload = await this.github<{ repos: CliGitHubRepo[] }>(
      "GET",
      "/repos",
      project,
    );

    return payload.repos;
  }

  /** Links a repo: seals a key per mapped stage into it and commits the deploy workflow. */
  async githubLink(
    project: string,
    input: CliGitHubLinkInput,
  ): Promise<CliGitHubLink> {
    const payload = await this.github<{ repo: CliGitHubLink }>(
      "POST",
      "/link",
      project,
      input,
    );

    return payload.repo;
  }

  /** Unlinks the project's repo and revokes its keys; the repo keeps its workflow. */
  async githubUnlink(project: string): Promise<void> {
    await this.github("DELETE", "/link", project);
  }

  /** GitHub sign-in that connects accounts with the App, or its install page when none is new. */
  async githubConnect(): Promise<{ url: string }> {
    return await this.github<{ url: string }>("POST", "/connect");
  }

  async createOnboardingOrg(name: string): Promise<CliOnboardingContext> {
    const response = await this.send(`${this.baseUrl}/v1/account/onboarding`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ createOrgName: name }),
    });
    await assertOk(response, "Create CLI org failed");

    return (await response.json()) as CliOnboardingContext;
  }

  // A `broods github` call: `/v1/account/github{suffix}?project=`, with a `broods login` token.
  private async github<T = unknown>(
    method: string,
    suffix: string,
    project?: string,
    body?: unknown,
  ): Promise<T> {
    const query = project ? `?project=${encodeURIComponent(project)}` : "";
    const response = await this.send(
      `${this.baseUrl}/v1/account/github${suffix}${query}`,
      {
        method: method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      // Linking writes the repo's secrets, branch and workflow on GitHub.
      method === "POST" ? 120_000 : undefined,
    );
    assertRouteMounted(response, "/v1/account/github", "broods github");
    await assertOk(response, `GitHub ${method} ${suffix || "status"} failed`);

    return (await response.json()) as T;
  }

  private async request(
    project: string,
    stage: string,
    suffix: string,
    init: Omit<RequestInit, "headers"> & { headers?: Record<string, string> },
    timeoutMs?: number | null,
  ): Promise<Response> {
    const url =
      `${this.baseUrl}/v1/account/projects/${encodeURIComponent(project)}` +
      `/stages/${encodeURIComponent(stage)}${suffix}`;

    return await this.send(
      url,
      {
        ...init,
        headers: {
          Authorization: `Bearer ${this.token}`,
          ...init.headers,
        },
      },
      timeoutMs,
    );
  }

  private async send(
    url: string,
    init: RequestInit,
    timeoutMs?: number | null,
  ): Promise<Response> {
    return await cliFetch(url, init, {
      fetch: this.fetchImpl,
      timeoutMs: timeoutMs,
    });
  }
}

export async function cliFetch(
  url: string,
  init: RequestInit,
  options: { fetch?: typeof fetch; timeoutMs?: number | null } = {},
): Promise<Response> {
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs =
    options.timeoutMs === undefined ? REQUEST_TIMEOUT_MS : options.timeoutMs;
  try {
    return await fetchImpl(
      url,
      timeoutMs === null
        ? init
        : { ...init, signal: AbortSignal.timeout(timeoutMs) },
    );
  } catch (error) {
    throw new Error(
      `Cannot reach ${new URL(url).origin}: ${networkFailureReason(error, timeoutMs)}`,
      { cause: error },
    );
  }
}

export function diffManifests(
  local: CliManifest,
  remote: CliManifest | null,
): DiffEntry[] {
  const remoteResources = new Map(
    (remote?.resources ?? []).map((entry): [string, CliManifestResource] => [
      `${entry.kind}:${entry.name}`,
      entry,
    ]),
  );
  const localResources = new Map(
    local.resources.map((entry): [string, CliManifestResource] => [
      `${entry.kind}:${entry.name}`,
      entry,
    ]),
  );
  const entries: DiffEntry[] = [];
  const unmatchedLocal: Array<{
    key: string;
    resource: CliManifest["resources"][number];
  }> = [];
  const unmatchedRemote: Array<{
    key: string;
    resource: CliManifest["resources"][number];
  }> = [];

  for (const [key, resource] of localResources) {
    const remoteResource = remoteResources.get(key);
    if (!remoteResource) {
      unmatchedLocal.push({ key: key, resource: resource });
    } else if (
      stableJson(snapshotResource(remoteResource)) !==
      stableJson(snapshotResource(resource))
    ) {
      entries.push({
        operation: "update",
        kind: resource.kind,
        name: resource.name,
      });
    }
  }

  for (const [key, resource] of remoteResources) {
    if (!localResources.has(key)) {
      unmatchedRemote.push({ key: key, resource: resource });
    }
  }

  const renamedRemoteKeys = new Set<string>();
  const renamedLocalKeys = new Set<string>();
  for (const localEntry of unmatchedLocal) {
    const match = unmatchedRemote.find(
      (remoteEntry): boolean =>
        !renamedRemoteKeys.has(remoteEntry.key) &&
        isRenamableKind(localEntry.resource.kind) &&
        localEntry.resource.kind === remoteEntry.resource.kind &&
        stableJson(renameSnapshot(localEntry.resource)) ===
          stableJson(renameSnapshot(remoteEntry.resource)),
    );
    if (!match) continue;
    renamedLocalKeys.add(localEntry.key);
    renamedRemoteKeys.add(match.key);
    entries.push({
      operation: "rename",
      kind: localEntry.resource.kind,
      name: localEntry.resource.name,
      previousName: match.resource.name,
    });
  }

  for (const { key, resource } of unmatchedLocal) {
    if (!renamedLocalKeys.has(key)) {
      entries.push({
        operation: "create",
        kind: resource.kind,
        name: resource.name,
      });
    }
  }

  for (const { key, resource } of unmatchedRemote) {
    if (!renamedRemoteKeys.has(key)) {
      entries.push({
        operation: "delete",
        kind: resource.kind,
        name: resource.name,
      });
    }
  }

  return entries.sort((a, b): number =>
    diffSortKey(a).localeCompare(diffSortKey(b)),
  );
}

function diffSortKey(entry: DiffEntry): string {
  const rank: Record<DiffOperation, number> = {
    create: 0,
    rename: 1,
    update: 2,
    delete: 3,
  };

  return `${rank[entry.operation]}:${entry.kind}:${entry.previousName ?? ""}:${entry.name}`;
}

function isRenamableKind(kind: string): boolean {
  return (
    kind === "agent" ||
    kind === "workspace" ||
    kind === "sandbox" ||
    kind === "policy"
  );
}

function renameSnapshot(
  resource: { kind: string; config: unknown } & Record<string, unknown>,
): unknown {
  const normalized = snapshotResource(resource) as Record<string, unknown>;
  const { name: _name, ...rest } = normalized;

  return rest;
}

async function assertOk(response: Response, message: string): Promise<void> {
  if (response.ok) return;
  const body = await response.text();
  const { message: reason = body, code } = errorEnvelope(body);
  if (code === "manifest_conflict") throw new ManifestConflictError(reason);
  const hint =
    response.status === 401 ? "\nRun `broods login` to sign in again." : "";

  throw new Error(`${message}: ${response.status} ${reason}${hint}`);
}

// A 404 that is not JSON came from the router, not a handler: the server predates the route.
function assertRouteMounted(
  response: Response,
  route: string,
  command: string,
): void {
  if (response.status !== 404) return;
  const contentType = response.headers.get("Content-Type") ?? "";
  if (contentType.includes("application/json")) return;

  throw new RouteNotMountedError(
    `This broods server is older than your CLI and does not support \`${command}\` yet (no ${route} route).`,
  );
}

function networkFailureReason(
  error: unknown,
  timeoutMs: number | null,
): string {
  if (!(error instanceof Error)) return String(error);
  if (error.name === "TimeoutError" && timeoutMs !== null) {
    return `no answer within ${timeoutMs / 1000} s`;
  }
  // Node wraps the socket error in `cause` under a bare "fetch failed"; Bun throws it.
  const cause = error.cause;
  if (!(cause instanceof Error)) return error.message;
  if (cause.message) return cause.message;

  return "code" in cause && typeof cause.code === "string"
    ? cause.code
    : error.message;
}

// Largest skills first, until the rest fit in one sync's inline budget.
function skillsToUpload(resources: CliManifestResource[]): Set<string> {
  const skills = resources
    .filter((resource): boolean => resource.kind === "skill")
    .map((resource): { name: string; bytes: number } => ({
      name: resource.name,
      bytes: (resource.config as SkillManifestConfig).files.reduce(
        (sum, file): number => sum + file.size,
        0,
      ),
    }))
    .sort((a, b): number => b.bytes - a.bytes);
  let inline = skills.reduce((sum, skill): number => sum + skill.bytes, 0);
  const upload = new Set<string>();
  for (const skill of skills) {
    if (inline <= MAX_CLI_SKILL_SYNC_BYTES) break;
    upload.add(skill.name);
    inline -= skill.bytes;
  }

  return upload;
}

function mcpBundleOf(resource: CliManifestResource): string | null {
  if (resource.kind !== "mcp") return null;
  const bundle = (resource.config as { bundle?: unknown })?.bundle;

  return typeof bundle === "string" ? bundle : null;
}

function stageKey(project: string, stage: string): string {
  return `${project}/${stage}`;
}

// Declares a skill's files without their bytes: the account holds them, or `filesStorageId` does.
function withoutSkillContent(
  resource: CliManifestResource,
  filesStorageId?: string,
): CliManifestResource {
  const config = resource.config as SkillManifestConfig;

  return {
    ...resource,
    config: {
      ...config,
      files: config.files.map(
        ({
          contentBase64: _content,
          ...file
        }): Omit<SkillManifestConfig["files"][number], "contentBase64"> => file,
      ),
      ...(filesStorageId !== undefined
        ? { filesStorageId: filesStorageId }
        : {}),
    },
  };
}
