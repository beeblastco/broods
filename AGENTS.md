# Broods

Broods runs AI agents: you describe an agent in TypeScript and `broods deploy` puts it in the cloud.

This file holds the rules for the whole repo. Rules for one area live in `.claude/rules/` (table at the end). Read the area's file before you plan or answer anything about that area, not only before editing: it holds the traps the code does not show, and Claude Code loads it on its own only once you touch a file there.

## Key features

These make Broods different from other agent clouds and decide how each feature is built. A change that touches or goes against one needs the user's yes first.

1. Deploy fast and iterate: Broods bridges prototype and production.
2. Agents first. The agent interfaces (MCP, CLI, SDK, dev environment) always have every feature the dashboard has, or more.
3. Source available with a self-host option ([LICENSE.md](LICENSE.md), [self-hosting.md](apps/docs/docs/internals/self-hosting.md)). Every decision keeps self-hosting safe, secure and small. Our managed service adds scale and security changes; the core stays the same.
4. Cloud native. A Helm chart in a separate repo and step-by-step guides deploy Broods to any cloud and connect it to the user's own data infrastructure. Users choose their sandbox provider, data lake, harness and so on, so we always support more than one of each.
5. Performance stays competitive with other agent clouds: agents spawn fast and integrations stay smooth and safe.
6. Built for scalable, parallel, long-horizon agent work, autonomous or with a human: 24/7 support agents, research agents running simulations, business operations, software factories.
7. Open to contributions and developers ([CONTRIBUTING.md](CONTRIBUTING.md)).

## Workspaces

Bun workspaces; each `package.json` has the scripts, and `check` is types only except in the dashboard. What the folders do not show:

- `apps/lambda` is plain `.mjs` with no build, deployed by `apps/core/sst.config.ts`. It, `packages/demos`, `verification` and `formal` are not workspaces.
- `apps/edge` generates the Traefik config; nothing there runs as a service. `apps/discord-forwarder` exists because Discord delivers regular messages only over a Gateway socket.
- `formal/` is a second Lean spec of the runtime, written from code only and tied to it by replay and recorded calls.
- `lambda-sandbox` is a git submodule (`git submodule update --init`), the Rust server behind the `"lambda"` sandbox provider. Root lint, format and comment checks skip it. Change it upstream, then move the pointer.
- Beside this checkout, outside the repo: `../infra` (k8s and VMs; keep `apps/core/sst.config.ts` names and tags aligned with it) and `../file-system` (the file server that holds every workspace: one disk per workspace namespace). Sandboxes mount its disks, core and Convex use its admin API, and nothing reads workspace files from a bucket. `local:up` needs its binary (`FILE_SYSTEM_BIN` or a `file-system` on PATH), keeps its data across builds, and deletes it only with `local:up -- --reset-file-system`.
- Product analytics and errors live in PostHog. Read them through the plain `posthog` MCP server (`https://mcp.posthog.com/mcp`), and ask the user to connect it when its tools are missing. The Claude Code plugin stays off: it loads over 160 skills into every session.

They are one product. Traefik is the door, the gateway owns sockets, core owns runtime truth, Convex owns config and persistence, and the dashboard and CLI are two faces of the same config plane. When you change a public contract in one, walk the others.

## Things that hurt

- Deploying from a session. A PR merged to `dev` is deployed by CI. `main` moves only by the "Promote dev to main" workflow, which deploys prod. A Worker deploy is denied in `.claude/settings.json`; `sst deploy`, Convex deploys and pushes to `dev` or `main` ask first. Those rules match common command forms only, so a command that runs without a prompt is not permission. Deploy only when the user asks.
- Touching live data. Never delete live data. A breaking storage or backend cutover gets no compat shim for dead record formats or old ids unless the user asks: reset and recreate the account or resource instead.
- Building one app's need into the platform. A change that comes from one app built on Broods lands here only if another Broods user would want it. Never name such an app, a client or a team in code, docs, demos, tests or example ids (a supported provider or channel like Slack is fine). If an app's need looks like a big platform piece, tell the user its size in files and lines and who else would use it, and wait for an explicit yes.
- Spending money by accident. Real model calls cost money per call: add the `real-model` PR label only when the change touches the model path, and do not rerun it for nothing.
- Losing work in a shared checkout. The git stash is shared by every worktree, so a bare `git stash` or `git stash pop` can take another session's work (both are denied); park work in a WIP commit instead. Each worktree gets its own local stack, so parallel sessions do not collide there.
- Merging past the gates. Never merge with `gh pr merge --admin` (denied): it skips the review and checks `dev` requires. A PR blocked on unresolved comments or the `owner-review` label waits for the owner.
- Making credentials people must handle. The infra repo generates and stores shared keys. Read a credential from there or from the secret store, never mint a password or key a person must remember, and never paste one into a thread, commit or PR.
- Leaving residue. Never commit plans, research notes, scratch files or backups (`check:changed` fails on `plans/`, `scratch/`, `*.bak`, `*.orig`, `*.rej`). Keep temporary material outside the worktree and delete what you created before you finish.
- A new deploy stage without drift cover. `drift-cleanup.yaml` refreshes each listed stage nightly, reconciling drift on dev and failing the job on prod; a stage missing from its matrix is never checked.

