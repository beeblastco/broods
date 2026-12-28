---
title: Deploy AI agents, stages and secrets from CI
description: Sync TypeScript agent configs to development, staging and production stages with broods dev and broods deploy, manage secrets and deploy from CI.
sidebar_label: Deploying
---

# Deploying

How code in `broods/` reaches a stage, how secrets get there, and how to run it from CI.

## Development and production

| Command             | Target                                | Pushes `.env.local` values | Watches             |
| ------------------- | ------------------------------------- | -------------------------- | ------------------- |
| `broods dev`        | `BROODS_STAGE`, default `development` | yes                        | yes, plus live logs |
| `broods dev --once` | same                                  | yes                        | no                  |
| `broods deploy`     | `production`, or `stages.deploy`      | no                         | no                  |

Both commands compile `broods/`, validate it, sync it, regenerate `broods/_generated/`, and write the runtime key to `.env.local` as `BROODS_API_KEY`. When the stage has no user token signing secret yet they also mint one and write it as `BROODS_USER_TOKEN_SECRET`; a stage that already has one keeps it, and the CLI warns when this checkout does not hold it ([details](../reference/cli.md#signing-secret)). In CI (`CI` set) `deploy` writes neither. A broken config fails before anything is written.

`deploy` ignores `BROODS_STAGE`. After `broods stage use staging`, `broods deploy` still writes to production, or to the stage `defineBroods({ stages: { deploy } })` names. Pass `--stage staging` to deploy elsewhere.

Preview first with `broods diff`. It compares your code with the stage, including environment variables that differ from `.env.local`.

### Removing resources

When the stage holds resources your code no longer declares, `broods dev` lists them and asks about each one. It deletes only those you answer yes to. A no is remembered for the session, so it does not ask again and keeps that resource. `broods deploy` never deletes unless you pass `--prune`. A prune fails if a policy it would remove is still used by an agent or channel record. It only removes skills, hooks and MCP servers this stage created, and cron jobs code declared, never ones an agent scheduled at runtime, and only once the deploy is accepted.

### Stored source

Every `broods dev` and `broods deploy` also stores the stage's source: the text files in `broods/` plus `package.json` and `bun.lock`. Dot files (`.env`, `.env.local`), `_generated/`, `node_modules/` and links are never sent. With or without GitHub, the stage keeps its newest source and the 19 before it, which is what the dashboard's agent edits and what a revert goes back to. A source over 400 files or 2 MB still deploys, with a warning, and the stage keeps its previous source.

The sync answers `manifestHash`, a hash of the stage's manifest as `broods diff` compares it. It changes only when the diff would show something, so a second deploy of the same code answers the same hash.

## Stages

```bash
broods stage list
broods stage create staging --from development   # copies agents, MCP servers, canvas and env vars
broods stage use staging                          # sets BROODS_STAGE and refreshes BROODS_API_KEY
broods dev                                        # sync your code into it
```

`development` and `production` are reserved names. Other stage names must be lowercase letters, digits and dashes, such as `staging` or `qa-2`, because they appear in URLs.

Cloning copies secret values. Removing a secret later means removing it from both stages.

## Secrets and environment variables

Reference secrets with `env("NAME")`. The stage stores the value encrypted and the server resolves it at run time.

```ts
provider: { openai: { apiKey: env("OPENAI_API_KEY") } },
```

Never use `process.env.OPENAI_API_KEY` in `broods/`. That bakes your local value into the synced config.

```bash
broods env set OPENAI_API_KEY                 # prompts for the value
echo "$VALUE" | broods env set OPENAI_API_KEY # or pipe it
broods env list                               # names only
broods env get OPENAI_API_KEY                 # reveals the value, audited
broods env rm OPENAI_API_KEY
broods env sync                               # push every referenced env("NAME") from .env.local
```

- Names are uppercase letters, digits and `_`, start with a letter, and are at most 64 characters, the same as account env vars.
- Every `env("NAME")`, and every `${NAME}` in an MCP server header, must have a value on the stage, or the sync fails and names the missing variables. `broods dev` and `env sync` push both kinds.
- `env rm` refuses while a synced agent or sandbox still reads the variable.
- To rotate a secret, `env set` it again. Do not remove it first.
- `broods dev` pushes referenced values from `.env.local` on every sync. `broods deploy` does not, so a stale local value never reaches production by accident. Use `env set` or `env sync --stage production`.
- `env sync` only touches names your code references, never deletes, and reports names that live only on the stage.

## The runtime key

Each stage has a default runtime key, `bsk_...`, that your app uses to run agents. `broods dev` and `broods deploy` write it to `.env.local` as `BROODS_API_KEY`. `broods deploy --rotate-key` replaces only the default key.

For separate clients, open **Runtime key** in the dashboard and choose **New key**. Give each client a name and copy the key when it appears. You can revoke a named key without interrupting other clients. If you lose a named key, create a replacement and revoke the old one.

The key only reaches agents in its own stage that set `publicAccess: true`. It cannot read logs or change config. See [Security](security.md).

## Where a command acts

Server, organization, project and stage together decide where a command writes. Run `broods whoami` when in doubt. The full rules, including shell exports winning over `.env.local`, are in the [CLI reference](../reference/cli.md).

## Deploying from CI

On GitHub, [link the repo](github.md) and Broods writes the workflow and secrets for you. For any other CI:

Create a project key (`bpdk_...`) for the project and stage in the dashboard. It can sync only that stage. It can set and list environment variables but never read them, and it cannot replace [skills the stage did not deploy](#skills-shared-by-the-account).

```yaml title=".github/workflows/deploy.yaml"
- run: bunx broods deploy
  env:
    BROODS_TOKEN: ${{ secrets.BROODS_DEPLOY_KEY }}
    BROODS_BASE_URL: https://gateway.broods.app
    BROODS_PROJECT: my-agents
```

`BROODS_TOKEN` holds the project key. With `BROODS_BASE_URL` it replaces a stored login. Set production secrets with `broods env set` from a trusted machine, or from CI with an org admin login.

### Skills shared by the account

Skills belong to the whole account, so agents on every stage can use the same one. Every other resource, [hooks](hooks.md#hooks-belong-to-a-stage) included, belongs to one stage. A deploy with a project key, or Apply on the dashboard, creates new names and updates the ones its own stage deployed. It is refused with `409`, before it changes anything, when a name in your code is already taken by:

- another stage's deploy, even if this stage deployed it too. Rename it in this stage's code. Two stages built from the same folder, such as a linked repository, share every name: have an org owner or admin deploy both with `broods login`.
- a skill made on the dashboard or through the account API, or left behind by a deleted stage. Rename it, or have an org owner or admin run `broods login` and deploy the stage once. That replaces the content and hands the name to the stage, so later project key deploys can update it.

A deploy with the account key or a `broods login` token is never refused for this. If you use one to deploy the same name to two stages, both stages' project keys are refused from then on. To give the name to one stage, rename it in the other stage's code and deploy that stage with `--prune`.

## Checking a deployment

```bash
broods agent list                 # name, public or private, model, deploy status
broods agent get support          # model, sandboxes, workspaces, tools, channels, webhooks
broods run support "ping" | cat   # one plain-text round trip
broods logs --limit 100           # recent logs, then live
```

See the [CLI reference](../reference/cli.md) for every command.
