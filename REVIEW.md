# Review rules

Read by Code Review and `/code-review` from the base branch, so a pull request cannot change its own rules.

Failure in this repo means lost or leaked account data, one tenant reaching another, a run that never settles, or a merge to `dev` that breaks the deploy. That is always Important.

- Every finding names a file and line and says how it fails. No evidence, no finding.
- Flag a public contract change that did not move all its faces: `apps/docs/docs/api-reference/openapi.yaml`, the docs, `packages/demos`, the SDK in `packages/broods`, and the focused tests.
- Flag a Convex validator or function change without the regenerated `packages/convex/_generated` diff.
- Flag a per-turn path that adds Convex calls, imports, or bytes the model sees (`apps/core/tests/agent-context-budget.json`).
- Flag mirrored code changed without its Lean model (`verification/mirrors.json`).
- Flag a change to a file with a row in `formal/manifest/*.tsv` that does not touch `formal/`: PR CI skips formal-spec, so it breaks `dev` that night.
- Flag a sensitive mark, redaction or token check that the success path applies but a failure, retry, recovery, error log or linked-agent path skips.
- Flag a failed lookup, policy evaluation or read that the code treats as an answer (allow, deny or a cached value) instead of an error.
- Flag an error path where one failed write skips the cleanup, usage record or shutdown drain that the success path runs.
- Flag a cache, memo or precomputed value whose key leaves out something it depends on, such as the account, history cursor, clock or sensitivity.
- Flag a dashboard form that shows or resends a draft where it means the saved value, or drops edits made while a save is pending.
- Check each new docs or OpenAPI sentence that promises behavior (always, never, refused, encrypted, nullable) against the code path.
- A pattern bug says so and lists every place it occurs.
- Skip lockfiles, `_generated/`, `.generated/`, baselines a script writes, and anything CI already checks (lint, format, types, comment density).
- On a second review, look only at what changed since the last one.
- Style and naming are a nit. Report five nits at most.
