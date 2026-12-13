// One command on a throwaway sandbox with workspaces mounted: `POST /v1/exec`.

import {
  roleDenial,
  rolePrincipal,
} from "@broods/convex/model/apiAuthorization";
import {
  ClientError,
  clientErrorResponse,
} from "@broods/convex/model/clientError";
import { nonEmptyString, parseInput } from "@broods/convex/model/inputSchema";
import {
  SHELL_ONLY_SANDBOX_PROVIDERS,
  sandboxHoldsWorkspace,
} from "@broods/convex/model/sandboxProviders";
import { DEFAULT_SANDBOX_PROVIDER } from "@broods/convex/model/sandboxRules";
import { z } from "zod/mini";
import {
  BudgetExhaustedError,
  planRefusalResponse,
  workspaceDiskLimits,
} from "./harness/plan-limits.ts";
import {
  byeolDrainScript,
  byeolMountScript,
  mintByeolToken,
  workspaceDisk,
} from "./harness/sandbox/byeol-mount.ts";
import { createSandboxExecutor } from "./harness/sandbox/index.ts";
import type {
  SandboxExecutorConfig,
  SandboxNetworkConfig,
} from "./harness/sandbox/types.ts";
import { shellQuote } from "./harness/sandbox/utils.ts";
import type { AuthContext } from "./shared/auth.ts";
import type { SandboxConfig } from "./shared/domain/sandbox-config.ts";
import type { WorkspaceConfigRecord } from "./shared/domain/workspace-config.ts";
import { optionalEnv } from "./shared/env.ts";
import {
  errorResponse,
  jsonResponse,
  methodNotAllowed,
} from "./shared/http.ts";
import { workspaceSandboxLimits } from "./shared/sandbox.ts";
import { resolveSandboxSpecs } from "./shared/sandbox-sizes.ts";
import { getStorage } from "./shared/storage.ts";
import {
  sandboxControlPlane,
  workspaceNamespace,
} from "./shared/workspaces.ts";
import { callerAuth, roleRefusal } from "./workspace-files.ts";

const EXEC_ROUTE = "/v1/exec";
const MAX_COMMAND_LENGTH = 20_000;
const MAX_WORKSPACES = 8;
const MAX_CHANGED_PATHS = 200;
// Mounting and saving run inside the same call, around the command's own timeout.
const MOUNT_AND_SAVE_SECONDS = 60;
const MOUNT_PATH =
  /^[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;
const NETWORK = z.object({
  mode: z.enum(["allow-all", "deny-all", "restricted"]),
  allowDomains: z.optional(z.array(nonEmptyString)),
  allowCidrs: z.optional(z.array(nonEmptyString)),
});
const MOUNT = z.union([
  nonEmptyString,
  z.object({ workspace: nonEmptyString, readOnly: z.optional(z.boolean()) }),
]);
const EXEC_INPUT = z.object(
  {
    command: nonEmptyString,
    workspace: z.optional(nonEmptyString),
    readOnly: z.optional(z.boolean()),
    workspaces: z.optional(z.record(z.string(), MOUNT)),
    sandbox: z.optional(nonEmptyString),
    timeoutSeconds: z.optional(z.number()),
    outputLimitBytes: z.optional(z.number()),
    network: z.optional(NETWORK),
    listChanges: z.optional(z.boolean()),
  },
  { error: "Request body must be an object" },
);

type ExecInput = z.output<typeof EXEC_INPUT>;

type ExecAuth = Extract<AuthContext, { kind: "account" | "role" }>;

interface ExecMount {
  /** Relative to the exec root; empty for the one workspace mounted as the root itself. */
  path: string;
  readOnly: boolean;
  workspace: WorkspaceConfigRecord;
}

interface ExecTiming {
  totalMs: number;
  mountMs?: number;
  commandMs?: number;
}

export interface WorkspaceExecResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  provider: string;
  changedPaths?: string[];
  timing: ExecTiming;
}

export function routesToWorkspaceExec(pathname: string): boolean {
  return pathname === EXEC_ROUTE;
}

/** Mounts every workspace or none, runs the command, saves the writes, then answers. */
export async function handleWorkspaceExecRequest(
  request: Request,
): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowed(["POST"]);
  const started = Date.now();
  try {
    const auth = await callerAuth(request);
    if (auth instanceof Response) return auth;
    const input = parseInput(
      EXEC_INPUT,
      await request.json().catch((): null => null),
      "",
    );
    if (input.command.length > MAX_COMMAND_LENGTH)
      throw new ClientError(
        `command must be ${MAX_COMMAND_LENGTH} characters or less`,
      );
    const mounts = await resolveMounts(auth, input);
    const config = await execSandbox(auth, input.sandbox);
    const network = narrowedNetwork(config.network, input.network);
    const result = await runExec(
      { ...config, ...(network ? { network: network } : {}) },
      mounts,
      input,
    );

    return jsonResponse(200, {
      ...result,
      timing: { ...result.timing, totalMs: Date.now() - started },
    });
  } catch (err) {
    if (err instanceof BudgetExhaustedError)
      return planRefusalResponse({ kind: "budget", message: err.message });

    return clientErrorResponse(err) ?? errorResponse(502, "Exec failed");
  }
}

