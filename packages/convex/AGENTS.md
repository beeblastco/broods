# packages/convex

`@broods/convex` is the shared Convex backend and config plane. `deploy-convex.yaml` deploy it, dashboard and core read it.

Convex skills sit in `.claude/skills/`; grab `convex-migration-helper` for any breaking schema change, backfill or table reshape.

## Gotchas

- **`args`/`returns` validators are runtime-only. `bun run check` cannot see them.** widening a TS type that a validator also describe pass typecheck, pass tests, then 500 in production the first time the function run. adding a CLI manifest resource kind mean four places, not one: `cli/types.ts`, `resourceValidator`, `idsValidator`, and the sync itself. an extra key on a returned object is rejected just as hard as a missing one.
- **a function call load its file's whole import graph, every call.** a lean file cost ~2.5 ms a call, one behind zod and the rule modules 8-10 ms. an agent turn make 8 calls, so one import in `schema.ts` cost a turn 40 ms (it did, #1371). `schema.ts`, `runtime.ts`, `runtimeIngress.ts`, `runtimeLookups.ts`, `usage.ts` and `account/apiKeys.ts` import no package but `convex`; `dashboardReads.ts` and the other dashboard files listed in `tests/hotPathImports.test.ts` add only the sign-in (`auth.ts`), and that test fail when one reach more. a new read every turn or request sign-in make go in `runtimeLookups.ts`, a new read every dashboard page subscribe to go in `dashboardReads.ts`, not next to the heavy functions of its table. a helper a lean file borrow live in `model/` or in another lean file, never in a heavy entry file: import one function from `org/orgs.ts` and you load its delete cascade too. need zod on a hot file: put the schema in its own module (`model/stageSourceSchema.ts`) and import it only where it is parsed.

## Auth

WorkOS AuthKit do SSO with Google OAuth. `users` table sync from WorkOS webhooks in `auth.ts`.

`BROODS_AUTH_PROVIDER` pick the sign-in and every deployment set it (`workos` on dev and prod, `deploy-convex.yaml` set it before each deploy; `self-host` on a local stack). self-hosted: `auth.config.ts` trust only the dashboard's session token (`model/selfHostAuth.ts`, `BROODS_SESSION_JWKS`), never WorkOS. the dashboard mint it for the admin key or for a person Better Auth signed in through SSO. `user.ensureSynced` seed only the admin into the AuthKit component's users table; an SSO person's row is made by `sso/settings.land` on their first sign-in, so `authKit.getAuthUser` work the same.

Self-hosted SSO is Better Auth with its SSO plugin, run in a Node action (`sso/auth.ts`, it need `node:crypto`) behind the `/api/auth/*` HTTP route the dashboard forward to; its tables are the local component in `betterAuth/` (no SSO plugin import there, the component is V8). only the routes in `model/ssoRules.ts` `SSO_AUTH_ROUTES` reach it: connections change through `sso/settings.ts` checks, never Better Auth's own endpoints. Better Auth's SCIM plugin need native transactions the Convex adapter lack, so there is no SCIM. managed: SSO and directory sync are WorkOS, set up through `sso/workos.ts` portal links; `auth.ts` turn its membership and `dsync.user.deleted` events into org membership. the deploy evaluate `auth.config.ts` on the backend and refuse it when it read any unset variable, and there is no way to probe for one, so each branch read only its own variables and `tests/authConfig.test.ts` evaluate both branches the way the backend do. a new variable in `auth.config.ts` = add it to that test's env set, or the deploy fail.

every authenticated public function use `authKit.getAuthUser(ctx)`. public API that need a user must carry this check:

```typescript
const user = await authKit.getAuthUser(ctx);
if (!user) {
  throw new Error("User not found or not authenticated");
}
```

<!-- convex-ai-start -->

This project uses [Convex](https://convex.dev) as its backend.

When working on Convex code, **always read
`/_generated/ai/guidelines.md` first** for important guidelines on
how to correctly use Convex APIs and patterns. The file contains rules that
override what you may have learned about Convex from training data.

Convex agent skills for common tasks can be installed by running
`npx convex ai-files install`.

<!-- convex-ai-end -->
