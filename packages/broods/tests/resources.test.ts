import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeGeneratedFiles } from "../src/codegen.ts";
import { loadBroodsRuntimeConfig } from "../src/runtime-config.ts";
import {
  collectEnvRefNames,
  compileProject,
  type SkillManifestConfig,
} from "../src/manifest.ts";
import {
  defineGmailChannel,
  defineGmailConnection,
  defineNotionChannel,
  defineNotionConnection,
  defineSandbox,
  defineTelegramChannel,
  defineTelegramConnection,
  defineTwilioChannel,
  defineTwilioConnection,
  defineWhatsAppChannel,
  defineWhatsAppConnection,
  env,
  type ChannelResource,
  type ChannelType,
} from "../src/resources.ts";
import { diffManifests } from "../src/sync.ts";

const RESOURCES_MODULE = join(import.meta.dir, "..", "src", "resources.ts");

let tempDirs: string[] = [];

afterEach(async (): Promise<void> => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true });
  }
  tempDirs = [];
  delete process.env.BROODS_DASHBOARD_URL;
  delete process.env.BROODS_BASE_URL;
  delete process.env.BROODS_TOKEN;
  delete process.env.BROODS_PROJECT;
  delete process.env.BROODS_STAGE;
});

test("compileProject maps workspace resources and env refs to the SaaS manifest shape", async (): Promise<void> => {
  const cwd = await fixtureProject();

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });
  const agent = manifest.resources.find(
    (resource): boolean =>
      resource.kind === "agent" && resource.name === "support",
  );

  expect(manifest.project).toBe("typed-app");
  expect(manifest.stage).toBe("development");
  expect(agent?.config).toEqual({
    provider: {
      openai: {
        apiKey: {
          __beeblastEnv: true,
          name: "OPENAI_API_KEY",
        },
      },
    },
    model: {
      provider: "openai",
      modelId: "gpt-5-mini",
    },
    workspaces: [{ name: "repo", workspaceId: "repo" }],
  });
});

test("compileProject names the project file that failed to load", async (): Promise<void> => {
  const cwd = await fixtureProject(
    'export const support = JSON.parse("not json");',
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    /^broods\/\S+\.ts failed to load: /,
  );
});

test("compileProject says how to scaffold a missing broods/ folder", async (): Promise<void> => {
  const cwd = await mkdtemp(join(tmpdir(), "broods-no-project-"));
  tempDirs.push(cwd);

  await expect(compileProject({ cwd: cwd, command: "deploy" })).rejects.toThrow(
    `No broods/ folder in ${cwd}. Run \`broods dev\` to scaffold one.`,
  );
});

test("compileProject accepts object-shaped resource definitions", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineWorkspace, env } from "${RESOURCES_MODULE}";

export const repo = defineWorkspace({
  name: "repo",
  description: "Repository workspace",
  storage: { provider: "s3" },
});

export const support = defineAgent({
  name: "support",
  description: "Support assistant",
  provider: { openai: { apiKey: env("OPENAI_API_KEY") } },
  model: { provider: "openai", modelId: "gpt-5-mini" },
  workspaces: [repo],
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });

  expect(manifest.resources).toContainEqual(
    expect.objectContaining({
      kind: "workspace",
      name: "repo",
      description: "Repository workspace",
    }),
  );
  expect(manifest.resources).toContainEqual(
    expect.objectContaining({
      kind: "agent",
      name: "support",
      description: "Support assistant",
    }),
  );
});

test("compileProject emits AI SDK Harness selection", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineHarness, defineSandbox, env } from "${RESOURCES_MODULE}";

export const runner = defineSandbox({
  name: "runner",
  provider: "sandbox",
  persistent: true,
  permissionMode: "bypass",
  network: { mode: "allow-all" },
  onCreate: ["bun install"],
  onResume: ["git status --short"],
});

const harness = defineHarness({
  type: "opencode",
  activeTools: ["bash", "read", "write"],
  debug: { enabled: true, level: "debug", subsystems: ["bridge"] },
  startupTimeoutMs: 180000,
});

export const coding = defineAgent({
  name: "coding",
  harness,
  sandboxes: [runner],
  provider: {
    custom: {
      apiKey: env("AI_API_KEY"),
      base_url: env("AI_BASE_URL"),
    },
  },
  model: { provider: "custom", modelId: "Qwen3.6-27B" },
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });

  expect(manifest.resources).toContainEqual(
    expect.objectContaining({
      kind: "agent",
      name: "coding",
      config: expect.objectContaining({
        harness: {
          type: "opencode",
          activeTools: ["bash", "read", "write"],
          debug: {
            enabled: true,
            level: "debug",
            subsystems: ["bridge"],
          },
          startupTimeoutMs: 180000,
        },
        sandboxes: ["runner"],
      }),
    }),
  );
});

test("compileProject rejects startupTimeoutMs on a harness that never waits for a bridge", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineHarness } from "${RESOURCES_MODULE}";

export const coding = defineAgent({
  name: "coding",
  harness: defineHarness({ type: "codex", startupTimeoutMs: 180000 }),
});
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Agent "coding" config.harness.startupTimeoutMs is only supported by deepagents and opencode',
  );
});

test("compileProject rejects a sandbox on defineHarness", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineHarness, defineSandbox } from "${RESOURCES_MODULE}";

export const runner = defineSandbox({ name: "runner", provider: "sandbox" });

export const coding = defineAgent({
  name: "coding",
  harness: defineHarness({ type: "opencode", sandbox: runner }),
  sandboxes: [runner],
  model: { provider: "custom", modelId: "Qwen3.6-27B" },
});
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Agent "coding" harness sandbox was removed; list it first in the agent\'s sandboxes',
  );
});

test("compileProject rejects a harness agent with no sandboxes", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineHarness } from "${RESOURCES_MODULE}";

export const coding = defineAgent({
  name: "coding",
  harness: defineHarness({ type: "opencode" }),
  model: { provider: "custom", modelId: "Qwen3.6-27B" },
});
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Agent "coding" runs a harness, so it needs sandboxes; the first runs the harness',
  );
});

test("compileProject rejects a harness agent with an empty sandboxes list", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineHarness } from "${RESOURCES_MODULE}";

export const coding = defineAgent({
  name: "coding",
  harness: defineHarness({ type: "opencode" }),
  sandboxes: [],
  model: { provider: "custom", modelId: "Qwen3.6-27B" },
});
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Agent "coding" runs a harness, so it needs sandboxes; the first runs the harness',
  );
});

test("compileProject rejects a sandbox listed twice", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineSandbox } from "${RESOURCES_MODULE}";

export const runner = defineSandbox({ name: "runner", provider: "lambda" });
export const browser = defineSandbox({ name: "browser", provider: "sandbox" });

export const support = defineAgent({
  name: "support",
  model: { provider: "openai", modelId: "gpt-5-mini" },
  sandboxes: [runner, browser, "runner"],
});
`,
  );

  // A resource and its bare name map to one record, so the repeat shows only after mapping.
  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Agent "support" sandboxes[2] "runner" is listed more than once',
  );
});

test("compileProject refuses a needsApproval function on a tool", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent } from "${RESOURCES_MODULE}";

export const support = defineAgent({
  name: "support",
  model: { provider: "openai", modelId: "gpt-5-mini" },
  tools: { shell: { enabled: true, needsApproval: async () => true } },
});
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Agent "support" config.tools.shell.needsApproval is a function; only true is kept on sync',
  );
});

test("compileProject refuses a tool that only runs its own execute", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent } from "${RESOURCES_MODULE}";

export const support = defineAgent({
  name: "support",
  model: { provider: "openai", modelId: "gpt-5-mini" },
  tools: { lookup: { type: "function", inputSchema: {}, execute: async () => "x" } },
});
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Agent "support" config.tools.lookup runs your own execute, which sync drops; put it behind an MCP server',
  );
});

test("compileProject caps an agent at 32 distinct skills", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent } from "${RESOURCES_MODULE}";

export const support = defineAgent({
  name: "support",
  model: { provider: "openai", modelId: "gpt-5-mini" },
  skills: { allowed: Array.from({ length: 33 }, (_, index) => \`skill-\${index}\`) },
});
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Agent "support" config.skills.allowed must list at most 32 skills',
  );
});

test("compileProject maps agent sandboxes to their names in order", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineSandbox } from "${RESOURCES_MODULE}";

export const runner = defineSandbox({ name: "runner", provider: "sandbox" });
export const browser = defineSandbox({
  name: "browser",
  description: "Headless Chromium.",
  provider: "lambda",
  persistent: true,
});
export const offline = defineSandbox({ name: "offline", provider: "lambda" });

export const support = defineAgent({
  name: "support",
  model: { provider: "openai", modelId: "gpt-5-mini" },
  sandboxes: [runner, browser, "offline"],
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });

  // Both land as the record name, in order: the first entry is the default.
  expect(
    manifest.resources.find(
      (resource): boolean =>
        resource.kind === "agent" && resource.name === "support",
    )?.config,
  ).toMatchObject({ sandboxes: ["runner", "browser", "offline"] });
});

test("compileProject rejects sandboxes that are not sandbox names", async (): Promise<void> => {
  // Resource files skip the typecheck, so these shapes reach the manifest.
  const cases: Array<{ value: string; message: string }> = [
    {
      value: `"runner"`,
      message:
        'Agent "support" sandboxes must be an array of sandbox resources or names',
    },
    {
      value: `[runner, notes]`,
      message:
        'Agent "support" sandboxes[1] must be a sandbox resource or a non-empty name',
    },
    {
      value: `[runner, ""]`,
      message:
        'Agent "support" sandboxes[1] must be a sandbox resource or a non-empty name',
    },
  ];
  for (const entry of cases) {
    const cwd = await fixtureProject(
      "",
      `
import { defineAgent, defineSandbox, defineWorkspace } from "${RESOURCES_MODULE}";

export const runner = defineSandbox({ name: "runner", provider: "lambda" });
export const notes = defineWorkspace({ name: "notes" });

