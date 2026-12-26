<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg" width="420">
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/logo-light.svg" width="420">
    <img alt="Broods" src=".github/assets/logo-light.svg" width="420">
  </picture>
</p>

<h3 align="center">The cloud for you and your agents</h3>

<p align="center">
  <a href="https://broods.app">Website</a> ·
  <a href="https://docs.broods.app/quickstart">Quickstart</a> ·
  <a href="https://docs.broods.app">Docs</a> ·
  <a href="https://dashboard.broods.app">Dashboard</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/broods"><img alt="npm version" src="https://img.shields.io/npm/v/broods"></a>
  <a href="LICENSE.md"><img alt="License: FSL-1.1-Apache-2.0" src="https://img.shields.io/badge/License-FSL--1.1--Apache--2.0-blue.svg"></a>
</p>

<p align="center">
  <a href="https://broods.app"><img alt="Broods dashboard with sample data: an agent's canvas, a Slack question running step by step in Tracing, the output of a command it ran, and the file it wrote" src=".github/assets/demo.gif"></a>
</p>

## What is Broods?

[Broods](https://broods.app) is a cloud that runs AI agents. Write an agent in TypeScript, or let your coding agent do it. Run it in our cloud or yours, approve its calls and see every step.

An AI agent is a model that does work: it reads a request, calls tools, runs commands, and answers. To run one for real you also need a place to run its commands, files that last, a way to reach it from Slack or your app, schedules, secrets, and a record of what it did. Broods gives you all of that, so you only describe the agent:

```ts
import { defineAgent, defineCron, defineSandbox, env } from "broods";

// Where the agent runs commands. It has no internet access unless you allow it.
export const box = defineSandbox({
  name: "box",
  provider: "lambda",
  network: { mode: "deny-all" },
});

export const support = defineAgent({
  name: "support",
  provider: { openai: { apiKey: env("OPENAI_API_KEY") } },
  model: { provider: "openai", modelId: "gpt-5.5" },
  agent: { system: "You answer customer questions about our product." },
  sandboxes: [box],
});

export const refundCheck = defineCron({
  name: "refund-check",
  agent: support,
  input: "Check which refunds are still open.",
  scheduleExpression: "cron(0 9 * * ? *)",
});
```

`broods dev` syncs this to your development stage each time you save, and `broods deploy` puts it in production.

```mermaid
flowchart LR
  Caller["Your app, CLI,<br/>chat app, or schedule"] --> Broods["Broods"]
  Broods --> Run["Agent run"]
  Run --> Model["Your model provider"]
  Run --> Tools["Sandbox, MCP tools,<br/>skills, subagents"]
  Run --> Files["Files and memory"]
  Run --> Trace["Trace and cost<br/>in the dashboard"]
```

[Read the concepts](apps/docs/docs/concepts.md) to learn more.

> [!WARNING]
> **Pre-release.**
>
> Broods has not cut a 1.0 release. The HTTP API, CLI flags and SDK can change without a major version bump. Pin an exact version and read the release notes before upgrading.

---

## Quick start

Teach your coding tool to build Broods agents:

```bash
npx skills add https://github.com/beeblastco/broods/tree/main/packages/broods/skills/broods
```

Or start in your own terminal (Bun 1.2+ or Node 22.15+):

```bash
mkdir my-agents && cd my-agents
npm install -g broods && broods dev
```

`broods dev` creates a starter agent, prints a link to log in, asks for your OpenAI key, then keeps running and syncs each change you save. To use another model provider, edit `broods/index.ts`. Chat with the agent from a second terminal:

```bash
cd my-agents && broods run my-agent "Hello!"
```

See the [Quickstart](apps/docs/docs/quickstart.md) for the full walkthrough, and the [CLI reference](apps/docs/docs/reference/cli.md) for every command.

---

## Built for both you and your agent

Your coding agent writes, tests and deploys with the CLI. You see what it did in the dashboard.

| You                                                                                              | Your agent                                                                                     |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| [Dashboard](https://dashboard.broods.app): see your agents and edit the ones you create there.   | [CLI](apps/docs/docs/reference/cli.md): for your terminal and any coding tool.                 |
| [Traces](apps/docs/docs/guides/observability.md): every step of a run and what it cost.          | [MCP server](apps/docs/docs/guides/mcp-server.md): call your Broods agents from another agent. |
| [Policies](apps/docs/docs/guides/policies.md): allow or deny tools, files, skills and subagents. | [Plain text docs](https://docs.broods.app/llms.txt): every docs page as Markdown.              |

## What an agent gets

- [Schedules](apps/docs/docs/guides/scheduling.md): cron jobs in code, or made by the agent when you allow it.
- [Sandboxes](apps/docs/docs/guides/sandboxes/index.md): a place to run commands. Outbound internet is off by default.
- [Files](apps/docs/docs/guides/workspaces.md): kept between runs, in your own S3 bucket if you want.
- [Tools](apps/docs/docs/guides/tools.md): connected over MCP. A tool call from the API or terminal can wait until a person approves it.
- [Skills](apps/docs/docs/guides/skills.md): instructions and scripts, loaded only when needed.
- [Subagents](apps/docs/docs/guides/subagents.md): an agent can start up to 10 subagents at once and keep working.
- [Your own computer](apps/docs/docs/guides/sandboxes/machine.md): agents run commands on your Mac or your Linux computer.

## Connect what you already use

- **Channels:** Slack, Teams, Discord, Telegram, WhatsApp, GitHub, Linear, Google Chat, Messenger, Instagram, Twilio SMS, Zalo and Pancake.
- **Sandboxes:** your computer, your server, AWS Lambda, Daytona, E2B, Vercel, Cloudflare and Firecracker (self-hosted).
- **Harnesses:** Broods, Claude Code, Codex, OpenCode, Deep Agents and Pi.
- **Models:** Anthropic, OpenAI, Google, Bedrock, OpenRouter and other AI SDK providers, with your own keys.

## Self-host

Self-hosting is free: you pay only for your own infrastructure. You can run Broods and change it, but not sell it as a competing service. You need an AWS account, Convex, Kubernetes or Docker, Traefik, NATS and OPA. Follow the [self-hosting guide](apps/docs/docs/internals/self-hosting.md).

---

## Demos

After deploying, try the runnable demos in `packages/demos/`:

```bash
bun run --filter broods build   # once, from repo root
cp packages/demos/.env.example packages/demos/basic-stream/.env.local
cd packages/demos/basic-stream && bun run start
```

Bun reads `.env.local` from the folder a demo runs in, so each demo needs its own copy.

See `packages/demos/README.md` for the full list of demos and setup steps.

---

## Documentation

The docs have two parts. User docs are for building agents on Broods. Internals are for working on Broods itself.

- [Quickstart](apps/docs/docs/quickstart.md). Deploy an agent, chat with it, and call it from code in five minutes.
- [Concepts](apps/docs/docs/concepts.md). Projects, stages, resources, runs and credentials.
- [Configuration](apps/docs/docs/reference/configuration.md). Every `define*` helper and its fields.
- [SDK](apps/docs/docs/reference/sdk.md) and [HTTP API](apps/docs/docs/reference/http-api.md). Calling agents from code.
- [Internals](apps/docs/docs/internals/index.md). Architecture, self-hosting, operations and CI/CD.
- [API Reference](apps/docs/docs/api-reference/openapi.yaml). OpenAPI spec.

Preview the docs locally:

```bash
bun run docs
```

---

## Contributing

Open an issue to agree on the approach before sending a PR.

CI and the container images pin Bun to the version in `.bun-version`. Use that version locally. `bun upgrade` installs the latest release on your current channel and may run ahead of the pin. To leave the canary channel, use `bun upgrade --stable`.

```bash
bun install      # install all workspaces
bun run check    # lint, format check, and typecheck every workspace
bun run test     # every workspace's unit tests, scripts and benchmark gates
bun run build    # build the core Bun container binary
```

CI runs on every PR via `.github/workflows/ci.yaml`.

---

## Community

- File bugs and feature requests in [GitHub Issues](https://github.com/beeblastco/broods/issues).

---

## License

Core server and application code is licensed under [FSL-1.1-Apache-2.0](LICENSE.md): source-available now, and each release becomes Apache 2.0 two years after it ships.
The `broods` npm package in `packages/broods` is licensed separately under MIT.
