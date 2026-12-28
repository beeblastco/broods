---
name: broods
description: Work on a broods account alongside a developer from Claude Code or a development agent. Covers onboarding and sign-in, creating a broods project, defining and deploying agents and their resources with the CLI, and integrating a deployed agent into existing code with the SDK. Use when asked to set up broods, create or work on a broods project, create or manage agents or any account resource, or call a deployed agent from application code.
---

# Broods

The `broods` CLI does the interaction: sign-in, project sync, env, logs, running agents. The docs at https://docs.broods.app are the information: https://docs.broods.app/llms.txt lists every page as Markdown. Read the relevant page before guessing a config shape or an API route. The `broods` npm package is the SDK. It integrates a deployed agent into existing application code.

## Onboard

`scripts/onboard.sh` installs the CLI if missing, prints `broods whoami`, and starts `broods login` when nobody is signed in. Login opens a browser and only the user can finish it: they type the code the terminal prints. Run the script where they can see it, or tell them the code, and wait. Never hunt for a credential in dotfiles or CI config instead.

`broods whoami` also answers "where am I pointed": org, project, stage, and whether the runtime key in `.env.local` matches. Check it before syncing anywhere shared.

## Create a project and agents

`broods dev` on first run does everything: scaffolds `broods/` with a starter agent, runs the browser login if needed, asks in the terminal for any `env()` value nobody has set yet (saved to `.env.local`), pushes model keys from `.env.local` to the cloud env store, syncs to the `development` stage, then watches for changes and tails logs. `broods init` and `broods login` exist standalone when you want the steps separate. To start from a working demo, `broods init --example` lists them and `broods init --example <name>` copies one into `<name>/`.

A project is the `broods/` directory. `broods/index.ts` exports resources built with the `define*` functions: `defineAgent`, `defineSandbox`, `defineWorkspace`, `defineSkill`, `defineCron`, `defineMcp`, `definePolicy`, `defineHarness`, the channel helpers, and the `define<Provider>Connection` helpers such as `defineSlackConnection`. An optional `export default defineBroods({...})` sets project defaults like project name and stage mapping. The full reference is https://docs.broods.app/reference/configuration; the starter agent in `broods/index.ts` shows the minimum shape.

To create an agent, add a `defineAgent` to the project and sync. Talk to it with `broods run <agent> "prompt"`. Day to day: `broods dev` watches, `broods diff` previews, `broods deploy` syncs the production stage. Always `diff` before the first `deploy` on a stage you did not create.

## Integrate with existing code

Use the SDK, not raw HTTP. `broods dev` generates `broods/_generated/api`, typed references to your deployed resources, and `BroodsClient` from the `broods` package takes them:

```ts
import { BroodsClient, signUserToken } from "broods";
import { api } from "./broods/_generated/api";

const client = new BroodsClient({
  userToken: await signUserToken({ userId: "me" }),
});
const result = await client.run(api.agents.myAgent, { input: "..." });
```

The runtime key reaches only an agent with `publicAccess: true`; any other answers `403 public_access_disabled`. A new agent also needs a user token, or it answers `403 user_token_required`. On a real site, sign one per signed-in user on the server and never ship the signing secret to a browser. `signUserToken` reads `BROODS_USER_TOKEN_SECRET` from the environment. Bun loads it from `.env.local`; with Node, run `npx tsx --env-file=.env.local <file>`.

`client.stream(...)` and `client.runAsync(...)` cover streaming and async runs. `_generated/` is empty until a sync has run at least once. https://docs.broods.app/reference/sdk has the full client, including account operations through `BroodsAccountClient`.

## Debug a run

When the user hands you a trace id, or a prompt copied from the dashboard's Tracing tab, read the run with `broods trace <trace-id> --project <project> --stage <stage> --json`. It prints every span: system prompt, model input, reasoning, response, each tool call's input and output, and the error. `broods agent list` maps the agent id in it to the agent's name in `broods/`. Fix the cause in the project definition, then show the user the change before syncing.

## When the CLI has no command

`broods workspace` creates, reads and deletes workspaces and their files (`put`, `cat`, `link`, `ls`, `rm`) and checkpoints; `broods sandbox` reads sandboxes and suspends, resumes, terminates or snapshots a reservation. Both print JSON when stdout is not a terminal, except `workspace cat`, which writes the file's bytes, and `sandbox add`. Crons, skills, policies, roles, channels, and hooks have no CLI verb. Prefer changing them in the project definition and syncing. Hooks have no MCP tool either, so they go through the project definition only. For one-off reads and operations a manifest cannot say, use the MCP server. `claude mcp add broods -- broods mcp` adds it, and it has one tool per verb across resources: `list-resources`, `get-resource`, `create-resource`, `update-resource`, `delete-resource`, each taking a `resource` such as `agent` or `cron`. For scoped automation credentials, read the roles section of https://docs.broods.app/guides/security.

## Rules that keep you out of trouble

- Say which stage you are touching before you touch it. Production is opt-in. Never write to a prod stage unless the request names it.
- Skills are account-scoped, so two projects on one account share a skill namespace and a same-named skill overwrites the other. A skill's stored name comes from its `SKILL.md` frontmatter, not the folder name.
- The API never returns env values, but `broods env get <name>` reveals one and is audited. Do not read a value unless the user asks. Reference them from configs as `${NAME}`. If the user pastes a secret at you, put it in the env store and use the ref.
- Deletes are confirmed, named, and singular. Never loop a delete over a list.
- Editing a manifest-declared resource outside the project drifts from the definition, and the next deploy silently reverts it.
