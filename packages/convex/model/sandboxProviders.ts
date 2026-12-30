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

/** Not machines a deployment starts, so they do not count toward an account's running ones. */
export const EXTERNAL_SANDBOX_PROVIDERS: ReadonlySet<SandboxProvider> =
  new Set<SandboxProvider>(["custom", "machine", "worker"]);

export const PLATFORM_WORKER_SANDBOX_PROVIDERS: ReadonlySet<SandboxProvider> =
  new Set<SandboxProvider>(["cloudflare", "worker"]);

export const SNAPSHOT_SANDBOX_PROVIDERS: ReadonlySet<SandboxProvider> =
  new Set<SandboxProvider>(["sandbox", "lambda", "daytona", "e2b", "vercel"]);

// The worker reads the disk over the file server's API; the rest run `file-system mount` (lambda
// from its image's /run hook), so their images must ship `file-system` and fusermount3.
export const WORKSPACE_MOUNT_SANDBOX_PROVIDERS: ReadonlySet<string> =
  new Set<SandboxProvider>([
    "machine",
    "sandbox",
    "daytona",
    "vercel",
    "worker",
    "lambda",
  ]);

export const WORKSPACE_SANDBOX_HINT = `a workspace mounts only on a sandbox whose provider is one of ${[...WORKSPACE_MOUNT_SANDBOX_PROVIDERS].join(", ")}: give it one, or set sandbox: null to reach its files without a sandbox`;
// For `storage.provider: "disk"`, whose files were its persistent worker sandbox's own.
export const RETIRED_DISK_STORAGE =
  '"disk" was removed: every workspace is a file system disk now. Files it had stay in its old worker sandbox: have them copied out first, then set config.storage to null in a PATCH, or leave storage out of your broods/ code and deploy';

// Why neither that sandbox nor its workspace can go before the files are out.
export const RETIRED_DISK_FILES =
  'An old worker sandbox holds the only files of this workspace, whose storage "disk" was removed. Have them copied out first, then delete the workspace with purge';

export function sandboxHoldsWorkspace(sandbox: { provider: string }): boolean {
  return WORKSPACE_MOUNT_SANDBOX_PROVIDERS.has(sandbox.provider);
}

// just-bash: builtins only, so no `node` and no `sync`; the file tools go to the file server from
// core.
export const SHELL_ONLY_SANDBOX_PROVIDERS: ReadonlySet<SandboxProvider> =
  new Set<SandboxProvider>(["worker"]);

export const SUSPEND_SANDBOX_PROVIDERS: ReadonlySet<SandboxProvider> =
  new Set<SandboxProvider>(["sandbox", "lambda"]);

export const LIVE_TERMINAL_SANDBOX_PROVIDERS: ReadonlySet<SandboxProvider> =
  new Set<SandboxProvider>(["sandbox", "lambda", "cloudflare"]);
