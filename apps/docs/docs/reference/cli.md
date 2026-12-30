---
title: "Broods CLI reference: dev, deploy, run and logs"
description: "Reference for the broods CLI on Bun and Node: sync projects, deploy stages, manage env vars and orgs, chat in the terminal and stream agent logs."
sidebar_label: CLI
---

# CLI reference

`broods` syncs a local `broods/` project to a project and stage, manages stages, environment variables and organizations, and gives you logs and a terminal chat for deployed agents. It runs on Bun 1.2+ or Node 22.15+.

```bash
bun add -g broods      # or: npm install -g broods
broods                 # where you are pointed, what to run next, every command
broods <command> -h    # one command's flags
```

## Help and output

`broods` on its own shows where the next command acts. It reads only `.env.local`, your shell and the stored login, and makes no network call.

```text
broods v0.26.0

  org      beeblast
  project  my-app
  stage    development
  server   gateway.broods.app

Next
  broods dev          sync on save, tail logs
  broods run <agent>  chat with an agent

Commands
  Develop   dev  diff  run  logs  stream
  Ship      deploy  deploys  env  stage  github
  Resources workspace  sandbox
  Inspect   agent  runs  trace  audit  usage  whoami
  Account   login  logout  connect  disconnect  org  project  keys
  Tools     init  machine  mcp  update  completion

Usage: broods <command> [options]    -h, --help    -v, --version
Run `broods <command> --help` for a command's flags.
```

Help does not apply `defineBroods` project or stage settings, because it never loads your `broods/` code. `broods whoami` and the commands themselves do.

Pages of commands that act on a stage start with a target line. It appears on `--help` pages and on the page a grouped command prints with no subcommand. `org`, `stage`, `env`, `agent`, `project` and `machine` print their page that way. After `broods stage use staging`, `broods deploy -h` shows `now  my-app → production  (ignores stage staging)`. The note only appears when `BROODS_STAGE` or `--stage` names another stage.

Options take their value as the next argument or inline, so `--stage staging` and `--stage=staging` are the same.

Every command marks its output the same way. `✔` marks a completed change, `!` a warning and `✖` an error. Errors go to stderr and exit with code 1.

The `workspace` and `sandbox` verbs print JSON when stdout is not a terminal, so `broods workspace list | jq` works without a flag. `--output text` or `--output json` forces one or the other. `workspace cat` always writes the file's own bytes, and `sandbox add` prints text. Every other command prints text unless you pass `--json`, so scripts that read its text keep working.

## Where a command acts

Four settings decide what a command touches.

| Setting      | Stored in                         | Changed by                       |
| ------------ | --------------------------------- | -------------------------------- |
| Server       | `BROODS_BASE_URL` in `.env.local` | `broods login`, `--base-url`     |
| Organization | the CLI login token, server-side  | `broods org use`                 |
| Project      | `BROODS_PROJECT` in `.env.local`  | `broods dev` prompt, `--project` |
| Stage        | `BROODS_STAGE` in `.env.local`    | `broods stage use`, `--stage`    |

- The organization lives on the login token, so every project directory on the machine shares it. Run `broods whoami` before syncing somewhere shared.
- `deploy` targets `production`, or the `stages.deploy` stage set with `defineBroods`, and ignores `BROODS_STAGE`. Pass `--stage <name>` to deploy elsewhere. Every other command follows `BROODS_STAGE`.
- A variable exported in your shell wins over `.env.local`. The CLI warns when an export shadows a value it just wrote. `unset BROODS_API_KEY` to let the file take effect.
- `~/.broods/config.json` keeps one login per server, so a dev dashboard login never replaces a production one. A command uses the login for the server `BROODS_BASE_URL` names and stops with `Not logged in to <server>` when there is none.
- The CLI writes `~/.broods/config.json` and `.env.local` with mode `0600`, and `~/.broods` with `0700`. The CLI adds `.env*.local` to `.gitignore` when nothing ignores `.env.local` yet.
- The CLI loads `broods/*.ts` as ESM itself and never edits a `package.json`, so a CommonJS app keeps its module type.
- The dashboard tracks its own active organization. After `broods org use`, switch the dashboard too, or a `?project=…&stage=…` deep link resolves against the old one.

## Global options

Every command except `mcp`, `update` and `completion` accepts these:

| Flag                    | Description                                                                     |
| ----------------------- | ------------------------------------------------------------------------------- |
| `--project <name>`      | Project override. Default: package name or folder name                          |
| `--stage <name>`        | Stage override. Default: `BROODS_STAGE`                                         |
| `--base-url <url>`      | Broods API base URL for sync and env calls. Default: set at login               |
| `--dashboard-url <url>` | Dashboard URL for login and deep links. Default: `https://dashboard.broods.app` |
| `--quiet`               | Print only results on stdout and errors. Notices and warnings are dropped       |
| `--verbose`             | Also print each HTTP request's method, path, status and time on stderr          |
| `-h`, `--help`          | Show the command's help                                                         |

An option that the command's help does not list is refused before anything runs.

`broods -v` prints the CLI version. `org`, `stage`, `env`, `agent`, `project` and `machine` print their help page when run without a subcommand.

Subcommands accept short aliases. `ls` means `list`, `select` means `use`, `new` means `create`, `rm` means `delete`, and `remove` means `env rm`. In `workspace`, `ls`, `put`, `cat`, `mv` and `rm` act on the workspace's files instead.

`--quiet` and `--verbose` work before or after the command. `--verbose` never prints query strings or download tokens.

## init

Creates the `broods/` project shell with a starter agent and sandbox, plus `.env.local` defaults.

```bash
broods init [--region <region>] [--force]
broods init --example <name>
```

| Flag                | Description                                               |
| ------------------- | --------------------------------------------------------- |
| `--example <name>`  | Copy this demo into a new `<name>/` folder instead        |
| `--region <region>` | Service region preference. Only `eu-west-1` is open today |
| `--force`           | Overwrite existing starter files                          |