## Change rules

- Keep a change inside the workspace it is for. A public contract change moves every face in the same PR: `apps/docs/docs/api-reference/openapi.yaml`, the docs, `packages/demos`, the SDK types and client in `packages/broods`, and the focused tests.
- A Convex schema, function or validator change: run `bun run --filter @broods/convex codegen` and commit the `_generated` diff. The API is static, so callers typecheck against stale args until you do, and CI fails on any diff there.
- Types are strict, and `any` is a bug. Find the real type or the one the library ships, or write an interface. No `isPlainObject` or `isRecord` on new code. If a runtime guard looks necessary because the typing is too long, say so and let the user decide. `parseInlinePrices` in `packages/convex/model/modelsDev.ts` is the one approved guard, not a precedent.
- Text core puts in front of the model (system prompt, tool names, descriptions and schemas, compaction prompt) is pinned in `apps/core/tests/agent-context-budget.json`. Every byte rides every turn, so cut before you add; growth needs the `agent-context-increase` label.
- A per-turn path change: read the Convex call breakdown from `local:perf` before saying done. More calls than `scripts/local-verify/perf-baseline.json` fail the PR.
- Code mirrored by a Lean model (`verification/mirrors.json`): update the model in the same PR; CI's drift check catches a miss. Code with a row in `formal/manifest/*.tsv`: update its twin too and run the `formal/` row of the `verify` skill, because PR CI skips formal-spec unless `formal/` changed (only the workspace file cutover has its replay on PRs, `formal-cutover.yaml`) and a miss breaks `dev` that night.
- Dashboard UI: only `opacity`, `translate` and `scale` animate; widths and heights snap, because a layout transition relays out the canvas every frame. Read `.claude/rules/dashboard.md` before designing any UI.
- React is pinned per app package; never add it to the root. Bun is the only package manager.
- Commit subjects are conventional (`feat(core): ...`), because the npm release version and notes are derived from them.

## Code style

- Write no new function unless its behavior really differs from code that exists, because less code is less to maintain.
- Comments default to none: only a constraint, an external quirk or an invariant the code cannot show, one line where you can, four at most, 100 columns. Never record history or explain the fix (git and the PR carry that), and never move an explanation into a string, a doc or a long line to dodge the cap. A needed long comment means the code is wrong, so rename, split, or put the invariant in a type. `broods/no-low-value-comments` and `bun run comments:check` enforce the limits; a comment-only cleanup runs `bun run comments:verify` (`--base <ref>`; `--allow <file>` for an intended code change), which fails on any other code change.
- A file header only when the path and exports do not show the file's role: three lines at most, never a function list.
- Lint is oxlint and format is oxfmt, each with one root config. No eslint or prettier. Never run raw `tsc` or `bunx tsc --noEmit`: it picks the wrong config. `oxlint` and `oxlint-tsgolint` are pinned exact; bump both together. `import/no-cycle` is on.
- Docs: no em dashes, sentence case headings, plain words.

## Done means proven