export const support = defineAgent({
  name: "support",
  model: { provider: "openai", modelId: "gpt-5-mini" },
  sandboxes: ${entry.value} as never,
});
`,
    );

    await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
      entry.message,
    );
  }
});

test("compileProject rejects an unexported sandbox", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineSandbox } from "${RESOURCES_MODULE}";

const browser = defineSandbox({ name: "browser", provider: "lambda" });

export const support = defineAgent({
  name: "support",
  model: { provider: "openai", modelId: "gpt-5-mini" },
  sandboxes: [browser],
});
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Agent "support" sandboxes references sandbox "browser", but that sandbox is not exported from broods/',
  );
});

test("compileProject rejects the removed agent sandbox key", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineSandbox } from "${RESOURCES_MODULE}";

export const runner = defineSandbox({ name: "runner", provider: "lambda" });

export const support = defineAgent({
  name: "support",
  model: { provider: "openai", modelId: "gpt-5-mini" },
  sandbox: runner,
});
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Agent "support" config.sandbox was removed; use sandboxes, the first is the default',
  );
});

test("compileProject rejects a later sandbox that also backs a workspace", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineSandbox, defineWorkspace } from "${RESOURCES_MODULE}";

export const repo = defineWorkspace({ name: "repo", storage: { provider: "s3" } });
export const runner = defineSandbox({ name: "runner", provider: "sandbox" });
export const browser = defineSandbox({ name: "browser", provider: "sandbox" });

export const support = defineAgent({
  name: "support",
  model: { provider: "openai", modelId: "gpt-5-mini" },
  sandboxes: [runner, browser],
  workspaces: [{ workspace: repo, sandbox: browser }],
});
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Agent "support" sandboxes[1] "browser" also backs workspace "repo"; only the first sandbox can back a workspace',
  );
});

test("compileProject accepts the first sandbox backing a workspace", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineSandbox, defineWorkspace } from "${RESOURCES_MODULE}";

export const repo = defineWorkspace({ name: "repo", storage: { provider: "s3" } });
export const runner = defineSandbox({ name: "runner", provider: "sandbox" });

export const support = defineAgent({
  name: "support",
  model: { provider: "openai", modelId: "gpt-5-mini" },
  sandboxes: [runner],
  workspaces: [{ workspace: repo, sandbox: runner }],
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });

  expect(
    manifest.resources.find(
      (resource): boolean =>
        resource.kind === "agent" && resource.name === "support",
    )?.config,
  ).toMatchObject({
    sandboxes: ["runner"],
    workspaces: [{ name: "repo", workspaceId: "repo", sandbox: "runner" }],
  });
});

test("compileProject defaults to the Broods harness when harness is omitted", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent } from "${RESOURCES_MODULE}";

export const assistant = defineAgent({
  name: "assistant",
  model: { provider: "openai", modelId: "gpt-5-mini" },
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });

  expect(manifest.resources).toContainEqual(
    expect.objectContaining({
      kind: "agent",
      name: "assistant",
      config: expect.not.objectContaining({
        harness: expect.anything(),
      }),
    }),
  );
});

test("compileProject carries the sandbox size + snapshot knobs into the manifest", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineSandbox } from "${RESOURCES_MODULE}";

export const curated = defineSandbox({
  name: "curated",
  provider: "sandbox", size: "small", snapshot: "img_curated",
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });

  expect(manifest.resources).toContainEqual(
    expect.objectContaining({
      kind: "sandbox",
      name: "curated",
      config: expect.objectContaining({
        provider: "sandbox",
        size: "small",
        snapshot: "img_curated",
      }),
    }),
  );
});

// The validator takes a credential header only as an env ref, so the type has to.
test("defineSandbox takes env() as a custom server's credential header", (): void => {
  const fleet = defineSandbox({
    name: "fleet",
    provider: "custom",
    network: { mode: "allow-all" },
    options: {
      endpoint: "https://sandbox.example.com",
      headers: { authorization: env("SANDBOX_AUTH"), "x-team": "ops" },
    },
  });

  expect(fleet.config.options?.headers).toEqual({
    authorization: { __beeblastEnv: true, name: "SANDBOX_AUTH" },
    "x-team": "ops",
  });
});

test("compileProject rejects provider-native workspace storage before upload", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineWorkspace } from "${RESOURCES_MODULE}";

export const repo = defineWorkspace({
  name: "repo",
  storage: { provider: "vercel" },
});
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Workspace "repo" uses storage.provider "vercel", but Vercel Drive workspace storage is not supported yet',
  );
});

test("compileProject rejects a workspace on a sandbox that cannot mount it", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineSandbox, defineWorkspace } from "${RESOURCES_MODULE}";

export const repo = defineWorkspace({
  name: "repo",
  storage: { provider: "s3" },
});

export const runner = defineSandbox({
  name: "runner",
  provider: "e2b", network: { mode: "allow-all" }, persistent: true,
});

export const support = defineAgent({
  name: "support",
  sandboxes: [runner],
  workspaces: [repo],
});
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Agent "support" workspace "repo" uses sandbox "runner" (e2b): a workspace mounts only on a sandbox whose provider is one of machine, sandbox, daytona, vercel',
  );
});

test("compileProject refuses the removed disk storage and a workspace on an e2b sandbox", async (): Promise<void> => {
  const project = (storage: string): Promise<string> =>
    fixtureProject(
      "",
      `
import { defineAgent, defineSandbox, defineWorkspace } from "${RESOURCES_MODULE}";

export const project = defineWorkspace({ name: "project"${storage} });

export const box = defineSandbox({ name: "box", provider: "e2b", persistent: true });

