# Dashboard suites

Run these from `apps/dashboard`; start the local stack from the repo root.

- `bun run test`: unit suite for pure helpers.
- `bun run test:ui`: Playwright against the `/ui-gallery` fixture on a local `next dev`, no Convex or WorkOS. For a layout bug, add the state to the fixture, write the failing spec under `e2e/ui`, then fix.
- `bun run test:app` (behaviour) and `bun run perf` (time, size, renders): signed-in suites. Run them outside the Bash sandbox: the Read denies in `.claude/settings.json` cover `e2e/.auth`, so a sandboxed run saves its session and then cannot read it back.

## Signed-in suites on the local stack (preferred: no WorkOS, no internet)

```bash
url=$(bun run local:up -- --dashboard | tee /dev/stderr | sed -n 's/.*E2E_BASE_URL=//p')   # repo root
cd apps/dashboard
export E2E_ADMIN_KEY=$(bun ../../scripts/local-stack.ts status --key | tail -1) E2E_BASE_URL=$url
bun run test:app
```

`--dashboard` serves `next dev`, where the perf specs skip themselves. For `bun run perf`, start the stack with `-- --perf --dashboard`, which serves the production build, as CI's `local-stack` job does. Report any skipped spec.

The admin key wins over the WorkOS login. `E2E_PROJECT_ID` pins a project; home opens the most recently updated one. CI pins its project with `DASHBOARD_E2E_PROJECT_ID`, a Convex document id, not a name; a spec must not assume home opens it.

## Against WorkOS

Needs `E2E_EMAIL` and `E2E_PASSWORD` for the probe user `cloud-agent@beeblast.co`, then `bun x playwright test --project=setup`, also outside the sandbox. Cloud sessions have both in the environment, for staging only, and must not sign in to prod; they set `E2E_BASE_URL=https://dashboard.dev.broods.app`, which tests what `dev` deployed, not your branch. To test a branch, Playwright's own `next dev` also needs the WorkOS and Convex variables. All of them are in the main checkout's `apps/dashboard/.env.local`, which agents cannot read, so ask the user to run the suite from this worktree with that file loaded and a free `PORT`, because Playwright reuses any server already on its port. Run in the main checkout, it would test that checkout's code.

CI signs in as the same probe user, so never change its password from a test run. Rotating it is an operator task: "Probe user" in `apps/docs/docs/internals/ci-cd.md`.

## Perf baseline (`e2e/perf/baseline.json`)

- Changes land through a reviewed PR; CI only uploads candidate numbers.
- Deterministic numbers (requests, bytes, subscriptions, commits) block. Timing only warns and is graded only on the self-hosted stack it was recorded on. A `ceiling` is a product budget that fails on any machine.
- Re-baseline timing from a green CI run's uploaded `perf-baseline.json`, not a laptop. `E2E_RECORD_PERF=1` against a stack build writes it locally for a new number or a fixture change.
- A re-record merges and never drops another number. `improved` asks for a re-record. A regression is fixed or explained; an allowance changes in the spec with a commit that says why, never widened to pass. Remove a number only together with the spec that measured it.

## Where CI runs them

- PR, `ci.yaml` `app-surfaces`: the `app` project on the job's standalone build against the dev backend, skipping `@rollout` (needs Convex functions only the merge deploys) and `@post-rollout` tests.
- PR, `local-stack`: the `perf` project and `@rollout` tests on a production build served on the stack with the PR's own Convex.
- After each rollout, `e2e-dashboard.yaml` runs the `app` and `perf` projects against the deployment.
