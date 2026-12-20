---
paths:
  - "apps/cloudflare-mcp/**"
  - "apps/cloudflare-sandbox/**"
  - "apps/cloudflare-worker/**"
---

# Cloudflare Workers

Three Workers that core calls over bearer-authenticated HTTP. Route shapes: `apps/docs/docs/internals/sandboxes.md`.

## All three

- Keep them dumb. Reservations, ids, env merging, the working directory and output limits come from core; a rule added in a Worker is one core and its tests cannot see.
- `sst deploy` ships one Worker per stage (`deployCloudflareWorker` in `apps/core/sst.config.ts`) only when the deploy has `CLOUDFLARE_API_TOKEN`. It redeploys only when files in that Worker (or listed beside it there) change; a new runtime import from another workspace must be added to that list. Never deploy a Worker from a branch or an agent session.
- The infra repo generates each shared API key and writes it to the Worker and core: `MCP_API_KEY` = core's `CLOUDFLARE_MCP_API_KEY`, `SANDBOX_API_KEY` = `CLOUDFLARE_SANDBOX_API_KEY`, `WORKER_API_KEY` = `CLOUDFLARE_WORKER_API_KEY`. A Worker without its key refuses every call.
- `check` types `src/` against `@cloudflare/workers-types` and `tests/` against Bun, two tsconfigs because the global sets clash. `apps/cloudflare-sandbox/src/bearer.ts` is the shared bearer check.

## cloudflare-mcp (hosted MCP on Dynamic Workers)

- Same request body and NDJSON frames as the Lambda runner (`McpHostPayload`, `apps/core/src/harness/frames.ts`). Change one side, change core and `apps/lambda` with it.
- The tenant isolate gets `env: {}`, no compatibility flags and `globalOutbound: TenantOutbound`. Never hand it a binding, a secret, `nodejs_compat` or the `BUNDLES` R2 binding: anything in its env is readable by account code.
- The loader id is `tenantId:sha256`, safe only because the bundle bytes are re-hashed against `expectedSha256` before running. Keep both.
- The bundle loads before any request is answered. A load failure answers 422 or 504 with `x-broods-nothing-ran: 1`, the only answer core reruns on Lambda; set it only where no request can have run, and keep every non-200 return above the `streamFrames` start, or a retry can run a tool twice.
- Tests run in Miniflare with a real Worker Loader; use Bun's `fetch` against `await mf.ready`, not `dispatchFetch`.

## cloudflare-sandbox (Container bridge)

- Sandbox SDK 1.0: our own Durable Object drives `ctx.container`; the 0.x `Sandbox` class and `getSandbox` are gone.
- Never abort a `container.exec` that already exited: workerd throws it uncaught. A sleeping Container loses its disk.
- A terminal ticket carries an HMAC token for one sandbox id (`terminal-token.ts`), never the API key; the gateway must not hold it.
- `bun.lock` is left out of the redeploy trigger on purpose, so a lockfile-only bump does not redeploy live sandboxes. The image is rebuilt only when the Dockerfile hash changes; the Dockerfile is the whole build context.

## cloudflare-worker (bash in a V8 isolate)

- One isolate per sandbox id, loaded from `.generated/runtime.txt`, which `bun run build` writes and `check`, `dev`, `deploy` and tests build first.
- `exec` answers `SandboxExecAnswer`, the same type as the Container bridge, so a contract change fails `check` here.
- Files persist in R2 only when the call says `persist`. There is no lock: each store is conditional on the etag it read, a losing race answers 409 and stores nothing, and release writes a `released` marker that later reads refuse with 410.
- `limits.cpuMs` is the real guard for a busy builtin; Miniflare does not enforce it, so the CPU kill is never exercised locally.
