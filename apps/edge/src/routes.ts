import { stripTrailingSlashes } from "../../core/src/shared/paths.ts";

export const METHODS = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
] as const;

const SEGMENT = "[^/]+";

type Method = (typeof METHODS)[number];

export type Upstream = "config" | "core" | "gateway";

type Limit = "http" | "none" | "upgrade";

export interface EdgeRule {
  /** Anchored regex without `^` and `$`, matched after trailing slashes are stripped. */
  path: string;
  methods?: readonly Method[];
}

export interface EdgeRouter {
  name: string;
  upstream: Upstream;
  limit: Limit;
  secretPath?: true;
  rules: readonly EdgeRule[];
}

// First match wins, and each router is its own Traefik rate-limit bucket.
// verification/Broods/Gateway.lean models this table: change one, change the other.
export const ROUTERS: readonly EdgeRouter[] = [
  {
    name: "health",
    upstream: "gateway",
    limit: "none",
    rules: [{ path: "/(?:healthz|readyz)?", methods: ["GET"] }],
  },
  {
    name: "sockets",
    upstream: "gateway",
    limit: "upgrade",
    rules: [
      { path: "/v1/sandboxes/terminal/ws" },
      { path: "/v1/machines/ws" },
      { path: `/v1/projects/${SEGMENT}/stages/${SEGMENT}/observability/ws` },
      {
        path: `/v1/(?:projects/${SEGMENT}/stages/${SEGMENT}/)?agents/${SEGMENT}/ws`,
      },
    ],
  },
  // A Worker sandbox's file calls, several per command and all from Cloudflare's shared egress
  // addresses, hence no limit: the disk token core checks on each is the gate.
  {
    name: "file-system-files",
    upstream: "core",
    limit: "none",
    rules: [{ path: "/v1/file-system/.*[^/]" }],
  },
  // Unauthenticated by design: the token in the path is the credential. Core streams the bytes.
  {
    name: "downloads",
    upstream: "core",
    limit: "http",
    secretPath: true,
    rules: [
      { path: `/v1/downloads/${SEGMENT}`, methods: ["GET", "HEAD"] },
      { path: `/v1/uploads/${SEGMENT}`, methods: ["PUT"] },
    ],
  },
  // Method-aware: a method miss falls through to core.
  {
    name: "config",
    upstream: "config",
    limit: "http",
    rules: [
      { path: "/v1/account", methods: ["GET", "PATCH"] },
      { path: "/v1/account/.*[^/]" },
      { path: "/v1/accounts", methods: ["GET"] },
      { path: `/v1/accounts/${SEGMENT}`, methods: ["GET", "PATCH"] },
      { path: `/v1/accounts/${SEGMENT}/rotate-secret`, methods: ["POST"] },
      { path: "/v1/agents", methods: ["GET", "POST"] },
      { path: `/v1/agents/${SEGMENT}`, methods: ["GET", "PATCH", "DELETE"] },
      {
        path: `/v1/agents/${SEGMENT}/channels/${SEGMENT}/directory`,
        methods: ["GET"],
      },
      { path: "/v1/env", methods: ["GET"] },
      { path: `/v1/env/${SEGMENT}`, methods: ["PUT", "DELETE"] },
      {
        path: `/v1/workspaces/${SEGMENT}/(?:download|upload)-links`,
        methods: ["POST"],
      },
      {
        path: `/v1/workspaces/${SEGMENT}/(?:undelete|relist)`,
        methods: ["POST"],
      },
      { path: "/v1/audit(?:/verify)?", methods: ["GET"] },
      { path: "/v1/usage", methods: ["GET"] },
      { path: "/v1/audit/sink", methods: ["GET", "PUT", "DELETE"] },
      {
        path: `/v1/(?:skills|mcp|hooks|workspaces|sandboxes|machines|policies|roles|channels|crons)(?:/${SEGMENT})?`,
      },
      { path: `/v1/workspaces/${SEGMENT}/files` },
      {
        path: `/v1/workspaces/${SEGMENT}/checkpoints(?:/${SEGMENT}(?:/(?:changes|fork|restore))?)?`,
      },
      { path: `/v1/crons/${SEGMENT}/runs` },
      { path: `/v1/agents/${SEGMENT}/dreams` },
      { path: `/v1/agents/${SEGMENT}/dreams/${SEGMENT}/undo` },
    ],
  },
  // Providers post from shared egress addresses, hence no limit. Pancake's `?secret=` and a
  // Meta verification GET's `hub.verify_token` put a credential in the query string.
  {
    name: "secret-webhooks",
    upstream: "core",
    limit: "none",
    secretPath: true,
    rules: [
      { path: `/v1/webhooks/${SEGMENT}(?:/dev/${SEGMENT})?/pancake` },
      { path: "/v1/webhooks/.*[^/]", methods: ["GET"] },
    ],
  },
  {
    name: "webhooks",
    upstream: "core",
    limit: "none",
    rules: [{ path: "/v1/webhooks/.*[^/]" }],
  },
  {
    name: "media",
    upstream: "core",
    limit: "none",
    secretPath: true,
    rules: [
      { path: "/v1/media/.*[^/]", methods: ["GET", "HEAD"] },
      // An MCP sign-in lands here with its authorization `code` and `state` in the query.
      { path: "/v1/mcp-connections/callback", methods: ["GET"] },
    ],
  },
  // `/mcp` sits off `/v1` because `/v1/mcp` is the config plane's server CRUD. MCP clients read
  // its OAuth metadata at the RFC 9728 well-known path.
  {
    name: "core",
    upstream: "core",
    limit: "http",
    rules: [
      { path: "/v1(?:/.*)?" },
      { path: "/mcp" },
      { path: "/\\.well-known/oauth-protected-resource(?:/mcp)?" },
    ],
  },
];

export function resolveRouter(
  method: string,
  pathname: string,
): EdgeRouter | null {
  const path = stripTrailingSlashes(pathname) || "/";
  const upper = method.toUpperCase();

  return (
    ROUTERS.find((router) =>
      router.rules.some(
        (rule) =>
          (!rule.methods || rule.methods.some((m) => m === upper)) &&
          new RegExp(`^${rule.path}$`).test(path),
      ),
    ) ?? null
  );
}
