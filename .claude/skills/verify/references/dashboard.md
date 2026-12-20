# Dashboard suites

Run from `apps/dashboard`.

- `bun run test`: unit suite for pure helpers.
- `bun run test:ui`: Playwright against the `/ui-gallery` fixture on a local `next dev`, no Convex or WorkOS. For a layout bug, add the state to the fixture, write the failing spec under `e2e/ui`, then fix.
- `bun run test:app` (behaviour) and `bun run perf` (time, size, renders): signed-in suites.

## Signed-in suites on the local stack (preferred: no WorkOS, no internet)

```bash
bun run local:up -- --dashboard            # from the repo root; prints the dashboard URL
E2E_ADMIN_KEY=$(bun ../../scripts/local-stack.ts status --key) E2E_BASE_URL=<printed url> bun run test:app
```

The admin key wins over the WorkOS login. `E2E_PROJECT_ID` pins a project; home opens the most recently updated one. CI pins its project with `DASHBOARD_E2E_PROJECT_ID`, a Convex document id, not a name; a spec must not assume home opens it.

## Against WorkOS

Needs `E2E_EMAIL` and `E2E_PASSWORD` for the probe user `cloud-agent@beeblast.co`, saved in the main checkout's `apps/dashboard/.env.local`. A worktree has none: copy it from the main checkout, then `bun --env-file=.env.local x playwright test --project=setup`. Cloud sessions get only the staging login and must not sign in to prod.

Rotate the staging password with `bun run probe:rotate`, then rerun `scripts/cloud-setup.sh`. Never reset a probe password by hand without `gh secret set DASHBOARD_E2E_PASSWORD --env <development|production>`: CI signs in as the same user and every PR's `app-surfaces` fails until the secret matches. `scripts/setup-dashboard-e2e.sh` walks through creating the probe user and every CI secret.

## Perf baseline (`e2e/perf/baseline.json`)

- Committed and reviewed; CI never writes it.
- Deterministic numbers (requests, bytes, subscriptions, commits) block. Timing only warns and is graded only on the self-hosted stack it was recorded on. A `ceiling` is a product budget that fails on any machine.
- Re-baseline timing from a green CI run's uploaded `perf-baseline.json`, not a laptop. `E2E_RECORD_PERF=1` against a stack build writes it locally for a new number or a fixture change.
- A re-record merges and never drops another number. `improved` asks for a re-record. A regression is fixed or explained; an allowance changes in the spec with a commit that says why, never widened to pass. Remove a number only together with the spec that measured it.

## Where CI runs them

- PR, `ci.yaml` `app-surfaces`: the `app` project on the job's standalone build against the dev backend, skipping `@rollout` (needs Convex functions only the merge deploys) and `@post-rollout` tests.
- PR, `local-stack`: the `perf` project and `@rollout` tests on a production build served on the stack with the PR's own Convex.
- After each rollout, `e2e-dashboard.yaml` runs every spec against the deployment.
