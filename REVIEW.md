# Review rules

Read by Code Review and `/code-review` from `dev`, so a pull request cannot change its own rules. The line below pulls in AGENTS.md, so the key features, change rules, code style and test rules you review against are always the current ones.

@AGENTS.md

Failure in this repo means lost or leaked account data, one tenant reaching another, a run that never settles, or a merge to `dev` that breaks the deploy. That is always Important.

- Every finding names a file and line and says how it fails. No evidence, no finding.
- Flag a change that works against a key feature in AGENTS.md, such as a dashboard feature the CLI, SDK or MCP lacks, or a managed-only dependency in the self-hosted core. Name the feature. That is Important.
- Flag a break of an AGENTS.md change rule or code style rule, and quote the rule.
- Flag a behavior change with no focused test, or an end-to-end change with no case in `scripts/local-verify/cases/`.
- Flag a test, baseline or budget that was loosened, skipped or deleted so the change passes, unless the PR says why.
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