export const coder = defineAgent({ name: "coder", sandboxes: [box], workspaces: [project] });
`,
    );

  await expect(
    compileProject({
      cwd: await project(', storage: { provider: "disk" as never }'),
      command: "dev",
    }),
  ).rejects.toThrow('storage.provider "disk" was removed');
  await expect(
    compileProject({ cwd: await project(""), command: "dev" }),
  ).rejects.toThrow('uses sandbox "box" (e2b): a workspace mounts only');
});

test("compileProject accepts a workspace on a vercel sandbox", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineSandbox, defineWorkspace } from "${RESOURCES_MODULE}";

export const repo = defineWorkspace({
  name: "repo",
  storage: { provider: "s3" },
});

export const runner = defineSandbox({
  name: "runner",
  provider: "vercel", persistent: true,
});

export const support = defineAgent({
  name: "support",
  sandboxes: [runner],
  workspaces: [repo],
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });

  expect(manifest.resources.map((resource): string => resource.name)).toContain(
    "support",
  );
});

test("compileProject rejects a workspace on an incompatible workspace sandbox override", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineSandbox, defineWorkspace } from "${RESOURCES_MODULE}";

export const repo = defineWorkspace({
  name: "repo",
  storage: { provider: "s3" },
});

export const defaultRunner = defineSandbox({
  name: "default-runner",
  provider: "lambda",
});

export const e2bRunner = defineSandbox({
  name: "e2b-runner",
  provider: "e2b", network: { mode: "allow-all" }, persistent: true,
});

export const support = defineAgent({
  name: "support",
  sandboxes: [defaultRunner],
  workspaces: [{ workspace: repo, sandbox: e2bRunner }],
});
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Agent "support" workspace "repo" uses sandbox "e2b-runner" (e2b): a workspace mounts only',
  );
});

test("compileProject accepts env refs in webhook hook strings", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, env } from "${RESOURCES_MODULE}";

export const webhookAgent = defineAgent({
  name: "webhook-agent",
  provider: { openai: { apiKey: env("OPENAI_API_KEY") } },
  model: { provider: "openai", modelId: "gpt-5-mini" },
  hooks: {
    webhooks: [{
      enabled: true,
      url: env("MOCK_WEBHOOK_URL"),
      secret: env("MOCK_WEBHOOK_SECRET"),
      events: ["agent.started", "agent.finished"],
    }],
  },
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });
  const agent = manifest.resources.find(
    (resource): boolean =>
      resource.kind === "agent" && resource.name === "webhook-agent",
  );

  expect(agent?.config).toMatchObject({
    hooks: {
      webhooks: [
        {
          url: { __beeblastEnv: true, name: "MOCK_WEBHOOK_URL" },
          secret: { __beeblastEnv: true, name: "MOCK_WEBHOOK_SECRET" },
        },
      ],
    },
  });
});

test("compileProject carries the per-agent publicAccess opt-in into the manifest", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, env } from "${RESOURCES_MODULE}";

export const publicAgent = defineAgent({
  name: "public-agent",
  provider: { openai: { apiKey: env("OPENAI_API_KEY") } },
  model: { provider: "openai", modelId: "gpt-5-mini" },
  publicAccess: true,
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });
  const agent = manifest.resources.find(
    (resource): boolean =>
      resource.kind === "agent" && resource.name === "public-agent",
  );

  expect(agent?.config).toMatchObject({ publicAccess: true });
});

test("compileProject carries channel trace settings into the manifest", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineZaloConnection, env } from "${RESOURCES_MODULE}";

export const zalo = defineZaloConnection({
  allowedChannelIds: ["*"],
  botToken: env("ZALO_BOT_TOKEN"),
  webhookSecret: env("ZALO_WEBHOOK_SECRET"),
  trace: "disabled",
});

export const privateReplies = defineAgent({
  name: "private-replies",
  connections: [zalo],
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });
  const agent = manifest.resources.find(
    (resource): boolean =>
      resource.kind === "agent" && resource.name === "private-replies",
  );

  expect(agent?.config).toMatchObject({
    channels: { zalo: { trace: "disabled" } },
  });
});

test("compileProject lowers all typed channel constructors into the existing keyed config", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import {
  defineAgent,
  defineTelegramConnection,
  defineGitHubConnection,
  defineSlackConnection,
  defineDiscordConnection,
  defineGoogleChatConnection,
  defineGmailConnection,
  defineLinearConnection,
  definePancakeConnection,
  defineTeamsConnection,
  defineTwilioConnection,
  defineWhatsAppConnection,
  defineZaloConnection,
  defineInstagramConnection,
  defineMessengerConnection,
  defineNotionConnection,
  env,
} from "${RESOURCES_MODULE}";

export const telegram = defineTelegramConnection({
  botToken: env("TELEGRAM_BOT_TOKEN"),
  webhookSecret: env("TELEGRAM_WEBHOOK_SECRET"),
  allowedChannelIds: ["123"],
  reactionEmoji: "eyes",
  apiUrl: "https://telegram.example",
});
export const github = defineGitHubConnection({
  appId: env("GITHUB_APP_ID"),
  privateKey: env("GITHUB_PRIVATE_KEY"),
  webhookSecret: env("GITHUB_WEBHOOK_SECRET"),
  allowedChannelIds: ["owner/repo"],
  apiUrl: "https://github.example/api/v3",
});
export const slack = defineSlackConnection({
  botToken: env("SLACK_BOT_TOKEN"),
  signingSecret: env("SLACK_SIGNING_SECRET"),
  allowedChannelIds: ["C123"],
  reactionEmoji: "white_check_mark",
  apiUrl: "https://slack.example/api/",
});
export const discord = defineDiscordConnection({
  botToken: env("DISCORD_BOT_TOKEN"),
  publicKey: env("DISCORD_PUBLIC_KEY"),
  allowedChannelIds: ["D123"],
  apiUrl: "https://discord.example/api/v10",
});
export const pancake = definePancakeConnection({
  allowedChannelIds: ["*"],
  pageId: env("PANCAKE_PAGE_ID"),
  pageAccessToken: env("PANCAKE_PAGE_ACCESS_TOKEN"),
  webhookSecret: env("PANCAKE_WEBHOOK_SECRET"),
  senderId: "staff-1",
});
export const zalo = defineZaloConnection({
  allowedChannelIds: ["*"],
  botToken: env("ZALO_BOT_TOKEN"),
  webhookSecret: env("ZALO_WEBHOOK_SECRET"),
  allowedUserIds: ["user-1"],
});
export const instagram = defineInstagramConnection({
  accessToken: env("INSTAGRAM_ACCESS_TOKEN"),
  accountId: "17841400000000000",
  appSecret: env("INSTAGRAM_APP_SECRET"),
  verifyToken: env("INSTAGRAM_VERIFY_TOKEN"),
  allowedChannelIds: ["*"],
});
export const messenger = defineMessengerConnection({
  apiVersion: "v21.0",
  appSecret: env("FACEBOOK_APP_SECRET"),
  pageAccessToken: env("FACEBOOK_PAGE_ACCESS_TOKEN"),
  verifyToken: env("FACEBOOK_VERIFY_TOKEN"),
  allowedChannelIds: ["*"],
});
export const linear = defineLinearConnection({
  apiKey: env("LINEAR_API_KEY"),
  webhookSecret: env("LINEAR_WEBHOOK_SECRET"),
  userName: "support-ai",
  allowedChannelIds: ["ENG"],
});
export const notion = defineNotionConnection({
  token: env("NOTION_TOKEN"),
  verificationToken: env("NOTION_VERIFICATION_TOKEN"),
  userName: "support-ai",
  allowedChannelIds: ["*"],
});
export const twilio = defineTwilioConnection({
  accountSid: env("TWILIO_ACCOUNT_SID"),
  authToken: env("TWILIO_AUTH_TOKEN"),
  phoneNumber: "+15550001111",
  allowedChannelIds: ["*"],
  allowedUserIds: ["+15551234567"],
});

export const gchat = defineGoogleChatConnection({
  credentials: env("GCHAT_SERVICE_ACCOUNT_KEY"),
  googleChatProjectNumber: "123456789012",
  allowedChannelIds: ["spaces/AAA"],
});
export const gmail = defineGmailConnection({
  clientId: "client.apps.googleusercontent.com",
  clientSecret: env("GMAIL_CLIENT_SECRET"),
  refreshToken: env("GMAIL_REFRESH_TOKEN"),
  mailbox: "agent@example.com",
  serviceAccountEmail: "push@project.iam.gserviceaccount.com",
  subscription: "projects/p/subscriptions/gmail",
  topicName: "projects/p/topics/gmail",
  allowedChannelIds: ["*"],
  allowedUserIds: ["boss@example.com"],
});
export const teams = defineTeamsConnection({
  appId: env("TEAMS_APP_ID"),
  appPassword: env("TEAMS_APP_PASSWORD"),
  appTenantId: "tenant-1",
  allowedChannelIds: ["19:general@thread.tacv2"],
});
export const whatsapp = defineWhatsAppConnection({
  accessToken: env("WHATSAPP_ACCESS_TOKEN"),
  appSecret: env("WHATSAPP_APP_SECRET"),
  phoneNumberId: "phone-1",
  verifyToken: env("WHATSAPP_VERIFY_TOKEN"),
  allowedChannelIds: ["*"],
  allowedUserIds: ["15551234567"],
});

export const support = defineAgent({
  name: "support",
  connections: [
    telegram,
    gchat,
    github,
    gmail,
    linear,
    notion,
    slack,
    discord,
    pancake,
    teams,
    twilio,
    zalo,
    whatsapp,
    instagram,
    messenger,
  ],
});
`,
  );

  const { manifest, channels } = await compileProject({
    cwd: cwd,
    command: "dev",
  });
  const agent = manifest.resources.find(
    (resource): boolean => resource.kind === "agent",
  )!;

  expect(agent.config).toMatchObject({
    channels: {
      telegram: {
        allowedChannelIds: ["123"],
        reactionEmoji: "eyes",
        apiUrl: "https://telegram.example",
      },
      github: {
        allowedChannelIds: ["owner/repo"],
        apiUrl: "https://github.example/api/v3",
      },
      slack: {
        allowedChannelIds: ["C123"],
        reactionEmoji: "white_check_mark",
        apiUrl: "https://slack.example/api/",
      },
      discord: {
        allowedChannelIds: ["D123"],
        apiUrl: "https://discord.example/api/v10",
      },
      linear: { userName: "support-ai", allowedChannelIds: ["ENG"] },
      notion: { userName: "support-ai", allowedChannelIds: ["*"] },
      pancake: { senderId: "staff-1", allowedChannelIds: ["*"] },
      twilio: {
        phoneNumber: "+15550001111",
        allowedChannelIds: ["*"],
        allowedUserIds: ["+15551234567"],
      },
      zalo: { allowedUserIds: ["user-1"], allowedChannelIds: ["*"] },
      instagram: {
        accountId: "17841400000000000",
        allowedChannelIds: ["*"],
      },
      messenger: { apiVersion: "v21.0", allowedChannelIds: ["*"] },
      gchat: {
        googleChatProjectNumber: "123456789012",
        allowedChannelIds: ["spaces/AAA"],
      },
      gmail: {
        mailbox: "agent@example.com",
        topicName: "projects/p/topics/gmail",
        allowedChannelIds: ["*"],
        allowedUserIds: ["boss@example.com"],
      },
      teams: {
        appTenantId: "tenant-1",
        allowedChannelIds: ["19:general@thread.tacv2"],
      },
      whatsapp: {
        phoneNumberId: "phone-1",
        allowedChannelIds: ["*"],
        allowedUserIds: ["15551234567"],
      },
    },
  });
  expect(
    channels.map(
      ({
        alias,
        type,
        agentName,
      }): {
        alias: string;
        type: ChannelType;
        agentName: string;
      } => ({
        alias: alias,
        type: type,
        agentName: agentName,
      }),
    ),
  ).toEqual([
    { alias: "discord", type: "discord", agentName: "support" },
    { alias: "gchat", type: "gchat", agentName: "support" },
    { alias: "github", type: "github", agentName: "support" },
    { alias: "gmail", type: "gmail", agentName: "support" },
    { alias: "instagram", type: "instagram", agentName: "support" },
    { alias: "linear", type: "linear", agentName: "support" },
    { alias: "messenger", type: "messenger", agentName: "support" },
    { alias: "notion", type: "notion", agentName: "support" },
    { alias: "pancake", type: "pancake", agentName: "support" },
    { alias: "slack", type: "slack", agentName: "support" },
    { alias: "teams", type: "teams", agentName: "support" },
    { alias: "telegram", type: "telegram", agentName: "support" },
    { alias: "twilio", type: "twilio", agentName: "support" },
    { alias: "whatsapp", type: "whatsapp", agentName: "support" },
    { alias: "zalo", type: "zalo", agentName: "support" },
  ]);
  expect(collectEnvRefNames(manifest)).toContain("GITHUB_PRIVATE_KEY");
  expect(collectEnvRefNames(manifest)).toContain("GMAIL_REFRESH_TOKEN");
});

test("compileProject rejects a channel reused by two agents", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineGitHubConnection, env } from "${RESOURCES_MODULE}";
export const github = defineGitHubConnection({
  allowedChannelIds: ["*"],
  appId: env("GITHUB_APP_ID"),
  privateKey: env("GITHUB_PRIVATE_KEY"),
  webhookSecret: env("GITHUB_WEBHOOK_SECRET"),
});
export const first = defineAgent({ name: "first", connections: [github] });
export const second = defineAgent({ name: "second", connections: [github] });
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Channel github is already attached to agent "first" and cannot also attach to "second"',
  );
});

test("compileProject rejects duplicate channel types on one agent", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineGitHubConnection, env } from "${RESOURCES_MODULE}";
const one = defineGitHubConnection({ appId: env("APP_1"), privateKey: env("KEY_1"), webhookSecret: env("SECRET_1") });
const two = defineGitHubConnection({ appId: env("APP_2"), privateKey: env("KEY_2"), webhookSecret: env("SECRET_2") });
export const support = defineAgent({ name: "support", connections: [one, two] });
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Agent "support" cannot configure more than one github channel',
  );
});

test("compileProject lowers partition into the stored partition", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineGitHubConnection, defineSlackConnection, defineWorkspace, env } from "${RESOURCES_MODULE}";

export const slack = defineSlackConnection({
  allowedChannelIds: ["*"],
  partition: { by: "shared" },
  botToken: env("SLACK_BOT_TOKEN"),
  signingSecret: env("SLACK_SIGNING_SECRET"),
});

export const github = defineGitHubConnection({
  allowedChannelIds: ["*"],
  partition: { by: "conversation", alias: "support" },
  appId: env("GITHUB_APP_ID"),
  privateKey: env("GITHUB_PRIVATE_KEY"),
  webhookSecret: env("GITHUB_WEBHOOK_SECRET"),
});

export const repo = defineWorkspace({
  name: "repo",
  storage: { provider: "s3" }, partitioned: "conversation",
});

export const support = defineAgent({
  name: "support",
  connections: [slack, github], workspaces: [repo],
});
`,
  );

  const { manifest, channels } = await compileProject({
    cwd: cwd,
    command: "dev",
  });
  const agent = manifest.resources.find(
    (resource): boolean =>
      resource.kind === "agent" && resource.name === "support",
  );

  expect(agent?.config).toMatchObject({
    channels: {
      slack: {
        id: "supportSlackChannel",
        partition: { by: "shared" },
      },
      github: {
        id: "supportGithubChannel",
        partition: { alias: "support", by: "conversation" },
      },
    },
    workspaces: [{ name: "repo", workspaceId: "repo" }],
  });
  expect(
    channels.map(
      ({
        alias,
        type,
        id,
        agentName,
      }): {
        alias: string;
        type: ChannelType;
        id: string;
        agentName: string;
      } => ({
        alias: alias,
        type: type,
        id: id,
        agentName: agentName,
      }),
    ),
  ).toEqual([
    { alias: "github", type: "github", id: "github", agentName: "support" },
    { alias: "slack", type: "slack", id: "slack", agentName: "support" },
  ]);
});

test.each(['"channel"', "true"])(
  "compileProject rejects partitioned: %s",
  async (mode): Promise<void> => {
    const cwd = await fixtureProject(
      "",
      `
import { defineWorkspace } from "${RESOURCES_MODULE}";

