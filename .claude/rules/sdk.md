---
paths:
  - "packages/broods/**"
  - "packages/demos/**"
---

# packages/broods (CLI and SDK)

- Never edit or commit `version` for a normal release: `publish-npm.yaml` derives it on `main` from conventional commit subjects since the newest `broods-v*` tag (`scripts/next-version.ts`), so the subject line is the release note and the version. `1.0.0` is cut by committing a version above the newest tag in both `package.json` and `bun.lock`.
- Only the promote to `main` publishes, never `dev`, and it can publish the SDK before core finishes deploying.
- `dist/` is gitignored and a stale build silently runs an old CLI: `bun run --cwd packages/broods build` before trusting a local demo run. Demos link `broods` as `file:../../broods`, so no demo proves a feature is published.
- The CLI must run on plain `node`. Keep `manifest.ts` and its imports free of non-erasable syntax (`enum`, decorators, parameter properties); `tests/node-runtime.test.ts` spawns a real node child because `bun test` never touches that path.
- `scripts/` has its own `tsconfig.scripts.json`; `check` only types them, so run a changed script to prove it works.
- SDK exports in `src` may carry up to six lines of TSDoc, because users read it in their editor.
