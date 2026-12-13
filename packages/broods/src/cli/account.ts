import { BroodsAccountClient, type ApiPolicyAction } from "../account.ts";
import { loadBroodsRuntimeConfig } from "../runtime-config.ts";
import {
  DEFAULT_DASHBOARD_URL,
  GLOBAL_OPTIONS,
  hasFlag,
  optionValue,
  positionalArgs,
  printResult,
  requireAuthOrLogin,
  resolveProjectStage,
} from "./utils.ts";

export const KEYS_HELP = `Usage: broods keys <verb> [args]

Scoped keys for MCP clients, scripts and agents that run without you. Managing
keys needs your login or the account key; a scoped key cannot mint keys.

Verbs:
  create                       Mint a key; it prints once
  list                         Scoped keys with their hint, actions and last use
  revoke <keyId>               The key stops working at once

create without --actions mints a key that starts and reads its own runs on this
stage (over /mcp and /v1/runs) and nothing else. With --actions it may do only
those API actions, account-wide unless --project and --stage pin it.

Options:
  --actions <a,b>       API actions, like agents:read,workspaces:write
  --expires <time>      How long it lives, up to 365d. Default 30d
  --name <name>         Label in the dashboard. Default <project>/<stage> runs
  --output <json|text>  Force JSON or text output for list and revoke
  --json                Print the result as JSON

${GLOBAL_OPTIONS}`;
export const KEYS_VERBS = ["create", "list", "revoke"] as const;
export const BILLING_HELP = `Usage: broods billing [--output json|text]

Shows the organization's plan status, as the dashboard's Billing tab does. Only
the owner's own login sees seats, developers and the billing period. Change the
plan or the card in the dashboard.

${GLOBAL_OPTIONS}`;

export async function billingCommand(args: string[]): Promise<void> {
  const billing = await (await accountClient(args)).getBilling();
  const text =
    billing.kind === "member"
      ? `Plan status: ${billing.status ?? "no subscription"}`
      : [
          `Plan status: ${billing.subscription?.status ?? "no subscription"}`,
          `Seats: ${billing.developers} of ${billing.seats} used`,
          ...(billing.subscription
            ? [
                `${billing.subscription.cancelAtPeriodEnd ? "Ends" : "Renews"} ${new Date(billing.subscription.currentPeriodEnd * 1000).toISOString().slice(0, 10)}`,
              ]
            : []),
        ].join("\n");
  printResult(args, { billing: billing }, text);
}

// The config-plane client for the `broods login` session, or BROODS_TOKEN when set.
export async function accountClient(
  args: string[],
): Promise<BroodsAccountClient> {
  const runtime = loadBroodsRuntimeConfig();
  const auth = await requireAuthOrLogin(
    optionValue(args, "--dashboard-url") ??
      runtime.dashboardUrl ??
      DEFAULT_DASHBOARD_URL,
    optionValue(args, "--base-url"),
  );

  return new BroodsAccountClient({
    baseUrl: auth.baseUrl,
    sessionToken: auth.token,
  });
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
  const [verb, keyId] = positionalArgs(args);
  if (!KEYS_VERBS.some((known): boolean => known === verb)) {
    throw new Error(
      `Unknown keys subcommand: ${verb ?? "(none)"}\n\n${KEYS_HELP}`,
    );
  }
  const client = await accountClient(args);
  if (verb === "list") {
    const keys = await client.listKeys();
    printResult(
      args,
      { keys: keys },
      keys
        .map(
          (key): string =>
            `${key.keyId}  ${key.name}  ${key.keyHint}  ${key.actions.join(",")}  ${key.project ? `${key.project}/${key.stage}` : "account"}  last used ${key.lastUsedAt ?? "never"}`,
        )
        .join("\n") || "No scoped keys",
    );

    return;
  }
  if (verb === "revoke") {
    if (!keyId) throw new Error(`Missing keyId.\n\n${KEYS_HELP}`);
    const deleted = await client.revokeKey(keyId);
    if (!deleted) throw new Error(`No key ${keyId}.`);
    printResult(args, { deleted: deleted, keyId: keyId }, `Revoked ${keyId}`);

    return;
  }
  const expiresInSeconds = expirySeconds(
    optionValue(args, "--expires") ?? "30d",
  );
  const name = optionValue(args, "--name");
  const actions = optionValue(args, "--actions");
  const key = actions
    ? await client.createKey({
        actions: actions
          .split(",")
          .map((action): ApiPolicyAction => action.trim() as ApiPolicyAction),
        expiresInSeconds: expiresInSeconds,
        ...(name ? { name: name } : {}),
        ...(hasFlag(args, "--project") || hasFlag(args, "--stage")
          ? { scope: resolveProjectStage(args) }
          : {}),
      })
    : await client.createStageKey(resolveProjectStage(args), {
        expiresInSeconds: expiresInSeconds,
        ...(name ? { name: name } : {}),
      });
  if (hasFlag(args, "--json")) {
    console.log(JSON.stringify(key, null, 2));

    return;
  }
  console.error(
    `Key ${key.name} for ${key.project ? `${key.project}/${key.stage}` : "the account"}, expires ${key.expiresAt}. Shown once:`,
  );
  console.log(key.token);
}