export const repo = defineWorkspace({
  name: "repo",
  storage: { provider: "s3" }, partitioned: ${mode},
});
`,
    );

    const refused = await compileProject({ cwd: cwd, command: "dev" }).then(
      (): string => "",
      (error: unknown): string => String(error),
    );

    expect(refused).toContain(
      'Workspace "repo" config.partitioned must be one of: conversation, agent',
    );
  },
);

test('compileProject stores partitioned: "agent" as agent isolation and needs no channel partition', async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineSlackConnection, defineWorkspace, env } from "${RESOURCES_MODULE}";

export const slack = defineSlackConnection({
  allowedChannelIds: ["*"],
  botToken: env("SLACK_BOT_TOKEN"),
  signingSecret: env("SLACK_SIGNING_SECRET"),
});
export const scratch = defineWorkspace({ name: "scratch", storage: { provider: "s3" }, partitioned: "agent" });
export const shared = defineWorkspace({ name: "shared", storage: { provider: "s3" }, partitioned: "conversation" });
export const support = defineAgent({ name: "support", connections: [slack], workspaces: [scratch] });
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });
  const configOf = (name: string): unknown =>
    manifest.resources.find(
      (resource): boolean =>
        resource.kind === "workspace" && resource.name === name,
    )?.config;

  expect(configOf("scratch")).toEqual({
    storage: { provider: "s3" },
    isolation: "agent",
  });
  expect(configOf("shared")).toEqual({
    storage: { provider: "s3" },
    isolation: "conversation",
  });
});

test("compileProject auto-generates the channel id for a partitioned connection", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineSlackConnection, defineWorkspace, env } from "${RESOURCES_MODULE}";

export const slack = defineSlackConnection({
  allowedChannelIds: ["*"],
  partition: { by: "shared" },
  botToken: env("SLACK_BOT_TOKEN"),
  signingSecret: env("SLACK_SIGNING_SECRET"),
});
export const repo = defineWorkspace({ name: "repo", storage: { provider: "s3" }, partitioned: "conversation" });
export const support = defineAgent({ name: "support", connections: [slack], workspaces: [repo] });
`,
  );

  const { manifest, channels } = await compileProject({
    cwd: cwd,
    command: "dev",
  });
  const agent = manifest.resources.find(
    (resource): boolean =>
      resource.kind === "agent" && resource.name === "support",
  );

  expect(agent?.config).toMatchObject({
    channels: {
      slack: {
        id: "supportSlackChannel",
        partition: { by: "shared" },
      },
    },
  });
  expect(
    channels.map(
      ({
        alias,
        type,
        id,
        agentName,
      }): {
        alias: string;
        type: ChannelType;
        id: string;
        agentName: string;
      } => ({
        alias: alias,
        type: type,
        id: id,
        agentName: agentName,
      }),
    ),
  ).toEqual([
    { alias: "slack", type: "slack", id: "slack", agentName: "support" },
  ]);
});

test("compileProject derives connection reach from the declared channels", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineSlackChannel, defineSlackConnection, env } from "${RESOURCES_MODULE}";

export const slackApp = defineSlackConnection({
  botToken: env("SLACK_BOT_TOKEN"),
  signingSecret: env("SLACK_SIGNING_SECRET"),
});
export const desk = defineAgent({ name: "desk", connections: [slackApp] });
export const productEng = defineSlackChannel({
  name: "product-eng",
  connection: slackApp,
  channelId: "C042PRODENG",
});
export const support = defineSlackChannel({
  name: "support",
  connection: slackApp,
  channelId: "C07SUPPORT",
});
`,
  );

  const project = await compileProject({ cwd: cwd, command: "dev" });
  const agent = project.manifest.resources.find(
    (entry): boolean => entry.kind === "agent",
  );
  const slack = (agent?.config as { channels: { slack: unknown } }).channels
    .slack;

  expect(slack).toMatchObject({
    allowedChannelIds: ["C042PRODENG", "C07SUPPORT"],
  });
});

test("compileProject emits the wildcard itself for a wildcard connection", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineTelegramConnection, env } from "${RESOURCES_MODULE}";

export const tgBot = defineTelegramConnection({
  allowedChannelIds: ["*"],
  botToken: env("TELEGRAM_BOT_TOKEN"),
  webhookSecret: env("TELEGRAM_WEBHOOK_SECRET"),
});
export const desk = defineAgent({ name: "desk", connections: [tgBot] });
`,
  );

  const project = await compileProject({ cwd: cwd, command: "dev" });
  const agent = project.manifest.resources.find(
    (entry): boolean => entry.kind === "agent",
  );
  const telegram = (agent?.config as { channels: { telegram: object } })
    .channels.telegram;

  expect(telegram).toMatchObject({ allowedChannelIds: ["*"] });
});

test("compileProject rejects a github channel whose repo names no owner", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineGitHubChannel, defineGitHubConnection, env } from "${RESOURCES_MODULE}";

export const github = defineGitHubConnection({
  appId: env("GITHUB_APP_ID"),
  privateKey: env("GITHUB_PRIVATE_KEY"),
  webhookSecret: env("GITHUB_WEBHOOK_SECRET"),
});
export const platform = defineGitHubChannel({
  name: "platform",
  connection: github,
  repo: "platform",
  agents: [],
});
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Channel "platform" repo must be "owner/name", not "platform"',
  );
});

test("compileProject rejects unsafe partition aliases", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineSlackConnection, defineWorkspace, env } from "${RESOURCES_MODULE}";

export const slack = defineSlackConnection({
  allowedChannelIds: ["*"],
  partition: { by: "conversation", alias: "../support" },
  botToken: env("SLACK_BOT_TOKEN"),
  signingSecret: env("SLACK_SIGNING_SECRET"),
});
export const repo = defineWorkspace({ name: "repo", storage: { provider: "s3" }, partitioned: "conversation" });
export const support = defineAgent({ name: "support", connections: [slack], workspaces: [repo] });
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Agent "support" connection "slack" partition.alias must use only letters, numbers, dots, underscores, or hyphens',
  );
});

test("compileProject rejects a channel partition alias that walks out of its namespace", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineSlackChannel, defineSlackConnection, defineWorkspace, env } from "${RESOURCES_MODULE}";

export const slack = defineSlackConnection({
  allowedChannelIds: ["*"],
  partition: { by: "shared" },
  botToken: env("SLACK_BOT_TOKEN"),
  signingSecret: env("SLACK_SIGNING_SECRET"),
});
export const repo = defineWorkspace({ name: "repo", storage: { provider: "s3" }, partitioned: "conversation" });
export const support = defineAgent({ name: "support", connections: [slack], workspaces: [repo] });
export const escape = defineSlackChannel({
  name: "escape",
  connection: slack,
  channelId: "C042ESCAPE",
  partition: { by: "conversation", alias: ".." },
});
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Channel "escape" partition.alias must not be "." or ".."',
  );
});

test("compileProject rejects unknown partition modes", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineSlackConnection, defineWorkspace, env } from "${RESOURCES_MODULE}";

export const slack = defineSlackConnection({
  allowedChannelIds: ["*"],
  partition: { by: "workspace", alias: "support" },
  botToken: env("SLACK_BOT_TOKEN"),
  signingSecret: env("SLACK_SIGNING_SECRET"),
});
export const repo = defineWorkspace({ name: "repo", storage: { provider: "s3" }, partitioned: "conversation" });
export const support = defineAgent({ name: "support", connections: [slack], workspaces: [repo] });
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Agent "support" connection "slack" partition.by must be one of: shared, conversation',
  );
});

test("compileProject rejects a partitioned connection with no partitioned workspace", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineSlackConnection, defineWorkspace, env } from "${RESOURCES_MODULE}";

export const slack = defineSlackConnection({
  allowedChannelIds: ["*"],
  partition: { by: "shared" },
  botToken: env("SLACK_BOT_TOKEN"),
  signingSecret: env("SLACK_SIGNING_SECRET"),
});
export const repo = defineWorkspace({ name: "repo", storage: { provider: "s3" } });
export const support = defineAgent({ name: "support", connections: [slack], workspaces: [repo] });
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Agent "support" connection "slack" defines partition, but no attached workspace has partitioned: "conversation".',
  );
});

test("compileProject rejects a partitioned workspace when a connection lacks partition", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineGitHubConnection, defineSlackConnection, defineWorkspace, env } from "${RESOURCES_MODULE}";

export const slack = defineSlackConnection({
  allowedChannelIds: ["*"],
  partition: { by: "shared" },
  botToken: env("SLACK_BOT_TOKEN"),
  signingSecret: env("SLACK_SIGNING_SECRET"),
});
export const github = defineGitHubConnection({
  allowedChannelIds: ["*"],
  appId: env("GITHUB_APP_ID"),
  privateKey: env("GITHUB_PRIVATE_KEY"),
  webhookSecret: env("GITHUB_WEBHOOK_SECRET"),
});
export const repo = defineWorkspace({ name: "repo", storage: { provider: "s3" }, partitioned: "conversation" });
export const support = defineAgent({ name: "support", connections: [slack, github], workspaces: [repo] });
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Agent "support" attaches partitioned workspace "repo", but connection "github" does not define partition.',
  );
});

test("compileProject rejects duplicate channel ids", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineGitHubConnection, defineSlackConnection, defineWorkspace, env } from "${RESOURCES_MODULE}";

export const slack = defineSlackConnection({
  allowedChannelIds: ["*"],
  id: "support-channel",
  partition: { by: "shared" },
  botToken: env("SLACK_BOT_TOKEN"),
  signingSecret: env("SLACK_SIGNING_SECRET"),
});
export const github = defineGitHubConnection({
  allowedChannelIds: ["*"],
  id: "support-channel",
  partition: { by: "conversation", alias: "support" },
  appId: env("GITHUB_APP_ID"),
  privateKey: env("GITHUB_PRIVATE_KEY"),
  webhookSecret: env("GITHUB_WEBHOOK_SECRET"),
});
export const repo = defineWorkspace({ name: "repo", storage: { provider: "s3" }, partitioned: "conversation" });
export const support = defineAgent({ name: "support", connections: [slack, github], workspaces: [repo] });
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    "Duplicate channel id: support-channel",
  );
});

test("compileProject rejects keyed channel configuration", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, env } from "${RESOURCES_MODULE}";
export const support = defineAgent({
  name: "support",
  channels: { github: { appId: env("APP_ID"), privateKey: env("PRIVATE_KEY"), webhookSecret: env("WEBHOOK_SECRET") } },
});
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Agent "support" has an unknown config key "channels". Did you mean "connections"?',
  );
});

