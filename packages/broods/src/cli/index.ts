#!/usr/bin/env node

import {
  chmod,
  lstat,
  mkdir,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import module from "node:module";
import { basename, join, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { stripVTControlCharacters } from "node:util";
import {
  collectEnvRefNames,
  compileProject,
  outlineProject,
  type CompiledProject,
  type CompileOptions,
  type ManifestOutline,
  type ProjectOutline,
} from "../manifest.ts";
import type {
  CliManifest,
  CliPruneTarget,
  DeploymentRegion,
} from "../contracts.ts";
import {
  GENERATED_DIR,
  PROJECT_DIR,
  gatewayUrlForDashboard,
  readStoredAuth,
  readStoredLogin,
  rememberMachineTarget,
  removeStoredAuth,
  stripTrailingSlash,
  writePrivateFile,
  writeStoredAuth,
  type StoredAuthConfig,
} from "../config.ts";
import { writeGeneratedFiles } from "../codegen.ts";
import { USER_TOKEN_SECRET_ENV } from "../user-token.ts";
import { keyHint } from "../../../convex/model/accountSecrets.ts";
import {
  DEPLOYMENT_REGIONS,
  LIVE_DEPLOYMENT_REGIONS,
} from "../../../convex/cli/types.ts";
import { USER_TOKEN_SECRET_PREFIX } from "../../../convex/model/userToken.ts";
import {
  type CliOnboardingContext,
  type CliOnboardingOrg,
  type CliOnboardingProject,
  type CliGitHubLink,
  type CliGitHubStatus,
  type CliProject,
  type CliStage,
  type CliStageSession,
  cliFetch,
  type DiffEntry,
  diffManifests,
  BroodsSyncClient,
  ManifestConflictError,
  type RemoteManifestResponse,
  RouteNotMountedError,
} from "../sync.ts";
import { readStageSource } from "../source.ts";
import { readDeployInfo } from "./git.ts";
import type { StageSource } from "../../../convex/model/stageSource.ts";
import {
  BroodsClient,
  DEFAULT_CORE_BASE_URL,
  type AgentReference,
} from "../client.ts";
import {
  findProjectRoot,
  isShellOwnedEnv,
  loadBroodsRuntimeConfig,
  parseEnv as parseDotenv,
} from "../runtime-config.ts";
import {
  fetchObservabilityTrace,
  revealObservabilityTrace,
  StageSessionRefusedError,
  subscribeObservabilityLogs,
  withoutSealedFields,
  type ObservabilityClientOptions,
} from "../observability-client.ts";
import {
  isSandboxLogId,
  isTraceId,
  MAX_OBSERVABILITY_BACKFILL,
  type LogLevel,
  type ObservabilityLogEntry,
  type SandboxLogData,
  type ObservabilitySpanRow,
} from "../observability-contracts.ts";
import {
  BroodsAccountApiError,
  BroodsAccountClient,
  type ResourceAmounts,
  type ResourceUsageOptions,
  type UsageResource,
} from "../account.ts";
import { errorEnvelope } from "../api-error.ts";
import {
  CONNECTION_TYPES,
  CONNECTION_TYPE_NAMES,
  isConnectionType,
} from "../../../convex/model/connections.ts";
import { connectInBrowser } from "./connect.ts";
import { collectSourceFiles, watchSource } from "./dev-watch.ts";
import {
  DEFAULT_DASHBOARD_URL,
  GLOBAL_OPTIONS,
  hasFlag,
  loginWithBrowser,
  optionNames,
  optionValue,
  positionalArgs,
  promptConfirm,
  promptSecret,
  promptSelect,
  promptSelectOrText,
  promptText,
  openBrowser,
  requireAuth,
  requireAuthOrLogin,
  resolveProjectStage,
} from "./utils.ts";
import {
  formatChoiceRow,
  formatContext,
  formatNext,
  formatTarget,
  formatDuration,
  formatHandChanges,
  formatWarning,
  formatDeploys,
  printDeploymentTarget,
  printDiffEntries,
  printEnvSync,
  printError,
  printReadyLine,
  printSuccess,
  printWarning,
  silenceNotices,
  traceRequests,
  type FormatOptions,
  type HelpContext,
} from "./output.ts";
import {
  KEYS_HELP,
  KEYS_VERBS,
  accountAuth,
  accountClient,
  keysCommand,
} from "./account.ts";
import {
  COMPLETION_HELP,
  COMPLETION_SHELLS,
  completionScript,
} from "./completion.ts";
import { SANDBOX_HELP, SANDBOX_VERBS, sandboxCommand } from "./sandbox.ts";
import {
  UPDATE_HELP,
  UPDATE_VERBS,
  scheduleAutoUpdate,
  updateCommand,
  warnOnOutdatedCli,
} from "./update.ts";
import {
  WORKSPACE_HELP,
  WORKSPACE_VERBS,
  workspaceCommand,
} from "./workspace.ts";
import packageJson from "../../package.json" with { type: "json" };
import agentSkillText from "../../skills/broods/SKILL.md" with { type: "text" };
import agentSkillOnboardText from "../../skills/broods/scripts/onboard.sh" with { type: "text" };

const VERSION = packageJson.version;
const RUN_ID_PATTERN = /^run_[0-9a-f]{32}$/;
const AGENT_SKILL_DIR = join(".agents", "skills", "broods");
const DEV_SYNC_ATTEMPTS = 3;
const DEFAULT_SERVICE_REGION = "eu-west-1";
const SERVICE_REGIONS: ReadonlyArray<{
  region: DeploymentRegion;
  label: string;
}> = [
  { region: "eu-west-1", label: "eu-west-1 (Ireland)" },
  { region: "us-east-1", label: "us-east-1 (US East)" },
  { region: "ap-southeast-1", label: "ap-southeast-1 (Singapore)" },
];

const USAGE_RESOURCES: UsageResource[] = [
  "sandbox",
  "mcp",
  "storage",
  "egress",
  "ingress",
];

const COMMAND_GROUPS = `Commands
  Develop   dev  diff  run  logs  stream
  Ship      deploy  deploys  env  stage  github
  Resources workspace  sandbox
  Inspect   agent  dreams  runs  trace  audit  usage  whoami
  Account   login  logout  connect  disconnect  org  project  keys
  Tools     init  machine  mcp  update  completion`;
// Verbs shell completion offers after each command; the rest take free arguments.
const COMMAND_VERBS: Record<string, readonly string[]> = {
  agent: ["list", "get"],
  completion: COMPLETION_SHELLS,
  dreams: ["list", "start", "undo"],
  env: ["set", "get", "list", "rm", "sync"],
  github: ["status", "repos", "link", "unlink", "connect"],
  keys: KEYS_VERBS,
  machine: [
    "setup",
    "status",
    "start",
    "stop",
    "no-sleep",
    "uninstall",
    "agents",
  ],
  org: ["list", "use", "create"],
  project: ["list", "delete"],
  runs: ["stop"],
  sandbox: SANDBOX_VERBS,
  stage: ["list", "use", "create", "delete"],
  update: UPDATE_VERBS,
  workspace: WORKSPACE_VERBS,
};
const GLOBAL_FLAGS = new Set(["--quiet", "--verbose"]);

// Help inside an error goes to stderr, so it stays plain rather than guess that stream's TTY.
const HELP_STDOUT: FormatOptions = { stream: "stdout" };
const HELP_PLAIN: FormatOptions = { color: false };

const STAGE_SCOPED_COMMANDS = new Set([
  "agent",
  "deploy",
  "deploys",
  "dev",
  "diff",
  "dreams",
  "env",
  "keys",
  "logs",
  "machine",
  "run",
  "runs",
  "sandbox",
  "stage",
  "stream",
  "trace",
  "usage",
]);

const COMMAND_HELP: Record<string, string> = {
  agent: `Usage: broods agent <list|get> [name]

Subcommands:
  list                 List the agents your code declares and their deploy status
  get <name>           Show an agent's model, sandboxes, workspaces, tools and channels

${GLOBAL_OPTIONS}`,
  completion: COMPLETION_HELP,
  connect: `Usage: broods connect [type]

Signs an external account in through the browser and keeps it on your
deployment, so agents act through it. Without a type, lists the account's
connections. Uses the account key in BROODS_ACCOUNT_SECRET when set, otherwise
your broods login.

Types:
${CONNECTION_TYPE_NAMES.map((type): string => `  ${type.padEnd(11)} ${CONNECTION_TYPES[type].description}`).join("\n")}

${GLOBAL_OPTIONS}`,
  deploy: `Usage: broods deploy [options]

Syncs Production once and writes BROODS_API_KEY to .env.local, plus
BROODS_USER_TOKEN_SECRET when the stage has no signing secret yet. With CI
set it writes neither. Ignores BROODS_STAGE by design. Pass --stage to deploy
anywhere else.

Options:
  --prune               Allow deploy to delete undeclared remote resources
  --overwrite           Deploy even though the stage was changed by hand since
                        the last deploy. Code wins for what code owns; things
                        made by hand are left alone.
  --rotate-key          Mint a fresh runtime key and write it to .env.local
  --region <region>     Production's region, pinned by its first deploy
                        (default: ${DEFAULT_SERVICE_REGION})

${GLOBAL_OPTIONS}`,
  deploys: `Usage: broods deploys [--json] [options]

Lists the deploys of the stage \`broods deploy\` targets, newest first: when,
who, from where (laptop, CI or Apply), the commit, and what each one changed.
A commit marked + had uncommitted changes. \`broods dev\` syncs are not listed.

Options:
  --json                Print the list as JSON

${GLOBAL_OPTIONS}`,
  dev: `Usage: broods dev [--once] [options]

Watches broods/, syncs the current stage (BROODS_STAGE, default Development)
and live-tails agent logs. Confirms before deleting, and auto-pushes
env("NAME") values from .env.local.

Options:
  --once                Sync a single time and exit (no watch, no log stream)
  --level <lvl>         Minimum level for the log tail DEBUG|INFO|WARN|ERROR (default: WARN)
  --all                 Tail INFO and up (DEBUG is dashboard-only)
  --region <region>     Service region for a new project (default: ${DEFAULT_SERVICE_REGION})

${GLOBAL_OPTIONS}`,
  diff: `Usage: broods diff [options]

Shows local desired state against the remote state of the current stage, and
warns when the stage's value for an env("NAME") ref no longer matches .env.local.

${GLOBAL_OPTIONS}`,
  disconnect: `Usage: broods disconnect <type>

Forgets the account's connection of that type and revokes it at the provider.

${GLOBAL_OPTIONS}`,
  env: `Usage: broods env <set|get|list|rm|sync> [name]

Subcommands:
  set <name>           Store an encrypted environment variable (value read from the prompt or stdin)
  get <name>           Reveal a variable's value (audited)
  list                 List environment variable names (values stay hidden)
  rm <name>            Remove an environment variable
  sync                 Push every env("NAME") the project references from .env.local

\`set\` reads a piped value, so a secret can come from another tool:
  echo "$VALUE" | broods env set SOME_NAME

\`sync\` only touches names the project references through env("NAME"), and only
those the stage does not already hold the local value for. \`dev\` runs the same
push on every sync; \`deploy\` never does, so Production stays explicit.

${GLOBAL_OPTIONS}`,
  init: `Usage: broods init [options]

Creates the broods/ project shell and .env.local defaults. With --example it
copies a runnable demo into a new folder instead.

Options:
  --example <name>      Copy this demo into <name>/. Without a name, lists them
  --region <region>     Broods service region preference (default: ${DEFAULT_SERVICE_REGION})
  --force               Overwrite existing starter files

${GLOBAL_OPTIONS}`,
  keys: KEYS_HELP,
  login: `Usage: broods login [options]

Prints a link and a short code, then waits. Open the link on any
device, type the code there, and approve. Stores the token in
~/.broods/config.json.

Options:
  --region <region>     Broods service region preference (default: ${DEFAULT_SERVICE_REGION})

${GLOBAL_OPTIONS}`,
  logout: `Usage: broods logout [options]

Revokes the stored login on the server and removes it from
~/.broods/config.json. Other servers' logins stay. A BROODS_TOKEN
in the environment is not touched: unset it yourself.

${GLOBAL_OPTIONS}`,
  logs: `Usage: broods logs [options]

Backfills recent logs then live-tails. Warnings and errors, 100 lines by default.

Options:
  -n, --limit <n>       Backfill line count (default 100)
  --level <lvl>         Minimum log level DEBUG|INFO|WARN|ERROR (default: WARN)
  --all                 Show every level (DEBUG from the backfill only)
  --json                Print each log line as JSON
  --sandbox <all|id>    Tail what background jobs print in this stage's sandboxes
                        instead, each line with its sandbox and job. An id (the
                        UUID in the dashboard Instances sheet) tails what one
                        lambda machine itself logs, not its jobs.

${GLOBAL_OPTIONS}`,
  machine: `Usage: broods machine <sandbox> [options]
       broods machine setup [name] [options]
       broods machine <status|start|stop|uninstall>
       broods machine no-sleep <on|off>
       broods machine agents [list | add <agentId>... | remove <agentId>...]

setup turns this computer into one agents reach without a terminal open. It
asks you to approve in the browser, registers the computer on your account
under its own key, and installs a background service that reconnects by
itself. On a Mac the key stays in the Secure Enclave, and the service starts
at login with a menu-bar icon and keeps the Mac awake on power. On Linux the
key stays in the TPM chip (unless --software-key), and a systemd user service
starts at boot. Agents reach it once they are on its list (agents add) and
name it in their sandboxes. A registered computer connects only through its
service: run setup again to change what it serves.

  status                Show whether the service is connected and how it is set up
  start                 Run the service after stop, or resume it after a menu-bar pause
  stop                  Stop the service until start or the next setup
  no-sleep on|off       macOS: keep it awake on battery too, like No sleep in the menu
  uninstall [--revoke]  Remove the service; --revoke also revokes the registration and key

  setup options:
  --cwd <dir>           Working directory for commands (default: your home folder)
  --agents <ids>        Comma-separated agent ids to serve, replacing the list
  --mcp <file>          Serve the stdio MCP servers listed in this .mcp.json
  --computer            macOS: also let agents see and control the screen. It asks you
                        to allow Screen Recording and Accessibility for Broods.
                        The menu-bar item switches it later without setup
  --deny-apps <ids>     Comma-separated bundle ids blocked from screen control
  --allow-apps <ids>    Bundle ids removed from the default sensitive-app blocklist (* clears all)
  --lid-closed          macOS: also stay awake with the lid closed, on power only.
                        Asks for your password once to install the sleep rule
  --no-sleep            macOS: never idle-sleep, also on battery when agents are idle
  --no-bash             Refuse bash commands, for a computer that only hosts MCP servers
  --no-sandbox          Run bash outside the lock that hides ~/.broods from agents
  --no-menu             Do not show the menu-bar icon
  --software-key        Linux without a TPM chip: keep the key in a file instead
  --rotate              Replace the key of a computer already registered under this name
  uninstall --revoke    Also revoke the registration and delete the key

Without a subcommand:

Connects this computer, while the command runs, to a sandbox record whose
provider is "machine" and that has not been registered with setup. Agents
on that sandbox run their bash tool here, as you, with your PATH and
environment. Reconnects after a network drop; Ctrl+C stops it.

With --computer, agents also get a computer tool for this display: screenshots,
mouse and keyboard. macOS only; this terminal needs Screen Recording and
Accessibility, which --doctor checks.

With --mcp <file>, the stdio MCP servers in that file run here for MCP rows
whose sandbox is this record. The file has the .mcp.json shape Claude Code and
Cursor read, and it never leaves this computer.

Authenticates with your \`broods login\`, like \`broods logs\`, and needs a
deployed stage. The runtime key cannot open the machine socket.

Runs from any folder. Project and stage come from --project and --stage, then
BROODS_PROJECT and BROODS_STAGE in the nearest .env.local or .env, in this
folder or a parent. Outside a project it uses the ones it last connected with.

Options:
  --cwd <dir>           Working directory for commands (default: current directory)
  --computer            Serve the computer tool: screen, mouse and keyboard
  --deny-apps <ids>     Comma-separated bundle ids blocked from screen control
  --allow-apps <ids>    Bundle ids removed from the default sensitive-app blocklist (* clears all)
  --mcp <file>          Serve the stdio MCP servers listed in this .mcp.json
  --no-bash             Refuse bash commands, for a computer that only hosts MCP servers
  --force               Take the record over from another daemon, even one on this computer
  --doctor [--request]  Check the macOS permissions computer use needs; --request prompts for them

${GLOBAL_OPTIONS}`,
  org: `Usage: broods org <list|use|create> [name]

Subcommands:
  list                 List the organizations this login can act on
  use <name>           Switch the CLI to another organization (slug, name or id)
  create <name>        Create an organization and switch to it

Only orgs where you are owner or admin can be selected from the CLI.

${GLOBAL_OPTIONS}`,
  sandbox: SANDBOX_HELP,
  run: `Usage: broods run <agent> [prompt]

Chats with an agent in a terminal UI (reasoning, tool cards, y/n approvals).
A prompt is sent as the first turn; redirected output streams plain text and
therefore requires a prompt.

${GLOBAL_OPTIONS}`,
  github: `Usage: broods github <status|repos|link|unlink|connect> [owner/repo]

Links the project to a GitHub repo, so a push deploys its stage from your own
GitHub Actions: Broods seals a project key per stage into the repo and commits
.github/workflows/broods.yml.

Subcommands:
  status               The project's link, latest deploy per branch, and accounts
  repos                Repos the org's connected GitHub accounts let you link
  link <owner/repo>    Link a repo; by default the default branch deploys
                       Development, or Production when the project has that
                       stage, with dev (created when missing) for Development
  unlink               Unlink and revoke the keys; the repo keeps its workflow
  connect              Sign in to GitHub to connect the accounts that have the
                       Broods GitHub App, or install it on one (org admins)

Options:
  --folder <path>                The folder holding broods/, when there are several
  --production-branch <name|none>   Branch Production deploys from; none for no
                                 Production deploys
  --development-branch <name|none>  Branch Development deploys from; none for
                                 no Development deploys
  --json                         Print the result as JSON
  --yes                          Skip the unlink confirmation

${GLOBAL_OPTIONS}`,
  project: `Usage: broods project <list|delete> [name]

Subcommands:
  list                 List the org's projects and what each one still holds
  delete <name>        Delete a project and everything under it

Deleting takes the project's stages, agents, canvas, environment variables,
cron schedules and workspace files with it, on every stage. It requires an org
admin role. There is no undo.

Options:
  --yes                 Skip the confirmation prompt

${GLOBAL_OPTIONS}`,
  stage: `Usage: broods stage <list|use|create|delete> [name]

Subcommands:
  list                 List the project's stages
  use <name>           Point .env.local at another stage and refresh BROODS_API_KEY
  create <name>        Create a stage in the current project
  delete <name>        Delete a stage and everything under it

Deleting takes the stage's agents, canvas, environment variables, keys, MCP
servers, sandboxes and workspace files with it. The default stage cannot be
deleted. It requires an org admin role. There is no undo.

Options:
  --from <stage>        Clone the source stage's architecture and env vars
  --use                 Switch to the stage \`stage create\` just made
  --yes                 Skip the delete confirmation prompt

${GLOBAL_OPTIONS}`,
  stream: `Usage: broods stream [options]

Streams live logs for the whole project/stage until Ctrl+C. No backfill.

Options:
  --level <lvl>         Minimum log level DEBUG|INFO|WARN|ERROR (default: WARN)
  --all                 Stream INFO and up (DEBUG is dashboard-only)

${GLOBAL_OPTIONS}`,
  audit: `Usage: broods audit [--limit <n>] [--agent <id>] [--action <name>] [--json]

Prints the account's audit events, newest first: runs, deploys and changes.

Options:
  --limit <n>           How many to print. Default 30
  --agent <id>          Only this agent's events
  --action <name>       Only this action, e.g. run.completed
  --json                Print them as JSON

${GLOBAL_OPTIONS}`,
  dreams: `Usage: broods dreams <list|start|undo> <agent> [--json]

An agent with \`dreaming: true\` rereads its new chats every night and corrects its
memory. Takes an agent name or id. Authenticates with your \`broods login\`.

Subcommands:
  list <agent>         What each night read, changed and cost, newest first
  start <agent>        Dream now, on the agent's own model key
  undo <agent>         Put the memory back as it was before the newest dream

Options:
  --json               Print as JSON

${GLOBAL_OPTIONS}`,
  runs: `Usage: broods runs [--limit <n>] [--agent <id|name>] [--status <status>] [--json]
       broods runs stop <run-id> [--json]
       broods runs stop <event-id> --agent <id|name> [--json]

Prints the stage's recent runs, newest first, with the trace id \`broods trace\`
takes. Authenticates with your \`broods login\`.

\`stop\` ends a run at its next model step. It takes the \`run_...\` id a
background run answered with, or the \`eventId\` that \`broods runs --json\` shows
for any run, together with its agent.

Options:
  --limit <n>           How many to print. Default 20
  --agent <id|name>     Only this agent's runs, from the last seven days
  --status <status>     waiting, needs_input, ok or error, among the newest 500
  --json                Print them as JSON

${GLOBAL_OPTIONS}`,
  usage: `Usage: broods usage [--range <range>] [--json]
       broods usage bill [--json]
       broods usage resources [--from <day>] [--to <day>] [--resource <name>]
                              [--agent <id|name>] [--service <id|name>] [--json]

Prints the stage's tokens, invocations, model calls, run time and sandbox CPU.
"bill" prints what this month costs: the plan, the stage's model tokens so far and
forecast at public rates, the day each plan limit runs out at this pace, and what
usage past the limits costs so far on Pro.
"resources" prints the project's sandbox, hosted MCP, storage and transfer usage by agent
and service instead. Its rows add up to what the project was billed.

Options:
  --range <range>       1h, 3h, 1d, 7d, 30d or 1y. Default 7d
  --from, --to <day>    UTC days like 2026-01-31. Default: the 30 days ending today
  --resource <name>     Only rows that used sandbox, mcp, storage, egress or ingress
  --agent <id|name>     Only this agent's rows
  --service <id|name>   Only this sandbox's, MCP server's or workspace's rows
  --json                Print it as JSON

${GLOBAL_OPTIONS}`,
  trace: `Usage: broods trace <trace-id> [--json] [--reveal]

Prints one run's trace: every model step and tool call with its status,
duration and error. --json prints every span with its full attributes (system
prompt, model input, reasoning, response, tool input and output), which is what
a coding agent should read. The dashboard's Tracing tab copies the id.

A run that called a sensitive MCP tool records each input and output as a
hash. --reveal prints the text instead, for people allowed "See sensitive trace
content" (owners and admins), and writes one audit log row per step.

Authenticates with your \`broods login\`, like \`broods logs\`.

Options:
  --json                Print the spans as a JSON array
  --reveal              With --json, print sensitive content in place of its hash

${GLOBAL_OPTIONS}`,
  mcp: `Usage: broods mcp

Serves the account config plane to a development agent over MCP on stdio, so
Claude Code and friends drive broods through typed tools instead of curl. It
speaks the protocol on stdin and stdout, so run it from an MCP client rather
than a terminal:

  claude mcp add broods -- broods mcp

Auth comes from the environment, same as the SDK. Prefer a role session
(BROODS_SESSION_TOKEN) so the role's policy bounds what the agent can reach;
BROODS_ACCOUNT_SECRET (the account key) is the full-tenant fallback. Mint a
session with the assume-role tool, or with the account key from another
client. With neither set, the stored \`broods login\` is used: the agent can do
what your org role allows, except rotate the account key, run code in a sandbox
or open its terminal.

rotate-secret, delete-project and delete-stage stay unregistered unless
BROODS_MCP_ALLOW_DESTRUCTIVE=1 is exported in the shell: no role policy
bounds these calls, and the agent asserts confirm:true itself. A value from
.env or .env.local is ignored, since the agent can write those files.`,
  update: UPDATE_HELP,
  workspace: WORKSPACE_HELP,
  whoami: `Usage: broods whoami [options]

Shows the login, server, org, plan, project and stage the next command uses.

${GLOBAL_OPTIONS}`,
};

async function main(): Promise<void> {
  assertSupportedRuntime();
  const argv = process.argv.slice(2);
  if (argv.includes("--quiet")) silenceNotices();
  if (argv.includes("--verbose")) traceRequests();
  const [command, ...args] = argv.filter(
    (arg): boolean => !GLOBAL_FLAGS.has(arg),
  );

  switch (command) {
    case undefined:
    case "--help":
    case "-h":
      console.log(renderHelp(args, HELP_STDOUT));

      return;
    case "--version":
    case "-v":
      console.log(VERSION);

      return;
  }

  assertNoPreRenameConfig(command, args);

  const help = COMMAND_HELP[command];
  if (help && (hasFlag(args, "--help") || hasFlag(args, "-h"))) {
    console.log(renderCommandHelp(command, args));

    return;
  }

  if (help) assertKnownOptions(command, help, args);

  // `dev` runs a `dev --once` child per sync: an update there would replace the running CLI.
  if (
    !["update", "completion", "mcp"].includes(command) &&
    !(command === "dev" && hasFlag(args, "--once"))
  )
    await scheduleAutoUpdate();

  switch (command) {
    case "completion":
      process.stdout.write(
        completionScript(args[0], Object.keys(COMMAND_HELP), COMMAND_VERBS),
      );

      return;
    case "init":
      await init(args);

      return;
    case "login":
      await login(args);

      return;
    case "logout":
      await logout(args);

      return;
    case "connect":
      await connectCommand(args);

      return;
    case "disconnect":
      await disconnectCommand(args);

      return;
    case "whoami":
      await whoami(args);

      return;
    case "org":
      await orgCommand(args);

      return;
    case "project":
      await projectCommand(args);

      return;
    case "github":
      await githubCommand(args);

      return;
    case "stage":
      await stageCommand(args);

      return;
    case "diff":
      await diff(args);

      return;
    case "deploy":
      await deploy(args);

      return;
    case "deploys":
      await deploys(args);

      return;
    case "dev":
      await dev(args);

      return;
    case "env":
      await envCommand(args);

      return;
    case "stream":
      await streamLogs(args);

      return;
    case "logs":
      await logs(args);

      return;
    case "trace":
      await trace(args);

      return;
    case "audit":
      await audit(args);

      return;
    case "dreams":
      await dreams(args);

      return;
    case "runs":
      await runs(args);

      return;
    case "usage":
      await usage(args);

      return;
    case "keys":
      await keysCommand(args);

      return;
    case "machine":
      await machine(args);

      return;
    case "agent":
      await agentCommand(args);

      return;
    case "run":
      await run(args);

      return;
    case "mcp":
      await mcp();

      return;
    case "workspace":
      await workspaceCommand(args);

      return;
    case "sandbox":
      await (positionalArgs(args)[0] === "add"
        ? addSandbox(args)
        : sandboxCommand(args));

      return;
    case "update":
      await updateCommand(args);

      return;
    default:
      throw new Error(
        `Unknown command: ${command}\n\n${renderHelp(args, HELP_PLAIN)}`,
      );
  }
}

// A command does what its help says: an option that is not in there must not be dropped quietly.
function assertKnownOptions(
  command: string,
  help: string,
  args: string[],
): void {
  const known = new Set(help.match(/(?<![\w-])--?[a-z][\w-]*/gi));
  const unknown = optionNames(args).find((name): boolean => !known.has(name));
  if (unknown)
    throw new Error(
      `Unknown option ${unknown} for broods ${command}.\n\n${help}`,
    );
}

function commandHelp(command: string): string {
  return COMMAND_HELP[command] ?? renderHelp([], HELP_PLAIN);
}

function helpContext(args: string[]): HelpContext {
  const runtime = loadBroodsRuntimeConfig();
  const baseUrl = optionValue(args, "--base-url") ?? runtime.baseUrl;
  const auth = readStoredAuth(baseUrl);
  const server = stripTrailingSlash(
    baseUrl ?? auth?.baseUrl ?? DEFAULT_CORE_BASE_URL,
  );

  return {
    loggedIn: auth !== null,
    org: auth?.org?.name,
    project: optionValue(args, "--project") ?? runtime.project,
    projectGuess: inferProjectName(process.cwd()),
    server: server.replace(/^https?:\/\//, ""),
    stage: optionValue(args, "--stage") ?? runtime.stage ?? "development",
  };
}

function nextCommands(context: HelpContext): [string, string][] {
  if (!context.loggedIn) {
    return [["broods login", "sign in through the dashboard"]];
  }
  if (!context.project) {
    return [["broods dev", "create a project and sync on save"]];
  }

  return [
    ["broods dev", "sync on save, tail logs"],
    ["broods run <agent>", "chat with an agent"],
  ];
}

function renderCommandHelp(command: string, args: string[]): string {
  const page = commandHelp(command);
  if (!STAGE_SCOPED_COMMANDS.has(command)) return page;
  const context = helpContext(args);
  const project = context.project ?? context.projectGuess;
  if (command !== "deploy" || optionValue(args, "--stage") !== undefined) {
    return `${formatTarget(project, context.stage, HELP_STDOUT)}\n\n${page}`;
  }
  const selected = process.env.BROODS_STAGE;
  const note =
    selected && selected !== "production"
      ? `ignores stage ${selected}`
      : undefined;
  const target = formatTarget(project, "production", {
    ...HELP_STDOUT,
    note: note,
  });

  return `${target}\n\n${page}`;
}

function renderHelp(args: string[], options: FormatOptions): string {
  const context = helpContext(args);

  return [
    `broods v${VERSION}`,
    "",
    ...formatContext(context, options),
    "",
    "Next",
    ...formatNext(nextCommands(context), options),
    "",
    COMMAND_GROUPS,
    "",
    "Usage: broods <command> [options]    -h, --help    -v, --version",
    "Run `broods <command> --help` for a command's flags.",
  ].join("\n");
}

async function init(args: string[]): Promise<void> {
  if (hasFlag(args, "--example")) return initExample(args);
  const force = hasFlag(args, "--force");
  const root = resolve(process.cwd(), PROJECT_DIR);
  await mkdir(resolve(root, GENERATED_DIR), { recursive: true });
  await writeStarter(resolve(root, "index.ts"), starterAgent(), force);
  await writeStarter(
    resolve(root, ".gitignore"),
    "_generated\n.cache\n",
    force,
  );
  await ensureAgentSkill(force);
  await writeInitDefaults(args);
  printSuccess(`Created ${PROJECT_DIR}/`);
}

async function initExample(args: string[]): Promise<void> {
  // Lazy: every command loads this entry, and only this path reads GitHub.
  const { copyExample, exampleNames } = await import("./example.ts");
  const name = optionValue(args, "--example");
  if (!name || name.startsWith("-")) {
    console.log((await exampleNames()).join("\n"));

    return;
  }
  // Before the move, so the copy keeps the server this folder points at.
  loadBroodsRuntimeConfig();
  const { files, scripts } = await copyExample({
    cwd: process.cwd(),
    name: name,
    force: hasFlag(args, "--force"),
  });
  process.chdir(name);
  await writeInitDefaults(args);
  printSuccess(`Created ${name}/`);
  console.log(`\n  cd ${name}\n  bun install`);
  if (scripts.includes("dev")) {
    console.log("  bun run dev      # deploys the agent, keep it running");
  }
  for (const script of scripts) {
    if (["check", "deploy", "dev"].includes(script)) continue;
    console.log(`  bun run ${script}`);
  }
  console.log(`\nKeys and settings a demo can need: ${name}/.env.example`);
  if (files.includes("README.md")) console.log(`More in ${name}/README.md`);
}

// Like login and dev: BROODS_DASHBOARD_URL / BROODS_BASE_URL pick the server.
async function writeInitDefaults(args: string[]): Promise<void> {
  const runtime = loadBroodsRuntimeConfig();
  const dashboardFlag = optionValue(args, "--dashboard-url");
  const dashboardUrl =
    dashboardFlag ?? runtime.dashboardUrl ?? DEFAULT_DASHBOARD_URL;
  await writeLocalEnvDefaults({
    dashboardUrl: dashboardUrl,
    // The flag names one server, so its gateway wins over a stored login's.
    baseUrl:
      (dashboardFlag ? undefined : runtime.baseUrl) ??
      gatewayUrlForDashboard(dashboardUrl),
    project: optionValue(args, "--project") ?? inferProjectName(process.cwd()),
    stage: optionValue(args, "--stage") ?? "development",
    region: optionValue(args, "--region") ?? DEFAULT_SERVICE_REGION,
    force: hasFlag(args, "--force"),
  });
}

async function login(args: string[]): Promise<void> {
  const runtime = loadBroodsRuntimeConfig();
  const dashboardUrl =
    optionValue(args, "--dashboard-url") ??
    runtime.dashboardUrl ??
    DEFAULT_DASHBOARD_URL;
  const auth = await loginWithBrowser(dashboardUrl);
  // Login pins no scope unless passed: `init` and `dev` pick project, stage and region.
  await writeLocalEnvDefaults({
    dashboardUrl: auth.dashboardUrl ?? dashboardUrl,
    baseUrl: auth.baseUrl,
    project: optionValue(args, "--project"),
    stage: optionValue(args, "--stage"),
    region: optionValue(args, "--region"),
    force: false,
  });
  const user = auth.user?.email || auth.user?.name || auth.user?.authId;
  const org = auth.org ? `${auth.org.name} (${auth.org.slug})` : undefined;
  const account = auth.account?.username;
  printSuccess(`Logged in to ${auth.dashboardUrl}`);
  if (user) console.log(`User: ${user}`);
  if (org) console.log(`Org: ${org}`);
  if (account) console.log(`Account: ${account}`);
  const project = optionValue(args, "--project") ?? process.env.BROODS_PROJECT;
  if (!project) return;
  const stage =
    optionValue(args, "--stage") ?? process.env.BROODS_STAGE ?? "development";

  await writeRuntimeKeyForLogin(auth.baseUrl, auth.token, project, stage);
}

// Revokes the saved login it removes; on a 401 the server revoked nothing, so it only warns.
async function logout(args: string[]): Promise<void> {
  loadBroodsRuntimeConfig();
  const envTokenNote = process.env.BROODS_TOKEN
    ? "BROODS_TOKEN is set, so commands keep using it. The CLI cannot remove it: unset it where it is set."
    : "";
  const auth = readStoredLogin(optionValue(args, "--base-url"));
  if (!auth) {
    throw new Error(`No saved login to remove. ${envTokenNote}`.trim());
  }
  const response = await cliFetch(`${auth.baseUrl}/v1/account/auth/token`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${auth.token}` },
  });
  if (!response.ok && response.status !== 401) {
    const body = await response.text();
    throw new Error(
      `Logout failed: ${response.status} ${errorEnvelope(body).message ?? body}`,
    );
  }
  await removeStoredAuth(auth.baseUrl);
  if (response.ok) printSuccess(`Logged out of ${auth.baseUrl}`);
  else
    printWarning(
      `Removed the saved login for ${auth.baseUrl}. The server did not revoke it: it was already invalid, or it is lent to an agent and ends with that session.`,
    );
  if (envTokenNote) printWarning(envTokenNote);
}

function apiErrorMessage(error: unknown): string {
  // With no envelope the server message is the raw body: keep the method, path and status.
  if (
    error instanceof BroodsAccountApiError &&
    error.serverMessage !== error.body
  )
    return error.serverMessage;

  return error instanceof Error ? error.message : String(error);
}

async function connectCommand(args: string[]): Promise<void> {
  const [type] = positionalArgs(args);
  const client = await connectionsClient(args);
  if (type === undefined) {
    await listConnections(client);

    return;
  }
  if (!isConnectionType(type)) {
    throw new Error(
      `Unknown connection type ${type}.\n\n${commandHelp("connect")}`,
    );
  }
  const meta = CONNECTION_TYPES[type];
  const connection = await connectInBrowser(client, type).catch(
    (error: unknown): never => {
      throw new Error(apiErrorMessage(error));
    },
  );
  printSuccess(
    `Connected ${meta.label}${connection.email ? ` as ${connection.email}` : ""}.`,
  );
  console.log(`Agents on model.provider "${type}" now run on it.`);
  if (meta.usageUrl) console.log(`Manage usage: ${meta.usageUrl}`);
  if (!connection.models?.length) return;
  console.log("Models (use the id as model.modelId):");
  for (const model of connection.models) console.log(`  ${model}`);
}

async function connectionsClient(args: string[]): Promise<BroodsAccountClient> {
  loadBroodsRuntimeConfig();
  const baseUrl = optionValue(args, "--base-url");
  const accountSecret = process.env.BROODS_ACCOUNT_SECRET;
  if (accountSecret) {
    return new BroodsAccountClient({
      accountSecret: accountSecret,
      ...(baseUrl ? { baseUrl: baseUrl } : {}),
    });
  }
  const login = await requireAuth(baseUrl);

  return new BroodsAccountClient({
    accountSecret: login.token,
    baseUrl: baseUrl ?? login.baseUrl,
  });
}

async function disconnectCommand(args: string[]): Promise<void> {
  const [type] = positionalArgs(args);
  if (!type || !isConnectionType(type))
    throw new Error(commandHelp("disconnect"));
  const deleted = await (await connectionsClient(args)).disconnect(type);
  if (deleted) {
    printSuccess(`Disconnected ${CONNECTION_TYPES[type].label}`);

    return;
  }
  console.log(`No ${type} connection.`);
}

async function listConnections(client: BroodsAccountClient): Promise<void> {
  const connections = await client.listConnections();
  if (connections.length === 0) {
    console.log("No connections yet.");
  } else {
    console.log(`${"TYPE".padEnd(16)} ACCOUNT`);
  }
  for (const connection of connections) {
    // A newer server can list a type this CLI release does not know.
    const label = isConnectionType(connection.type)
      ? CONNECTION_TYPES[connection.type].label
      : String(connection.type);
    console.log(
      `${label.padEnd(16)} ${connection.email ?? connection.clientId}`,
    );
  }
  console.log(
    `\nConnect one: broods connect <${CONNECTION_TYPE_NAMES.join("|")}>`,
  );
}

async function writeRuntimeKeyForLogin(
  baseUrl: string,
  token: string,
  project: string,
  stage: string,
): Promise<void> {
  try {
    const client = new BroodsSyncClient({ baseUrl: baseUrl, token: token });
    const key = await client.getRuntimeKey(project, stage);
    if (key?.apiKey) {
      await writeEnvValue("BROODS_API_KEY", key.apiKey);
      printSuccess(`Wrote BROODS_API_KEY (${key.keyHint}) to .env.local`);
    }
  } catch {
    // Login must not fail because the key fetch did.
  }
}

async function whoami(args: string[]): Promise<void> {
  const runtime = loadBroodsRuntimeConfig();
  const scope = targetScope(args);
  const dashboardUrl =
    optionValue(args, "--dashboard-url") ??
    runtime.dashboardUrl ??
    DEFAULT_DASHBOARD_URL;
  const projectSet = Boolean(optionValue(args, "--project") ?? runtime.project);
  console.log(`broods v${VERSION}`);
  console.log(`Dashboard:   ${dashboardUrl}`);
  console.log(
    `Project:     ${projectSet ? scope.project : `none (${scope.project} from folder name)`}`,
  );
  console.log(`Stage:       ${scope.stage}`);

  let auth: StoredAuthConfig;
  try {
    auth = await requireAuth(optionValue(args, "--base-url"));
  } catch (error) {
    printWarning(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;

    return;
  }
  console.log(`Server:      ${auth.baseUrl}`);

  const client = new BroodsSyncClient({
    baseUrl: auth.baseUrl,
    token: auth.token,
  });
  const context = await client.getOnboarding();
  const org = context.orgs.find(
    (entry): boolean => entry.id === context.currentOrgId,
  );
  if (context.user) console.log(`User:        ${context.user.email}`);
  console.log(
    `Org:         ${org ? formatOrgChoice(org) : context.currentOrgId}`,
  );
  if (context.account) {
    console.log(
      `Account:     ${context.account.username} (${context.account.status})`,
    );
  }
  if (!projectSet) {
    printWarning("No project set. `broods dev` picks one.");

    return;
  }

  await printRuntimeKeyStatus(client, scope, org?.name);

  const projects = context.projects.map((entry): string => entry.name);
  if (!projects.includes(scope.project)) {
    printWarning(
      `This org has no project named ${scope.project}. It has: ${projects.length > 0 ? projects.join(", ") : "none"}.`,
    );
  }
}

async function printRuntimeKeyStatus(
  client: BroodsSyncClient,
  scope: ReturnType<typeof targetScope>,
  orgName: string | undefined,
): Promise<void> {
  const localKey = process.env.BROODS_API_KEY;
  const keySource = isShellOwnedEnv("BROODS_API_KEY")
    ? "your shell"
    : ".env.local";
  let remoteKey: Awaited<ReturnType<BroodsSyncClient["getRuntimeKey"]>> = null;
  let keyError: string | null = null;
  try {
    remoteKey = await client.getRuntimeKey(scope.project, scope.stage);
  } catch (error) {
    keyError = error instanceof Error ? error.message : String(error);
  }
  if (keyError) {
    console.log("Runtime key: unavailable");
    printWarning(`Could not read the runtime key: ${keyError}`);
  } else if (!remoteKey?.apiKey) {
    console.log("Runtime key: none for this scope");
    printWarning(
      `${scope.project}/${scope.stage} does not exist in ${orgName ?? "this org"} yet. \`broods dev\` will create it.`,
    );
  } else if (!localKey) {
    console.log(`Runtime key: ${remoteKey.keyHint} (not in .env.local)`);
    printWarning("BROODS_API_KEY is not set locally. Run `broods dev`.");
  } else if (localKey === remoteKey.apiKey) {
    console.log(
      `Runtime key: ${remoteKey.keyHint} (matches this org and stage)`,
    );
  } else {
    console.log(`Runtime key: ${remoteKey.keyHint} expected`);
    printWarning(
      `BROODS_API_KEY from ${keySource} belongs to a different org or stage. Run \`broods stage use ` +
        `${scope.stage}\` to repoint it.`,
    );
  }
}

async function orgCommand(args: string[]): Promise<void> {
  const [subcommand, needle] = positionalArgs(args);
  if (!subcommand) {
    console.log(renderCommandHelp("org", args));

    return;
  }
  const isList = subcommand === "list" || subcommand === "ls";
  const isUse = subcommand === "use" || subcommand === "select";
  const isCreate = subcommand === "create" || subcommand === "new";
  if (!isList && !isUse && !isCreate) {
    throw new Error(
      `Unknown org subcommand: ${subcommand}\n\n${commandHelp("org")}`,
    );
  }

  const runtime = loadBroodsRuntimeConfig();
  const dashboardUrl =
    optionValue(args, "--dashboard-url") ??
    runtime.dashboardUrl ??
    DEFAULT_DASHBOARD_URL;
  const auth = await requireAuthOrLogin(
    dashboardUrl,
    optionValue(args, "--base-url"),
  );
  const client = new BroodsSyncClient({
    baseUrl: auth.baseUrl,
    token: auth.token,
  });
  const context = await client.getOnboarding();

  if (isList) {
    for (const org of context.orgs) {
      const disabled =
        org.accountStatus === "active" ? "" : ` [${org.accountStatus} account]`;
      console.log(
        formatChoiceRow(
          `${formatOrgChoice(org)}${disabled}`,
          org.id === context.currentOrgId,
        ),
      );
    }
    console.log(
      "\nOnly orgs where you are owner or admin can be selected from the CLI.",
    );

    return;
  }

  if (isUse) {
    const selectable = context.orgs.filter(
      (org): boolean => org.accountStatus === "active",
    );
    const selected = needle
      ? selectable.find(
          (org): boolean =>
            org.slug === needle || org.name === needle || org.id === needle,
        )
      : await promptSelect(
          "Select organization",
          selectable,
          formatOrgChoice,
          selectable.findIndex(
            (org): boolean => org.id === context.currentOrgId,
          ),
        );
    if (!selected) {
      throw new Error(
        `No selectable organization matches "${needle}". Run \`broods org list\`.`,
      );
    }
    await applyOrgSelection(
      client,
      auth,
      await client.selectOnboardingOrg(selected.id),
      args,
    );

    return;
  }

  const name =
    needle ??
    (await promptText("Organization name", inferProjectName(process.cwd())));
  if (!name.trim()) throw new Error("Organization name is required.");
  await applyOrgSelection(
    client,
    auth,
    await client.createOnboardingOrg(name),
    args,
  );
}

async function projectCommand(args: string[]): Promise<void> {
  const [subcommand, needle] = positionalArgs(args);
  if (!subcommand) {
    console.log(renderCommandHelp("project", args));

    return;
  }
  const isList = subcommand === "list" || subcommand === "ls";
  const isDelete = subcommand === "delete" || subcommand === "rm";
  if (!isList && !isDelete) {
    throw new Error(
      `Unknown project subcommand: ${subcommand}\n\n${commandHelp("project")}`,
    );
  }

  const runtime = loadBroodsRuntimeConfig();
  const dashboardUrl =
    optionValue(args, "--dashboard-url") ??
    runtime.dashboardUrl ??
    DEFAULT_DASHBOARD_URL;
  const scope = targetScope(args);
  const auth = await requireAuthOrLogin(
    dashboardUrl,
    optionValue(args, "--base-url"),
  );
  const client = new BroodsSyncClient({
    baseUrl: auth.baseUrl,
    token: auth.token,
  });

  if (isList) {
    const projects = await client.listProjects();
    if (projects.length === 0) {
      console.log("This org has no projects yet. `broods dev` creates one.");

      return;
    }
    console.log("Projects:");
    for (const project of projects) {
      console.log(formatProject(project, scope.project));
    }
    const empty = projects.filter((project): boolean => project.empty);
    if (empty.length > 0) {
      console.log(
        `\n${empty.length} empty project(s). Delete one with \`broods project delete <name>\`.`,
      );
    }

    return;
  }

  const name = needle ?? (await promptText("Project to delete", ""));
  if (!name.trim()) throw new Error("Project name is required.");
  const projects = await client.listProjects();
  const target = projects.find(
    (project): boolean => project.name === name || project.slug === name,
  );
  if (!target) {
    throw new Error(
      `No project named "${name}". Existing: ${projects.map((project): string => project.name).join(", ")}.`,
    );
  }
  if (!hasFlag(args, "--yes")) {
    console.log(`Deleting ${target.name} removes ${describeContents(target)}.`);
    const confirmed = await promptConfirm(
      `Permanently delete project ${target.name}?`,
    );
    if (!confirmed) {
      console.log("Left it alone. Pass --yes to skip this prompt.");

      return;
    }
  }
  // By id: names are not unique, so a re-resolved name could purge another project.
  const deleted = await client.deleteProject(target.id);
  if (!deleted) throw new Error(`Project ${target.name} was not found.`);
  printSuccess(
    `Deleted project ${deleted.name} (${describeContents(deleted)})`,
  );
  if (deleted.name === scope.project || deleted.slug === scope.project) {
    console.log(
      "That was the project this directory points at. Update BROODS_PROJECT in .env.local.",
    );
  }
}

/** `broods github`: link the project to a repo and read how its pushes deploy. */
async function githubCommand(args: string[]): Promise<void> {
  const [subcommand, repo] = positionalArgs(args);
  const known = ["status", "repos", "link", "unlink", "connect"];
  if (!subcommand) {
    console.log(renderCommandHelp("github", args));

    return;
  }
  // Reject a typo before the login round trip, like `broods project`.
  if (!known.includes(subcommand)) {
    throw new Error(
      `Unknown github subcommand: ${subcommand}\n\n${commandHelp("github")}`,
    );
  }
  const runtime = loadBroodsRuntimeConfig();
  const auth = await requireAuthOrLogin(
    optionValue(args, "--dashboard-url") ??
      runtime.dashboardUrl ??
      DEFAULT_DASHBOARD_URL,
    optionValue(args, "--base-url"),
  );
  const client = new BroodsSyncClient({
    baseUrl: auth.baseUrl,
    token: auth.token,
  });
  const { project } = targetScope(args);
  const json = hasFlag(args, "--json");
  const print = (value: unknown, text: () => void): void => {
    if (json) console.log(JSON.stringify(value, null, 2));
    else text();
  };

  if (subcommand === "connect") {
    const { url } = await client.githubConnect();
    print({ url: url }, (): void => {
      console.log(`Connect GitHub: ${url}`);
      openBrowser(url);
    });

    return;
  }
  if (subcommand === "repos") {
    const [repos, status] = await Promise.all([
      client.githubRepos(project),
      client.githubStatus(project),
    ]);
    print(repos, (): void => {
      if (repos.length === 0) {
        console.log("No repos yet. `broods github connect` adds an account.");
      }
      for (const entry of repos) {
        console.log(
          `${entry.fullName}  ${entry.defaultBranch}${entry.private ? "  private" : ""}`,
        );
      }
      // A repo the App was not given is fixed in the account's App settings.
      const web = status.webUrl ?? "https://github.com";
      for (const installation of status.installations) {
        console.log(
          `Repo missing? Choose ${installation.login}'s repos: ${
            installation.accountType === "Organization"
              ? `${web}/organizations/${installation.login}/settings/installations/${installation.installationId}`
              : `${web}/settings/installations/${installation.installationId}`
          }`,
        );
      }
    });

    return;
  }
  if (subcommand === "link") {
    if (!repo) throw new Error("Usage: broods github link <owner/repo>");
    const linked = await client.githubLink(project, {
      repo: repo,
      folder: optionValue(args, "--folder"),
      baseUrl: auth.baseUrl,
      productionBranch: branchOption(args, "--production-branch"),
      developmentBranch: branchOption(args, "--development-branch"),
    });
    print(linked, (): void => {
      printSuccess(`Linked ${linked.fullName} to ${project}`);
      printGitHubLink(linked);
    });

    return;
  }
  if (subcommand === "unlink") {
    if (
      !hasFlag(args, "--yes") &&
      !(await promptConfirm(`Unlink ${project}'s repo and revoke its keys?`))
    ) {
      return;
    }
    await client.githubUnlink(project);
    print({ unlinked: true }, (): void =>
      printSuccess(`Unlinked ${project}; the repo keeps its workflow file.`),
    );

    return;
  }
  const status = await client.githubStatus(project);
  print(status, (): void => {
    if (!status.configured) {
      console.log(`GitHub is not set up on ${auth.baseUrl}.`);

      return;
    }
    if (!status.repo) {
      console.log(
        `${project} is not linked. \`broods github link <owner/repo>\` links one.`,
      );
    } else {
      console.log(`${project} deploys from ${status.repo.fullName}`);
      printGitHubLink(status.repo, status.deploys);
    }
    const accounts = status.installations.map((entry): string => entry.login);
    console.log(
      `Connected accounts: ${accounts.length > 0 ? accounts.join(", ") : "none (`broods github connect`)"}`,
    );
  });
}

async function stageCommand(args: string[]): Promise<void> {
  const [subcommand, needle] = positionalArgs(args);
  if (!subcommand) {
    console.log(renderCommandHelp("stage", args));

    return;
  }
  const isList = subcommand === "list" || subcommand === "ls";
  const isUse = subcommand === "use" || subcommand === "select";
  const isCreate = subcommand === "create" || subcommand === "new";
  const isDelete = subcommand === "delete" || subcommand === "rm";
  if (!isList && !isUse && !isCreate && !isDelete) {
    throw new Error(
      `Unknown stage subcommand: ${subcommand}\n\n${commandHelp("stage")}`,
    );
  }

  const runtime = loadBroodsRuntimeConfig();
  const dashboardUrl =
    optionValue(args, "--dashboard-url") ??
    runtime.dashboardUrl ??
    DEFAULT_DASHBOARD_URL;
  const scope = targetScope(args);
  const auth = await requireAuthOrLogin(
    dashboardUrl,
    optionValue(args, "--base-url"),
  );
  const client = new BroodsSyncClient({
    baseUrl: auth.baseUrl,
    token: auth.token,
  });

  if (isList) {
    const stages = await client.listStages(scope.project);
    if (stages.length === 0) {
      console.log(
        `${scope.project} has no stages yet. \`broods dev\` creates Development.`,
      );

      return;
    }
    console.log(`Stages for ${scope.project}:`);
    for (const stage of stages) console.log(formatStage(stage, scope.stage));

    return;
  }

  if (isUse) {
    const stages = await client.listStages(scope.project);
    const selected = needle
      ? stages.find((stage): boolean => stageNameEquals(stage.name, needle))
      : await promptSelect(
          "Select stage",
          stages,
          formatStageDetail,
          stages.findIndex((stage): boolean =>
            stageNameEquals(stage.name, scope.stage),
          ),
        );
    if (!selected) {
      throw new Error(
        `${scope.project} has no stage "${needle}". Existing: ${stages.map((stage): string => stage.name).join(", ")}. Create it with \`broods stage create ${needle} --from ${scope.stage}\`.`,
      );
    }
    const stageShadowed = isShellOwnedEnv("BROODS_STAGE");
    await writeEnvValue("BROODS_STAGE", selected.name);
    console.log(`Stage: ${selected.name} (wrote BROODS_STAGE)`);
    warnShellShadowedEnv("BROODS_STAGE", stageShadowed);
    await syncRuntimeKeyForScope(client, {
      project: scope.project,
      stage: selected.name,
    });

    return;
  }

  if (isDelete) {
    await deleteStage(client, scope, needle, hasFlag(args, "--yes"));

    return;
  }

  const name = needle ?? (await promptText("Stage name", "staging"));
  if (!name.trim()) throw new Error("Stage name is required.");
  const from = optionValue(args, "--from");
  const created = await client.createStage(scope.project, name, from);
  printSuccess(
    `Created stage ${created.stage.name} in ${scope.project}${created.clonedFrom ? ` from ${created.clonedFrom}` : ""}`,
  );
  if (created.clonedFrom) {
    console.log(
      `  ${created.stage.agentCount} agent(s), ${created.stage.variableCount} env var(s) copied`,
    );
  }
  if (!hasFlag(args, "--use")) {
    console.log(
      `Switch to it with \`broods stage use ${created.stage.name}\`.`,
    );

    return;
  }
  const stageShadowed = isShellOwnedEnv("BROODS_STAGE");
  await writeEnvValue("BROODS_STAGE", created.stage.name);
  console.log(`Stage: ${created.stage.name} (wrote BROODS_STAGE)`);
  warnShellShadowedEnv("BROODS_STAGE", stageShadowed);
  await syncRuntimeKeyForScope(client, {
    project: scope.project,
    stage: created.stage.name,
  });
}

async function diff(args: string[]): Promise<void> {
  const { manifest, config } = await compileProject({
    project: optionValue(args, "--project"),
    stage: optionValue(args, "--stage"),
    command: "dev",
  });
  const auth = await requireAuth(
    optionValue(args, "--base-url") ?? config.baseUrl,
  );
  const client = new BroodsSyncClient({
    baseUrl: auth.baseUrl,
    token: auth.token,
  });
  const remote = await client.getManifest(manifest.project, manifest.stage);
  printDiffEntries(diffManifests(manifest, remote?.manifest ?? null));

  printEnvDriftWarning(
    await inspectEnvRefs(client, manifest),
    `${manifest.project}/${manifest.stage}`,
  );
}

async function deploy(args: string[]): Promise<void> {
  const { manifest, config, resourceAliases, channels } = await compileProject({
    project: optionValue(args, "--project"),
    stage: optionValue(args, "--stage"),
    command: "deploy",
    useRuntimeStage: false,
  });
  const auth = await requireAuth(
    optionValue(args, "--base-url") ?? config.baseUrl,
  );
  const client = new BroodsSyncClient({
    baseUrl: auth.baseUrl,
    token: auth.token,
  });
  // Not BROODS_REGION: `init` writes that as a default, and Production's region is pinned once.
  const flag = optionValue(args, "--region");
  const region = DEPLOYMENT_REGIONS.find((known): boolean => known === flag);
  if (hasFlag(args, "--region") && !region) {
    throw new Error(
      `Unknown region ${flag ?? "(empty)"}. Use one of: ${DEPLOYMENT_REGIONS.join(", ")}`,
    );
  }
  const hand = hasFlag(args, "--overwrite")
    ? null
    : await client.handChanges(manifest.project, manifest.stage);
  if (hand && (hand.changes.length > 0 || hand.unchecked)) {
    printError(
      formatHandChanges(
        `${manifest.project}/${manifest.stage}`,
        hand,
        new Set(
          manifest.resources.map(
            (resource): string => `${resource.kind}:${resource.name}`,
          ),
        ),
        Date.now(),
      ),
    );
    process.exitCode = 1;

    return;
  }
  const result = await client.putManifest(
    region ? { ...manifest, region: region } : manifest,
    hasFlag(args, "--prune"),
    hasFlag(args, "--rotate-key"),
    undefined,
    await sourceToStore(),
    readDeployInfo(process.cwd()),
  );
  await writeGeneratedFiles(
    manifest,
    result.ids,
    process.cwd(),
    resourceAliases,
    result.deployment,
    channels,
  );
  await ensureGitIgnore();
  printSuccess(
    `Synced ${result.manifest.resources.length} resources to ${manifest.project}/${manifest.stage}`,
  );
  if (result.deployNumber !== undefined) {
    const dashboardUrl =
      optionValue(args, "--dashboard-url") ??
      loadBroodsRuntimeConfig().dashboardUrl ??
      DEFAULT_DASHBOARD_URL;
    console.log(
      `Deploy #${result.deployNumber}: ${dashboardUrl}?project=${encodeURIComponent(manifest.project)}&stage=${encodeURIComponent(manifest.stage)}&deploys=1`,
    );
  }
  await applyDeploymentKey(client, manifest, result.deployment);
  printChannelEndpoints(channels, result);
  printSyncWarnings(result);
}

async function deploys(args: string[]): Promise<void> {
  const { manifest, config } = await outlineProject({
    project: optionValue(args, "--project"),
    stage: optionValue(args, "--stage"),
    command: "deploy",
    useRuntimeStage: false,
  });
  const auth = await requireAuth(
    optionValue(args, "--base-url") ?? config.baseUrl,
  );
  const found = await new BroodsSyncClient({
    baseUrl: auth.baseUrl,
    token: auth.token,
  }).listDeploys(manifest.project, manifest.stage);
  if (hasFlag(args, "--json")) {
    console.log(JSON.stringify(found, null, 2));

    return;
  }
  if (found.length === 0) {
    console.log(
      `No deploys recorded for ${manifest.project}/${manifest.stage}.`,
    );

    return;
  }
  console.log(stripVTControlCharacters(formatDeploys(found, Date.now())));
}

async function applyDeploymentKey(
  client: BroodsSyncClient,
  manifest: CliManifest,
  deployment: RemoteManifestResponse["deployment"],
): Promise<void> {
  if (!deployment || process.env.CI) return;
  if (deployment.apiKey) {
    await writeEnvValue("BROODS_API_KEY", deployment.apiKey);
    printSuccess(`Wrote BROODS_API_KEY (${deployment.keyHint}) to .env.local`);
  }

  const remoteHint = deployment.userTokenSecretHint;
  const matches = (secret: string | undefined): boolean =>
    secret !== undefined &&
    keyHint(USER_TOKEN_SECRET_PREFIX, secret) === remoteHint;
  const fileSecret = parseDotenv(
    await readTextIfExists(resolve(process.cwd(), ".env.local")),
  )[USER_TOKEN_SECRET_ENV];
  if (
    remoteHint &&
    (matches(process.env[USER_TOKEN_SECRET_ENV]) || matches(fileSecret))
  ) {
    warnShellShadowedEnv(
      USER_TOKEN_SECRET_ENV,
      !matches(process.env[USER_TOKEN_SECRET_ENV]) &&
        isShellOwnedEnv(USER_TOKEN_SECRET_ENV),
    );

    return;
  }
  // Never rotate an existing secret: that voids what a backend, CI or teammate signs with.
  if (remoteHint) {
    printWarning(
      `${manifest.project}/${manifest.stage} already has a user token signing secret (${remoteHint}), ` +
        `and ${USER_TOKEN_SECRET_ENV} here is unset or another one. Use the secret your backend ` +
        "signs with, or rotate it on the dashboard's Runtime key tab.",
    );

    return;
  }

  // The sync already landed, so a refused rotation (no keys:write) only warns.
  const rotated = await client
    .rotateUserTokenSecret(manifest.project, manifest.stage)
    .catch((error: unknown): null => {
      printWarning(
        `${error instanceof Error ? error.message : String(error)}. ` +
          `Set ${USER_TOKEN_SECRET_ENV} from the dashboard's Runtime key tab to sign user tokens.`,
      );

      return null;
    });
  if (!rotated) return;
  const shadowed = isShellOwnedEnv(USER_TOKEN_SECRET_ENV);
  await writeEnvValue(USER_TOKEN_SECRET_ENV, rotated.secret);
  printSuccess(
    `Wrote a new user token signing secret to ${USER_TOKEN_SECRET_ENV} in .env.local`,
  );
  warnShellShadowedEnv(USER_TOKEN_SECRET_ENV, shadowed);
}

function printSyncWarnings(result: RemoteManifestResponse): void {
  const missingPolicies = result.warnings?.missingPolicies ?? [];
  if (missingPolicies.length > 0) {
    printWarning(
      `${missingPolicies.length} policy ref(s) in agent config match no policy resource ` +
        `in this deploy. One that is not an existing policy id refuses every action ` +
        `at runtime: ${missingPolicies.join(", ")}`,
    );
  }
  const reservedResources = result.warnings?.reservedResources ?? [];
  if (reservedResources.length > 0) {
    printWarning(
      `Kept on prune, a reserved sandbox instance is still live: ` +
        `${reservedResources.join(", ")}. Terminate it from the dashboard, then deploy again.`,
    );
  }
}

async function dev(args: string[]): Promise<void> {
  await ensureDevOnboarding(args);

  if (hasFlag(args, "--once")) {
    const start = performance.now();
    await syncDev(args, !process.env.BROODS_SUPPRESS_DEV_TARGET);
    printReadyLine(performance.now() - start);

    return;
  }

  // Each sync is a fresh `dev --once` child: Bun's import cache ignores query strings, so an
  // in-process watch never sees edits. Children share a file of declined deletes.
  const declinedFile = join(tmpdir(), `broods-declined-${process.pid}.txt`);
  const childEnv = {
    ...process.env,
    BROODS_DECLINED_FILE: declinedFile,
    BROODS_SUPPRESS_DEV_TARGET: "1",
    BROODS_RELOAD_ENV: "1",
  };

  const { compiled, auth } = await loadDevTarget(args, outlineProject);
  printDevTarget(args, compiled, auth);
  await warnOnOutdatedCli();

  // Live logs like `convex dev`, retried after each sync: a new stage has none until a deploy.
  const logController = new AbortController();
  let logs: "off" | "on" | "failed" = "off";
  let hinted = false;
  const startLogs = (): void => {
    if (logs !== "off") return;
    logs = "on";
    void streamDevLogs(args, logController.signal).then((outcome): void => {
      if (outcome === "refused" && !hinted) {
        hinted = true;
        console.log("· live logs start after the first sync lands.");
      }
      logs = outcome === "failed" ? "failed" : "off";
    });
  };
  const watcher = watchSource(
    resolve(process.cwd(), PROJECT_DIR),
    async (): Promise<void> => {
      try {
        await runSyncChild(args, childEnv);
      } finally {
        startLogs();
      }
    },
  );

  process.on("SIGINT", (): never => {
    logController.abort();
    watcher.close();
    process.exit(0);
  });
}

// "refused" (no deployment yet) and "dropped" retry after the next sync; "failed" is printed.
async function streamDevLogs(
  args: string[],
  signal: AbortSignal,
): Promise<"refused" | "dropped" | "failed"> {
  let session: ObservabilityClientOptions;
  try {
    session = await openStageSession(args);
  } catch (error) {
    if (error instanceof StageSessionRefusedError) return "refused";
    console.log(
      `· live logs off. ${error instanceof Error ? error.message : String(error)}`,
    );

    return "failed";
  }

  const minLevel = resolveMinLevel(args);
  try {
    for await (const entry of subscribeObservabilityLogs(session, {
      backfill: 0,
      keepReconnecting: true,
      minLevel: minLevel,
      signal: signal,
      onReconnect: printReconnect,
    })) {
      console.log(formatObservabilityEntry(entry));
    }
  } catch (error) {
    if (!signal.aborted) {
      printError(
        `live logs: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return "dropped";
}

async function ensureDevOnboarding(args: string[]): Promise<void> {
  await ensureProjectShell();
  await ensureAgentSkill(false);
  await ensureLocalDevDefaults(args);
}

async function ensureAgentSkill(force: boolean): Promise<void> {
  const cwd = process.cwd();
  const markers = [".agent", ".agents", ".claude", "AGENTS.md", "CLAUDE.md"];
  const found = await Promise.all(
    markers.map((marker): Promise<boolean> => pathExists(resolve(cwd, marker))),
  );
  if (!found.includes(true)) return;

  const root = resolve(cwd, AGENT_SKILL_DIR);
  if (!force && (await pathExists(resolve(root, "SKILL.md")))) return;

  // A cloned repo can plant a symlink under .agents; never write through one.
  const skillRel = join(AGENT_SKILL_DIR, "SKILL.md");
  const onboardRel = join(AGENT_SKILL_DIR, "scripts", "onboard.sh");
  for (const rel of [skillRel, onboardRel]) {
    if (await hasSymlinkComponent(cwd, rel)) {
      printWarning(`Skipped the agent skill: ${rel} crosses a symlink.`);

      return;
    }
  }

  await mkdir(resolve(root, "scripts"), { recursive: true });
  await writeFile(resolve(root, "SKILL.md"), agentSkillText);
  const onboardPath = resolve(root, "scripts", "onboard.sh");
  await writeFile(onboardPath, agentSkillOnboardText);
  await chmod(onboardPath, 0o755);
  printSuccess(`Installed the broods agent skill at ${AGENT_SKILL_DIR}/`);
}

async function hasSymlinkComponent(
  cwd: string,
  relPath: string,
): Promise<boolean> {
  let current = cwd;
  for (const segment of relPath.split(sep)) {
    current = resolve(current, segment);
    try {
      if ((await lstat(current)).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }

  return false;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);

    return true;
  } catch {
    return false;
  }
}

async function ensureProjectShell(): Promise<void> {
  const root = resolve(process.cwd(), PROJECT_DIR);
  await mkdir(resolve(root, GENERATED_DIR), { recursive: true });

  const files: string[] = [];
  await collectSourceFiles(root, files);
  if (files.length > 0) return;

  await writeStarter(resolve(root, "index.ts"), starterAgent(), false);
  await writeStarter(
    resolve(root, ".gitignore"),
    "_generated\n.cache\n",
    false,
  );
  printSuccess(`Created starter ${PROJECT_DIR}/`);
  const installed = (
    module.createRequire(join(root, "index.ts")).resolve.paths("broods") ?? []
  ).some((dir): boolean => existsSync(join(dir, "broods")));
  if (!installed)
    console.log(
      "· For editor types, run `npm install broods` or `bun add broods`.",
    );
}

async function ensureLocalDevDefaults(args: string[]): Promise<void> {
  const path = resolve(process.cwd(), ".env.local");
  const current = await readTextIfExists(path);
  const values = parseDotenv(current);
  const stageValue = values.BROODS_STAGE;
  const missing = [
    "BROODS_DASHBOARD_URL",
    "BROODS_BASE_URL",
    "BROODS_PROJECT",
    "BROODS_REGION",
  ].filter((key): boolean => values[key] === undefined);
  if (missing.length === 0 && stageValue !== undefined) return;
  const needsProject = values.BROODS_PROJECT === undefined;
  const needsStage = stageValue === undefined;
  const needsRegion = values.BROODS_REGION === undefined;

  const runtime = loadBroodsRuntimeConfig();
  const dashboardUrl =
    optionValue(args, "--dashboard-url") ??
    runtime.dashboardUrl ??
    DEFAULT_DASHBOARD_URL;
  let project =
    optionValue(args, "--project") ??
    process.env.BROODS_PROJECT ??
    inferProjectName(process.cwd());
  let stage =
    optionValue(args, "--stage") ?? process.env.BROODS_STAGE ?? "development";
  let region =
    optionValue(args, "--region") ??
    process.env.BROODS_REGION ??
    DEFAULT_SERVICE_REGION;

  if (process.stdin.isTTY && needsProject) {
    const auth = await requireAuthOrLogin(
      dashboardUrl,
      optionValue(args, "--base-url"),
    );
    const client = new BroodsSyncClient({
      baseUrl: auth.baseUrl,
      token: auth.token,
    });
    const context = await getOnboardingContextOrFallback(client, auth);
    const selectedContext = await selectOnboardingOrg(client, context);
    project = await selectOnboardingProject(selectedContext, project);
    if (!project.trim()) throw new Error("Project name is required.");
  }

  if (process.stdin.isTTY && needsStage) {
    stage = await promptText("Stage", stage);
    if (!stage.trim()) throw new Error("Stage is required.");
  }

  if (process.stdin.isTTY && needsRegion) {
    const regions = SERVICE_REGIONS.filter((entry): boolean =>
      LIVE_DEPLOYMENT_REGIONS.includes(entry.region),
    );
    region = await promptSelect(
      "Select service region",
      regions,
      (entry): string => entry.label,
      regions.findIndex((entry): boolean => entry.region === region),
    ).then((entry): DeploymentRegion => entry.region);
  }

  await writeLocalEnvDefaults({
    dashboardUrl: dashboardUrl,
    baseUrl: runtime.baseUrl ?? gatewayUrlForDashboard(dashboardUrl),
    project: project,
    stage: stage,
    region: region,
    force: false,
  });
}

async function getOnboardingContextOrFallback(
  client: BroodsSyncClient,
  auth: Awaited<ReturnType<typeof requireAuthOrLogin>>,
): Promise<CliOnboardingContext> {
  try {
    return await client.getOnboarding();
  } catch (error) {
    if (!(error instanceof RouteNotMountedError) || !auth.org) throw error;
    printWarning(
      "This broods server cannot list your orgs yet; using the org from your login.",
    );

    return {
      currentOrgId: auth.org.id,
      orgs: [
        {
          id: auth.org.id,
          name: auth.org.name,
          slug: auth.org.slug,
          role: "admin",
          accountStatus: "active",
        },
      ],
      projects: [],
    };
  }
}

async function applyOrgSelection(
  client: BroodsSyncClient,
  auth: StoredAuthConfig,
  context: CliOnboardingContext,
  args: string[],
): Promise<void> {
  const org = context.orgs.find(
    (entry): boolean => entry.id === context.currentOrgId,
  );
  if (!org) {
    throw new Error("Selected organization is not visible to this login");
  }

  if (process.env.BROODS_TOKEN) {
    printWarning(
      "BROODS_TOKEN is set, so the switch applies to this token only and was not stored.",
    );
  } else {
    await writeStoredAuth({
      ...auth,
      org: { id: org.id, name: org.name, slug: org.slug },
      ...(context.account
        ? {
            account: {
              id: context.account.id,
              username: context.account.username,
            },
          }
        : {}),
    });
  }

  console.log(`Org: ${formatOrgChoice(org)}`);
  console.log(
    `Projects: ${context.projects.length > 0 ? context.projects.map((entry): string => entry.name).join(", ") : "none yet"}`,
  );
  await syncRuntimeKeyForScope(client, targetScope(args));
}

async function syncRuntimeKeyForScope(
  client: BroodsSyncClient,
  scope: { project: string; stage: string },
): Promise<void> {
  let key: Awaited<ReturnType<BroodsSyncClient["getRuntimeKey"]>>;
  try {
    key = await client.getRuntimeKey(scope.project, scope.stage);
  } catch (error) {
    printWarning(
      `Could not read the runtime key for ${scope.project}/${scope.stage} ` +
        `(${error instanceof Error ? error.message : String(error)}). ` +
        "BROODS_API_KEY still points at the previous scope. Run `broods whoami` to check it.",
    );

    return;
  }
  if (!key?.apiKey) {
    printWarning(
      `${scope.project}/${scope.stage} is not synced here yet, so BROODS_API_KEY still points at the previous scope. Run \`broods dev\`.`,
    );

    return;
  }

  // A shell export shadows .env.local, so a matching process.env does not prove it current.
  const shadowed = isShellOwnedEnv("BROODS_API_KEY");
  if (!shadowed && process.env.BROODS_API_KEY === key.apiKey) return;

  await writeEnvValue("BROODS_API_KEY", key.apiKey);
  printSuccess(`Wrote BROODS_API_KEY (${key.keyHint}) to .env.local`);
  warnShellShadowedEnv("BROODS_API_KEY", shadowed);
}

// Sample `shadowed` before the write, which makes the file and process.env agree again.
function warnShellShadowedEnv(name: string, shadowed: boolean): void {
  if (!shadowed) return;
  printWarning(
    `${name} is exported in your shell, which wins over .env.local. ` +
      `Run \`unset ${name}\` or the next broods command keeps the old value.`,
  );
}

function formatOrgChoice(org: CliOnboardingOrg): string {
  const suffix =
    org.role === "owner" || org.role === "admin" ? org.role : "member";
  const plan = org.plan ? `, ${org.plan} plan` : "";

  return `${org.name} (${org.slug}, ${suffix}${plan})`;
}

function formatProjectChoice(project: CliOnboardingProject): string {
  return project.slug === project.name
    ? project.name
    : `${project.name} (${project.slug})`;
}

// A branch flag: its name, null for `none`, unset when the flag is absent.
function branchOption(args: string[], name: string): string | null | undefined {
  const value = optionValue(args, name);
  if (
    value === undefined &&
    args.some((arg): boolean => arg.startsWith(name))
  ) {
    throw new Error(`${name} needs a branch name, or none.`);
  }

  return value === "none" ? null : value;
}

function describeContents(project: CliProject): string {
  return project.empty
    ? "nothing (it is already empty)"
    : `${project.stageCount} stage(s), ${project.agentCount} agent(s), ${project.variableCount} env var(s), ${project.deploymentCount} deployment(s), ${project.fileCount} workspace file(s)`;
}

function formatProject(project: CliProject, current: string): string {
  const contents = project.empty ? "empty" : describeContents(project);

  return formatChoiceRow(
    `${project.name}: ${contents}`,
    project.name === current || project.slug === current,
  );
}

// Each mapped stage's branch with its latest run, then what needs attention.
function printGitHubLink(
  link: CliGitHubLink,
  deploys: CliGitHubStatus["deploys"] = [],
): void {
  console.log(`  folder       ${link.rootDirectory || "/"}`);
  const stages = [
    ["Production", link.productionBranch],
    ["Development", link.developmentBranch],
  ] as const;
  for (const [stage, branch] of stages) {
    if (!branch) continue;
    const run = deploys.find((entry): boolean => entry.branch === branch);
    const state = !run
      ? "no deploy yet"
      : run.status !== "completed"
        ? "deploying"
        : run.conclusion === "success"
          ? "deployed"
          : "failed";
    console.log(
      `  ${stage.padEnd(12)} ${branch}  ${state}${run ? `  ${run.sha.slice(0, 7)}  ${run.url}` : ""}`,
    );
  }
  if (!link.protectedSecrets) {
    printWarning(
      "This plan has no environments on private repos, so the deploy keys are repo secrets any branch's workflow can read.",
    );
  }
  if (link.setupPullRequestUrl) {
    printWarning(
      `A protected branch got the workflow as a pull request; merge it to deploy on push: ${link.setupPullRequestUrl}`,
    );
  }
}

// Resolves the name to an id first, so the server deletes exactly the stage the prompt showed.
async function deleteStage(
  client: BroodsSyncClient,
  scope: { project: string; stage: string },
  needle: string | undefined,
  confirmed: boolean,
): Promise<void> {
  const name = needle ?? (await promptText("Stage to delete", ""));
  if (!name.trim()) throw new Error("Stage name is required.");
  const stages = await client.listStages(scope.project);
  const target = stages.find((stage): boolean =>
    stageNameEquals(stage.name, name),
  );
  if (!target) {
    throw new Error(
      `${scope.project} has no stage "${name}". Existing: ${stages.map((stage): string => stage.name).join(", ")}.`,
    );
  }
  if (!confirmed) {
    console.log(
      `Deleting ${formatStageDetail(target)} removes everything under it.`,
    );
    const agreed = await promptConfirm(
      `Permanently delete stage ${target.name} of ${scope.project}?`,
    );
    if (!agreed) {
      console.log("Left it alone. Pass --yes to skip this prompt.");

      return;
    }
  }
  const deleted = await client.deleteStage(target.id);
  if (!deleted) throw new Error(`Stage ${target.name} was not found.`);
  printSuccess(
    `Deleted stage ${formatStageDetail(deleted)} of ${scope.project}`,
  );
  if (stageNameEquals(deleted.name, scope.stage)) {
    console.log(
      "That was the stage this directory points at. Switch with `broods stage use <name>`.",
    );
  }
}

function formatStage(stage: CliStage, current: string): string {
  return formatChoiceRow(
    formatStageDetail(stage),
    stageNameEquals(stage.name, current),
  );
}

function formatStageDetail(stage: CliStage): string {
  const region = stage.deploymentRegion ? `, ${stage.deploymentRegion}` : "";

  return `${stage.name} (${stage.kind}${region}): ${stage.agentCount} agent(s), ${stage.variableCount} env var(s)`;
}

function stageNameEquals(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function targetScope(args: string[]): { project: string; stage: string } {
  loadBroodsRuntimeConfig();

  return {
    project:
      optionValue(args, "--project") ??
      process.env.BROODS_PROJECT ??
      inferProjectName(process.cwd()),
    stage:
      optionValue(args, "--stage") ?? process.env.BROODS_STAGE ?? "development",
  };
}

async function selectOnboardingOrg(
  client: BroodsSyncClient,
  context: CliOnboardingContext,
): Promise<CliOnboardingContext> {
  const activeOrgs = context.orgs.filter(
    (org): boolean => org.accountStatus === "active",
  );
  const createNew = { kind: "create" as const, name: "New organization" };
  const selected = await promptSelect(
    "Select organization",
    [...activeOrgs, createNew],
    (entry): string =>
      "kind" in entry ? "Create new organization" : formatOrgChoice(entry),
    activeOrgs.findIndex((org): boolean => org.id === context.currentOrgId),
  );

  if ("kind" in selected) {
    const name = await promptText(
      "Organization name",
      inferProjectName(process.cwd()),
    );
    if (!name.trim()) throw new Error("Organization name is required.");

    return await client.createOnboardingOrg(name);
  }

  return selected.id === context.currentOrgId
    ? context
    : await client.selectOnboardingOrg(selected.id);
}

function defaultProjectName(
  context: CliOnboardingContext,
  inferred: string,
): string {
  const exact = context.projects.find(
    (project): boolean =>
      project.name === inferred || project.slug === inferred,
  );

  return exact?.name ?? inferred;
}

function findProject(
  context: CliOnboardingContext,
  needle: string,
): CliOnboardingProject | undefined {
  return context.projects.find(
    (project): boolean => project.name === needle || project.slug === needle,
  );
}

async function selectOnboardingProject(
  context: CliOnboardingContext,
  inferred: string,
): Promise<string> {
  const suggested = defaultProjectName(context, inferred);
  if (context.projects.length === 0) {
    return promptText("Project name", suggested);
  }

  for (;;) {
    const answer = await promptSelectOrText(
      "Select project",
      context.projects,
      formatProjectChoice,
      { hint: "type a new project name", defaultValue: suggested },
    );
    const name = typeof answer === "string" ? answer : answer.name;
    const existing = findProject(context, name);
    if (!existing) return name;
    if (
      await promptConfirm(
        `Continue with the existing project ${existing.name}?`,
      )
    ) {
      return existing.name;
    }
  }
}

function runSyncChild(args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolvePromise, reject): void => {
    const entryPoint = process.argv[1] ?? "";
    const child = spawn(
      process.execPath,
      [
        entryPoint,
        "dev",
        "--once",
        ...process.argv.filter((arg): boolean => GLOBAL_FLAGS.has(arg)),
        ...args,
      ],
      {
        stdio: "inherit",
        env: env,
      },
    );
    child.on("error", reject);
    child.on("exit", (code, signal): void => {
      if (code === 0) {
        resolvePromise();

        return;
      }
      reject(
        new Error(
          // The child already printed why; say what happens next.
          signal
            ? `Sync stopped (${signal}). Watching for changes: save a file in broods/ to retry.`
            : "Sync failed. Watching for changes: fix it, then save a file in broods/ to retry.",
        ),
      );
    });
  });
}

async function syncDev(
  args: string[],
  showTarget: boolean,
): Promise<RemoteManifestResponse> {
  const { compiled, auth } = await loadDevTarget(args, compileProject);
  if (showTarget) {
    printDevTarget(args, compiled, auth);
    await warnOnOutdatedCli();
  }
  const client = new BroodsSyncClient({
    baseUrl: auth.baseUrl,
    token: auth.token,
  });

  const { project, stage } = compiled.manifest;
  const [refs, first] = await Promise.all([
    inspectEnvRefs(client, compiled.manifest),
    client.getManifest(project, stage),
  ]);
  // The sync rejects unresolved env refs, so .env.local values go up first.
  const pushed = await pushLocalEnvVars(
    client,
    compiled.manifest,
    await askForUnresolvedEnv(refs),
  );
  if (pushed.length > 0) printEnvSync(pushed);

  for (let attempt = 1; ; attempt += 1) {
    try {
      const remote =
        attempt === 1 && pushed.length === 0
          ? first
          : await client.getManifest(project, stage);

      return await syncDevOnce(client, compiled, remote);
    } catch (error) {
      if (
        !(error instanceof ManifestConflictError) ||
        attempt === DEV_SYNC_ATTEMPTS
      )
        throw error;
      printWarning("Stage changed in another session. Re-reading...");
    }
  }
}

async function syncDevOnce(
  client: BroodsSyncClient,
  compiled: CompiledProject,
  remote: RemoteManifestResponse | null,
): Promise<RemoteManifestResponse> {
  const { manifest, resourceAliases, channels } = compiled;
  const diff = diffManifests(manifest, remote?.manifest ?? null);
  printDiffEntries(
    diff.filter((entry): boolean => entry.operation !== "delete"),
  );

  // Deletes wait for the prompt below, so an edit in progress never destroys history.
  // A stage that does not exist yet is revision 0, so two first syncs still conflict.
  const source = await sourceToStore();
  let result = await client.putManifest(
    manifest,
    false,
    false,
    remote === null ? 0 : remote.revision,
    source,
  );
  await writeGeneratedFiles(
    manifest,
    result.ids,
    process.cwd(),
    resourceAliases,
    result.deployment,
    channels,
  );
  await ensureGitIgnore();

  const declined = await loadDeclinedDeletes();
  const deletes = diff.filter((entry): boolean => entry.operation === "delete");
  const undecided = deletes.filter(
    (entry): boolean => !declined.has(`${entry.kind}:${entry.name}`),
  );
  const chosen: DiffEntry[] = [];
  if (undecided.length > 0) {
    printWarning("These remote resources are no longer declared locally:");
    printDiffEntries(undecided);
    for (const entry of undecided) {
      const key = `${entry.kind}:${entry.name}`;
      if (
        await promptConfirm(
          `Delete ${key} from ${manifest.project}/${manifest.stage}?`,
        )
      )
        chosen.push(entry);
      else await rememberDeclinedDeletes([key]);
    }
  }
  if (chosen.length > 0) {
    result = await client.putManifest(
      manifest,
      chosen.map(({ kind, name }): CliPruneTarget => ({
        kind: kind,
        name: name,
      })),
      false,
      result.revision,
      source,
    );
    await writeGeneratedFiles(
      manifest,
      result.ids,
      process.cwd(),
      resourceAliases,
      result.deployment,
      channels,
    );
  }

  const kept = deletes.filter((entry): boolean => !chosen.includes(entry));
  if (kept.length > 0) {
    const names = kept
      .map((entry): string => `${entry.kind}:${entry.name}`)
      .join(", ");
    printWarning(
      `${kept.length} undeclared resource(s) kept remotely: ${names}. Re-declare in code or run \`deploy --prune\` to remove.`,
    );
  }

  await applyDeploymentKey(client, manifest, result.deployment);
  printChannelEndpoints(channels, result);
  printSyncWarnings(result);

  return result;
}

function printChannelEndpoints(
  channels: CompiledProject["channels"],
  result: RemoteManifestResponse,
): void {
  const deployment = result.deployment;
  if (!deployment || channels.length === 0) return;
  const client = new BroodsClient();
  // The URL carries no agent, so every channel of one type shares it.
  const aliasesByType = new Map<(typeof channels)[number]["type"], string[]>();
  for (const channel of channels) {
    if (!result.ids.agents[channel.agentName]) continue;
    const aliases = aliasesByType.get(channel.type) ?? [];
    aliases.push(channel.alias);
    aliasesByType.set(channel.type, aliases);
  }

  const isProduction =
    deployment.stageKind === undefined || deployment.stageKind === "production";
  for (const [type, aliases] of aliasesByType) {
    const url = isProduction
      ? client.accountWebhookUrl(deployment.accountId, type)
      : client.stageWebhookUrl(
          deployment.accountId,
          deployment.endpointId,
          type,
        );
    console.log(
      `Channel ${aliases.join(", ")} (${type}): ${url}${type === "pancake" ? "?secret=<PANCAKE_WEBHOOK_SECRET>" : ""}`,
    );
  }
}

type EnvRefState = "synced" | "drifted" | "unset" | "stage-only" | "unresolved";

interface EnvRef {
  name: string;
  state: EnvRefState;
}

// `BROODS_*` configure the CLI itself and never belong in a stage's variable store.
async function inspectEnvRefs(
  client: BroodsSyncClient,
  manifest: ManifestOutline,
): Promise<EnvRef[]> {
  const names = collectEnvRefNames(manifest).filter(
    (name): boolean => !name.startsWith("BROODS_"),
  );
  if (names.length === 0) return [];
  const remote = new Map(
    (await client.listEnv(manifest.project, manifest.stage)).map(
      (entry): [string, string] => [entry.name, entry.valueDigest],
    ),
  );

  return names.map((name): EnvRef => ({
    name: name,
    state: envRefState(name, remote),
  }));
}

// In a TTY, asks for each `env()` value nothing holds yet and saves it to `.env.local`.
async function askForUnresolvedEnv(refs: EnvRef[]): Promise<EnvRef[]> {
  const missing = namesInState(refs, "unresolved");
  if (missing.length === 0 || !process.stdin.isTTY) return refs;
  console.log(
    `The project needs ${missing.length === 1 ? "a value" : `${missing.length} values`} no one has set yet. ` +
      "Input is hidden and saved to .env.local, which stays out of git.",
  );
  for (const name of missing) {
    const value = await promptSecret(name, { optional: true });
    if (value) await writeEnvValue(name, value);
  }

  return refs.map((ref): EnvRef =>
    ref.state === "unresolved" && process.env[ref.name]
      ? { ...ref, state: "unset" }
      : ref,
  );
}

async function pushLocalEnvVars(
  client: BroodsSyncClient,
  manifest: ManifestOutline,
  refs: EnvRef[],
): Promise<string[]> {
  const pushable = refs
    .filter((ref): boolean => ref.state === "unset" || ref.state === "drifted")
    .map((ref): string => ref.name);
  if (pushable.length === 0) return [];

  await Promise.all(
    pushable.map((name): Promise<void> =>
      client.setEnv(manifest.project, manifest.stage, name, process.env[name]!),
    ),
  );

  return pushable;
}

function printEnvDriftWarning(refs: EnvRef[], target: string): void {
  const drifted = namesInState(refs, "drifted");
  if (drifted.length > 0) {
    printWarning(
      `.env.local and ${target} disagree on ${drifted.length} variable(s): ${drifted.join(", ")}. ` +
        "Run `broods env sync` to push the local values.",
    );
  }
}

function envRefState(name: string, remote: Map<string, string>): EnvRefState {
  const local = process.env[name];
  const digest = remote.get(name);
  if (local === undefined || local === "") {
    return digest === undefined ? "unresolved" : "stage-only";
  }
  if (digest === undefined) return "unset";

  return digest === hashEnvValue(local) ? "synced" : "drifted";
}

function hashEnvValue(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function namesInState(refs: EnvRef[], state: EnvRefState): string[] {
  return refs
    .filter((ref): boolean => ref.state === state)
    .map((ref): string => ref.name);
}

async function loadDevTarget<Project extends ProjectOutline>(
  args: string[],
  load: (options: CompileOptions) => Promise<Project>,
): Promise<{
  compiled: Project;
  auth: Awaited<ReturnType<typeof requireAuth>>;
}> {
  const compiled = await load({
    project: optionValue(args, "--project"),
    stage: optionValue(args, "--stage"),
    command: "dev",
  });
  const auth = await requireAuth(
    optionValue(args, "--base-url") ?? compiled.config.baseUrl,
  );

  return { compiled: compiled, auth: auth };
}

function printDevTarget(
  args: string[],
  { manifest, config }: ProjectOutline,
  auth: Awaited<ReturnType<typeof requireAuth>>,
): void {
  const runtime = loadBroodsRuntimeConfig();
  printDeploymentTarget({
    project: manifest.project,
    stage: manifest.stage,
    dashboardUrl:
      optionValue(args, "--dashboard-url") ??
      runtime.dashboardUrl ??
      auth.dashboardUrl ??
      config.dashboardUrl ??
      DEFAULT_DASHBOARD_URL,
  });
}

async function loadDeclinedDeletes(): Promise<Set<string>> {
  const path = process.env.BROODS_DECLINED_FILE;
  if (!path) return new Set();
  const text = await readTextIfExists(path);

  return new Set(
    text
      .split(/\r?\n/)
      .map((line): string => line.trim())
      .filter(Boolean),
  );
}

async function rememberDeclinedDeletes(keys: string[]): Promise<void> {
  const path = process.env.BROODS_DECLINED_FILE;
  if (!path || keys.length === 0) return;
  await writeFile(path, `${keys.join("\n")}\n`, { flag: "a" });
}

async function envCommand(args: string[]): Promise<void> {
  const [subcommand, name] = positionalArgs(args);
  if (!subcommand) {
    console.log(renderCommandHelp("env", args));

    return;
  }
  const isList = subcommand === "list" || subcommand === "ls";
  const isRemove = subcommand === "rm" || subcommand === "remove";
  const isGet = subcommand === "get";
  const isSync = subcommand === "sync";
  const needsName = subcommand === "set" || isRemove || isGet;
  if (!isList && !isSync && !needsName) {
    throw new Error(
      `Unknown env subcommand: ${subcommand}\n\n${commandHelp("env")}`,
    );
  }
  if (needsName && !name) {
    throw new Error(
      `broods env ${subcommand} needs a variable name.\n\n${commandHelp("env")}`,
    );
  }

  const { manifest, config } = await outlineProject({
    project: optionValue(args, "--project"),
    stage: optionValue(args, "--stage"),
    command: "dev",
  });
  const auth = await requireAuth(
    optionValue(args, "--base-url") ?? config.baseUrl,
  );
  const client = new BroodsSyncClient({
    baseUrl: auth.baseUrl,
    token: auth.token,
  });
  const target = `${manifest.project}/${manifest.stage}`;

  if (isSync) {
    await syncEnvFromLocal(client, manifest, target);

    return;
  }

  if (isList) {
    const variables = await client.listEnv(manifest.project, manifest.stage);
    if (variables.length === 0) {
      console.log(`No environment variables set for ${target}.`);

      return;
    }
    console.log(`Environment variables for ${target} (values hidden):`);
    for (const variable of variables) console.log(`  ${variable.name}`);

    return;
  }

  if (isGet) {
    const value = await client.getEnv(manifest.project, manifest.stage, name!);
    if (value === null) {
      printError(`${name} is not set for ${target}`);
      process.exitCode = 1;

      return;
    }
    console.log(value);

    return;
  }

  if (isRemove) {
    await client.removeEnv(manifest.project, manifest.stage, name!);
    printSuccess(`Removed ${name} from ${target}`);

    return;
  }

  const value = await promptSecret(name!);
  await client.setEnv(manifest.project, manifest.stage, name!, value);
  printSuccess(`Stored ${name} for ${target}`);
}

// `broods sandbox add`: a dashboard-owned sandbox; the other sandbox verbs live in sandbox.ts.
async function addSandbox(args: string[]): Promise<void> {
  const name = positionalArgs(args)[1];
  if (!name)
    throw new Error(`broods sandbox add needs a name.\n\n${SANDBOX_HELP}`);
  const scope = targetScope(args);
  const auth = await requireAuth(optionValue(args, "--base-url"));
  const agent = optionValue(args, "--agent");
  const added = await new BroodsSyncClient({
    baseUrl: auth.baseUrl,
    token: auth.token,
  }).addSandbox(scope.project, scope.stage, { name: name, agent: agent });
  printSuccess(
    `Added sandbox ${added.name} to ${scope.project}/${scope.stage}` +
      (agent ? `, connected to ${agent}` : ""),
  );
}

async function syncEnvFromLocal(
  client: BroodsSyncClient,
  manifest: ManifestOutline,
  target: string,
): Promise<void> {
  const refs = await inspectEnvRefs(client, manifest);
  if (refs.length === 0) {
    console.log('No env("NAME") references in this project.');

    return;
  }

  const pushed = await pushLocalEnvVars(client, manifest, refs);
  if (pushed.length > 0) printEnvSync(pushed);
  const alreadyInStep = namesInState(refs, "synced").length;
  console.log(
    pushed.length > 0
      ? `${alreadyInStep} other referenced variable(s) already in step with ${target}.`
      : `${alreadyInStep} referenced variable(s) already in step with ${target}.`,
  );

  const stageOnly = namesInState(refs, "stage-only");
  if (stageOnly.length > 0) {
    console.log(
      `${stageOnly.length} referenced variable(s) live only on ${target}: ${stageOnly.join(", ")}`,
    );
  }

  const unresolved = namesInState(refs, "unresolved");
  if (unresolved.length > 0) {
    printWarning(
      `${unresolved.length} referenced variable(s) with no value here or on ${target}: ` +
        `${unresolved.join(", ")}. Put them in .env.local, or run \`broods env set <NAME> --stage ${manifest.stage}\`.`,
    );
  }
}

function resolveMinLevel(args: string[]): LogLevel {
  if (hasFlag(args, "--all")) return "DEBUG";
  const raw = optionValue(args, "--level");
  if (raw === undefined && hasFlag(args, "--level")) {
    throw new Error(
      "Missing value for --level. Use DEBUG, INFO, WARN, or ERROR.",
    );
  }
  if (!raw) return "WARN";
  const upper = raw.toUpperCase();
  if (upper === "DEBUG") return "DEBUG";
  if (upper === "INFO") return "INFO";
  if (upper === "WARN" || upper === "WARNING") return "WARN";
  if (upper === "ERROR") return "ERROR";
  throw new Error(
    `Unknown log level: ${raw}. Use DEBUG, INFO, WARN, or ERROR.`,
  );
}

// A stage ticket from the `broods login` token, never the runtime key: that one sits in
// frontends. Project and stage come back as slugs, which the gateway paths match on.
async function openStageSession(
  args: string[],
  target?: { project: string; stage: string },
): Promise<ObservabilityClientOptions> {
  const configured = target ?? resolveProjectStage(args);
  const auth = await accountAuth(args);
  const client = new BroodsSyncClient({
    baseUrl: auth.baseUrl,
    token: auth.token,
  });
  const session = await client.mintStageSession(
    configured.project,
    configured.stage,
  );
  // A socket closes when its ticket expires, so each later call mints a full-lifetime one.
  let unused: CliStageSession | undefined = session;
  const credential = async (): Promise<string> => {
    const fresh =
      unused ??
      (await client.mintStageSession(configured.project, configured.stage));
    unused = undefined;

    return fresh.token;
  };

  // The socket must open on the server that issued the ticket: prod rejects a dev-minted one.
  return {
    baseUrl: auth.baseUrl,
    credential: credential,
    project: session.projectSlug,
    stage: session.stageSlug,
  };
}

function levelHint(minLevel: LogLevel): string {
  return minLevel === "WARN" ? " (--all for INFO too)" : "";
}

// stderr, so `logs --json` stays parseable.
function printReconnect(attempt: number, reason: string): void {
  console.error(
    formatWarning(`Reconnecting to live logs (attempt ${attempt}): ${reason}`, {
      stream: "stderr",
    }),
  );
}

// Sandbox lines are raw guest output: strip escapes before they move the cursor or retitle.
function formatObservabilityEntry(entry: ObservabilityLogEntry): string {
  const time = new Date(entry.ts).toISOString().slice(11, 23);
  const level = entry.level.padEnd(5);
  const message = stripVTControlCharacters(entry.message);
  if (entry.eventType === "sandbox") {
    const { sandbox = "-", jobId = "-" } = (entry.data ?? {}) as SandboxLogData;

    return `${time} ${stripVTControlCharacters(sandbox)} ${jobId} ${message}`;
  }

  return `${time} ${level} ${entry.eventType} ${message}`;
}

async function streamLogs(args: string[]): Promise<void> {
  const session = await openStageSession(args);
  const { project, stage } = session;
  const minLevel = resolveMinLevel(args);

  const controller = new AbortController();
  const onSigint = (): void => controller.abort();
  process.on("SIGINT", onSigint);

  console.log(
    `Streaming live logs for ${project}/${stage} [${minLevel}+]` +
      levelHint(minLevel) +
      ", Ctrl+C to stop",
  );

  try {
    for await (const entry of subscribeObservabilityLogs(session, {
      backfill: 0,
      minLevel: minLevel,
      signal: controller.signal,
      onReconnect: printReconnect,
    })) {
      console.log(formatObservabilityEntry(entry));
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      printError(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  } finally {
    process.off("SIGINT", onSigint);
  }
}

async function machine(args: string[]): Promise<void> {
  if (hasFlag(args, "--doctor")) {
    await machineDoctor(hasFlag(args, "--request"));

    return;
  }
  if (await machineService(args)) return;
  const sandbox = positionalArgs(args)[0];
  if (!sandbox) {
    const { machineSummary } = await import("./machine-service.ts");
    const summary = machineSummary();
    const help = renderCommandHelp("machine", args);
    console.log(summary ? `${summary}\n${help}` : help);

    return;
  }
  loadBroodsRuntimeConfig(findProjectRoot(process.cwd()) ?? process.cwd());
  if (await reportLocalService(sandbox, args)) return;
  const { resolveMachineTarget, runMachineDaemon } =
    await import("./machine.ts");
  const target = resolveMachineTarget(
    {
      project: optionValue(args, "--project") ?? process.env.BROODS_PROJECT,
      stage: optionValue(args, "--stage") ?? process.env.BROODS_STAGE,
    },
    readStoredLogin(optionValue(args, "--base-url"))?.machine,
  );
  if (target.remembered) {
    console.log(
      `No project in this folder, using project ${target.project}, stage ${target.stage} (last used by broods machine)`,
    );
  }
  const { baseUrl, credential } = await openStageSession(args, target);
  await rememberMachineTarget(baseUrl, target);
  const cwd = resolve(optionValue(args, "--cwd") ?? process.cwd());
  const computer = hasFlag(args, "--computer");
  const allowApps = optionValue(args, "--allow-apps")
    ?.split(",")
    .map((entry): string => entry.trim())
    .filter(Boolean);
  const denyApps = optionValue(args, "--deny-apps")
    ?.split(",")
    .map((entry): string => entry.trim())
    .filter(Boolean);
  const mcpFile = optionValue(args, "--mcp");
  const force = hasFlag(args, "--force");
  const controller = new AbortController();
  // launchd, systemd and `kill` stop a process with SIGTERM, not SIGINT.
  const onStop = (): void => controller.abort();
  process.on("SIGINT", onStop);
  process.on("SIGTERM", onStop);
  console.log(
    `Connecting ${sandbox} to ${baseUrl} (cwd ${cwd}${computer ? ", computer use on" : ""}), Ctrl+C to stop`,
  );

  try {
    await runMachineDaemon({
      allowApps: allowApps,
      baseUrl: baseUrl,
      bash: !hasFlag(args, "--no-bash"),
      computer: computer,
      credential: credential,
      cwd: cwd,
      denyApps: denyApps,
      force: force,
      log: (line: string): void => console.log(line),
      mcpFile: mcpFile ? resolve(mcpFile) : undefined,
      sandbox: sandbox,
      signal: controller.signal,
    });
  } catch (error) {
    printError(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", onStop);
    process.off("SIGTERM", onStop);
  }
  // Node keeps the process alive on a socket whose close the peer never answered.
  if (controller.signal.aborted) process.exit(process.exitCode ?? 0);
}

async function reportLocalService(
  sandbox: string,
  args: string[],
): Promise<boolean> {
  const { localServiceNotice } = await import("./machine-service.ts");
  const baseUrl =
    optionValue(args, "--base-url") ??
    process.env.BROODS_BASE_URL ??
    readStoredLogin()?.baseUrl;
  const notice = localServiceNotice(
    sandbox,
    hasFlag(args, "--computer"),
    baseUrl,
  );
  if (!notice) return false;
  printError(notice);
  process.exitCode = 1;

  return true;
}

// The service subcommands. False when the first word is a sandbox name for the foreground daemon.
async function machineService(args: string[]): Promise<boolean> {
  const [command, ...rest] = positionalArgs(args);
  const flags = args.filter((arg): boolean => arg !== command);
  const service = await import("./machine-service.ts");
  switch (command) {
    case "setup":
      await service.machineSetup(
        flags,
        optionValue(args, "--dashboard-url") ??
          loadBroodsRuntimeConfig().dashboardUrl ??
          DEFAULT_DASHBOARD_URL,
      );
      break;
    case "serve":
      await service.machineServe();
      break;
    case "status":
      service.machineStatus();
      break;
    case "start":
      service.machineStart();
      break;
    case "stop":
      service.machineStop();
      break;
    case "uninstall":
      await service.machineUninstall(flags);
      break;
    case "agents":
      await service.machineAgents(rest);
      break;
    case "no-sleep":
      service.machineNoSleep(rest);
      break;
    default:
      return false;
  }

  return true;
}

async function machineDoctor(request: boolean): Promise<void> {
  try {
    const mark = (ok: boolean): string => (ok ? "granted" : "missing");
    const { repairServiceScreenGrants, serviceScreenStatus } =
      await import("./machine-service.ts");
    const service = serviceScreenStatus();
    if (service) {
      if (!service.computer) {
        console.log(
          `service (${service.sandbox})  screen control is off. Turn on "Screen control" in the Broods menu.`,
        );

        return;
      }
      if (service.state === "stopped" || service.state === "paused") {
        console.log(
          `service (${service.sandbox})  ${service.state}; screen grants cannot be verified until it runs. Run \`broods machine start\`.`,
        );
        process.exitCode = 1;

        return;
      }
      if (!service.screen) {
        console.log(
          service.detail?.startsWith("screen control ")
            ? service.detail
            : `service (${service.sandbox})  waiting for Broods to report screen grants. Run \`broods machine status\` in a moment.`,
        );
        process.exitCode = 1;

        return;
      }
      console.log(`service            ${service.sandbox} (Broods)`);
      console.log(`screen recording   ${mark(service.screen.screenRecording)}`);
      console.log(`accessibility      ${mark(service.screen.accessibility)}`);
      if (!service.screen.screenRecording || !service.screen.accessibility) {
        if (request && repairServiceScreenGrants()) {
          console.log(
            "Opened Privacy Settings and restarted Broods to request permissions. Screen control turns on automatically once both are granted.",
          );
        } else {
          console.log(
            "Run `broods machine --doctor --request` to prompt macOS and open Privacy Settings for Broods.",
          );
        }
        process.exitCode = 1;
      }

      return;
    }
    const { startDesktop } = await import("./desktop.ts");
    const { display, driver, permissions } = await startDesktop(request);
    driver.stop();
    console.log(
      `screenshot frame   ${display.width}x${display.height} (scale ${display.scale.toFixed(2)})`,
    );
    console.log(`screen recording   ${mark(permissions.screenRecording)}`);
    console.log(`accessibility      ${mark(permissions.accessibility)}`);
    if (!permissions.screenRecording || !permissions.accessibility) {
      console.log(
        request
          ? "Approve the prompts, or add this terminal under System Settings > Privacy & Security, then run again."
          : "Run `broods machine --doctor --request` to show the macOS prompts.",
      );
      process.exitCode = 1;
    }
  } catch (error) {
    printError(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

async function logs(args: string[]): Promise<void> {
  const session = await openStageSession(args);
  const { project, stage } = session;
  const sandbox = optionValue(args, "--sandbox");
  if (
    hasFlag(args, "--sandbox") &&
    sandbox !== "all" &&
    !isSandboxLogId(sandbox)
  )
    throw new Error(
      "--sandbox needs `all`, or the instance log id: the UUID shown in the dashboard Instances sheet.",
    );
  // Guest lines carry no level (all are stamped INFO), so WARN would show nothing.
  const minLevel: LogLevel = sandbox ? "DEBUG" : resolveMinLevel(args);
  const limit = Number(
    optionValue(args, "--limit") ?? optionValue(args, "-n") ?? 100,
  );
  if (
    !Number.isInteger(limit) ||
    limit < 0 ||
    limit > MAX_OBSERVABILITY_BACKFILL
  ) {
    throw new Error(
      `--limit must be an integer between 0 and ${MAX_OBSERVABILITY_BACKFILL}`,
    );
  }
  const jsonMode = hasFlag(args, "--json");

  const controller = new AbortController();
  const onSigint = (): void => controller.abort();
  process.on("SIGINT", onSigint);

  // stderr under --json, so stdout carries only entries.
  (jsonMode ? console.error : console.log)(
    `Logs for ${project}/${stage}` +
      (sandbox ? ` sandbox ${sandbox}` : "") +
      ` [${minLevel}+]` +
      levelHint(minLevel) +
      ` (backfill ${limit}), Ctrl+C to stop`,
  );

  try {
    for await (const entry of subscribeObservabilityLogs(session, {
      backfill: limit,
      minLevel: minLevel,
      ...(sandbox === "all"
        ? { allSandboxes: true }
        : sandbox
          ? { sandboxId: sandbox }
          : {}),
      signal: controller.signal,
      onReconnect: printReconnect,
    })) {
      if (jsonMode) {
        console.log(JSON.stringify(entry));
      } else {
        console.log(formatObservabilityEntry(entry));
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      printError(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  } finally {
    process.off("SIGINT", onSigint);
  }
}

function limitOption(args: string[]): { limit?: number } {
  const limit = Number(optionValue(args, "--limit"));

  return Number.isInteger(limit) && limit > 0 ? { limit: limit } : {};
}

async function audit(args: string[]): Promise<void> {
  const agent = optionValue(args, "--agent");
  const action = optionValue(args, "--action");
  const result = await (
    await accountClient(args)
  ).readAudit({
    ...limitOption(args),
    ...(agent ? { agentId: agent } : {}),
    ...(action ? { action: action } : {}),
  });
  if (hasFlag(args, "--json")) {
    console.log(JSON.stringify(result, null, 2));

    return;
  }
  console.log(`${result.matched} matched, ${result.scanned}`);
  for (const event of result.events)
    console.log(
      stripVTControlCharacters(
        `${event.at} ${event.action} ${event.resource ?? ""} ${event.summary ?? ""}`.trimEnd(),
      ),
    );
}

async function runs(args: string[]): Promise<void> {
  const configured = resolveProjectStage(args);
  const [verb, id] = positionalArgs(args);
  const agent = optionValue(args, "--agent");
  if (verb !== undefined) {
    if (verb !== "stop" || !id) throw new Error(commandHelp("runs"));
    const auth = await accountAuth(args);
    const session = await new BroodsAccountClient({
      baseUrl: auth.baseUrl,
      sessionToken: auth.token,
    }).openRunSession(configured);
    const stopped = await new BroodsClient(session).stopRun(
      agent && !RUN_ID_PATTERN.test(id)
        ? {
            agentId: await deployedAgentId(auth, configured, agent),
            eventId: id,
          }
        : { runId: id },
    );
    console.log(
      hasFlag(args, "--json")
        ? JSON.stringify(stopped)
        : stopped.stopping
          ? "Stopping at the next model step."
          : stopped.joinedRunId
            ? `Not stopped: this message is part of ${stopped.joinedRunId}. Stop that run instead.`
            : stopped.status === "queued"
              ? "Not stopped: the run is still queued, and will run."
              : `Not stopped: the run is ${stopped.status}.`,
    );

    return;
  }
  const status = optionValue(args, "--status");
  const auth = await accountAuth(args);
  const { incomplete, runs: found } = await new BroodsAccountClient({
    baseUrl: auth.baseUrl,
    sessionToken: auth.token,
  }).listRuns(configured, {
    ...limitOption(args),
    ...(agent
      ? { agentId: await deployedAgentId(auth, configured, agent) }
      : {}),
    ...(status ? { status: status } : {}),
  });
  if (hasFlag(args, "--json")) {
    console.log(
      JSON.stringify({ runs: found, incomplete: incomplete }, null, 2),
    );

    return;
  }
  if (incomplete) printWarning(`Not every run could be read: ${incomplete}`);
  for (const run of found)
    console.log(
      stripVTControlCharacters(
        `${run.at} ${run.status.padEnd(11)} ${formatDuration(run.durationMs).padStart(8)} ${run.traceId} ${run.error ?? run.input ?? ""}`
          .split("\n")[0]
          ?.trimEnd() ?? "",
      ),
    );
}

async function dreams(args: string[]): Promise<void> {
  const [verb, agent] = positionalArgs(args);
  if (!agent || !["list", "start", "undo"].includes(verb ?? ""))
    throw new Error(commandHelp("dreams"));
  const configured = resolveProjectStage(args);
  const auth = await accountAuth(args);
  const client = new BroodsAccountClient({
    baseUrl: auth.baseUrl,
    sessionToken: auth.token,
  });
  const agentId = await deployedAgentId(auth, configured, agent);
  if (verb === "start") {
    const started = await client.startDream(agentId);
    console.log(
      hasFlag(args, "--json")
        ? JSON.stringify({ started: started })
        : started
          ? `Dreaming. See it with: broods dreams list ${agent}`
          : "Nothing to do: no new chats, or a dream is already running.",
    );

    return;
  }
  const found = await client.listDreams(agentId);
  if (verb === "undo") {
    const dream = found.find(({ canUndo }): boolean => canUndo);
    if (!dream) throw new Error("No dream left to undo.");
    await client.undoDream(agentId, dream.dreamId);
    console.log(
      hasFlag(args, "--json")
        ? JSON.stringify({ undone: dream.dreamId })
        : `Undid the dream of ${dream.startedAt}.`,
    );

    return;
  }
  if (hasFlag(args, "--json")) {
    console.log(JSON.stringify({ dreams: found }, null, 2));

    return;
  }
  if (found.length === 0) console.log("No dreams yet.");
  for (const dream of found) {
    const cost =
      dream.costUsd === undefined ? "" : `, $${dream.costUsd.toFixed(4)}`;
    const subject = dream.subject ? ` ${dream.subject}:` : "";
    const state = dream.undoneAt ? "undone" : (dream.error ?? dream.status);
    console.log(
      stripVTControlCharacters(
        `${dream.startedAt}${subject} ${dream.chatsRead} chats read, ${dream.changes.length} changes${cost} (${state})`,
      ),
    );
    for (const { kind, note, title } of dream.changes)
      console.log(
        stripVTControlCharacters(`  ${kind.padEnd(8)} ${title}: ${note}`),
      );
  }
}

// The stage's manifest maps an agent's name to its deployed id; anything else is an id already,
// and so is every value when the manifest cannot be read.
async function deployedAgentId(
  auth: { baseUrl: string; token: string },
  scope: { project: string; stage: string },
  agent: string,
): Promise<string> {
  const remote = await new BroodsSyncClient(auth)
    .getManifest(scope.project, scope.stage)
    .catch((): null => null);
  const agents = remote?.ids.agents ?? {};

  return Object.hasOwn(agents, agent) ? (agents[agent] ?? agent) : agent;
}

async function usage(args: string[]): Promise<void> {
  const view = positionalArgs(args)[0];
  if (view === "resources") {
    await resourceUsage(args);

    return;
  }
  if (view === "bill") {
    await bill(args);

    return;
  }
  const configured = resolveProjectStage(args);
  const result = await (
    await accountClient(args)
  ).readUsage(configured, optionValue(args, "--range") ?? "7d");
  if (!result)
    throw new Error(
      `No deployed stage ${configured.project}/${configured.stage}.`,
    );
  if (hasFlag(args, "--json")) {
    console.log(JSON.stringify(result.totals, null, 2));

    return;
  }
  const { totals } = result;
  console.log(
    `Usage for ${configured.project}/${configured.stage}, ${result.range}`,
  );
  console.log(`  invocations   ${totals.invocations}`);
  console.log(`  model calls   ${totals.modelCalls}`);
  console.log(
    `  tokens        ${totals.totalTokens} (${totals.inputTokens} in, ${totals.outputTokens} out, ${totals.cachedInputTokens} cached)`,
  );
  console.log(`  run time      ${formatDuration(totals.runtimeWallMs)}`);
  console.log(
    `  sandbox CPU   ${formatDuration((totals.agentSandboxCpuUsec + totals.toolSandboxCpuUsec) / 1000)}`,
  );
}

async function bill(args: string[]): Promise<void> {
  const configured = resolveProjectStage(args);
  const result = await (await accountClient(args)).readBill(configured);
  if (!result)
    throw new Error(
      `No deployed stage ${configured.project}/${configured.stage}.`,
    );
  if (hasFlag(args, "--json")) {
    console.log(JSON.stringify(result, null, 2));

    return;
  }
  const { modelCost } = result;
  const unpriced =
    modelCost.unpricedModels.length > 0
      ? ` (not counted: ${modelCost.unpricedModels.join(", ")})`
      : "";
  console.log(`${result.month} for ${configured.project}/${configured.stage}`);
  if (result.enforced)
    console.log(
      `  Broods plan     ${result.plan === "pro" ? "Pro" : "Hobby"}, €${result.planEur}/month`,
    );
  console.log(
    `  model tokens    $${modelCost.soFarUsd.toFixed(2)} so far, $${modelCost.forecastUsd.toFixed(2)} forecast${unpriced}`,
  );
  for (const limit of result.limits) {
    if (limit.used === null) continue;
    const cap = limit.cap === null ? "" : ` of ${limit.cap}`;
    const forecast =
      limit.forecast === null ? "" : `, ${limit.forecast.toFixed(2)} forecast`;
    const out = limit.runsOut ? `, runs out ${limit.runsOut}` : "";
    const extra = limit.extraEur ? `, €${limit.extraEur.toFixed(2)} extra` : "";
    console.log(
      `  ${limit.resource.padEnd(16)}${limit.used.toFixed(2)}${cap}${forecast}${out}${extra}`,
    );
  }
  const { extraUsage } = result;
  if (!extraUsage) return;
  const charged = result.limits.some((limit): boolean =>
    Boolean(limit.extraRateEur),
  );
  if (!charged && extraUsage.soFarEur === 0 && extraUsage.billedEur === 0) {
    return;
  }
  const paused =
    extraUsage.state === "paused"
      ? ", paused until the failed payment is paid"
      : "";
  console.log(
    `  extra usage     €${extraUsage.soFarEur.toFixed(2)} so far, €${extraUsage.billedEur.toFixed(2)} already invoiced${paused}`,
  );
}

async function resourceUsage(args: string[]): Promise<void> {
  loadBroodsRuntimeConfig();
  const project = optionValue(args, "--project") ?? process.env.BROODS_PROJECT;
  if (!project) {
    throw new Error(
      "Project name is required. Pass --project <name> or set BROODS_PROJECT in .env.local.",
    );
  }
  const options: ResourceUsageOptions = {};
  for (const name of ["from", "to", "agent", "service"] as const) {
    const value = optionValue(args, `--${name}`);
    if (value !== undefined) options[name] = value;
  }
  const asked = optionValue(args, "--resource");
  const resource = USAGE_RESOURCES.find((name): boolean => name === asked);
  if (asked !== undefined && !resource) {
    throw new Error(`--resource takes one of ${USAGE_RESOURCES.join(", ")}`);
  }
  const result = await (
    await accountClient(args)
  ).readResourceUsage(project, {
    ...options,
    ...(resource ? { resource: resource } : {}),
  });
  if (!result) throw new Error(`No project ${project}.`);
  if (hasFlag(args, "--json")) {
    console.log(JSON.stringify(result, null, 2));

    return;
  }
  console.log(
    `Resource usage for ${result.project}, ${result.from} to ${result.to}`,
  );
  const table = [
    [
      "agent",
      "service",
      "sandbox",
      "hosted MCP",
      "calls",
      "storage",
      "egress",
      "ingress",
    ],
    ...result.rows.map((row): string[] => [
      row.agent
        ? `${row.agent.name}${row.agent.deleted ? " (deleted)" : ""}`
        : "-",
      row.service
        ? `${row.service.kind} ${row.service.name}${row.service.deleted ? " (deleted)" : ""}${row.shared ? " (shared)" : ""}`
        : row.agent
          ? "-"
          : "unattributed",
      ...resourceCells(row.totals),
    ]),
    ["total", "", ...resourceCells(result.totals)],
  ];
  const widths = table[0]?.map((_, column): number =>
    Math.max(...table.map((cells): number => cells[column]?.length ?? 0)),
  );
  for (const cells of table) {
    console.log(
      `  ${cells.map((cell, column): string => cell.padEnd(widths?.[column] ?? 0)).join("  ")}`.trimEnd(),
    );
  }
}

function resourceCells(amounts: ResourceAmounts): string[] {
  return [
    `${amounts.sandboxHours.toFixed(2)} h`,
    `${amounts.hostedMcpHours.toFixed(2)} h`,
    String(amounts.hostedMcpRequests),
    amounts.storageGb === null ? "-" : `${amounts.storageGb.toFixed(2)} GB`,
    `${amounts.egressGb.toFixed(2)} GB`,
    `${amounts.ingressGb.toFixed(2)} GB`,
  ];
}

async function trace(args: string[]): Promise<void> {
  const [traceId] = positionalArgs(args);
  if (!isTraceId(traceId))
    throw new Error(
      `Missing or malformed trace id: 32 lowercase hex characters, as the dashboard copies it.\n\n${commandHelp("trace")}`,
    );
  const reveal = hasFlag(args, "--reveal");
  if (reveal && !hasFlag(args, "--json"))
    throw new Error("--reveal prints content, so it needs --json.");
  const session = await openStageSession(args);
  const spans = (await fetchObservabilityTrace(session, traceId)).toSorted(
    (a, b): number => a.startTimeMs - b.startTimeMs,
  );
  if (reveal) {
    const opened = await revealObservabilityTrace(session, traceId, spans);
    console.log(JSON.stringify(opened.spans, null, 2));
    console.error(
      opened.revealed === 0
        ? "nothing to reveal: no step of this run kept a sealed copy (hash-only, or recorded before reveal)"
        : `revealed ${opened.revealed} step${opened.revealed === 1 ? "" : "s"} · logged in the audit log as you${opened.unreadable > 0 ? `; ${opened.unreadable} field${opened.unreadable === 1 ? "" : "s"} could not be opened (sealed under an older key, or cut short by trace storage before Broods could open cut values) and keep their hash` : ""}`,
    );

    return;
  }
  if (hasFlag(args, "--json")) {
    console.log(JSON.stringify(spans.map(withoutSealedFields), null, 2));

    return;
  }
  console.log(`Trace ${traceId} in ${session.project}/${session.stage}`);
  const ids = new Set(spans.map((span): string => span.spanId));
  const children = Map.groupBy(spans, (span): string =>
    span.parentSpanId &&
    span.parentSpanId !== span.spanId &&
    ids.has(span.parentSpanId)
      ? span.parentSpanId
      : "",
  );
  const print = (parent: string, depth: number): void => {
    for (const span of children.get(parent) ?? []) {
      console.log(formatTraceSpan(span, depth));
      print(span.spanId, depth + 1);
    }
  };
  print("", 0);
}

function formatTraceSpan(span: ObservabilitySpanRow, depth: number): string {
  const time = new Date(span.startTimeMs).toISOString().slice(11, 23);
  const indent = "  ".repeat(depth);
  const tool = span.attributes?.["tool.name"];
  const name = typeof tool === "string" ? `${span.name} ${tool}` : span.name;
  const prefix = `${time} ${span.status.padEnd(11)} ${indent}`;
  const line = `${prefix}${name} ${formatDuration(span.durationMs)}`;

  if (!span.error) return stripVTControlCharacters(line);
  const pad = " ".repeat(prefix.length);
  // A bare \r splits too, so no error line can overwrite another.
  const error = span.error.replaceAll(/\r\n?|\n/g, `\n${pad}       `);

  return stripVTControlCharacters(`${line}\n${pad}error: ${error}`);
}

async function agentCommand(args: string[]): Promise<void> {
  const [subcommand, name] = positionalArgs(args);
  if (!subcommand) {
    console.log(renderCommandHelp("agent", args));

    return;
  }
  if (subcommand === "list" || subcommand === "ls") {
    await agentList(args);

    return;
  }
  if (subcommand === "get") {
    await agentGet(name, args);

    return;
  }

  throw new Error(
    `Unknown agent subcommand: ${subcommand}\n\n${commandHelp("agent")}`,
  );
}

interface AgentWithId {
  name: string;
  config: Record<string, unknown>;
  agentId?: string;
}

async function loadAgentsWithIds(args: string[]): Promise<{
  manifest: ManifestOutline;
  agents: AgentWithId[];
}> {
  const { manifest, config } = await outlineProject({
    project: optionValue(args, "--project"),
    stage: optionValue(args, "--stage"),
    command: "dev",
  });
  const auth = await requireAuth(
    optionValue(args, "--base-url") ?? config.baseUrl,
  );
  const remote = await new BroodsSyncClient({
    baseUrl: auth.baseUrl,
    token: auth.token,
  }).getManifest(manifest.project, manifest.stage);
  const agents = manifest.resources
    .filter((resource): boolean => resource.kind === "agent")
    .map((resource): AgentWithId => ({
      name: resource.name,
      config: (resource.config ?? {}) as Record<string, unknown>,
      agentId: remote?.ids.agents[resource.name],
    }));

  return { manifest: manifest, agents: agents };
}

function unknownAgentError(name: string, manifest: ManifestOutline): Error {
  const names = manifest.resources
    .filter((resource): boolean => resource.kind === "agent")
    .map((resource): string => resource.name);

  return new Error(
    names.length > 0
      ? `No agent named "${name}" in ${PROJECT_DIR}/. Found: ${names.join(", ")}.`
      : `No agents declared in ${PROJECT_DIR}/.`,
  );
}

async function agentList(args: string[]): Promise<void> {
  const { manifest, agents } = await loadAgentsWithIds(args);
  if (agents.length === 0) {
    console.log(`No agents declared in ${manifest.project}/${manifest.stage}.`);

    return;
  }
  console.log(`Agents in ${manifest.project}/${manifest.stage}:`);
  // Lazy: zod loads for the two commands that read a manifest branch, not for every command.
  const { agentModelLabel } = await import("./manifest-branches.ts");
  for (const agent of agents) {
    const model = agentModelLabel(agent.config);
    const access = agent.config.publicAccess === true ? "public" : "private";
    const status = agent.agentId ? agent.agentId : "not deployed";
    console.log(`  ${agent.name}  [${access}]  ${model}  (${status})`);
  }
}

async function agentGet(
  name: string | undefined,
  args: string[],
): Promise<void> {
  if (!name) throw new Error(`Missing agent name.\n\n${commandHelp("agent")}`);
  const { manifest, agents } = await loadAgentsWithIds(args);
  const agent = agents.find((entry): boolean => entry.name === name);
  if (!agent) throw unknownAgentError(name, manifest);

  // Lazy: zod loads for the two commands that read a manifest branch, not for every command.
  const { agentModelLabel, CONFIG_BRANCH, SUBAGENT_REFS, WEBHOOK_LIST } =
    await import("./manifest-branches.ts");
  const config = agent.config;
  const sandboxes = [config.sandboxes]
    .flat()
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry, index): string =>
      index === 0 ? `${entry} (default)` : entry,
    );
  const workspaces = Array.isArray(config.workspaces)
    ? config.workspaces
        .map((ref): string | undefined =>
          typeof ref === "string" ? ref : (ref as { name?: string }).name,
        )
        .filter(Boolean)
    : [];
  const tools = Object.keys(CONFIG_BRANCH.safeParse(config.tools).data ?? {});
  const channels = Object.keys(
    CONFIG_BRANCH.safeParse(config.channels).data ?? {},
  );
  const subagents = (
    SUBAGENT_REFS.safeParse(config.subagent).data?.allowed ?? []
  )
    .map((entry): string | undefined =>
      typeof entry === "string" ? entry : (entry as { name?: string }).name,
    )
    .filter(Boolean);
  const webhooks = (
    WEBHOOK_LIST.safeParse(config.hooks).data?.webhooks ?? []
  ).flatMap((webhook): Record<string, unknown>[] => {
    const parsed = CONFIG_BRANCH.safeParse(webhook);

    return parsed.success ? [parsed.data] : [];
  });

  console.log(`Agent: ${agent.name}`);
  console.log(`  Project/Stage: ${manifest.project}/${manifest.stage}`);
  console.log(`  Deployed id:  ${agent.agentId ?? "not deployed"}`);
  console.log(
    `  Public access: ${config.publicAccess === true ? "public (SSE/WebSocket enabled)" : "private (secured by default)"}`,
  );
  console.log(`  Model:        ${agentModelLabel(config)}`);
  console.log(
    `  Sandboxes:    ${sandboxes.length > 0 ? sandboxes.join(", ") : "none"}`,
  );
  console.log(
    `  Workspaces:   ${workspaces.length > 0 ? workspaces.join(", ") : "none"}`,
  );
  console.log(
    `  Tools:        ${tools.length > 0 ? tools.join(", ") : "none"}`,
  );
  console.log(
    `  Subagents:    ${subagents.length > 0 ? subagents.join(", ") : "none"}`,
  );
  console.log(
    `  Channels:     ${channels.length > 0 ? channels.join(", ") : "none"}`,
  );
  if (webhooks.length > 0) {
    console.log(`  Webhooks:`);
    webhooks.forEach((webhook, index): void => {
      const events =
        Array.isArray(webhook.events) && webhook.events.length > 0
          ? webhook.events.join(", ")
          : "all events";
      const state = webhook.enabled === false ? "disabled" : "enabled";
      const url = typeof webhook.url === "string" ? webhook.url : "none";
      console.log(`    [${index}] ${state} → ${url} (${events})`);
    });
  }
}

async function run(args: string[]): Promise<void> {
  const [agentName, ...promptParts] = positionalArgs(args);
  if (!agentName) {
    throw new Error(`Missing agent name.\n\n${commandHelp("run")}`);
  }
  const prompt = promptParts.join(" ");
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!interactive && !prompt) {
    throw new Error(
      "A prompt is required when output is redirected: broods run <agent> <prompt>. Run it in a terminal to chat without one.",
    );
  }
  const { manifest, config } = await outlineProject({
    project: optionValue(args, "--project"),
    stage: optionValue(args, "--stage"),
    command: "dev",
  });
  const auth = await requireAuth(
    optionValue(args, "--base-url") ?? config.baseUrl,
  );
  const agent = manifest.resources.find(
    (resource): boolean =>
      resource.kind === "agent" && resource.name === agentName,
  );
  if (!agent) throw unknownAgentError(agentName, manifest);
  const syncClient = new BroodsSyncClient({
    baseUrl: auth.baseUrl,
    token: auth.token,
  });
  const remote = await syncClient.getManifest(manifest.project, manifest.stage);
  const agentId = remote?.ids.agents[agentName];
  if (!agentId)
    throw new Error(
      `Agent ${agentName} is not synced yet. Run broods dev --once or broods deploy first.`,
    );
  const runtimeKey = await syncClient
    .getRuntimeKey(manifest.project, manifest.stage)
    .catch((): null => null);
  if (runtimeKey?.apiKey) {
    await writeEnvValue("BROODS_API_KEY", runtimeKey.apiKey);
  }

  // A `broods login` mints the stage ticket `logs` uses: it runs private agents with no user
  // token. It lasts 15 minutes, so a request re-mints it near expiry. Keys keep the runtime key.
  let session = await syncClient
    .mintStageSession(manifest.project, manifest.stage)
    .catch((error: unknown): null => {
      if (error instanceof StageSessionRefusedError) return null;
      throw error;
    });
  if (!session) {
    printWarning(
      "No broods login, so run uses the runtime key: it reaches only agents with publicAccess that need no user token. Run `broods login` to reach every agent.",
    );
  }
  const credential = async (): Promise<string> => {
    if (session && session.expiresAt - Date.now() < 60_000) {
      session = await syncClient.mintStageSession(
        manifest.project,
        manifest.stage,
      );
    }

    return session?.token ?? "";
  };
  const clientAuth = session
    ? {
        apiKey: session.token,
        fetch: Object.assign(
          async (
            ...[input, init]: Parameters<typeof fetch>
          ): Promise<Response> => {
            const headers = new Headers(init?.headers);
            headers.set("Authorization", `Bearer ${await credential()}`);

            return await fetch(input, { ...init, headers: headers });
          },
          { preconnect: fetch.preconnect },
        ),
      }
    : runtimeKey?.apiKey
      ? { apiKey: runtimeKey.apiKey }
      : {};
  // Without a base URL the SDK falls back to prod, which rejects a dev credential.
  const client = new BroodsClient({
    baseUrl:
      optionValue(args, "--base-url") ??
      process.env.BROODS_BASE_URL ??
      process.env.BROODS_HOST ??
      auth.baseUrl,
    ...clientAuth,
  });
  const ref: AgentReference = {
    kind: "agent",
    name: agentName,
    id: agentId,
    project: manifest.project,
    stage: manifest.stage,
    ...(runtimeKey?.endpointId ? { endpointId: runtimeKey.endpointId } : {}),
    ...(runtimeKey?.projectSlug ? { projectSlug: runtimeKey.projectSlug } : {}),
    ...(runtimeKey?.stageSlug ? { stageSlug: runtimeKey.stageSlug } : {}),
  };
  const { runAgentTui, streamAgentText } = await import("./tui.ts");
  if (interactive) {
    await runAgentTui({
      client: client,
      agent: ref,
      ...(prompt ? { prompt: prompt } : {}),
    });

    return;
  }
  await streamAgentText({ client: client, agent: ref, prompt: prompt });
}

async function writeStarter(
  path: string,
  contents: string,
  force: boolean,
): Promise<void> {
  try {
    await writeFile(path, contents, { flag: force ? "w" : "wx" });
  } catch (error) {
    if ((error as { code?: string }).code === "EEXIST") return;
    throw error;
  }
}

async function ensureEnvLocalIgnored(): Promise<void> {
  const path = resolve(process.cwd(), ".gitignore");
  const existing = await readTextIfExists(path);
  const ignored = existing
    .split(/\r?\n/)
    .some((line): boolean =>
      [".env.local", "/.env.local", ".env*.local", ".env.*", ".env*"].includes(
        line.trim(),
      ),
    );
  if (ignored) return;
  const body = existing
    ? `${existing.trimEnd()}\n.env*.local\n`
    : ".env*.local\n";
  await writeFile(path, body, "utf8");
}

async function ensureGitIgnore(): Promise<void> {
  const path = resolve(process.cwd(), PROJECT_DIR, ".gitignore");
  const existing = await readTextIfExists(path);
  const needed = ["_generated", ".cache"];
  const missing = needed.filter(
    (line): boolean =>
      !existing.split(/\r?\n/).some((l): boolean => l.trim() === line),
  );
  if (missing.length === 0) return;
  const body = existing
    ? existing.trimEnd() + "\n" + missing.join("\n") + "\n"
    : missing.join("\n") + "\n";
  await writeFile(path, body, "utf8");
}

async function writeLocalEnvDefaults(options: {
  dashboardUrl: string;
  baseUrl?: string;
  project?: string;
  stage?: string;
  region?: string;
  force: boolean;
}): Promise<void> {
  const path = resolve(process.cwd(), ".env.local");
  const current = await readTextIfExists(path);
  const values = parseDotenv(current);
  const nextValues: Record<string, string | undefined> = {
    BROODS_DASHBOARD_URL: options.dashboardUrl,
    BROODS_BASE_URL: options.baseUrl,
    BROODS_PROJECT: options.project,
    BROODS_STAGE: options.stage,
    BROODS_REGION: options.region,
  };
  const lines = current
    ? current.replace(/\n?$/, "\n").split(/\n/)
    : ["# Local broods settings and stage keys. Keep this file out of git."];
  let changed = false;

  for (const [key, value] of Object.entries(nextValues)) {
    if (!value) continue;
    if (values[key] !== undefined && !options.force) continue;
    const index = lines.findIndex((line): boolean =>
      line.trim().startsWith(`${key}=`),
    );
    if (index >= 0) lines[index] = `${key}=${quoteEnv(value)}`;
    else lines.push(`${key}=${quoteEnv(value)}`);
    if (process.env[key] === undefined) process.env[key] = value;
    changed = true;
  }

  if (!changed && current) return;
  const body = `${lines.filter((line, index, all): boolean => !(line === "" && index === all.length - 1)).join("\n")}\n`;
  await writePrivateFile(path, body);
  await ensureEnvLocalIgnored();
}

async function writeEnvValue(key: string, value: string): Promise<void> {
  const path = resolve(process.cwd(), ".env.local");
  const current = await readTextIfExists(path);
  const lines = current
    ? current.replace(/\n?$/, "\n").split(/\n/)
    : ["# Local broods settings and stage keys. Keep this file out of git."];
  const index = lines.findIndex((line): boolean =>
    line.trim().startsWith(`${key}=`),
  );
  if (index >= 0) lines[index] = `${key}=${quoteEnv(value)}`;
  else lines.push(`${key}=${quoteEnv(value)}`);
  process.env[key] = value;
  const body = `${lines.filter((line, i, all): boolean => !(line === "" && i === all.length - 1)).join("\n")}\n`;
  await writePrivateFile(path, body);
  await ensureEnvLocalIgnored();
}

async function readTextIfExists(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return "";
    throw error;
  }
}

function quoteEnv(value: string): string {
  return JSON.stringify(value);
}

function inferProjectName(cwd: string): string {
  return (
    basename(resolve(cwd))
      .replace(/^@/, "")
      .replace(/\//g, "-")
      .replace(/[^A-Za-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "broods-app"
  );
}

// A source over the limit still deploys; the stage just keeps its previous stored source.
async function sourceToStore(): Promise<StageSource | undefined> {
  const read = await readStageSource(process.cwd());
  if ("skipped" in read)
    printWarning(`Deploying without storing the source: ${read.skipped}.`);

  return "source" in read ? read.source : undefined;
}

function starterAgent(): string {
  return (
    `import { defineAgent, defineSandbox, env } from "broods";\n\n` +
    `// A Lambda sandbox: a fresh, ephemeral bash environment created per run.\n` +
    `export const lambdaSandbox = defineSandbox({\n` +
    `  name: "lambda-sandbox",\n` +
    `  provider: "lambda",\n` +
    `  network: { mode: "deny-all" },\n` +
    `  permissionMode: "bypass",\n` +
    `  timeout: 60,\n` +
    `});\n\n` +
    `export const myAgent = defineAgent({\n` +
    `  name: "my-agent",\n` +
    `  provider: {\n` +
    `    openai: { apiKey: env("OPENAI_API_KEY") },\n` +
    `  },\n` +
    `  model: {\n` +
    `    provider: "openai",\n` +
    `    modelId: "gpt-5.5",\n` +
    `  },\n` +
    `  agent: {\n` +
    `    system: "You are a helpful assistant.",\n` +
    `  },\n` +
    `  sandboxes: [lambdaSandbox],\n` +
    `  // Expose the public runtime endpoint (SSE/WebSocket) so the runtime key can\n` +
    `  // reach this agent. Off by default: a private agent is only reachable via\n` +
    `  // internal endpoints, channel webhooks or \`broods run\`.\n` +
    `  publicAccess: true,\n` +
    `});\n`
  );
}

// Fail here: without `module.registerHooks` the compile cannot load `broods/*.ts`.
function assertSupportedRuntime(): void {
  if ("bun" in process.versions) return;
  if (typeof module.registerHooks === "function") return;

  throw new Error(
    `broods needs Node ${packageJson.engines.node.replace(">=", "")} or newer, or Bun. This is Node ${process.version}.`,
  );
}

// Ignored, --env or BROODS_ENVIRONMENT would act on Development, a stage the user never named.
function assertNoPreRenameConfig(command: string, args: string[]): void {
  if (command === "status") {
    throw new Error("status was renamed to whoami. Run `broods whoami`.");
  }

  if (hasFlag(args, "--env") || optionValue(args, "--env") !== undefined) {
    throw new Error(
      "--env was renamed to --stage. Pass --stage <name> instead.",
    );
  }

  loadBroodsRuntimeConfig();
  const legacy = process.env.BROODS_ENVIRONMENT;
  if (legacy !== undefined && process.env.BROODS_STAGE === undefined) {
    throw new Error(
      `BROODS_ENVIRONMENT was renamed to BROODS_STAGE. Rename the key in .env.local (it is currently set to "${legacy}").`,
    );
  }
}

async function mcp(): Promise<void> {
  const runtime = loadBroodsRuntimeConfig();
  const auth = readStoredAuth();
  // The org, project and stage tools need a stored login: the CLI router refuses other keys.
  const { createBroodsMcpServer, oneOrgFetch, serveBroodsMcp } =
    await import("../mcp.ts");
  // BROODS_TOKEN may hold a key instead, and a key never changes organization.
  const loginFetch = auth?.token.startsWith("bcli_")
    ? oneOrgFetch(auth)
    : undefined;
  const cli = auth
    ? new BroodsSyncClient({
        baseUrl: auth.baseUrl,
        fetch: loginFetch,
        token: auth.token,
      })
    : null;
  // Shell-owned only: `.env.local` is writable by the very agent this gate fences.
  const server = createBroodsMcpServer({
    allowDestructive:
      process.env.BROODS_MCP_ALLOW_DESTRUCTIVE === "1" &&
      isShellOwnedEnv("BROODS_MCP_ALLOW_DESTRUCTIVE"),
    cli: cli,
    login: auth
      ? new BroodsAccountClient({
          baseUrl: auth.baseUrl,
          fetch: loginFetch,
          sessionToken: auth.token,
        })
      : null,
    scope: { project: runtime.project, stage: runtime.stage },
  });
  serveBroodsMcp(server);
  await new Promise<void>((resolve): void => {
    process.stdin.on("close", resolve);
  });
}

main().catch((error): never => {
  printError(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