// A named sandbox config runs it; none takes the deployment's default provider, egress denied.
async function execSandbox(
  auth: ExecAuth,
  sandboxId: string | undefined,
): Promise<SandboxExecutorConfig> {
  const accountId = auth.account.accountId;
  if (!sandboxId) {
    const config: SandboxConfig = {
      provider: DEFAULT_SANDBOX_PROVIDER,
      network: { mode: "deny-all" },
    };

    return {
      ...config,
      controlPlane: {
        accountId: accountId,
        name: "workspace exec",
        specs: resolveSandboxSpecs({ provider: config.provider }),
      },
    };
  }
  const record = await getStorage().sandboxConfigs.getById(
    accountId,
    sandboxId,
  );
  const denial =
    auth.kind === "role"
      ? roleDenial(rolePrincipal(auth.role), "POST", {
          type: "sandboxes",
          id: sandboxId,
          projectId: record?.projectId,
          stageId: record?.stageId,
        })
      : null;
  if (denial) throw new ClientError(denial, "forbidden");
  if (!record) throw new ClientError("Sandbox not found", "not_found");

  return {
    ...record.config,
    persistent: false,
    controlPlane: sandboxControlPlane(accountId, record),
  };
}

// Every workspace is found and allowed before anything mounts, so a bad one mounts none.
async function resolveMounts(
  auth: ExecAuth,
  input: ExecInput,
): Promise<ExecMount[]> {
  const wanted: Array<{ path: string; id: string; readOnly: boolean }> = [];
  if (input.workspace !== undefined) {
    if (input.workspaces !== undefined)
      throw new ClientError("Give workspace or workspaces, not both");
    wanted.push({
      path: "",
      id: input.workspace,
      readOnly: input.readOnly === true,
    });
  }
  for (const [path, entry] of Object.entries(input.workspaces ?? {})) {
    if (!MOUNT_PATH.test(path) || path.split("/").includes(".."))
      throw new ClientError(
        `workspaces key ${JSON.stringify(path)} must be a relative path of letters, digits, '.', '_' and '-'`,
      );
    wanted.push(
      typeof entry === "string"
        ? { path: path, id: entry, readOnly: false }
        : {
            path: path,
            id: entry.workspace,
            readOnly: entry.readOnly === true,
          },
    );
  }
  if (wanted.length === 0)
    throw new ClientError("Give workspace or workspaces to mount");
  if (wanted.length > MAX_WORKSPACES)
    throw new ClientError(`At most ${MAX_WORKSPACES} workspaces per exec`);
  for (const left of wanted)
    for (const right of wanted)
      if (left !== right && `${right.path}/`.startsWith(`${left.path}/`))
        throw new ClientError(
          `workspaces ${JSON.stringify(left.path)} and ${JSON.stringify(right.path)} overlap`,
        );

  const mounts: ExecMount[] = [];
  for (const entry of wanted) {
    const denial = await roleRefusal(
      auth,
      entry.readOnly ? "GET" : "POST",
      entry.id,
    );
    if (denial) throw new ClientError(await denial.text(), "forbidden");
    const workspace = await getStorage().workspaceConfigs.getById(
      auth.account.accountId,
      entry.id,
    );
    if (!workspace)
      throw new ClientError(`Workspace ${entry.id} not found`, "not_found");
    mounts.push({
      path: entry.path,
      readOnly: entry.readOnly,
      workspace: workspace,
    });
  }

  return mounts;
}

// A call may only narrow its sandbox's egress, never open more than the config allows.
function narrowedNetwork(
  base: SandboxNetworkConfig | undefined,
  asked: SandboxNetworkConfig | undefined,
): SandboxNetworkConfig | undefined {
  if (!asked || asked.mode === "deny-all") return asked ?? base;
  if (base?.mode === "allow-all") return asked;
  const within = (wanted: string[] = [], allowed: string[] = []): boolean =>
    wanted.every((entry) => allowed.includes(entry));
  if (
    asked.mode === "restricted" &&
    base?.mode === "restricted" &&
    within(asked.allowDomains, base.allowDomains) &&
    within(asked.allowCidrs, base.allowCidrs)
  )
    return asked;
  throw new ClientError(
    "network may only narrow what the sandbox config allows",
    "forbidden",
  );
}