test("compileProject emits inline agent hooks as one synthetic hook bundle", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, env } from "${RESOURCES_MODULE}";
export const support = defineAgent({
  name: "support",
  hooks: {
    onStart: (ctx, event: { system: string; messages: unknown[] }) => ({
      system: event.system + "\\n\\nBe terse.",
    }),
    onToolCall: (_ctx, event) =>
      event.toolName === "bash"
        ? { decision: "deny", denyReason: "no shell" }
        : { decision: "allow" },
    webhooks: [{
      url: env("MOCK_WEBHOOK_URL"),
      secret: env("MOCK_WEBHOOK_SECRET"),
      events: ["agent.started"],
    }],
  },
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });
  const hook = manifest.resources.find(
    (resource): boolean => resource.kind === "hook",
  );
  const agent = manifest.resources.find(
    (resource): boolean => resource.kind === "agent",
  );
  const bundle = (hook?.config as { bundle?: unknown }).bundle;
  expect(hook?.name).toBe("support-hooks");
  expect(hook?.description).toBe("Inline hooks for agent support");
  expect(hook?.config).toMatchObject({
    events: ["agent.started", "tool.call.started"],
  });
  expect(typeof bundle).toBe("string");
  expect(bundle as string).toContain("export default");
  expect(bundle as string).toContain('"agent.started"');
  expect(bundle as string).toContain('"tool.call.started"');
  expect(bundle as string).not.toContain("event: { system: string");
  expect(typeof (hook?.config as { sha256?: unknown }).sha256).toBe("string");
  expect(agent?.config).toMatchObject({
    hooks: {
      webhooks: [
        {
          url: { __beeblastEnv: true, name: "MOCK_WEBHOOK_URL" },
          secret: { __beeblastEnv: true, name: "MOCK_WEBHOOK_SECRET" },
        },
      ],
      code: [{ hookId: "support-hooks" }],
    },
  });
});

test("compileProject serializes method-shorthand hooks into valid function expressions", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent } from "${RESOURCES_MODULE}";
export const support = defineAgent({
  name: "support",
  hooks: {
    onStart(_ctx, event: { system: string; messages: unknown[] }) {
      return { system: event.system + "\\n\\nBe terse." };
    },
    async onFinish(_ctx, event) {
      return { output: event.response };
    },
  },
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });
  const hook = manifest.resources.find(
    (resource): boolean => resource.kind === "hook",
  );
  const bundle = (hook?.config as { bundle: string }).bundle;
  // A shorthand method's toString is no expression; the bundle needs `function onStart`.
  expect(bundle).toContain('"agent.started": function onStart');
  expect(bundle).toContain('"agent.finished": async function onFinish');
});

test('collectEnvRefNames returns sorted, de-duplicated env("NAME") references', async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, env } from "${RESOURCES_MODULE}";

export const support = defineAgent({
  name: "support",
  provider: { openai: { apiKey: env("OPENAI_API_KEY") } },
  model: { provider: "openai", modelId: "gpt-5-mini" },
});

export const billing = defineAgent({
  name: "billing",
  provider: { custom: { apiKey: env("STRIPE_API_KEY"), baseURL: env("OPENAI_API_KEY") } },
  model: { provider: "custom", modelId: "gpt-5-mini" },
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });

  expect(collectEnvRefNames(manifest)).toEqual([
    "OPENAI_API_KEY",
    "STRIPE_API_KEY",
  ]);
});

test("collectEnvRefNames includes ${NAME} refs in MCP server headers", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineMcp } from "${RESOURCES_MODULE}";

export const search = defineMcp({
  name: "search",
  url: "https://mcp.example.com/mcp",
  headers: { Authorization: "Bearer \${SEARCH_TOKEN}" },
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });

  // `broods dev` pushes these from .env.local, or the run fails on the ref.
  expect(collectEnvRefNames(manifest)).toEqual(["SEARCH_TOKEN"]);
});

test("collectEnvRefNames includes ${NAME} refs in R2 workspace keys", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineWorkspace } from "${RESOURCES_MODULE}";

export const files = defineWorkspace({
  name: "r2-files",
  storage: {
    provider: "s3",
    bucket: "agent-files",
    prefix: "broods/",
    endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
    auth: {
      type: "r2",
      accessKeyId: "\${R2_ACCESS_KEY_ID}",
      secretAccessKey: "\${R2_SECRET_ACCESS_KEY}",
    },
  },
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });

  expect(collectEnvRefNames(manifest)).toEqual([
    "R2_ACCESS_KEY_ID",
    "R2_SECRET_ACCESS_KEY",
  ]);
});

test("compileProject copies a server's headers into each agent that connects it", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineMcp } from "${RESOURCES_MODULE}";

export const search = defineMcp({
  name: "search",
  url: "https://mcp.example.com/mcp",
  headers: { Authorization: "Bearer \${SEARCH_TOKEN}", "X-Team": "\${TEAM_ID}" },
});

export const reader = defineAgent({
  name: "reader",
  model: { provider: "openai", modelId: "gpt-5-mini" },
  mcp: { search: { enabled: true, headers: { "x-team": "\${READER_TEAM}" } } },
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });
  const agent = manifest.resources.find(
    (entry): boolean => entry.kind === "agent",
  );

  expect(collectEnvRefNames(manifest)).toEqual([
    "READER_TEAM",
    "SEARCH_TOKEN",
    "TEAM_ID",
  ]);
  // Core resolves a server's secret headers from the agent config only.
  expect((agent?.config as { mcp: unknown }).mcp).toEqual({
    search: {
      enabled: true,
      // Header names compare case-insensitively; the agent's spelling wins.
      headers: {
        Authorization: "Bearer ${SEARCH_TOKEN}",
        "x-team": "${READER_TEAM}",
      },
    },
  });
});

test("compileProject copies a server's oauth, not its token endpoint", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineMcp, env } from "${RESOURCES_MODULE}";

export const gmail = defineMcp({
  name: "gmail",
  url: "https://gmailmcp.googleapis.com/mcp/v1",
  oauth: {
    clientId: "1234.apps.googleusercontent.com",
    clientSecret: env("GMAIL_CLIENT_SECRET"),
    refreshToken: env("GMAIL_REFRESH_TOKEN"),
    tokenUrl: "https://oauth2.googleapis.com/token",
  },
});

export const assistant = defineAgent({
  name: "assistant",
  model: { provider: "openai", modelId: "gpt-5-mini" },
  mcp: { gmail: { enabled: true } },
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });
  const agent = manifest.resources.find(
    (entry): boolean => entry.kind === "agent",
  );
  const oauth = (
    agent?.config as { mcp: { gmail: { oauth: Record<string, unknown> } } }
  ).mcp.gmail.oauth;

  expect(Object.keys(oauth).sort()).toEqual([
    "clientId",
    "clientSecret",
    "refreshToken",
  ]);
  expect(collectEnvRefNames(manifest)).toEqual([
    "GMAIL_CLIENT_SECRET",
    "GMAIL_REFRESH_TOKEN",
  ]);
});

test("collectEnvRefNames returns nothing when no env refs are present", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent } from "${RESOURCES_MODULE}";

export const support = defineAgent({
  name: "support",
  model: { provider: "openai", modelId: "gpt-5-mini" },
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });

  expect(collectEnvRefNames(manifest)).toEqual([]);
});

test("compileProject works without a config file and infers project from cwd", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent } from "${RESOURCES_MODULE}";

export const support = defineAgent({
  name: "support",
  model: { provider: "openai", modelId: "gpt-5-mini" },
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });

  expect(manifest.project).toStartWith("broods-test-");
  expect(manifest.stage).toBe("development");
});

test("compileProject accepts explicit project override", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent } from "${RESOURCES_MODULE}";

export const support = defineAgent({
  name: "support",
  model: { provider: "openai", modelId: "gpt-5-mini" },
});
`,
  );

  const { manifest } = await compileProject({
    cwd: cwd,
    command: "dev",
    project: "docs-demo",
  });

  expect(manifest.project).toBe("docs-demo");
});

test("writeGeneratedFiles uses exported resource aliases for api property names", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent } from "${RESOURCES_MODULE}";

export const myAgent = defineAgent({
  name: "my-agent",
  model: { provider: "openai", modelId: "gpt-5-mini" },
});
`,
  );
  const { manifest, resourceAliases } = await compileProject({
    cwd: cwd,
    command: "dev",
  });

  await writeGeneratedFiles(
    manifest,
    {
      agents: { "my-agent": "agent_123" },
      workspaces: {},
      sandboxes: {},
      crons: {},
      skills: {},
      tools: {},
      hooks: {},
    },
    cwd,
    resourceAliases,
  );

  const api = await readFile(
    join(cwd, "broods", "_generated", "api.ts"),
    "utf8",
  );

  expect(api).toContain(
    'myAgent: { kind: "agent", name: "my-agent", id: ids.agents["my-agent"]',
  );
  expect(api).not.toContain('"my-agent": { kind: "agent"');
});

test.each(["paused", null])(
  "cron compilation preserves an explicit status %s for server validation",
  async (status): Promise<void> => {
    const cwd = await fixtureProject(
      "",
      `
import { defineAgent, defineCron } from "${RESOURCES_MODULE}";
export const agent = defineAgent({ name: "triage", model: { provider: "openai", modelId: "gpt-5-mini" } });
export const daily = defineCron({ name: "daily", agent: agent, input: "Triage.", scheduleExpression: "rate(1 day)", status: ${JSON.stringify(status)} });
`,
    );
    const { manifest } = await compileProject({ cwd: cwd, command: "dev" });
    expect(
      manifest.resources.find((resource): boolean => resource.kind === "cron")
        ?.config,
    ).toMatchObject({ status: status });
  },
);

test("writeGeneratedFiles keys non-agent resources by export alias under api.crons", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineWorkspace, defineCron } from "${RESOURCES_MODULE}";

export const cron = defineAgent({
  name: "cron-agent",
  model: { provider: "openai", modelId: "gpt-5-mini" },
});

export const myRepo = defineWorkspace({
  name: "my-repo",
  storage: { provider: "s3" },
});

