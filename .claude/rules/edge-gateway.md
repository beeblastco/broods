---
paths:
  - "apps/edge/**"
  - "apps/gateway/**"
---

# apps/edge and apps/gateway

`apps/edge` holds the Traefik route table and generated config; `apps/gateway` serves only health checks and the WebSockets (agent, observability, terminal, machine).

## Edge

- `ROUTERS` in `src/routes.ts` sends each path to core, the config plane or the gateway; the first match wins. Config-plane rules are method-aware (`/v1/account` is config only for GET and PATCH) and a method miss falls through to core. A route added in core or the config plane must be added here too. `verification/Broods/Gateway.lean` models this table: change one, change the other.
- Every router keeps the `headers` middleware first: it stamps `x-broods-via-gateway`, which makes core and the config plane refuse the service token, and strips `X-Account-Id`.
- Traefik keeps a rate-limit bucket per router and per pod. Add rules to an existing router when upstream, limit and logging match, and keep Traefik at one replica.
- A new channel with a credential in its webhook URL gets a rule in the `secret-webhooks` router. A URL carrying a credential gets `secretPath` to stay out of the access log; other webhooks stay logged, because the access log is the only record of a request core rejects.
- No body-size middleware: Traefik's buffering also buffers responses, which breaks SSE.
- The cluster file lives in `../infra`: `bun run --cwd apps/edge generate kubernetes > ../infra/kubernetes/namespaces/beeblast/broods-edge.yaml`, landed through an infra PR. Traefik there needs `providers.kubernetesCRD.allowCrossNamespace`.

## Gateway

- It imports core source by relative path (`apps/core/src/shared/nats.ts`, `terminal-ticket.ts`) and its Dockerfile copies each file by name. Renaming one breaks the gateway build; a new cross-workspace import needs a `COPY` line.
- The gateway Dockerfile also copies `apps/edge/src/origins.ts`, the origin list shared by CORS and the socket origin check.
- A new socket path needs a route in `apps/edge/src/routes.ts`, or Traefik never sends it here, and a branch in `route()` here, or the gateway answers 404.
- It holds one secret, `TERMINAL_TICKET_SECRET`, and must never hold the service token. Every call it makes to core carries `x-broods-via-gateway`.
- The origin check and `src/rate-limiter.ts` (failed socket logins per client address) are security controls; keep the limiter in front of the token check.
- `tests/socket-transfer.test.ts` holds byte ceilings for what a dashboard downloads; a new path is one more `report()` call there. A `report()` name must be letters, digits, spaces and `,.-`, 60 characters at most, or the PR comment skips it.
