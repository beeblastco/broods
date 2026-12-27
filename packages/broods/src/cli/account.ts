import { BroodsAccountClient } from "../account.ts";
import { loadBroodsRuntimeConfig } from "../runtime-config.ts";
import {
  DEFAULT_DASHBOARD_URL,
  GLOBAL_OPTIONS,
  hasFlag,
  optionValue,
  positionalArgs,
  requireAuthOrLogin,
  resolveProjectStage,
} from "./utils.ts";

export const KEYS_HELP = `Usage: broods keys create [--expires <n>d|<n>h] [--name <name>] [--json]

Mints a key that starts and reads its own runs on this stage, over /mcp and
/v1/runs, and nothing else. Give it to an MCP client or script that runs
without you. The key prints once; revoke it in the dashboard.

Options:
  --expires <time>      How long it lives, up to 365d. Default 30d
  --name <name>         Label in the dashboard. Default <project>/<stage> runs
  --json                Print the key and its details as JSON

${GLOBAL_OPTIONS}`;
export const KEYS_VERBS = ["create"] as const;

// The config-plane client for the `broods login` session, or BROODS_TOKEN when set.
export async function accountClient(
  args: string[],
): Promise<BroodsAccountClient> {
  const auth = await accountAuth(args);

  return new BroodsAccountClient({
    baseUrl: auth.baseUrl,
    sessionToken: auth.token,
  });
}

/** The server and token `accountClient` uses. */
export async function accountAuth(
  args: string[],
): Promise<{ baseUrl: string; token: string }> {
  const runtime = loadBroodsRuntimeConfig();

  return await requireAuthOrLogin(
    optionValue(args, "--dashboard-url") ??
      runtime.dashboardUrl ??
      DEFAULT_DASHBOARD_URL,
    optionValue(args, "--base-url"),
  );
}

export function expirySeconds(value: string): number {
  const match = value.match(/^(\d+)([dh])$/);
  if (!match?.[1]) {
    throw new Error(
      `--expires takes a number of days or hours, like 30d or 12h`,
    );
  }

  return Number(match[1]) * (match[2] === "d" ? 86_400 : 3_600);
}

export async function keysCommand(args: string[]): Promise<void> {
  const [subcommand] = positionalArgs(args);
  if (subcommand !== "create") {
    throw new Error(
      `Unknown keys subcommand: ${subcommand ?? "(none)"}\n\n${KEYS_HELP}`,
    );
  }
  const expiresInSeconds = expirySeconds(
    optionValue(args, "--expires") ?? "30d",
  );
  const name = optionValue(args, "--name");
  const scope = resolveProjectStage(args);
  const key = await (
    await accountClient(args)
  ).createStageKey(scope, {
    expiresInSeconds: expiresInSeconds,
    ...(name ? { name: name } : {}),
  });
  if (hasFlag(args, "--json")) {
    console.log(JSON.stringify(key, null, 2));

    return;
  }
  console.error(
    `Key ${key.name} for ${key.project}/${key.stage}, expires ${key.expiresAt}. Shown once:`,
  );
  console.log(key.token);
}