export const oneMinuteCron = defineCron({
  name: "one-minute-cron-test",
  agent: cron,
  conversationKey: "cron:test",
  input: "Confirm the test ran.",
  scheduleExpression: "at(2030-01-01T00:00:00)",
  timezone: "UTC",
});
`,
  );
  const { manifest, resourceAliases } = await compileProject({
    cwd: cwd,
    command: "dev",
  });

  expect(
    manifest.resources.find((resource): boolean => resource.kind === "cron")
      ?.config,
  ).toMatchObject({ status: "active" });

  await writeGeneratedFiles(
    manifest,
    {
      agents: { "cron-agent": "agent_1" },
      workspaces: { "my-repo": "workspace_1" },
      sandboxes: {},
      crons: { "one-minute-cron-test": "cron_1" },
      skills: {},
      tools: {},
      hooks: {},
    },
    cwd,
    resourceAliases,
  );

  const api = await readFile(
    join(cwd, "broods", "_generated", "api.ts"),
    "utf8",
  );

  expect(api).toContain("crons: {");
  expect(api).toContain('oneMinuteCron: ids.crons["one-minute-cron-test"],');
  expect(api).toContain('myRepo: ids.workspaces["my-repo"],');
  expect(api).not.toContain("crons: ids.crons");
  expect(api).not.toContain('"one-minute-cron-test":');
  expect(api).toContain("sandboxes: {}");
});

test("compileProject loads project and stage from .env.local", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent } from "${RESOURCES_MODULE}";

export const support = defineAgent({
  name: "support",
  model: { provider: "openai", modelId: "gpt-5-mini" },
});
`,
  );
  await writeFile(
    join(cwd, ".env.local"),
    ["BROODS_PROJECT=env-file-project", "BROODS_STAGE=staging", ""].join("\n"),
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "deploy" });

  expect(manifest.project).toBe("env-file-project");
  expect(manifest.stage).toBe("staging");
});

test("compileProject defaults deploy to production without an override", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent } from "${RESOURCES_MODULE}";

export const support = defineAgent({
  name: "support",
  model: { provider: "openai", modelId: "gpt-5-mini" },
});
`,
  );
  const { manifest } = await compileProject({ cwd: cwd, command: "deploy" });

  expect(manifest.stage).toBe("production");
});

test("compileProject can ignore runtime env when deploy uses command defaults", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent } from "${RESOURCES_MODULE}";

export const support = defineAgent({
  name: "support",
  model: { provider: "openai", modelId: "gpt-5-mini" },
});
`,
  );
  await writeFile(
    join(cwd, ".env.local"),
    ["BROODS_STAGE=development", ""].join("\n"),
  );

  const { manifest } = await compileProject({
    cwd: cwd,
    command: "deploy",
    useRuntimeStage: false,
  });

  expect(manifest.stage).toBe("production");
});

test("compileProject maps workspace overrides, subagents, and skills", async (): Promise<void> => {
  const cwd = await fixtureProject(
    `
import { defineBroods } from "${RESOURCES_MODULE}";

export default defineBroods({ project: "typed-app" });
`,
    `
import { defineAgent, defineSkill, defineWorkspace, defineSandbox } from "${RESOURCES_MODULE}";

export const docs = defineSkill({
  name: "greeting-skill",
  path: "skills/greeting-skill",
});
export const repo = defineWorkspace({ name: "repo", storage: { provider: "s3" } });
export const readonly = defineWorkspace({ name: "readonly", storage: { provider: "s3" } });
export const runner = defineSandbox({ name: "runner", provider: "sandbox" });
export const helper = defineAgent({
  name: "helper",
  model: { provider: "openai", modelId: "gpt-5-mini" },
});
export const support = defineAgent({
  name: "support",
  agent: {
    system: [{
      role: "system",
      content: "Use the support policy.",
      providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
    }],
  },
  model: { provider: "openai", modelId: "gpt-5-mini" },
  sandboxes: [runner],
  workspaces: [repo, { workspace: readonly, sandbox: null }],
  skills: { enabled: true, allowed: [docs] },
  subagent: { enabled: true, allowed: [helper] },
});
`,
  );
  await mkdir(join(cwd, "broods", "skills", "greeting-skill"), {
    recursive: true,
  });
  await writeFile(
    join(cwd, "broods", "skills", "greeting-skill", "SKILL.md"),
    `---
name: greeting-skill
description: Says hello.
---

# Greeting
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });
  const support = manifest.resources.find(
    (resource): boolean =>
      resource.kind === "agent" && resource.name === "support",
  );
  const skill = manifest.resources.find(
    (resource): boolean =>
      resource.kind === "skill" && resource.name === "greeting-skill",
  );

  expect(support?.config).toMatchObject({
    agent: {
      system: [
        {
          role: "system",
          content: "Use the support policy.",
          providerOptions: {
            anthropic: { cacheControl: { type: "ephemeral" } },
          },
        },
      ],
    },
    sandboxes: ["runner"],
    workspaces: [
      { name: "repo", workspaceId: "repo" },
      { name: "readonly", workspaceId: "readonly", sandbox: null },
    ],
    skills: { enabled: true, allowed: ["greeting-skill"] },
    subagent: { enabled: true, allowed: ["helper"] },
  });
  expect(skill?.config).toMatchObject({
    source: "files",
    path: "skills/greeting-skill",
    files: [
      expect.objectContaining({
        path: "SKILL.md",
        contentBase64: expect.any(String),
      }),
    ],
  });
});

test("compileProject maps policy resources and agent policy refs", async (): Promise<void> => {
  const cwd = await fixtureProject(
    `
import { defineBroods } from "${RESOURCES_MODULE}";

export default defineBroods({ project: "typed-app" });
`,
    `
import { defineAgent, definePolicy } from "${RESOURCES_MODULE}";

export const filesystemPolicy = definePolicy({
  name: "filesystem-guard",
  description: "Restricts workspace writes.",
  rules: [
    { id: "allow-read", effect: "allow", actions: ["workspace.read"] },
    {
      id: "deny-secrets",
      effect: "deny",
      actions: ["workspace.write"],
      resources: { filePaths: ["/workspace/secrets"] },
    },
  ],
});

export const support = defineAgent({
  name: "support",
  model: { provider: "openai", modelId: "gpt-5-mini" },
  policies: [filesystemPolicy],
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });
  const policy = manifest.resources.find(
    (resource): boolean =>
      resource.kind === "policy" && resource.name === "filesystem-guard",
  );
  const agent = manifest.resources.find(
    (resource): boolean =>
      resource.kind === "agent" && resource.name === "support",
  );

  expect(policy?.description).toBe("Restricts workspace writes.");
  expect(policy?.config).toMatchObject({
    version: 1,
    rules: [
      { id: "allow-read", effect: "allow", actions: ["workspace.read"] },
      {
        id: "deny-secrets",
        effect: "deny",
        actions: ["workspace.write"],
        resources: { filePaths: ["/workspace/secrets"] },
      },
    ],
  });
  expect(agent?.config).toMatchObject({ policies: ["filesystem-guard"] });
});

test("compileProject drops empty agent policy config", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent } from "${RESOURCES_MODULE}";

export const support = defineAgent({
  name: "support",
  model: { provider: "openai", modelId: "gpt-5-mini" },
  policies: [],
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });
  const agent = manifest.resources.find(
    (resource): boolean =>
      resource.kind === "agent" && resource.name === "support",
  );

  expect(agent?.config).not.toHaveProperty("policy");
});

test("compileProject rejects unknown agent policy config keys", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent } from "${RESOURCES_MODULE}";

export const support = defineAgent({
  name: "support",
  model: { provider: "openai", modelId: "gpt-5-mini" },
  policy: { policyIds: ["filesystem-guard"] },
});
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    'Agent "support" has an unknown config key "policy". Did you mean "policies"?',
  );
});

test("compileProject rejects skill paths outside broods project root", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineSkill } from "${RESOURCES_MODULE}";

export const escapedSkill = defineSkill({
  name: "escaped-skill",
  path: "../outside-skill",
});
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    "must stay inside broods/",
  );
});

test("compileProject skips hidden and secret-looking files from skill bundles", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineSkill } from "${RESOURCES_MODULE}";

export const docs = defineSkill({
  name: "safe-skill",
  path: "skills/safe-skill",
});
`,
  );
  const skillRoot = join(cwd, "broods", "skills", "safe-skill");
  await mkdir(join(skillRoot, ".cache"), { recursive: true });
  await writeFile(join(skillRoot, "SKILL.md"), "# Safe\n");
  await writeFile(join(skillRoot, "notes.txt"), "ok\n");
  await writeFile(join(skillRoot, ".env"), "TOKEN=secret\n");
  await writeFile(join(skillRoot, ".cache", "payload.txt"), "secret\n");
  await writeFile(join(skillRoot, "private.pem"), "secret\n");

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });
  const skill = manifest.resources.find(
    (resource): boolean =>
      resource.kind === "skill" && resource.name === "safe-skill",
  );
  const files = (
    (skill?.config as Record<string, unknown>).files as Array<{ path: string }>
  ).map((file): string => file.path);

  expect(files.sort()).toEqual(["SKILL.md", "notes.txt"].sort());
});

test("compileProject applies the server's skill limits: 5 MiB per file, no file count cap", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineSkill } from "${RESOURCES_MODULE}";

export const docs = defineSkill({
  name: "big-skill",
  path: "skills/big-skill",
});
`,
  );
  const skillRoot = join(cwd, "broods", "skills", "big-skill");
  await mkdir(skillRoot, { recursive: true });
  await writeFile(join(skillRoot, "SKILL.md"), "# Big\n");
  for (let index = 0; index < 250; index++)
    await writeFile(join(skillRoot, `note-${index}.txt`), "ok\n");

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });
  const skill = manifest.resources.find(
    (resource): boolean => resource.kind === "skill",
  );
  expect((skill?.config as SkillManifestConfig).files).toHaveLength(251);

  await writeFile(join(skillRoot, "data.txt"), "x".repeat(5 * 1024 * 1024 + 1));
  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    "Skill bundle file data.txt is too large",
  );
});

test("compileProject sends skills past the inline budget and refuses one over 30 MiB", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineSkill } from "${RESOURCES_MODULE}";

export const first = defineSkill({ name: "first", path: "skills/first" });
export const second = defineSkill({ name: "second", path: "skills/second" });
`,
  );
  const mib = 1024 * 1024;
  for (const name of ["first", "second"]) {
    const root = join(cwd, "broods", "skills", name);
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "SKILL.md"), `# ${name}\n`);
    await writeFile(join(root, "a.txt"), "x".repeat(3 * mib));
  }
  await compileProject({ cwd: cwd, command: "dev" });

  for (const part of ["b", "c", "d", "e", "f", "g", "h"]) {
    await writeFile(
      join(cwd, "broods", "skills", "first", `${part}.txt`),
      "x".repeat(4 * mib),
    );
  }
  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    /Skill bundle at .*first is too large \(over \d+ bytes, max 31457280\)/,
  );
});

test("diffManifests reports create, update, and delete operations", (): void => {
  const local = {
    version: 1 as const,
    project: "app",
    stage: "dev",
    resources: [
      { kind: "agent" as const, name: "new", config: { a: 1 } },
      { kind: "workspace" as const, name: "changed", config: { a: 2 } },
    ],
  };
  const remote = {
    version: 1 as const,
    project: "app",
    stage: "dev",
    resources: [
      { kind: "workspace" as const, name: "changed", config: { a: 1 } },
      { kind: "sandbox" as const, name: "old", config: { provider: "lambda" } },
    ],
  };

  expect(diffManifests(local, remote)).toEqual([
    { operation: "create", kind: "agent", name: "new" },
    { operation: "update", kind: "workspace", name: "changed" },
    { operation: "delete", kind: "sandbox", name: "old" },
  ]);
});