async function runExec(
  config: SandboxExecutorConfig,
  mounts: ExecMount[],
  input: ExecInput,
): Promise<Omit<WorkspaceExecResult, "timing"> & { timing: ExecTiming }> {
  if (
    !sandboxHoldsWorkspace(config) ||
    SHELL_ONLY_SANDBOX_PROVIDERS.has(config.provider)
  )
    throw new ClientError(
      `Workspace exec needs a sandbox that mounts workspaces with a shell, not ${config.provider}`,
    );
  const limits = workspaceSandboxLimits(config.provider);
  const timeoutSeconds = boundedInteger(
    input.timeoutSeconds,
    config.timeout ?? limits.defaultTimeoutSeconds,
    limits.maxTimeoutSeconds,
  );
  const outputLimitBytes = boundedInteger(
    input.outputLimitBytes,
    config.outputLimitBytes ?? limits.defaultOutputLimitBytes,
    limits.maxOutputLimitBytes,
  );
  const nonce = `broods-exec-${crypto.randomUUID()}`;
  const command = commandScript(
    input.command,
    timeoutSeconds,
    input.listChanges === true,
  );
  const [only] = mounts;
  // One writable workspace at the root mounts the provider's own way, so it runs everywhere.
  const native = mounts.length === 1 && only?.path === "" && !only.readOnly;
  const prepared = native
    ? { code: nativeScript(nonce, command), envVars: {} }
    : await shellMounts(config, mounts, nonce, command, timeoutSeconds);
  const executor = createSandboxExecutor({
    ...config,
    envVars: { ...config.envVars, ...prepared.envVars },
    ...(native && only.workspace.config.storage
      ? { storage: only.workspace.config.storage }
      : {}),
  });
  const result = await executor.run({
    code: prepared.code,
    ...(native && only
      ? {
          namespace: workspaceNamespace(
            only.workspace.accountId,
            only.workspace.workspaceId,
          ),
        }
      : {}),
    timeoutSeconds: timeoutSeconds + MOUNT_AND_SAVE_SECONDS,
    outputLimitBytes: outputLimitBytes,
  });

  return {
    ...parseOutput(nonce, result.stdout, result.exitCode),
    stderr: result.stderr,
    timedOut: result.timedOut === true,
    truncated: result.truncated === true,
    provider: result.provider,
  };
}

// Mounts each workspace with its own token, read-only ones refused writes by Byeol itself.
async function shellMounts(
  config: SandboxExecutorConfig,
  mounts: ExecMount[],
  nonce: string,
  command: string,
  timeoutSeconds: number,
): Promise<{ code: string; envVars: Record<string, string> }> {
  const address = optionalEnv("BYEOL_MOUNT_ADDRESS");
  const secret = optionalEnv("BYEOL_TOKEN_SECRET");
  if (!address || !secret)
    throw new Error(
      "This deployment cannot mount workspaces: set BYEOL_MOUNT_ADDRESS and BYEOL_TOKEN_SECRET",
    );
  // Other providers open egress to Byeol only for the workspace they mount themselves.
  if (config.provider !== "machine" && config.network?.mode !== "allow-all")
    throw new ClientError(
      `Several workspaces, or a read-only one, mount on a ${config.provider} sandbox only when its network is allow-all; use one writable workspace or a machine sandbox`,
    );
  const now = Math.floor(Date.now() / 1000);
  const tokenNames = mounts.map((_, index) => `BROODS_EXEC_TOKEN_${index}`);
  const envVars: Record<string, string> = {};
  const steps: string[] = [];
  const paths: string[] = [];
  for (const [index, mount] of mounts.entries()) {
    const accountId = mount.workspace.accountId;
    const storage = mount.workspace.config.storage;
    const disk = await workspaceDisk(
      storage,
      workspaceNamespace(accountId, mount.workspace.workspaceId),
      { accountId: accountId },
    );
    if (!storage?.bucket)
      await disk.create(undefined, await workspaceDiskLimits(accountId));
    envVars[`BROODS_EXEC_TOKEN_${index}`] = mintByeolToken(secret, {
      aud: "mount",
      disk: disk.id,
      iat: now,
      exp: now + timeoutSeconds + MOUNT_AND_SAVE_SECONDS * 2,
      write: !mount.readOnly,
    });
    const path = `"$root"${mount.path ? `/${mount.path}` : ""}`;
    paths.push(path);
    // The mount daemon inherits this env, so it keeps its own token and none of the others.
    steps.push(
      `[ "$fail" = 0 ] && { ( export BYEOL_TOKEN="$BROODS_EXEC_TOKEN_${index}"; unset ${tokenNames.join(" ")}\n${byeolMountScript(path, address, now)}\n) || fail=1; }`,
    );
  }
  const drains = paths.map(
    (path) =>
      `( ${byeolDrainScript(path)} ) || { echo "broods: the workspace at ${path.replace('"$root"', ".")} may not have been saved" >>"$t/e"; [ "$rc" = 0 ] && rc=1; }; fusermount3 -uz ${path} 2>/dev/null; mountpoint -q ${path} || { rm -rf ${path}.cache; rm -f ${path}.token ${path}.token-at ${path}.log ${path}.lock ${path}.pid; }`,
  );

  return {
    code: [
      `root="\${TMPDIR:-/tmp}/broods-exec/${crypto.randomUUID()}"`,
      `mkdir -p "$root" && t=$(mktemp -d) || exit 1`,
      `fail=0; rc=0; s0=$(date +%s%3N)`,
      ...steps,
      `unset ${tokenNames.join(" ")}; s1=$(date +%s%3N)`,
      `if [ "$fail" = 0 ]; then cd "$root" || exit 1`,
      command,
      `else echo "broods: a workspace did not mount, so the command did not run" >"$t/e"; rc=1; s2=$s1; changed=; fi`,
      `cd / && ${drains.join("\n")}`,
      `find "$root" -depth -type d -empty -delete 2>/dev/null`,
      outputScript(nonce),
    ].join("\n"),
    envVars: envVars,
  };
}