`--example` downloads one of the [demos](https://github.com/beeblastco/broods/tree/main/packages/demos) from GitHub, as it was when your CLI version was released, and sets it up to run on its own with the published `broods` package. `broods init --example` with no name lists them.

In a repo that has `CLAUDE.md`, `AGENTS.md`, `.claude/`, `.agent/` or `.agents/`, `init` and `dev` also write the broods skill to `.agents/skills/broods/`. It is written once and your edits survive. Only `--force` rewrites it.

## login

Authenticates through the dashboard in your browser and stores the token in `~/.broods/config.json`.

```bash
broods login [--region <region>]
```

It prints a link and a short code, then waits. Open the link on any device, type the code from your terminal on the page, and approve: the terminal logs in by itself. Never type a code from a login you did not start. The browser never has to reach the machine the CLI runs on, so it works over SSH and in a container. The wait ends after 10 minutes.

The hand-off uses PKCE, so only the CLI that started the login can collect it. Any org member can log in; the token is re-checked against their membership and role on every request. Owners and admins get every command. Another member gets only what their role allows (see [Security](../guides/security.md)). Remove the user and it stops working.

`login` does not choose a project. It writes `BROODS_PROJECT`, `BROODS_STAGE` and `BROODS_REGION` to `.env.local` only when passed `--project`, `--stage` or `--region`. It records `BROODS_BASE_URL` so SDK clients in the project reach the same deployment.

Self-hosted:

```bash
export BROODS_BASE_URL="https://gateway.your-domain.example"
broods login --dashboard-url https://your-dashboard.example.com
```

## logout

Revokes the stored login on its server and removes it from `~/.broods/config.json`. Logins for other servers stay.

```bash
broods logout [--base-url <url>]
```

A revoked token stops working at once, so run it on a machine you no longer trust with the login, or after a token leaked. A token the server does not revoke (already invalid, or lent to an agent) is removed locally all the same, with a warning instead of `Logged out`. A `BROODS_TOKEN` in the environment is left alone, and logout says so: the CLI cannot unset it, so remove it from your shell or CI settings.

## connect

Signs an external account in through the browser and keeps it on your deployment, so agents act through it. There is nothing to pass. Without a type, lists the account's connections. See [Connections](../guides/connections.md).

```bash
broods connect [chatgpt]
```

It uses the account key in `BROODS_ACCOUNT_SECRET` when set, otherwise your `broods login`. `chatgpt` works on self-hosted deployments, and on the managed service when the deployment enables it.

## disconnect

```bash
broods disconnect <chatgpt>
```

Forgets the connection and revokes its refresh token at the provider.

## whoami

Shows the login, server, organization, plan, project and stage the next command will use. Exits 1 when no login is saved for the server, so `broods whoami && broods deploy` stops early.

```bash
broods whoami
```

```text
broods v0.26.0
Dashboard:   https://dashboard.broods.app
Project:     my-agent-project
Stage:       development
Server:      https://gateway.broods.app
User:        you@example.com
Org:         my-team (my-team, owner, free plan)
Account:     my-team (active)
Runtime key: bsk_…vK8s (matches this org and stage)
```

It also checks the local `BROODS_API_KEY` against the key that org and stage serve and warns when they differ, which happens after switching organizations without resyncing. Before a project exists it prints `Project: none` and the folder name `dev` would suggest.

## dev

Watches `broods/`, syncs the current stage on every change, and live-tails agent logs.

```bash
broods dev [--once] [--level <lvl>] [--all] [--region <region>]
```

| Flag                | Description                                                            |
| ------------------- | ---------------------------------------------------------------------- |
| `--once`            | Sync once and exit. No watch, no log tail                              |
| `--level <lvl>`     | Minimum tail level, `DEBUG`, `INFO`, `WARN` or `ERROR`. Default `WARN` |
| `--all`             | Tail `INFO` and up. DEBUG lines are only in the dashboard              |
| `--region <region>` | Region preference used when `dev` onboards a new project               |

The first run in an empty folder does the setup. It creates `broods/` like `init`, opens the browser like `login`, asks for an organization, project and stage, then for each `env("NAME")` value that neither `.env.local` nor the stage holds yet (the starter's `OPENAI_API_KEY`, typed hidden and saved to `.env.local`), pushes referenced secrets from `.env.local`, syncs, and writes `BROODS_API_KEY` and `BROODS_USER_TOKEN_SECRET` to `.env.local`. Only a terminal is asked; a piped or CI run fails the sync and names the missing variables.

On every sync `dev`:

- pushes each `env("NAME")` value from `.env.local` that the stage does not already hold, like `env sync`
- asks about each remote resource you removed from code and deletes only the ones you confirm
- sends the stage revision it read, so a sync from another session in between refuses the write instead of overwriting it; `dev` then reads the stage again, reprints the diff and tries again, three attempts in all, and asks again before any delete
- uploads each skill too large to send inline when anything in its definition changed since this stage last synced it, its files or a moved skill folder alike, or when the account no longer holds exactly those files (another stage or the dashboard may have replaced them); when the server names skills it does not hold, `dev` uploads only those and sends the manifest once more
- sends each hosted MCP server's bundle only when the stage does not hold it already, as `deploy` does; an older server that does not say what it holds gets every bundle on every sync
- regenerates `broods/_generated/`
- writes a new user token signing secret to `.env.local` as `BROODS_USER_TOKEN_SECRET` when the stage has none yet, and warns when the stage has one this checkout does not hold (see [Signing secret](#signing-secret))
- prints each channel's webhook URL

A sync that references an `env("NAME")` with no stored value fails before anything is written and names the missing variables. `dev` checks npm for a newer CLI at most once a day and prints a one-line notice.

A manifest conflict causes up to three sync attempts. If another sync still holds the stage, `dev` reports the failure and keeps watching; save again or rerun after that sync finishes. It does not queue unchanged source for automatic retry.

## diff

Shows local desired state against the current stage, without writing anything.

```bash
broods diff
```

Markers are `[+]` create, `[~]` rename, `[*]` update and `[-]` delete. It also warns when the stage's value for a referenced `env("NAME")` no longer matches `.env.local`:

```text
! .env.local and demo-app/development disagree on 1 variable(s): ZALO_WEBHOOK_SECRET. Run `broods env sync` to push the local values.
```

## deploy

Syncs the `production` stage once, or the `stages.deploy` stage set with `defineBroods`, and writes its runtime key to `.env.local`.

It also stores the stage's source (`broods/` text files, `package.json`, `bun.lock`); see [Stored source](../guides/deploying.md#stored-source). In GitHub Actions it records `GITHUB_SHA` with it.

```bash
broods deploy [--prune] [--overwrite] [--rotate-key] [--region <region>] [--stage <name>]
broods deploys [--json] [--stage <name>]
```

| Flag           | Description                                                                      |
| -------------- | -------------------------------------------------------------------------------- |
| `--prune`      | Delete remote resources the project no longer declares                           |
| `--overwrite`  | Deploy even though the stage was changed by hand since the last deploy           |
| `--rotate-key` | Mint a fresh runtime key and write it to `.env.local`. The old key stops working |
| `--region`     | Production's region, pinned by its first deploy. Defaults to `eu-west-1`         |

### Changes made by hand

Before it sends anything, `deploy` asks the stage what people changed outside a sync since the last one. If there is anything, it prints the list, deploys nothing and exits with code 1, in CI too:

```text
✖ Deploy stopped: demo-app/production was changed by hand since the last deploy (3 days ago).

  added     sandbox   builder   dashboard, 2 days ago
  changed   agent     support   Ann, yesterday          code owns this: deploy puts the code's version back
  removed   sandbox   scratch   API, yesterday          code owns this: deploy creates it again

Nothing was deployed.
  To keep a change to something code owns, copy it into broods/ first.
  To go ahead, run the same command again with --overwrite.
```

- A change counts when an agent, sandbox or workspace was added, edited or removed through the dashboard or the API. Environment variables, an agent's own secrets and moving cards on Architecture do not count. Neither does an agent, sandbox or workspace the API made, which belongs to the account and not to a stage's code.
- `--overwrite` deploys anyway. Code wins for what `broods/` declares. Something made by hand that the code does not declare is left alone; only `--prune` removes resources, and only ones code created.
- The list starts again after every sync, so the next deploy passes until someone changes the stage by hand again. A stage that was never synced has nothing to compare.
- `dev` does not check. It syncs on every save.
- Deploy also stops when it cannot read every change: the last deploy is older than the account keeps its audit records (90 days by default), or the account wrote more than 5,000 agent, sandbox and workspace records since. `--overwrite` goes ahead.
- The list starts at the stage's last sync of any kind, a `dev` sync or a dashboard Apply included. The copy of the repo Broods stores after a GitHub deploy does not restart it. Apply itself always goes ahead: its change is the one you just approved in the dashboard.
- Not listed, because nothing records them against the stage: an edit made on the Architecture canvas to a sandbox or workspace that already existed, a connection drawn or removed there, and an API call made with a `broods login` token or a project key.

The read is `GET /v1/account/projects/{project}/stages/{stage}/hand-changes`. The check lives in the CLI: the server never refuses a deploy for this.

### Deploy history

Every `deploy` is recorded on the stage: when, who, from where (a laptop, CI or the dashboard's Apply), the commit that was checked out, and what the deploy changed. `broods deploys` lists the last 50, newest first:

```bash
broods deploys [--json] [--stage <name>]
```

```text
#3  failed    1 h ago     Bob     laptop  -         Add weekly digest cron
    Cron job weekly-digest references unknown deployed agent: digest
#2  live      3 h ago     ci-key  CI      4f70d21   Tighten triage prompt
    changed agent triage (agent)
#1  replaced  2 days ago  Ann     laptop  9c1e4ab+  Give support a browser sandbox
    added sandbox browser
```

- `live` is the newest deploy that worked. A `failed` one was refused by the server and is listed with its error. A refusal late in a deploy can leave part of it applied: the failed row lists what it changed, and `broods diff` shows where the stage stands.
- The commit, branch and its subject line come from `git` in the folder you deploy from. A `+` after the commit means there were uncommitted changes. Outside a git checkout they are left out.
- What changed is the stage before the deploy compared with the stage after it, so a deploy that puts back something edited by hand lists that too. For a changed resource the top-level config keys that differ are named.
- `dev` syncs are not deploys and are not listed.
- After a deploy the CLI prints a link that opens the list on the dashboard's Architecture page. There, the history icon under the zoom buttons opens it, and picking a deploy shows the canvas as that deploy left it.

The read is `GET /v1/account/projects/{project}/stages/{stage}/deploys`, and the MCP server has `list-deploys`.

### Production region

The first deploy to `production` that syncs its manifest pins its region, so data stays where you chose for GDPR. It takes `--region`, else `eu-west-1`, the only region live today; `BROODS_REGION` in `.env.local` is not read. A region Initialize Production set in the dashboard counts the same. A later deploy that names another region is refused with 409 and Production stays put; one that names none keeps the pinned region. `--region` on any other stage is an error. A Production stage made this way opens directly in the dashboard, with no Initialize Production step.

Like `dev`, it writes the stage's user token signing secret as `BROODS_USER_TOKEN_SECRET` when the stage has none yet, and never rotates an existing one. See [Signing secret](#signing-secret). With `CI` set, as in GitHub Actions, it writes neither the runtime key nor the signing secret, since the checkout is thrown away; the next local `dev` or `deploy` mints the secret where you can read it.

`deploy` ignores `BROODS_STAGE`. Unlike `dev`, it never pushes secrets from `.env.local`. Set production values with `broods env set` or `broods env sync --stage production`, so a stale local value cannot ride a deploy. It warns when an agent lists a policy the deploy does not declare. `--prune` fails when an agent or channel record still references a policy it would remove, and names them. It removes skills, hooks and MCP servers only when this stage created them, never ones another stage manages or you made on the dashboard, and only after the rest of the deploy is accepted, so a manifest rejected before synchronization removes nothing. A later failure can leave committed changes; the deploy is not rolled back. A removed agent takes its cron jobs with it. A cron job is removed only when code declared it: one an agent scheduled at runtime, or you made on the dashboard, survives every prune. `deploy` sends no stage revision, so it can replace the last completed sync. An overlapping manifest PUT receives 409 `manifest_conflict`; retry after the active sync finishes.

### Signing secret

A new agent refuses the runtime key without a signed user token, and `signUserToken` signs one with the stage's `bsig_` signing secret from `BROODS_USER_TOKEN_SECRET`. The stage shows the secret only once, so after each sync `dev` and `deploy` compare the stage's hint with the secret in `.env.local` (or your shell) and act:

| Stage    | Local secret           | What the CLI does                                                                         |
| -------- | ---------------------- | ----------------------------------------------------------------------------------------- |
| Has none | any                    | Mints one and writes it to `.env.local`                                                   |
| Has one  | matches                | Nothing                                                                                   |
| Has one  | missing or another one | Warns and keeps it. Copy it from where your backend has it, or rotate it on the dashboard |

The CLI never rotates a secret the stage already has, so a CI deploy or a teammate's `dev` on a fresh checkout cannot void the secret a running backend signs with.

The CLI prints only that it wrote the secret, never the secret. Rotating takes `keys:write` on the stage: the account key and a project key hold it, a `broods login` token holds it while you do. The route is `POST /v1/account/projects/{project}/stages/{stage}/user-token-secret`.

## env

Manages encrypted environment variables in the current stage. Resources read them through `env("NAME")`.

```bash
broods env <set|get|list|rm|sync> [name]
```

| Subcommand   | Description                                                       |
| ------------ | ----------------------------------------------------------------- |
| `set <name>` | Store a value, read from a prompt or stdin                        |
| `get <name>` | Reveal a value. Audited. Needs a login token or the account key   |
| `list`       | List names. Values stay hidden                                    |
| `rm <name>`  | Remove a variable                                                 |
| `sync`       | Push every `env("NAME")` the project references from `.env.local` |

```bash
echo "$VALUE" | broods env set SOME_NAME
```

- Names are uppercase letters, digits and `_`, start with a letter, and are at most 64 characters. `env("NAME")` refs follow the same rule.
- `rm` refuses while a synced agent or sandbox still references the name, and says which. Remove the reference and sync first. To rotate a secret, run `set` again instead.
- `sync` only touches names the project references. It skips values the stage already holds, never deletes, and never touches `BROODS_*` variables. It reports names that exist only on the stage.

```text
▌ ↑ Synced 1 env var(s) from .env.local: ZALO_WEBHOOK_SECRET
3 other referenced variable(s) already in step with demo-app/production.
1 referenced variable(s) live only on demo-app/production: SLACK_SIGNING_SECRET
```

The stage answers a SHA-256 of each value on request, so `sync` and `diff` compare without the CLI reading secrets. A project key can set and list variables but not read them.

## run

Opens a terminal chat with a deployed agent.

```bash
broods run <agent> [prompt]
```

```bash
broods run my-agent "Summarize the open issues"
broods run my-agent "ping" > answer.txt   # plain text, no UI
```

- The session streams reasoning, shows tool calls as cards with input and output, and stops for `y`/`n` on tools that need approval. It stays open for follow-ups.
- Enter sends, arrows or PgUp and PgDn scroll, and Ctrl+L repaints. Esc while the agent answers stops that answer on screen and keeps the chat open (the run already sent still finishes on the server); Esc when idle, or Ctrl+C, leaves.
- When stdin or stdout is not a terminal, `run` prints the answer as plain text. A prompt is then required.
- `run` reaches the agent with your 15-minute stage session ticket, the credential `logs` uses, not the runtime key. So it runs private agents and agents that require a user token, and a long chat gets a fresh ticket before the old one ends. `run` also reads the stage's manifest, which only an owner or admin login may, so a member cannot use `run` yet.
- Each turn is a normal run on one conversation. Tools, sandboxes and policies behave as in production.

## agent

Inspects the agents this project's code declares, and shows whether each is deployed to the current stage. An agent built only in the dashboard is not listed.

```bash
broods agent list          # name, public or private, model, deploy status
broods agent get my-agent  # model, sandboxes, workspaces, tools, channels, webhooks
```

## logs

Backfills recent logs, then live-tails. Needs a `broods login` token and a deployed stage.

```bash
broods logs [-n <n>] [--level <lvl>] [--all] [--json] [--sandbox <all|id>]
```

| Flag                  | Description                                                                                                                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `-n`, `--limit`       | Backfill line count. Default 100                                                                                                                                               |
| `--level <lvl>`       | Minimum level, `DEBUG`, `INFO`, `WARN` or `ERROR`. Default `WARN`                                                                                                              |
| `--all`               | Every level. DEBUG comes from the backfill only                                                                                                                                |
| `--json`              | Print each log line as JSON                                                                                                                                                    |
| `--sandbox <all\|id>` | Tail what background jobs print in this stage's sandboxes instead. An id, the UUID in the dashboard Instances sheet, tails what one `lambda` machine itself logs, not its jobs |

The CLI trades your login token for a 15-minute stage session ticket and refreshes it on reconnect. The runtime key in `BROODS_API_KEY` cannot open logs, because logs carry every end user's chats. Code hook `console.*` lines appear here too, tagged `source: "user-code"`.

## trace

Prints one run's trace by id and exits: every model step and tool call with its status, duration and error. Needs a `broods login` token and a deployed stage, like `logs`.

```bash
broods trace <trace-id> [--json] [--reveal]
```

| Flag       | Description                                                                                                                                                                                                                                                        |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--json`   | Print every span as a JSON array, with its full attributes: system prompt, model input, reasoning, response, tool input and output, and the error                                                                                                                  |
| `--reveal` | With `--json`, print a [sensitive run](../guides/observability.md#sensitive-tools)'s content in place of its hash. Needs "See sensitive trace content" (owners and admins have it) and, for other members, `runs:read` on the stage. Writes one audit row per step |

The trace id is the 32-character id on the run in the dashboard Tracing tab. Its **Copy prompt for agent** button copies the ids plus this command, so a coding agent can read the run and fix or audit it. Traces are kept 90 days, so one older than the seven-day search window still opens by id until then.

## runs

Prints the stage's recent runs, newest first, with the trace id `broods trace` takes. Needs a `broods login` token and a deployed stage. `--agent` takes the agent's name or id and asks the gateway for that agent's runs only. `--status` filters the newest 500 runs. Both search the last seven days.

```bash
broods runs [--limit <n>] [--agent <id|name>] [--status <status>] [--json]
broods runs stop <run-id> [--json]
broods runs stop <event-id> --agent <id|name> [--json]
```

`stop` ends a run at its next model step. It takes the `run_...` id a background run answered with, or the `eventId` that `broods runs --json` shows for any run, together with its agent. That second form also stops a run from a chat channel or a cron. A run that already finished, waits on input or is queued is not stopped, and the command says so.

## dreams

An agent with [`dreaming: true`](../guides/memory-and-sessions.md#dreaming) rereads its new chats every night and corrects its memory. Takes the agent's name or id. Needs a `broods login` token.

```bash
broods dreams list <agent> [--json]
broods dreams start <agent> [--json]
broods dreams undo <agent> [--json]
```

`list` prints what each night read, changed and cost, newest first. `start` dreams now, on the agent's own model key. `undo` puts the memory back as it was before the newest dream.

## workspace

Creates, reads and deletes workspaces and their files, and lists, compares, restores and deletes checkpoints. `<workspace>` is its id or its name. See [Workspaces](../guides/workspaces.md).

```bash
broods workspace list
broods workspace get <workspace>
broods workspace create <name> [--description <text>]
broods workspace delete <workspace> [--purge] [--yes]
broods workspace trash
broods workspace undelete <workspace-id>
broods workspace relist <workspace>
broods workspace ls <workspace> [prefix]
broods workspace put <workspace> <path> [file]
broods workspace append <workspace> <path> [file]
broods workspace cat <workspace> <path>
broods workspace link <workspace> <path> [--expires <n>d|<n>h] [--inline]
broods workspace upload-link <workspace> <path> [--expires <n>d|<n>h]
broods workspace mv <workspace> <path> <new-path>
broods workspace rm <workspace> <path>...
broods workspace mount <workspace> <dir> [--read-only] [--expires <n>h] [--file-system <path>]
broods workspace token create <workspace> [--name <name>] [--read-only] [--expires <n>h]
broods workspace token list <workspace>
broods workspace token revoke <workspace> <token-id>
broods workspace checkpoint list <workspace> [--folder <path>] [--json]
broods workspace checkpoint create <workspace> [name] [--folder <path>] [--json]
broods workspace checkpoint changes <workspace> <name> [--folder <path>] [--to <name>] [--json]
broods workspace checkpoint restore <workspace> <name> [--folder <path>] [--yes] [--json]
broods workspace checkpoint delete <workspace> <name> [--folder <path>] [--yes] [--json]
broods workspace fork <workspace> <checkpoint> [name] [--json]
```

```bash
broods workspace create notes
echo "hello" | broods workspace put notes docs/hello.txt
broods workspace cat notes docs/hello.txt
curl "$(broods workspace link notes docs/hello.txt --output text)"
```

| Verb          | What it does                                                                                                                                                                                                     |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `delete`      | Deletes the workspace. Its files stay in the trash for 7 days, and `undelete <workspace-id>` brings the workspace back; `trash` lists them. `--purge` deletes them now, and takes the id of one in the trash too |
| `relist`      | Lists a workspace's own bucket now instead of at its next 5-minute listing, and prints its status with the names that stay on one side                                                                           |
| `put`         | Writes a local file, or stdin when the file is `-` or left out, up to 64 MiB. A path ending in `/` keeps the local file's name; stdin needs a full path                                                          |
| `append`      | Appends a local file or stdin to the end, creating the file                                                                                                                                                      |
| `cat`         | Writes the file's bytes to stdout                                                                                                                                                                                |
| `link`        | Prints a download link anyone holding it can use, without a login. It lives a day unless `--expires` says otherwise, up to 30 days. `--inline` has the browser show the file                                     |
| `upload-link` | Prints a link anyone holding it can `PUT` the file's bytes to                                                                                                                                                    |
| `rm`          | Deletes each path given and says which were missing                                                                                                                                                              |
| `ls`          | Lists files and folders with their size, optionally only those under `prefix`                                                                                                                                    |

- `create` also takes a name that is in use. From then on the other verbs refuse that name and list the ids to pick from.
- `delete`, checkpoint `restore` and checkpoint `delete` ask first; without a terminal they need `--yes`.
- `mount` runs until Ctrl-C: it waits for `file-system` to send what the mount still holds, then removes the token file, and the folder if it made it, and revokes the token. A `<dir>` with files in it is refused.
- `put` and `append` take up to 64 MiB a call; `cat` and `link` serve any size.
- Without a name, checkpoint `create` names the checkpoint `checkpoint-<UTC time>`. `--folder agent/fs-…` works on the checkpoints of an isolated agent's or user's folder instead of the shared files'. `changes` marks a renamed path `R <old> -> <new>`. `fork` makes a new workspace in the same project and stage with the same config whose files start as the checkpoint holds them, named `<workspace>-<checkpoint>` unless you name it. A workspace in your own bucket has no checkpoints. See [Checkpoints](../guides/workspaces.md#checkpoints).
- `mv` refuses a name that is taken. Pick another name, or check what is there and delete it first.

## sandbox

Adds a sandbox without code, reads and deletes the sandboxes your agent code declares, and suspends, resumes, terminates or snapshots one reservation of a persistent sandbox. `<sandbox>` is its id or its name. See [Sandboxes](../guides/sandboxes/index.md).

```bash
broods sandbox add <name> [--agent <name>]
broods sandbox list
broods sandbox instances --project my-app --stage development
broods sandbox get <sandbox>
broods sandbox delete <sandbox> [--yes]
broods sandbox suspend <sandbox> --key <reservation-key>
broods sandbox resume <sandbox> --key <reservation-key>
broods sandbox terminate <sandbox> --key <reservation-key> [--yes]
broods sandbox snapshot <sandbox> <name> --key <reservation-key>
```

- `instances` shows the last recorded status of up to 100 instances in one stage, including suspended ones. It does not poll the provider. Use the returned `sandboxId` and `reservationKey` for lifecycle commands. Temporary instances have no controls. In `broods mcp`, call `sandbox-action` with `action: "list"`, `project` and `stage`.
- `--key` names the reservation, the key a persistent sandbox keeps one machine under, such as a conversation.
- `get` shows the config with secrets redacted.
- `snapshot` makes an image that this provider's sandboxes can pin. On `lambda` it builds for a few minutes.
- `delete` and `terminate` ask first; without a terminal they need `--yes`.
- On a `broods login`, `suspend`, `resume`, `terminate` and `snapshot` need an owner or admin.

### add

Adds a sandbox to the current stage without writing code.

| Option           | Description                                     |
| ---------------- | ----------------------------------------------- |
| `--agent <name>` | Connect it to an agent built in the dashboard   |
| `--project`      | Project, default `BROODS_PROJECT` or the folder |
| `--stage`        | Stage, default `BROODS_STAGE` or `development`  |

- The sandbox is owned by the dashboard, not by code. It appears on Architecture as a card, and you edit or delete it there. `deploy` leaves it alone, `--prune` included, as long as `broods/` declares no sandbox of the same name. Declaring one takes it over: the next sync replaces its config and code owns it from then on.
- It starts with the default config (`lambda`, permission mode `ask`). Change the config on the dashboard.
- `--agent` works for an agent built in the dashboard. An agent defined in code takes its sandboxes from its code, so the command refuses it.
- A name already used by a sandbox in the stage is refused.

The route is `POST /v1/account/projects/{project}/stages/{stage}/sandboxes`, which also takes a `config`.

## audit

Prints the account's audit events, newest first, without the hash chain. It reads the newest 500 and says so when older ones exist.

```bash
broods audit [--limit <n>] [--agent <id>] [--action <name>] [--json]
```

## usage

Prints the stage's tokens, invocations, model calls and run time.

```bash
broods usage [--range <1h|3h|1d|7d|30d|1y>] [--json]
```

`broods usage bill` prints what this month costs and where it is heading at this pace.

```bash
broods usage bill [--json]
```

- The Broods plan is a flat monthly price. Past a plan limit, Hobby stops runs and is never billed. Pro keeps running where extra usage is switched on, and the bill shows what the extra usage costs so far and how much of it is already invoiced. Extra developer seats are billed on top and are not shown.
- Model tokens are what your model provider bills. They are estimated at each model's public per-million USD rate; a model with no public rate is named and left out.
- The forecast carries this month's daily pace so far to the month's last day. Each limit shows the UTC day it runs out at that pace, when that is within the month. Storage is a size, so it has no forecast.

`broods usage resources` prints what the project's bill is made of instead: sandbox hours, hosted MCP hours and calls, storage, egress and ingress, one row per agent and service (a sandbox, an MCP server or a workspace).

```bash
broods usage resources [--from <day>] [--to <day>] [--resource <sandbox|mcp|storage|egress|ingress>] [--agent <id|name>] [--service <id|name>] [--json]
```

- Days are UTC, like `2026-01-31`. The default is the 30 days ending today, and a range holds at most 366 days.
- With no filter the rows add up to what the project was billed. The `unattributed` row is the usage no agent or service claims, and all of it for days before the split was recorded.
- A sandbox's time goes to the agent that last used it. When more than one agent used a service in the range, each agent has its own row, marked `(shared)`.
- Storage is a size, measured once a day, so its figure is the last measurement in the range, not a sum.
- Egress and ingress count the media and files that pass through channels, not a sandbox's own network traffic.
- The split is kept for a year. There is no per-tool split.

## keys

Mints a scoped key that starts and reads its own runs on the current stage, over `/mcp` and `/v1/runs`, and nothing else. Give it to an MCP client or a script that runs without you. Needs the account key or an owner or admin `broods login`; a login lent to the dashboard agent is refused.

```bash
broods keys create [--expires <n>d|<n>h] [--name <name>] [--json]
```

`--expires` defaults to `30d` and goes up to `365d`. The key prints once. Revoke it on the dashboard's API keys page.

## stream

Live-tails logs for the whole project and stage until Ctrl+C. No backfill.

```bash
broods stream [--level <lvl>] [--all]
```

`--level` works as in `logs`. `--all` streams `INFO` and up. Authentication is the same as `logs`.

## org

Lists, switches and creates organizations.

```bash
broods org list              # current org marked with *
broods org use beeblast      # slug, name or id
broods org create "New Org"
```

On the managed service creating an organization needs Pro: past your own Hobby workspace, `create` is refused with `payment_required` until you are on Pro. Upgrade in the dashboard's Billing tab first; Pro covers every organization you own, and each new one starts on it. Only organizations where you are owner or admin, with a provisioned API account, can be selected. `use` and `create` store the choice and rewrite `BROODS_API_KEY` for the current project and stage in the new organization. If the project does not exist there yet, the CLI warns and keeps the old key. Run `broods dev` to create the project and mint a key.

## project

Lists projects in the organization, or deletes one.

```bash
broods project list
broods project delete abandoned-e2e [--yes]
```

```text
Projects:
  support: 1 stage(s), 1 agent(s), 7 env var(s), 1 deployment(s), 0 workspace file(s)
  abandoned-e2e: empty
```

`delete` removes the project on every stage, including agent configs, canvas, environment variables, project keys, cron schedules, and workspace files with their stored blobs. It needs the org admin role. There is no undo. The prompt shows the counts first. `--yes` skips it. Without a TTY the prompt answers no, so a CI run without `--yes` deletes nothing.

## github

Links the project to a GitHub repo, so a push deploys its stage from your own GitHub Actions. See [GitHub](../guides/github.md).

```bash
broods github status                     # the link, latest deploy per branch, connected accounts
broods github repos                      # repos the org's connected accounts let you link
broods github link acme/web              # main deploys Development, or Production when the project has it
broods github link acme/web --production-branch main --development-branch dev
broods github unlink [--yes]
broods github connect                    # connect accounts with the Broods GitHub App, or install it
```

| Flag                                | Description                                                                                                           |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `--folder <path>`                   | The folder holding `broods/`, when the repo has several                                                               |
| `--production-branch <name\|none>`  | Branch Production deploys from. Default: the repo's default branch when the project has a Production stage, else none |
| `--development-branch <name\|none>` | Branch Development deploys from, created when missing. Default: `dev` beside Production, else the default branch      |
| `--json`                            | Print the result as JSON                                                                                              |

`none` leaves that stage out: no key for it, and no push deploys it. Linking the project's repo again changes its branches in place: new keys, the old ones revoked. Naming a Production branch adds the Production stage when the project has none. The two branches must differ. `unlink` on a project with no linked repo fails with a not-found error. Linking and unlinking need `keys:write` on the project, `connect` an org admin. The commands use your `broods login` and act in its organization.

## stage

Lists, switches and creates stages in the current project.

```bash
broods stage list
broods stage create staging --from development [--use]
broods stage use staging
broods stage delete staging [--yes]
```

| Flag             | Description                                                                           |
| ---------------- | ------------------------------------------------------------------------------------- |
| `--from <stage>` | Deep-copy agent configs, hooks, MCP servers, canvas and every env var from that stage |
| `--use`          | Switch to the new stage right away                                                    |
| `--yes`          | Skip the `delete` confirmation prompt                                                 |

- Without `--from` the new stage is empty. Cloned secrets live in both stages, so removing one later means removing it twice.
- `use` writes `BROODS_STAGE` and refreshes `BROODS_API_KEY`, since the runtime key is per stage. Run `broods dev` afterwards to sync your resources there.
- `delete` removes the stage with its agent configs, canvas, environment variables, keys, hooks, MCP servers, sandboxes and workspace files. Skills the stage deployed stay in the account. Another stage takes them over on its next deploy with a `broods login` or the account key; a project key deploy is [refused](../guides/deploying.md#skills-shared-by-the-account) until then. It needs the org admin role and refuses the default stage. There is no undo. `--yes` skips the prompt. Without a TTY the prompt answers no, so a CI run without `--yes` deletes nothing.
- `development` and `production` are reserved names. Other names must be lowercase letters, digits and dashes, such as `staging` or `qa-2`, because they appear in URLs and log labels.

## machine

Connects this computer to a `machine` sandbox, so agents on it run `bash` here as you. See [Machine](../guides/sandboxes/machine.md).

```bash
broods machine <sandbox> [--cwd <dir>] [--computer] [--mcp <file>] [--force]
broods machine --doctor [--request]
broods machine setup [name]
broods machine <status|start|stop|uninstall>
broods machine no-sleep <on|off>
broods machine agents [list | add <agentId>... | remove <agentId>...]
```

`setup` registers this computer and installs a background service, and the other subcommands manage that service. The flags below are for `broods machine <sandbox>`, which connects only while it runs. `no-sleep` works on macOS only. `broods machine --help` lists the `setup` options.

| Flag                   | Description                                                                                                 |
| ---------------------- | ----------------------------------------------------------------------------------------------------------- |
| `--cwd <dir>`          | Working directory for commands. Default: current directory                                                  |
| `--computer`           | Also serve the `computer` tool for screenshots, mouse and keyboard. macOS only                              |
| `--mcp <file>`         | Run the stdio MCP servers in this `.mcp.json` for MCP rows on this sandbox                                  |
| `--force`              | Take the record over from another daemon                                                                    |
| `--deny-apps <ids>`    | Comma-separated bundle ids blocked from screenshots and input                                               |
| `--allow-apps <ids>`   | Bundle ids removed from the default sensitive-app blocklist (`*` clears all)                                |
| `--doctor [--request]` | Check the Screen Recording and Accessibility grants `--computer` needs. `--request` shows the macOS prompts |

- Runs from any folder. Project and stage come from `--project` and `--stage`, then `BROODS_PROJECT` and `BROODS_STAGE` in the nearest `.env.local` or `.env` in this folder or a parent, then the ones it last connected with on that login.
- Needs a `broods login` token and a deployed stage. The daemon uses a 15-minute stage ticket and sends core a fresh one on the open socket before it expires, so a running command is not interrupted. Each reconnect mints a fresh ticket too.
- It reconnects after a network drop. Another daemon on any computer is refused while this one holds the record, and the refusal names the host. `--force` is only needed after a daemon died while offline.
- Agent commands and `--mcp` servers never see `BROODS_*` variables.

## mcp

Serves the account config plane to a coding agent over MCP on stdio. Start it from an MCP client, not a terminal. It speaks MCP 2026-07-28 only, so the client must too: a 2025-era `initialize` gets error -32022.

To discover reservations, call `sandbox-action` with `action: "list"`, `project` and `stage`. Use the returned `sandboxId` and `reservationKey` for controls. Temporary instances are read-only.

```bash
claude mcp add broods -- broods mcp
```

Tools are few on purpose, since each one costs the agent context on every session. `list-resources`, `get-resource`, `create-resource`, `update-resource` and `delete-resource` take a `resource`: `agent`, `cron`, `sandbox`, `workspace`, `policy`, `role`, `channel`, `skill` or `mcp`. A list returns only the fields that pick a record, and `get-resource` returns the rest. `sandbox-action` suspends, resumes, terminates, snapshots or opens a terminal on a reservation. `agent-run` asks a deployed agent, continues or answers its run, and stops any run that `list-runs` shows. Asking is a real run and spends the agent's own model key. `workspace-checkpoint` manages checkpoints and forks, and `workspace-trash` lists or restores deleted workspaces. The others are `list-machines`, `set-machine-agents`, `list-cron-runs`, `dreams`, `upload-skill`, `list-env-vars`, `set-env-var`, `delete-env-var`, `get-account`, `update-account`, `rotate-secret` and `assume-role`. An `mcp` record takes `project` and `stage`, defaulted from `BROODS_PROJECT` and `BROODS_STAGE`.

Use `workspace-file` with a `workspaceId` and an `action`. Use `list` with an optional folder `path` (or `prefix`/`delimiter`/`limit`/`cursor` for paged listing), `stat` for size and etag, or `read` with a file `path`. A read returns `content` and `encoding` (or `text`/`bytes`/`truncated` when passing a byte range with `start`/`end`). Reads and uploads support up to 512 KiB per file. Set `encoding` to `base64` for binary files. The default is UTF-8 text. `write` and `append` write text with optional `ifMatch`, `mount-token-create`/`mount-token-list`/`mount-token-revoke` manage external mount tokens, and `relist` refreshes an own bucket.

The following actions require `confirm: true`. The agent can set this flag itself. `upload` writes `content` using the selected encoding and can replace a file. `move` takes a `newPath`. Both `move` and `delete` (taking `path` or `paths`) include everything under a folder. `link` creates a download URL (pass `inline: true` to view in a browser) and `upload-link` creates a PUT URL, valid for one day by default or `expiresInSeconds` up to 30 days.

With a stored `broods login`, it also registers `list-orgs`, `create-org`, `select-org`, `list-projects`, `create-project`, `list-stages`, `list-deploys`, `create-stage` and `add-sandbox`. `create-project` makes the project with its Development stage. A name already in use returns that project. `create-stage` needs the project to exist. `add-sandbox` does what `broods sandbox add` does.

The server picks its credential once, at startup: a role session or account key in the environment, else the stored login.

| Credential                               | What the agent can reach                                                                                                                            |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BROODS_SESSION_TOKEN`, a role session   | What the role's policy allows. Preferred                                                                                                            |
| `BROODS_ACCOUNT_SECRET`, the account key | The whole account                                                                                                                                   |
| Stored `broods login` only               | What your org role allows, except rotating the account key and opening a sandbox terminal. Role, machine and sandbox actions need an owner or admin |

A stored login gives an agent a lot of reach, so prefer a role session when you do not fully trust what it reads:

- It can read logs and then change or delete records, so text in a user's message can steer it.
- An owner's or admin's agent can create a role and assume it, and that role may run code in a sandbox. The login's own refusal does not stop this.
- If you meant to pass a role session and the variable is empty, the server uses the login.

The server enforces these guards itself.

- A delete needs `confirm: true` and takes one id.
- There is no tool that reads env values.
- With a stored login, a change is refused once `broods org use` in another terminal moved that login to a different organization, and so are `list-runs`, `read-trace` and `read-logs`. `select-org` or a restart picks the organization again. Other reads are not checked.
- `list-runs` and `read-logs` default to the last hour. Supply epoch-millisecond `from` and `to` for an older range; follow `nextTo` with the same `from` to continue. Empty pages may have older results. `incomplete` means retry the same page.
- `list-runs`, `read-trace` and `read-logs` need a `broods login`, and open a read-only ticket for that one stage. With a stored login they register even with no account credential in the environment. `read-audit`, `read-bill`, `read-usage` and `read-resource-usage` use the account credential in the environment when there is one, so a role's policy still bounds them, and the stored login otherwise.
- A stage-scoped resource refuses a call with no scope.
- `rotate-secret`, `delete-project` and `delete-stage` stay unregistered unless `BROODS_MCP_ALLOW_DESTRUCTIVE=1` is exported in the shell that starts the server. A value in `.env` or `.env.local` is ignored, since the agent can write those files.

See [Security](../guides/security.md) for minting a role session.

## update

Installs the newest release of the major you run, with the package manager that installed the CLI.

```bash
broods update
broods update auto [on|off]
```

A global bun or npm install is replaced in place. Inside a project, the dependency is upgraded with the manager its lockfile names: bun, pnpm, yarn, or npm when there is none. A new major is only announced. Install it yourself, for example `npm install -g broods@1`.

`broods update auto on` makes a global install update itself. Once a day a command checks npm, and a newer patch of the minor you run installs in the background after that command ends. The install's output goes to `~/.broods/update.log`. New minors and majors still wait for `broods update`, and a project dependency stays where its lockfile has it. Auto-update is off until you turn it on. `broods update auto` prints the setting.

## completion

Prints a shell completion script for commands, their verbs and the global flags.

```bash
echo 'source <(broods completion bash)' >> ~/.bashrc
echo 'source <(broods completion zsh)' >> ~/.zshrc      # after compinit
broods completion fish > ~/.config/fish/completions/broods.fish
```

## Upgrading from older versions

| Old                                   | Now                                                        |
| ------------------------------------- | ---------------------------------------------------------- |
| `broods status`                       | `broods whoami`                                            |
| `--env <name>`                        | `--stage <name>`                                           |
| `BROODS_ENVIRONMENT` in `.env.local`  | `BROODS_STAGE`                                             |
| `BROODS_CONTROL_URL`, `--control-url` | Removed. `BROODS_BASE_URL` serves both the CLI and the SDK |
| `/api/cli/*` routes                   | `/v1/account/*`                                            |

`status`, `--env` and `BROODS_ENVIRONMENT` fail with an error that names the replacement. `BROODS_CONTROL_URL` does nothing, `--control-url` is refused as an unknown option, and the `/api/cli/*` routes no longer exist. Environment-based auth needs both `BROODS_TOKEN` and `BROODS_BASE_URL`. Logins from before the base URL change need `broods login` again.