test("diffManifests reports a pure resource rename without delete prompt noise", (): void => {
  const local = {
    version: 1 as const,
    project: "app",
    stage: "dev",
    resources: [
      {
        kind: "agent" as const,
        name: "async-search",
        config: { model: { provider: "google", modelId: "gemma" } },
      },
    ],
  };
  const remote = {
    version: 1 as const,
    project: "app",
    stage: "dev",
    resources: [
      {
        kind: "agent" as const,
        name: "async-search-assistant",
        config: { model: { provider: "google", modelId: "gemma" } },
      },
    ],
  };

  expect(diffManifests(local, remote)).toEqual([
    {
      operation: "rename",
      kind: "agent",
      previousName: "async-search-assistant",
      name: "async-search",
    },
  ]);
});

test("diffManifests treats env refs and remote placeholders as equal", (): void => {
  const local = {
    version: 1 as const,
    project: "app",
    stage: "dev",
    resources: [
      {
        kind: "agent" as const,
        name: "support",
        config: {
          provider: {
            openai: {
              apiKey: { __beeblastEnv: true, name: "OPENAI_API_KEY" },
            },
          },
        },
      },
    ],
  };
  const remote = {
    version: 1 as const,
    project: "app",
    stage: "dev",
    resources: [
      {
        kind: "agent" as const,
        name: "support",
        config: {
          provider: {
            openai: {
              apiKey: "${OPENAI_API_KEY}",
            },
          },
        },
      },
    ],
  };

  expect(diffManifests(local, remote)).toEqual([]);
});

test("diffManifests compares hosted MCP and hook bundles by digest, not bytes", (): void => {
  const manifest = (
    kind: "mcp" | "hook",
    config: Record<string, unknown>,
  ): Parameters<typeof diffManifests>[0] => ({
    version: 1,
    project: "app",
    stage: "dev",
    resources: [{ kind: kind, name: "small", config: config }],
  });
  const local = manifest("mcp", {
    transport: "hosted",
    bundle: "export default {}",
    sha256: "ab",
  });

  // Small bundles are stored without their bytes, large ones as a storage id.
  expect(
    diffManifests(
      local,
      manifest("mcp", { transport: "hosted", sha256: "ab" }),
    ),
  ).toEqual([]);
  expect(
    diffManifests(
      local,
      manifest("mcp", {
        transport: "hosted",
        bundleStorageId: "kg2",
        sha256: "ab",
      }),
    ),
  ).toEqual([]);
  expect(
    diffManifests(
      local,
      manifest("mcp", { transport: "hosted", sha256: "cd" }),
    ),
  ).toEqual([{ operation: "update", kind: "mcp", name: "small" }]);
  expect(
    diffManifests(
      manifest("hook", { events: [], bundle: "b2", sha256: "cd" }),
      manifest("hook", { events: [], sha256: "ab" }),
    ),
  ).toEqual([{ operation: "update", kind: "hook", name: "small" }]);
});

test("writeGeneratedFiles creates Convex-style typed resource references", async (): Promise<void> => {
  const cwd = await fixtureProject();
  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });

  await writeGeneratedFiles(
    manifest,
    {
      agents: { support: "agent_123" },
      workspaces: { repo: "workspace_123" },
      sandboxes: {},
      crons: {},
      skills: {},
      tools: {},
      hooks: {},
    },
    cwd,
  );

  const api = await readFile(
    join(cwd, "broods", "_generated", "api.ts"),
    "utf8",
  );
  const ids = await readFile(
    join(cwd, "broods", "_generated", "ids.ts"),
    "utf8",
  );
  const dataModel = await readFile(
    join(cwd, "broods", "_generated", "dataModel.ts"),
    "utf8",
  );

  expect(api).toContain('import type { ResourceApi } from "broods";');
  expect(api).toContain("export const api = resourceApi({");
  expect(api).toContain(
    "function resourceApi<T extends ResourceApi>(resources: T): T {",
  );
  expect(api).toContain(
    'support: { kind: "agent", name: "support", id: ids.agents["support"], project: "typed-app", stage: "development" }',
  );
  expect(ids).toContain('"support": "agent_123"');
  expect(dataModel).toContain("AgentReference");
  expect(api).not.toContain("new BroodsClient");
  await expect(
    readFile(join(cwd, "broods", "_generated", "client.ts"), "utf8"),
  ).rejects.toThrow();
});

test("writeGeneratedFiles emits typed channel references with authoritative webhook paths", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineGitHubConnection, env } from "${RESOURCES_MODULE}";
export const github = defineGitHubConnection({ allowedChannelIds: ["*"], appId: env("APP_ID"), privateKey: env("KEY"), webhookSecret: env("SECRET") });
export const support = defineAgent({ name: "support", connections: [github] });
`,
  );
  const { manifest, resourceAliases, channels } = await compileProject({
    cwd: cwd,
    command: "dev",
  });
  await writeGeneratedFiles(
    manifest,
    {
      agents: { support: "agent/123" },
      workspaces: {},
      sandboxes: {},
      crons: {},
      skills: {},
      tools: {},
      hooks: {},
    },
    cwd,
    resourceAliases,
    {
      accountId: "account/123",
      endpointId: "endpoint-1",
      projectSlug: "typed-app",
      stageSlug: "development",
    },
    channels,
  );

  const api = await readFile(
    join(cwd, "broods", "_generated", "api.ts"),
    "utf8",
  );
  expect(api).toContain('github: { kind: "channel", type: "github"');
  expect(api).toContain('webhookPath: "/v1/webhooks/account%2F123/github"');
  // client.ts and websocket.ts build the scoped invoke URL from this field.
  expect(api).toContain('stageSlug: "development"');
});

test("writeGeneratedFiles marks the webhook path of a stage that is not production", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineGitHubConnection, env } from "${RESOURCES_MODULE}";
export const github = defineGitHubConnection({ allowedChannelIds: ["*"], appId: env("APP_ID"), privateKey: env("KEY"), webhookSecret: env("SECRET") });
export const support = defineAgent({ name: "support", connections: [github] });
`,
  );
  const { manifest, resourceAliases, channels } = await compileProject({
    cwd: cwd,
    command: "dev",
  });
  await writeGeneratedFiles(
    manifest,
    {
      agents: { support: "agent/123" },
      workspaces: {},
      sandboxes: {},
      crons: {},
      skills: {},
      tools: {},
      hooks: {},
    },
    cwd,
    resourceAliases,
    {
      accountId: "account/123",
      endpointId: "stage-abcd1234",
      projectSlug: "typed-app",
      stageSlug: "na-test",
      stageKind: "development",
    },
    channels,
  );

  const api = await readFile(
    join(cwd, "broods", "_generated", "api.ts"),
    "utf8",
  );
  expect(api).toContain(
    'webhookPath: "/v1/webhooks/account%2F123/dev/stage-abcd1234/github"',
  );
});

test("writeGeneratedFiles only exposes ids for locally declared resources", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent } from "${RESOURCES_MODULE}";

export const myAgent = defineAgent({
  name: "my-agent",
  model: { provider: "openai", modelId: "gpt-5-mini" },
});
`,
  );
  const { manifest, resourceAliases } = await compileProject({
    cwd: cwd,
    command: "dev",
  });

  await writeGeneratedFiles(
    manifest,
    {
      agents: { "my-agent": "agent_1", "remote-only": "agent_2" },
      workspaces: { "remote-workspace": "workspace_1" },
      sandboxes: {},
      crons: {},
      skills: {},
      tools: {},
      hooks: {},
    },
    cwd,
    resourceAliases,
  );

  const api = await readFile(
    join(cwd, "broods", "_generated", "api.ts"),
    "utf8",
  );
  const ids = await readFile(
    join(cwd, "broods", "_generated", "ids.ts"),
    "utf8",
  );

  expect(api).toContain("myAgent");
  expect(api).not.toContain("remote-only");
  expect(ids).toContain('"my-agent": "agent_1"');
  expect(ids).not.toContain("remote-only");
  expect(ids).not.toContain("remote-workspace");
});

test("runtime config loads .env.local without manual client wiring", async (): Promise<void> => {
  const cwd = await mkdtemp(join(tmpdir(), "broods-env-test-"));
  tempDirs.push(cwd);
  await writeFile(
    join(cwd, ".env.local"),
    [
      "BROODS_DASHBOARD_URL=https://dashboard.dev.broods.app",
      // Pin baseUrl too, or it falls back to stored auth only logged-in dev machines have.
      "BROODS_BASE_URL=https://gateway.dev.broods.app",
      "BROODS_TOKEN=bcli_test",
      "BROODS_PROJECT=sandbox-stateless",
      "BROODS_STAGE=development",
      "",
    ].join("\n"),
  );

  const config = loadBroodsRuntimeConfig(cwd);

  expect(config).toEqual({
    dashboardUrl: "https://dashboard.dev.broods.app",
    baseUrl: "https://gateway.dev.broods.app",
    token: "bcli_test",
    project: "sandbox-stateless",
    stage: "development",
  });
});

test("compileProject lowers a channel onto its connection, agents and policy", async (): Promise<void> => {
  const cwd = await fixtureProject(
    undefined,
    `
import { defineAgent, definePolicy, defineSlackChannel, defineSlackConnection, env } from "${RESOURCES_MODULE}";

export const opsOnly = definePolicy({
  name: "ops-only",
  rules: [{ id: "r1", effect: "deny", actions: ["agent.invoke"] }],
});

export const slackApp = defineSlackConnection({
  allowedChannelIds: ["*"],
  botToken: env("SLACK_BOT_TOKEN"),
  signingSecret: env("SLACK_SIGNING_SECRET"),
});

export const desk = defineAgent({
  name: "desk",
  model: { provider: "openai", modelId: "gpt-5-mini" },
  connections: [slackApp],
});

export const scribe = defineAgent({
  name: "scribe",
  model: { provider: "openai", modelId: "gpt-5-mini" },
});

export const productEng = defineSlackChannel({
  name: "product-eng",
  connection: slackApp,
  channelId: "C042PRODENG",
  teamId: "T09BEEBLAST",
  agents: [desk, { agent: scribe, reply: false }],
  policies: [opsOnly],
  instructions: "Escalate billing to #finance.",
  threadPolicy: "always-thread",
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });
  const record = manifest.resources.find(
    (resource): boolean => resource.kind === "channelRecord",
  );

  expect(record?.name).toBe("product-eng");
  // `platform` comes off the connection and the credentials never follow it.
  expect(record?.config).toEqual({
    platform: "slack",
    externalId: "C042PRODENG",
    workspaceRef: "T09BEEBLAST",
    agents: ["desk", { agent: "scribe", reply: false }],
    policies: ["ops-only"],
    instructions: "Escalate billing to #finance.",
    threadPolicy: "always-thread",
  });
});