// The provider has mounted the workspace and stands in it; a directory sync saves the writes.
function nativeScript(nonce: string, command: string): string {
  return [
    `t=$(mktemp -d) || exit 1`,
    `rc=0; s1=$(date +%s%3N); s0=$s1`,
    command,
    `if ! { sync -f . && sync .; }; then echo "broods: the workspace's writes may not have been saved" >>"$t/e"; [ "$rc" = 0 ] && rc=1; fi`,
    outputScript(nonce),
  ].join("\n");
}

// Sets rc, s2 and changed; stdout and stderr wait in $t so the header can go first.
function commandScript(
  command: string,
  timeoutSeconds: number,
  listChanges: boolean,
): string {
  return [
    `touch -d '-1 second' "$t/m" 2>/dev/null || touch "$t/m"`,
    `if command -v timeout >/dev/null 2>&1; then timeout -k 5 ${timeoutSeconds} bash -c ${shellQuote(command)} >"$t/o" 2>"$t/e" </dev/null; else bash -c ${shellQuote(command)} >"$t/o" 2>"$t/e" </dev/null; fi`,
    `rc=$?; s2=$(date +%s%3N)`,
    listChanges
      ? `changed=$(find . ! -type d -newer "$t/m" 2>/dev/null | sed 's|^\\./||' | head -n ${MAX_CHANGED_PATHS})`
      : `changed=`,
  ].join("\n");
}

// The header line, then changed paths up to the nonce, then the command's own output.
function outputScript(nonce: string): string {
  return [
    `printf '%s %s %s %s\\n' ${nonce} "$rc" "$((s1 - s0))" "$((s2 - s1))"`,
    `[ -n "$changed" ] && printf '%s\\n' "$changed"`,
    `printf '%s\\n' ${nonce}`,
    `cat "$t/o"; cat "$t/e" >&2; rm -rf "$t"`,
    `exit "$rc"`,
  ].join("\n");
}

function parseOutput(
  nonce: string,
  stdout: string,
  exitCode: number | null,
): Pick<
  WorkspaceExecResult,
  "ok" | "exitCode" | "stdout" | "changedPaths" | "timing"
> {
  const header = stdout.startsWith(`${nonce} `)
    ? stdout.slice(0, stdout.indexOf("\n")).split(" ")
    : null;
  const end = stdout.indexOf(`\n${nonce}\n`);
  if (!header || end < 0)
    return {
      ok: exitCode === 0,
      exitCode: exitCode,
      stdout: stdout,
      timing: { totalMs: 0 },
    };
  const [, rc, mountMs, commandMs] = header;
  const changed = stdout
    .slice(stdout.indexOf("\n") + 1, end + 1)
    .split("\n")
    .filter((line) => line.length > 0);
  const code = Number(rc);

  return {
    ok: code === 0,
    exitCode: Number.isInteger(code) ? code : exitCode,
    stdout: stdout.slice(end + nonce.length + 2),
    changedPaths: changed,
    timing: {
      totalMs: 0,
      mountMs: Number(mountMs),
      commandMs: Number(commandMs),
    },
  };
}

function boundedInteger(
  value: number | undefined,
  fallback: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0)
    return fallback;

  return Math.min(Math.floor(value), max);
}
