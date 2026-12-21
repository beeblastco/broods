---
paths:
  - "packages/convex/**"
---

# packages/convex

`deploy-convex.yaml` deploys the backend; dashboard and core read it. Read `packages/convex/_generated/ai/guidelines.md` before writing Convex code: it overrides what you may remember about Convex APIs.

- `args` and `returns` validators are runtime only, so `bun run check` cannot see them. Widening a TS type that a validator also describes passes types and tests, then fails in production on first call. Return validators reject extra keys as hard as missing ones.
- A new CLI manifest resource kind touches four places: `cli/types.ts`, `resourceValidator`, `idsValidator`, and the sync itself.
- A function call loads its file's whole import graph on every call (a lean file about 2.5 ms, one behind zod and the rule modules 8 to 10 ms, and a turn makes about 8 calls). `schema.ts`, `runtime.ts`, `runtimeIngress.ts`, `runtimeLookups.ts`, `usage.ts` and `account/apiKeys.ts` import only `convex`; the dashboard files in `tests/hotPathImports.test.ts` add only `auth.ts`, and that test fails when one reaches further.
- A new read every turn or sign-in makes goes in `runtimeLookups.ts`; a new read every dashboard page subscribes to goes in `dashboardReads.ts`. Put a helper a lean file borrows in `model/` or another lean file, never a heavy entry file, whose imports would then load on every call. Zod on a hot file: put the schema in its own module and import it only where it is parsed.
- Breaking schema change, backfill or table reshape: plan it as a migration and get the user's yes before running anything against a deployment.

## Auth

- `BROODS_AUTH_PROVIDER` picks the sign-in: `workos` on dev and prod, `self-host` on a local stack, where `auth.config.ts` trusts only the dashboard's admin-key session (`model/selfHostAuth.ts`).
- The deploy evaluates `auth.config.ts` and refuses it when it reads any unset variable, so each branch reads only its own variables. A new variable there goes into `tests/authConfig.test.ts`'s env set too.
- A public function that needs a user calls `authKit.getAuthUser(ctx)` and throws when it returns none. A read the dashboard makes before the first-login WorkOS webhook lands returns `null` or `[]` instead, such as `user.getCurrent` and, in `dashboardReads.ts`, `activeOrg`, `orgs` and `projects`; `projectById` and `stages` there throw. `user.ensureSynced` requires `ctx.auth.getUserIdentity()` and creates the AuthKit user when it is missing.
