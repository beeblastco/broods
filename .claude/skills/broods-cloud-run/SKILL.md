---
name: broods-cloud-run
description: Unattended Broods request in a Claude Code cloud session - branch, verify against an origin/dev baseline, open a PR to dev and report with numbers. A person starts it with /broods-cloud-run.
disable-model-invocation: true
---

# Broods cloud run

Every number in the report comes from a command you ran in this session. The root `AGENTS.md` and the `.claude/rules/` file for each area you touch still apply.

## 1. Branch

`git switch -c claude/<slug> origin/dev && bun install --frozen-lockfile` (the session hook installed deps for the branch the session started on).

## 2. Build and static checks

- `bun run check:changed`; the Stop hook reruns it before you finish.
- focused tests and anything else the `verify` skill lists for what changed.
- Convex change: `bun run --filter @broods/convex codegen`, commit `_generated`.

Record each command and its result, with credentials removed.

## 3. Candidate end to end

```bash
(trap 'bun run local:down' EXIT; bun run local:up && bun run local:verify)   # add -- --dashboard when UI matters
(trap 'bun run local:down' EXIT; bun run local:up -- --perf && bun run local:perf)
bun run bench
```

Each subshell stops its stack on any exit and keeps the failing command's exit code. `--perf` answers the model in process, so verify runs on a plain `local:up` and perf on its own. End-to-end behavior changed = add or update a case in `scripts/local-verify/cases/`. Real model calls cost money: only when the request touches the model path, run verify as `ANTHROPIC_API_KEY="$CLOUD_ANTHROPIC_API_KEY" bun run local:verify`.

## 4. Baseline

```bash
git worktree remove ../broods-base 2>/dev/null   # refuses one with uncommitted work: then stop
git worktree add ../broods-base origin/dev &&
(cd ../broods-base && bun install --frozen-lockfile &&
  (trap 'bun run local:down' EXIT; bun run local:up && bun run local:verify) &&
  (trap 'bun run local:down' EXIT; bun run local:up -- --perf && bun run local:perf) &&
  bun run bench)
```

The chain stops at the first failure and returns its exit code, so nothing runs on a stale baseline, and each stack still goes down. Stacks are keyed by worktree so they never collide, but run them one after the other (4 vCPU, 16 GB). Run perf and bench at least 3 times per side; report median and spread.

## 5. New CLI and SDK, on this session's own project

Every session acts as the shared probe account and works in its own project, `$BROODS_CLOUD_PROJECT` (`cloud-<session id>`), on its default `development` stage. Never touch another `cloud-*` project: a parallel session owns it. The session-start hook installs `broods-dev` on PATH: this checkout's CLI run from source against dev, so every edit is live with no build. It reads `$BROODS_DEV_TOKEN` only when a command runs. Sessions have no prod access.

```bash
bun run --filter broods build                     # the project imports the SDK from dist/
mkdir -p /tmp/$BROODS_CLOUD_PROJECT/node_modules && cd /tmp/$BROODS_CLOUD_PROJECT   # folder name = project name
ln -sfn "$CLAUDE_PROJECT_DIR/packages/broods" node_modules/broods   # this checkout's SDK, not npm's
broods-dev init
OPENAI_API_KEY=unused broods-dev dev --once       # first sync creates the project; keeps the real key off the stage
broods-dev whoami
cd "$CLAUDE_PROJECT_DIR"                          # back: later steps run in the checkout
```

`dev` pushes every referenced `env()` value from the process environment, which in a cloud session holds a real `OPENAI_API_KEY`. A run calls a real model and costs money, so stop at `whoami` unless the request touches the model path. Then, in that folder, `broods-dev dev --once` again (it pushes the real key, which now differs from the stage) and `broods-dev run my-agent "..." < /dev/null`, which answers in plain text with the probe's stage ticket. Capture exact commands and output.

## 6. Dashboard

- local: the signed-in suites in the `verify` skill's `references/dashboard.md`, on the local stack.
- dev: `E2E_BASE_URL=https://dashboard.dev.broods.app E2E_PROJECT_ID=<id of $BROODS_CLOUD_PROJECT>` with `E2E_EMAIL`, `E2E_PASSWORD` (the probe). The id is in the dashboard URL of the project.

Keep screenshots as evidence. Leave signed-in traces out, because they carry the session cookie.

## Clean up

Before the final reply: `broods-dev project delete "$BROODS_CLOUD_PROJECT" --yes`, unless the user asked to keep it (then put its dashboard URL in the report). Run `bun run local:down` in each worktree.

## 7. Report

Table per metric, `baseline (sha) | candidate (sha) | delta | delta %`: local:perf p50/p95 per scenario, Convex calls per turn by function, bench numbers, bundle sizes, verify cases and test counts pass/fail. Then: what changed, what was verified and how, what was not and why, the raw command log. Publish it with a report or artifact skill when one is loaded, else commit `reports/<slug>.md` on the branch. Include the session URL: `echo "https://claude.ai/code/${CLAUDE_CODE_REMOTE_SESSION_ID/#cse_/session_}"`.

## 8. PR

Commit, push `claude/<slug>`, open the PR against `dev` with the built-in GitHub tool (`gh pr` and `gh issue` hit a GraphQL 403 behind the cloud proxy; use `gh api repos/beeblastco/broods/...` REST for anything the built-in tools lack). Body: summary, verification table, report link, session URL. Never merge. Final reply to the user: PR URL, report URL, one line per headline number.