- `bun run check:changed` passes: lint, format, comment density and types for every workspace your branch touched. In cloud sessions the Stop hook runs it before Claude finishes; elsewhere run it yourself. CI still runs the full `bun run check`.
- Focused tests for what you changed: `bun run --filter <pkg> test`. Run core tests from `apps/core`, never the repo root, or the no-network guard is off.
- A change to what core, gateway, Convex, the SDK or the CLI do end to end adds or updates a case in `scripts/local-verify/cases/`, and `bun run local:verify` passes.
- The `verify` skill has the commands: local stack, perf, real model, jittest, dashboard suites, Lean.
- Report what you ran and what came back. A green check proves one thing; say what it did not check.

## Pull requests

- Branch from `origin/dev`; one request is one PR to `dev`. `dev` takes changes only through a PR with its required CI checks and `owner-review` green.
- Parallel sessions each get their own worktree and branch, and two never edit the same files. A session that starts others runs three at most, subagents included, and sends back any report that lacks the check output. One machine runs one heavy command at a time (a full test suite, `local:verify`, Playwright, `conform.ts --all`), and a reviewer reads the PR's CI results instead of repeating them.
- Merge `dev` into a PR once, when its review is done and it is next to land, or to fix a conflict. Never do it only because the PR is behind, whatever a skill says: each push starts about 30 jobs and GitHub runs 20 at a time for the whole organization.
- A PR touching a path in `.github/high-risk-paths` gets the `owner-review` label: the owner reviews it before merge.
- Labels that start paid or slow CI: `real-model` (model path only; remove and re-add to rerun after a push) and `jittest` (catching tests, never blocks).

## Cloud sessions (Claude Code on the web)

- A session acts as the probe user, never a person, and has no prod access: no prod token, no prod CLI. It never pushes `dev` or `main`, deploys, or adds the `real-model` label. On dev it uses only its own `$BROODS_CLOUD_PROJECT` and deletes it when done.
- `scripts/cloud-session-start.sh` (SessionStart hook, cloud only) starts dockerd, installs when `bun.lock` moved, fetches `origin/dev`, sets `BROODS_CLOUD_PROJECT` and the `broods-dev` CLI, and reports installs the setup script could not do.
- No network secret for a Broods host: the proxy overwrites `Authorization`, so runtime-key calls get 401. The probe's tokens and spend-limited model keys sit in `env.txt`.
- `ANTHROPIC_API_KEY` is dropped from a session's env. Pass `CLOUD_ANTHROPIC_API_KEY` to a command only when it touches the model path.
- GitHub goes through a proxy where `gh pr` and `gh issue` get GraphQL 403. Use the built-in GitHub tools or `gh api repos/beeblastco/broods/...`.
- Refresh the environment with `bash scripts/cloud-setup.sh --login`: upload `~/.broods-cloud/setup.sh` as the Setup script, paste `env.txt` as Environment variables, network access Full. Rerun it after a version bump (`.bun-version`, Playwright, `verification/lean-toolchain`, `local-stack.ts` images), when the probe's 90-day login runs out, or after a probe password reset.
- A person starts an unattended cloud request with `/broods-cloud-run`: branch, verify against an `origin/dev` baseline, PR to `dev`, report with numbers.

## Area rules

| Area                                   | Paths                                     | Read first                           |
| -------------------------------------- | ----------------------------------------- | ------------------------------------ |
| Runtime, tools, channels, MCP, sandbox | `apps/core/**`, `apps/lambda/**`          | `.claude/rules/core.md`              |
| Convex backend and config plane        | `packages/convex/**`                      | `.claude/rules/convex.md`            |
| Dashboard UI, design system, e2e       | `apps/dashboard/**`                       | `.claude/rules/dashboard.md`         |
| Cloudflare Workers                     | `apps/cloudflare-*/**`                    | `.claude/rules/cloudflare.md`        |
| Front door and sockets                 | `apps/edge/**`, `apps/gateway/**`         | `.claude/rules/edge-gateway.md`      |
| Discord forwarder                      | `apps/discord-forwarder/**`               | `.claude/rules/discord-forwarder.md` |
| CLI and SDK, npm release               | `packages/broods/**`, `packages/demos/**` | `.claude/rules/sdk.md`               |
| Docs site                              | `apps/docs/**`                            | `.claude/rules/docs.md`              |
| Lean models, oracles, formal spec      | `verification/**`, `formal/**`            | `.claude/rules/verification.md`      |

Architecture and design records are in `apps/docs/docs/internals/`; read the page for the area before a structural change.
