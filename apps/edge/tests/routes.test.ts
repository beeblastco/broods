import { expect, test } from "bun:test";
import { resolveRouter, type Upstream } from "../src/routes.ts";

// [method, path, upstream]; null is a 404 at the edge.
const CASES: [string, string, Upstream | null][] = [
  ["GET", "/", "gateway"],
  ["GET", "/healthz", "gateway"],
  ["GET", "/readyz", "gateway"],
  ["HEAD", "/", null],
  ["GET", "/v2/agents", null],

  ["POST", "/v1/runs", "core"],
  ["GET", "/v1/runs/run_1", "core"],
  ["POST", "/v1/accounts", "core"],
  ["POST", "/v1/projects/demo/stages/development/agents/env_123", "core"],
  ["POST", "/v1/agents/agent_1/async", "core"],
  ["POST", "/v1/sandboxes/sbx_1/terminate", "core"],
  ["POST", "/v1/internal/observability-scope", "core"],
  ["POST", "/v1/internal/agent-socket-scope", "core"],
  ["POST", "/v1/webhooks/acct_1/slack", "core"],
  ["POST", "/v1/webhooks/acct_1/agent_1/slack", "core"],
  ["POST", "/v1/cron-runs", "core"],
  ["POST", "/v1/mcp-service/rpc", "core"],
  // Core's MCP Tasks server sits off /v1; /v1/mcp is the config plane's CRUD.
  ["POST", "/mcp", "core"],
  ["GET", "/mcp/", "core"],
  ["POST", "/mcp/x", null],
  ["GET", "/.well-known/oauth-protected-resource/mcp", "core"],
  ["GET", "/.well-known/oauth-protected-resource", "core"],
  ["GET", "/.well-known/oauth-protected-resource/x", null],
  ["GET", "/v1/mcp", "config"],

  ["GET", "/v1/agents/a/ws", "gateway"],
  ["GET", "/v1/projects/p/stages/s/agents/a/ws", "gateway"],
  ["GET", "/v1/projects/p/stages/s/observability/ws", "gateway"],
  ["GET", "/v1/sandboxes/terminal/ws", "gateway"],
  ["GET", "/v1/machines/ws", "gateway"],
  ["GET", "/v1/demo/agents/development/env_123/ws", "core"],

  ["GET", "/v1/account", "config"],
  ["PATCH", "/v1/account", "config"],
  ["DELETE", "/v1/account", "core"],
  ["GET", "/v1/accountx", "core"],
  ["POST", "/v1/account/assume-role", "config"],
  ["POST", "/v1/account/auth/exchange", "config"],
  ["DELETE", "/v1/account/auth/token", "config"],
  ["PUT", "/v1/account/projects/p/stages/e/manifest", "config"],
  ["GET", "/v1/accounts", "config"],
  ["GET", "/v1/accounts/acct_1", "config"],
  ["PATCH", "/v1/accounts/acct_1", "config"],
  ["POST", "/v1/accounts/acct_1/rotate-secret", "config"],
  ["GET", "/v1/agents", "config"],
  ["POST", "/v1/agents", "config"],
  ["DELETE", "/v1/agents/agent_1", "config"],
  ["POST", "/v1/agents/agent_1", "core"],
  ["GET", "/v1/agents/agent_1/channels/slack/directory", "config"],
  ["POST", "/v1/agents/agent_1/dreams", "config"],
  ["POST", "/v1/agents/agent_1/dreams/dream_1/undo", "config"],
  ["POST", "/v1/agents/agent_1/channels/slack/directory", "core"],
  ["GET", "/v1/env", "config"],
  ["PUT", "/v1/env", "core"],
  ["PUT", "/v1/env/OVH_API_KEY", "config"],
  ["GET", "/v1/env/OVH_API_KEY", "core"],
  ["GET", "/v1/skills/my-skill", "config"],
  ["GET", "/v1/skills/agents/development/env_123", "core"],
  ["POST", "/v1/mcp/uploads", "config"],
  ["GET", "/v1/hooks/k17zwc4z4q5ysxm74fgrhd13s88xxtv", "config"],
  ["GET", "/v1/workspaces/ws_123", "config"],
  ["GET", "/v1/workspaces/ws_123/files", "config"],
  ["POST", "/v1/workspaces/ws_123/download-links", "config"],
  ["GET", "/v1/workspaces/ws_123/download-links", "core"],
  ["GET", "/v1/workspaces/ws_123/checkpoints", "config"],
  ["POST", "/v1/workspaces/ws_123/checkpoints", "config"],
  ["DELETE", "/v1/workspaces/ws_123/checkpoints/before-merge", "config"],
  ["GET", "/v1/workspaces/ws_123/checkpoints/v1.2/changes", "config"],
  ["POST", "/v1/workspaces/ws_123/checkpoints/v1.2/restore", "config"],
  ["POST", "/v1/workspaces/ws_123/checkpoints/v1.2/fork", "config"],
  ["POST", "/v1/workspaces/ws_123/undelete", "config"],
  ["POST", "/v1/workspaces/ws_123/relist", "config"],
  ["POST", "/v1/workspaces/ws_123/checkpoints/v1.2/branch", "core"],
  ["GET", "/v1/downloads/tok_abc", "core"],
  ["HEAD", "/v1/downloads/tok_abc", "core"],
  ["PUT", "/v1/uploads/tok_abc", "core"],
  ["POST", "/v1/workspaces/ws_123/upload-links", "config"],
  ["PUT", "/v1/workspaces/ws_123/file", "core"],
  ["DELETE", "/v1/downloads/tok_abc", "core"],
  ["GET", "/v1/downloads/tok_abc/extra", "core"],
  ["GET", "/v1/sandboxes/sbx_1", "config"],
  ["GET", "/v1/sandboxes/sbx_1/exec", "core"],
  ["GET", "/v1/machines", "config"],
  ["PUT", "/v1/machines/sbx_1", "config"],
  ["GET", "/v1/machines/sbx_1/extra", "core"],
  ["GET", "/v1/policies/pol_1", "config"],
  ["GET", "/v1/roles/brole_abc", "config"],
  ["GET", "/v1/channels/chan_1", "config"],
  ["GET", "/v1/crons/cron_123/runs", "config"],
  ["GET", "/v1/audit", "config"],
  ["POST", "/v1/audit", "core"],
  ["GET", "/v1/audit/verify", "config"],
  ["GET", "/v1/audit/sink", "config"],
  ["PUT", "/v1/audit/sink", "config"],
  ["DELETE", "/v1/audit/sink", "config"],
  ["POST", "/v1/audit/sink", "core"],
  ["GET", "/v1/audit/other", "core"],

  ["GET", "/v1/agents/", "config"],
  ["DELETE", "/v1/account/", "core"],
  ["POST", "/v1/cron-runs/", "core"],
  ["GET", "/v1/account//x", "config"],
  ["POST", "/v1/webhooks//slack", "core"],
  ["PUT", "/v1/skills/x//", "config"],
];

// A Worker's file calls share Cloudflare's egress addresses; the disk token is their gate.
test("a worker's file calls have a router of their own with no per-address limit", (): void => {
  const router = resolveRouter("GET", "/v1/file-system/v1/disks/fs-a/file");

  expect(router).toMatchObject({
    name: "file-system-files",
    upstream: "core",
    limit: "none",
  });
});

test("each request reaches its upstream", (): void => {
  for (const [method, path, upstream] of CASES) {
    expect(
      `${method} ${path} → ${resolveRouter(method, path)?.upstream ?? null}`,
    ).toBe(`${method} ${path} → ${upstream}`);
  }
});
