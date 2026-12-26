---
name: verify
description: Prove a Broods change works before committing or saying done - the right checks, tests, local stack, perf, real-model, jittest, dashboard and Lean commands for what changed.
---

# Verify a Broods change

Pick the rows that match what changed, run them, and report each command with its result and what it did not cover.

Then use the changed part the way a user would, from a fresh clone (`bun install --frozen-lockfile`) with test data only: a CLI command, an API call against `local:up`, or a dashboard page via `references/dashboard.md`. Try one input that should fail and show that it does. Paste the output or attach the screenshot.

| Changed                                                  | Run                                                                                                         |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| anything                                                 | `bun run check:changed` last; if format fails, `bunx oxfmt <file>` on the files it names                    |
| a workspace's code                                       | `bun run --filter <pkg> test` (core: `cd apps/core && bun run test`)                                        |
| end-to-end behavior of core, gateway, Convex, SDK or CLI | add or update a case in `scripts/local-verify/cases/`, then the local stack below                           |
| a per-turn path                                          | the perf report below, and read its Convex call breakdown                                                   |
| the model path                                           | the local stack with a real model below                                                                     |
| dashboard UI                                             | `references/dashboard.md`                                                                                   |
| `verification/` or mirrored code                         | the Lean commands below                                                                                     |
| `formal/`                                                | `bun formal/scripts/conform.ts --all`, `bun formal/scripts/check.ts`, `bun formal/scripts/twin-controls.ts` |

If the open PR changes `formal/`, read its Formal spec check instead of running that row: CI runs all three, and locally they take the machine for about 10 minutes. If it does not, that check never runs, so run the row.

## Local stack (no cloud)

```bash
(trap 'bun run local:down' EXIT; bun run local:up && bun run local:verify)
```

The subshell stops the stack on any exit and keeps the failing command's exit code.

Self-hosted Convex in Docker plus core and gateway, one stack per worktree (ports in its own block, state in `~/.broods-local/`), so parallel worktrees do not collide. It needs no WorkOS login and no internet except for the model call. `local:up -- --dashboard` also serves the dashboard; `bun run local:status -- --key` prints the admin key for signing in. CI's `local-stack` job runs the same, without a model key, on every PR that touches what it runs.

Real model: set `ANTHROPIC_API_KEY` (in a cloud session, `ANTHROPIC_API_KEY="$CLOUD_ANTHROPIC_API_KEY"`) and runs hit `claude-haiku-5-5` at medium effort. Without a key, runs stop at the provider call. It costs money per call; on a PR, the `real-model` label runs it.

## Perf

```bash
(trap 'bun run local:down' EXIT; bun run local:up -- --perf && bun run local:perf)
```

`--perf` answers the model in process, so run verify on a plain `local:up` and perf on its own. The report shows p50 and p95 per scenario and Convex calls per turn by function. More calls than `scripts/local-verify/perf-baseline.json` fail the PR; fewer means run `local:perf -- --record` and commit the lower budget. Timing drift only warns. `bun run bench` covers the harness micro-benchmarks.

## Catching tests (jittest)

`bun run jittest` writes throwaway tests for your diff against `origin/dev`: each must pass on the base and kill a mutant of one risk, then run on your change. It needs the `claude` CLI and a 9router (`JITTEST_ROUTER_KEY`, `JITTEST_ROUTER_URL` when not on `localhost:20128`). Survivors land in `.jittest/comment.md` as questions for you and every candidate in `.jittest/report.json`; tests are never committed. Change the policy constants at the top of `scripts/jittest.ts` only when several reports show the same problem, never for a single test. For a bug report you have read: `bun run jittest -- --report <file>` writes a test that fails on HEAD and names the commit that broke it; keep it as the fix's red test. On a PR, the `jittest` label runs it and never blocks.

## Lean (verification/)

```bash
(cd verification && lake build && lake build gateway-oracle sync-oracle cron-oracle && lake env lean Statements.lean) &&
  bun verification/drift.ts && bun run verification:test
```

Pull requests run oracles with a fixed seed (`tests/oracle-options.ts`); a nightly failure replays with its printed `ORACLE_SEED` and `ORACLE_RUNS=50000`. If `lake` is missing, install elan with the pinned command in `.github/workflows/lean-verification.yaml`.
