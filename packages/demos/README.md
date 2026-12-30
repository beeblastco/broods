# Demos

Small runnable examples for the declarative `broods` SDK and deployed service.

To start from one in your own project, run `broods init --example <name>`: it copies the demo into a
new folder that needs nothing else from this repo.

In this repo, run demos from their own folder:

```bash
bun run --filter broods build   # from the repo root, once
bun install                     # in the demo folder
bun run dev
bun run start
```

Each demo but `harness` depends on `broods` as `file:../../broods`, whose entrypoint is
`dist/`. Installing before that build produces a linked package with no
entrypoint and `Cannot find package 'broods'` at runtime. Build first, and
re-run `bun install` in the demo if you built afterwards.

Each demo keeps its local settings in its own folder's `.env.local`; Bun never
reads a parent folder's file. SDK clients automatically read the
runtime key from `BROODS_API_KEY`, which `bun run dev`/`bun run deploy`
writes for the selected stage.
WebSocket demos use the same `BROODS_BASE_URL` or `BROODS_HOST` override as
HTTP clients. The hosted SDK default is `gateway.broods.app`.

A new agent refuses the runtime key without a signed user token, so the demos
sign one for a single `demo-user` with `signUserToken`. It reads the stage's
signing secret from `BROODS_USER_TOKEN_SECRET`, which `bun run dev`/`bun run
deploy` write to the demo's `.env.local` with the runtime key (the dashboard's
Runtime key tab can rotate it too; it is shown once). A
real app signs a token per signed-in user on its server, never in a browser.
See `apps/docs/docs/guides/security.md`, "Users behind the runtime key".

## Run against a local core

The core now runs as a single container (`apps/core`, off Lambda). You can run
it on your machine against the **real** Convex backend (the database
doesn't change), then aim the demos at it:

```bash
# 1. Start the core locally (serves http://localhost:3000, path-routed).
cd apps/core && bun run serve          # fill apps/core/.env first — see its .env.example

# 2. In the demo's .env.local, point the SDK at it:
#    BROODS_BASE_URL=http://localhost:3000
#    BROODS_API_KEY=bsk_...              # a runtime key for the demo account

# 3. Run the demo from its own folder.
cd packages/demos/basic-stream && bun run start
```

The SDK resolves its target from `BROODS_BASE_URL` / `BROODS_HOST` (falling back
to `gateway.broods.app`), so this swaps only the base URL. See
`packages/demos/.env.example`.

- `basic-stream`: stream an agent over SSE.
- `basic-async`: start a run with `background: true`, then poll by the returned run id.
- `cron`: declare a daily job, fire it now and print its run. To restrict a run, add `tools: { activeTools: [] }` and an enforcing `agent.invoke` rule matching `trigger` equal to `cron` and the project's `cronName`.
- `websocket`: stream a deployed endpoint and steer its active run with a correlated control message.
- `structure-output`: stream a run whose answer is parsed as structured output.
- `structure-output-async`: the same structured answer from a background run, polled by run id.
- `tool-approval`: stop on a tool that needs approval, then approve it and resume the run.
- `skill`: load an account skill from a streamed run.
- `subagent`: dispatch parallel subagents from a parent agent.
- `agent-hooks`: a code hook that runs in the isolate at `agent.started` and injects a system instruction.
- `webhook`: deliver agent lifecycle events to your own HTTPS endpoint.
- [`harness`](harness): a coding agent on Claude Code, Codex, OpenCode or Pi that fixes a failing test, remembers it, and takes a correction while it works. It uses the published `broods` package, so the folder runs on its own.
- `provider-tools`: give an agent the model provider's own tools. Web search and fetch run at the provider, bash and the text editor run on a sandbox.
- `sandbox-obscura`: browse the web from a lambda sandbox on the Obscura image with the `browse` tool. Exits 1 unless browse answers in markdown and links mode, so it smoke-tests a stage.
- `channel-discord`, `channel-pancake`, `channel-zalo`: declare provider channels and receive generated webhook URLs.
- `multi-channel`: one agent on Slack, Telegram and GitHub, with a register script that wires every webhook.
- `channel-records`: bind two Slack channels of one app to two different agents.
- `mcp-connect`: connect an external MCP server and call its tools from an agent.
- `policy-enforcement-lambda`: compare OPA policy `audit` vs `enforce` behavior against the AWS Lambda MicroVM sandbox using Bedrock MiniMax.

After running a persistent sandbox demo, use `broods sandbox instances --project <project> --stage development` to find its status and reservation key.

Sandbox examples (one `defineSandbox` per provider/mode):

- `sandbox`: stateless, bash-only self-hosted `sandbox` (workdir). Code exec, config env var, internet egress.
- `sandbox-workspace`: workspace-backed `sandbox`. File tools on the shared S3 workspace mount.
- `sandbox-workspace-persistent`: reserved (persistent) `sandbox` with package persistence + a background job via `async_status`.
- `sandbox-lambda`: stateless, bash-only `lambda` (AWS Lambda MicroVM).
- `sandbox-multiple`: two `lambda` sandboxes in `sandboxes`. The first is the default, the second is deny-all, picked per bash call.
- `sandbox-workspace-lambda`: persistent workspace-backed `lambda` MicroVM.
- `sandbox-workspace-daytona`, `sandbox-vercel`, `sandbox-e2b`, `sandbox-cloudflare`, `sandbox-worker`, `sandbox-workspace-override`: provider-specific sandbox configs.

Workspace examples:

- `workspace-multiple`: one agent with two named S3-backed workspaces.
- `workspace-readonly`: one shared workspace, a writer with a sandbox and two read-only readers.

## Read a history page

History reads use a member login, not the runtime key used to run an agent. With `BROODS_SESSION_TOKEN` set to a login credential, this example reads one page without starting a live subscription:

```ts
import { BroodsAccountClient } from "broods";

const account = new BroodsAccountClient({
  sessionToken: process.env.BROODS_SESSION_TOKEN,
});
const to = Date.now();
const page = await account.readLogPage(
  { project: "demo", stage: "development" },
  { range: { from: to - 3_600_000, to: to }, limit: 50 },
);
console.log(page.logs, page.nextTo, page.incomplete);
```

Keep the original `from` and use `nextTo` as `to` for the next page. Retry the same range after `incomplete`. The [SDK history reference](../../apps/docs/docs/reference/sdk.md#log-and-run-history-pages) covers run pages and filters.

An external event can call `await account.runCron(cronId)` for a recurring job with its timer paused. The stored agent, input and policy still apply.
