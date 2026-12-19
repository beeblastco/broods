// A leaf on purpose: schema.ts imports it without the rules' import graph.

export const SANDBOX_PROVIDERS = [
  "sandbox",
  "lambda",
  "e2b",
  "daytona",
  "vercel",
  "cloudflare",
  "worker",
  "machine",
  "custom",
] as const;

export type SandboxProvider = (typeof SANDBOX_PROVIDERS)[number];

export const STATELESS_SANDBOX_PROVIDERS: ReadonlySet<SandboxProvider> =
  new Set<SandboxProvider>(["machine", "custom"]);

export const PLATFORM_WORKER_SANDBOX_PROVIDERS: ReadonlySet<SandboxProvider> =
  new Set<SandboxProvider>(["cloudflare", "worker"]);

export const SNAPSHOT_SANDBOX_PROVIDERS: ReadonlySet<SandboxProvider> =
  new Set<SandboxProvider>(["sandbox", "lambda", "daytona", "e2b", "vercel"]);

// The worker reads the disk over Byeol's file API; the rest run `byeol mount` (lambda from its
// image's /run hook), so their images must ship `byeol` and fusermount3.
export const WORKSPACE_MOUNT_SANDBOX_PROVIDERS: ReadonlySet<string> =
  new Set<SandboxProvider>([
    "machine",
    "sandbox",
    "daytona",
    "vercel",
    "worker",
    "lambda",
    "e2b",
    "cloudflare",
  ]);

export const WORKSPACE_SANDBOX_HINT = `a workspace mounts only on a sandbox whose provider is one of ${[...WORKSPACE_MOUNT_SANDBOX_PROVIDERS].join(", ")}: give it one, or set sandbox: null to reach its files without a sandbox`;

export function sandboxHoldsWorkspace(sandbox: { provider: string }): boolean {
  return WORKSPACE_MOUNT_SANDBOX_PROVIDERS.has(sandbox.provider);
}

// just-bash: builtins only, so no `node` and no `sync`; the file tools go to Byeol from core.
export const SHELL_ONLY_SANDBOX_PROVIDERS: ReadonlySet<SandboxProvider> =
  new Set<SandboxProvider>(["worker"]);

// Where core keeps `config.services` running: lifecycle hooks, or every command on a machine.
export const SERVICE_SANDBOX_PROVIDERS: ReadonlySet<SandboxProvider> =
  new Set<SandboxProvider>([
    "sandbox",
    "lambda",
    "daytona",
    "vercel",
    "machine",
  ]);

export const SUSPEND_SANDBOX_PROVIDERS: ReadonlySet<SandboxProvider> =
  new Set<SandboxProvider>(["sandbox", "lambda"]);

export const LIVE_TERMINAL_SANDBOX_PROVIDERS: ReadonlySet<SandboxProvider> =
  new Set<SandboxProvider>(["sandbox", "lambda", "cloudflare"]);