test("compileProject fans a channel id list out to one record per id", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineZaloChannel, defineZaloConnection, env } from "${RESOURCES_MODULE}";

export const zalo = defineZaloConnection({
  botToken: env("ZALO_BOT_TOKEN"),
  webhookSecret: env("ZALO_WEBHOOK_SECRET"),
});

export const staff = defineAgent({ name: "staff", connections: [zalo] });

export const internal = defineZaloChannel({
  name: "lamy-internal",
  connection: zalo,
  chatId: ["7788", "7789", "7790"],
  denyTools: ["web_search"],
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });
  const records = manifest.resources.filter(
    (resource): boolean => resource.kind === "channelRecord",
  );

  expect(records.map((record): string => record.name)).toEqual([
    "lamy-internal-7788",
    "lamy-internal-7789",
    "lamy-internal-7790",
  ]);
  expect(records.map((record): unknown => record.config)).toEqual([
    { platform: "zalo", externalId: "7788", denyTools: ["web_search"] },
    { platform: "zalo", externalId: "7789", denyTools: ["web_search"] },
    { platform: "zalo", externalId: "7790", denyTools: ["web_search"] },
  ]);
  // Miss one id and the bot answers in one room of three, with no error anywhere.
  const agent = manifest.resources.find(
    (resource): boolean =>
      resource.kind === "agent" && resource.name === "staff",
  );
  expect(agent?.config).toMatchObject({
    channels: { zalo: { allowedChannelIds: ["7788", "7789", "7790"] } },
  });
});

test("defineNotionChannel refuses a page id that is not 32 hex digits", (): void => {
  const notion = defineNotionConnection({ token: env("NOTION_TOKEN") });

  expect(
    defineNotionChannel({
      name: "roadmap",
      connection: notion,
      pageId: "1f2e3d4c-0000-4000-8000-00000000000a",
    }).config.externalId,
  ).toBe("1f2e3d4c-0000-4000-8000-00000000000a");
  expect((): unknown =>
    defineNotionChannel({
      name: "roadmap",
      connection: notion,
      pageId: "my-page",
    }),
  ).toThrow('Notion pageId "my-page" must be the page\'s 32 hex digits');
});

test("defineNotionChannel stores a page id copied from a URL in the API's hyphenated form", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineNotionChannel, defineNotionConnection, env } from "${RESOURCES_MODULE}";

export const notion = defineNotionConnection({ token: env("NOTION_TOKEN") });

export const docs = defineAgent({ name: "docs", connections: [notion] });

export const roadmap = defineNotionChannel({
  name: "roadmap",
  connection: notion,
  pageId: "1F2E3D4C00004000800000000000000A",
});
`,
  );

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });
  const record = manifest.resources.find(
    (resource): boolean => resource.kind === "channelRecord",
  );

  expect(record?.config).toMatchObject({
    platform: "notion",
    externalId: "1f2e3d4c-0000-4000-8000-00000000000a",
  });
});

test("compileProject leaves a single chat id as one record under its own name", async (): Promise<void> => {
  const cwd = await fixtureProject("", zaloChannelSource(`chatId: "7788"`));

  const { manifest } = await compileProject({ cwd: cwd, command: "dev" });
  const records = manifest.resources.filter(
    (resource): boolean => resource.kind === "channelRecord",
  );

  expect(records.map((record): string => record.name)).toEqual([
    "lamy-internal",
  ]);
  expect(records[0]?.config).toMatchObject({ externalId: "7788" });
});

test("compileProject rejects an unusable channel id list", async (): Promise<void> => {
  const empty = await fixtureProject("", zaloChannelSource("chatId: []"));
  await expect(compileProject({ cwd: empty, command: "dev" })).rejects.toThrow(
    'Channel "lamy-internal" externalId must not be an empty array',
  );

  const repeated = await fixtureProject(
    "",
    zaloChannelSource(`chatId: ["7788", "7788"]`),
  );
  await expect(
    compileProject({ cwd: repeated, command: "dev" }),
  ).rejects.toThrow('Channel "lamy-internal" externalId lists 7788 twice');
});

test("compileProject rejects a wildcard as a channel id", async (): Promise<void> => {
  // "*" never matches a room yet opens the connection's reach: the bot answers everywhere.
  const bare = await fixtureProject("", zaloChannelSource(`chatId: "*"`));
  await expect(compileProject({ cwd: bare, command: "dev" })).rejects.toThrow(
    'Channel "lamy-internal" cannot use "*" as its id',
  );

  const inList = await fixtureProject(
    "",
    zaloChannelSource(`chatId: ["7788", "*"]`),
  );
  await expect(compileProject({ cwd: inList, command: "dev" })).rejects.toThrow(
    'Channel "lamy-internal" cannot use "*" as its id',
  );
});

test("compileProject rejects a fanned-out name that collides with another channel", async (): Promise<void> => {
  const cwd = await fixtureProject(
    "",
    `
import { defineAgent, defineZaloChannel, defineZaloConnection, env } from "${RESOURCES_MODULE}";

export const zalo = defineZaloConnection({
  botToken: env("ZALO_BOT_TOKEN"),
  webhookSecret: env("ZALO_WEBHOOK_SECRET"),
});

export const staff = defineAgent({ name: "staff", connections: [zalo] });

export const internal = defineZaloChannel({
  name: "lamy-internal",
  connection: zalo,
  chatId: ["7788", "7789"],
});

export const clash = defineZaloChannel({
  name: "lamy-internal-7788",
  connection: zalo,
  chatId: "9999",
});
`,
  );

  await expect(compileProject({ cwd: cwd, command: "dev" })).rejects.toThrow(
    "Duplicate resource: channelRecord:lamy-internal-7788",
  );
});

function zaloChannelSource(chatId: string): string {
  return `
import { defineAgent, defineZaloChannel, defineZaloConnection, env } from "${RESOURCES_MODULE}";

export const zalo = defineZaloConnection({
  botToken: env("ZALO_BOT_TOKEN"),
  webhookSecret: env("ZALO_WEBHOOK_SECRET"),
});

export const staff = defineAgent({ name: "staff", connections: [zalo] });

export const internal = defineZaloChannel({
  name: "lamy-internal",
  connection: zalo,
  ${chatId},
});
`;
}

async function fixtureProject(
  configSource?: string,
  resourcesSource?: string,
): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "broods-test-"));
  tempDirs.push(cwd);
  const projectDir = join(cwd, "broods");
  await mkdir(projectDir, { recursive: true });
  await writeFile(
    join(projectDir, "broods.config.ts"),
    configSource ??
      `
import { defineBroods } from "${RESOURCES_MODULE}";

export default defineBroods({
  project: "typed-app",
  stages: { dev: "development", deploy: "production" },
});
`,
  );
  await writeFile(
    join(projectDir, "agents.ts"),
    resourcesSource ??
      `
import { defineAgent, defineWorkspace, env } from "${RESOURCES_MODULE}";

export const repo = defineWorkspace({
  name: "repo",
  storage: { provider: "s3" },
});

export const support = defineAgent({
  name: "support",
  provider: {
    openai: { apiKey: env("OPENAI_API_KEY") },
  },
  model: {
    provider: "openai",
    modelId: "gpt-5-mini",
  },
  workspaces: [repo],
});
`,
  );

  return cwd;
}

test("defineGmailChannel refuses a mailbox its connection does not read", (): void => {
  const gmail = defineGmailConnection({
    clientId: "client",
    clientSecret: env("GMAIL_CLIENT_SECRET"),
    refreshToken: env("GMAIL_REFRESH_TOKEN"),
    mailbox: "Agent@example.com",
    serviceAccountEmail: "push@project.iam.gserviceaccount.com",
    subscription: "projects/p/subscriptions/gmail",
    topicName: "projects/p/topics/gmail",
    allowedUserIds: ["*"],
  });

  expect(
    defineGmailChannel({
      name: "inbox",
      connection: gmail,
      mailbox: "agent@example.com",
    }).name,
  ).toBe("inbox");
  expect((): unknown =>
    defineGmailChannel({
      name: "other",
      connection: gmail,
      mailbox: "other@example.com",
    }),
  ).toThrow(
    'Channel "other" mailbox "other@example.com" is not its connection\'s mailbox',
  );
});

test("a 1:1 channel record is tied to a number or bot only when it names one", (): void => {
  const whatsapp = defineWhatsAppConnection({
    accessToken: env("WA_TOKEN"),
    appSecret: env("WA_SECRET"),
    phoneNumberId: "106540352242922",
    verifyToken: env("WA_VERIFY"),
  });
  const twilio = defineTwilioConnection({
    accountSid: env("TWILIO_SID"),
    authToken: env("TWILIO_TOKEN"),
    phoneNumber: "+15550001111",
  });
  const telegram = defineTelegramConnection({
    botToken: env("TG_TOKEN"),
    webhookSecret: env("TG_SECRET"),
  });

  expect(
    defineWhatsAppChannel({ name: "wa", connection: whatsapp, waId: "1555" })
      .config.workspaceRef,
  ).toBeUndefined();
  expect(
    defineTwilioChannel({ name: "sms", connection: twilio, from: "+1555" })
      .config.workspaceRef,
  ).toBeUndefined();
  expect(
    defineWhatsAppChannel({
      name: "wa",
      connection: whatsapp,
      waId: "1555",
      phoneNumberId: "106540352242922",
    }).config.workspaceRef,
  ).toBe("106540352242922");
  expect(
    defineTwilioChannel({
      name: "sms",
      connection: twilio,
      from: "+1555",
      phoneNumber: "+15550001111",
    }).config.workspaceRef,
  ).toBe("+15550001111");
  expect(
    defineTelegramChannel({
      name: "tg",
      connection: telegram,
      chatId: "123",
      botId: "5550001",
    }).config.workspaceRef,
  ).toBe("5550001");
});

test("a channel tie written as a ${NAME} placeholder is refused, since records match as stored", (): void => {
  const telegram = defineTelegramConnection({
    botToken: env("TG_TOKEN"),
    webhookSecret: env("TG_SECRET"),
  });

  expect((): ChannelResource<"tg"> =>
    defineTelegramChannel({
      name: "tg",
      connection: telegram,
      chatId: "123",
      botId: "${TG_BOT_ID}",
    }),
  ).toThrow('Channel "tg" must name its team, guild, number or bot literally');
});
