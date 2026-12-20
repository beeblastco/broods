import { readFile } from "node:fs/promises";
import {
  BroodsAccountClient,
  signupAgent,
  type ApiPolicyAction,
  type SsoConnection,
  type SsoConnectionInput,
  type SsoGroupRule,
  type SsoSettings,
  type SsoSettingsPatch,
} from "../account.ts";
import {
  gatewayUrlForDashboard,
  readStoredAuth,
  writeStoredAuth,
} from "../config.ts";
import { loadBroodsRuntimeConfig } from "../runtime-config.ts";
import {
  DEFAULT_DASHBOARD_URL,
  GLOBAL_OPTIONS,
  hasFlag,
  optionValue,
  optionValues,
  positionalArgs,
  printResult,
  promptSecret,
  requireAuthOrLogin,
  resolveProjectStage,
} from "./utils.ts";

const SSO_ROLES = ["admin", "member"] as const;
const SSO_PORTAL_INTENTS = ["sso", "dsync", "domain_verification"] as const;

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

export const SIGNUP_HELP = `Usage: broods signup --agent [--name <name>]
       broods signup claim <code>

An agent signs itself up, with no person and no browser: it gets an account key
and a claim code. Until a person claims it the account holds at most two
workspaces and one running sandbox, and it is disabled after 7 days.

  --agent           Make the account and save its key as this machine's login
                    (unless one is saved already: then it prints the key)
  claim <code>      Under your own \`broods login\`, take the agent's organization
                    as its owner, which lifts the caps

Off unless the deployment allows agent signups.

${GLOBAL_OPTIONS}`;

export const SSO_HELP = `Usage: broods sso [verb] [options]

Who joins the organization through single sign-on. Needs your own login with
the members:write permission; keys and roles cannot read or change it.

Verbs:
  get                          Settings and connections (the default)
  set                          Change the default role or the group rules
  add-oidc                     Connect an OIDC provider for one email domain
  add-saml                     Connect a SAML 2.0 provider for one email domain
  remove <domain>              Remove the domain's connection
  portal [intent]              WorkOS Admin Portal link: sso (default), dsync
                               or domain_verification

add-oidc and add-saml are self-hosted only and print what to register at the
provider. add-oidc reads the client secret from the prompt or stdin. On the
managed service, set SSO up through portal.

Options:
  --default-role <admin|member>      Role a person gets in the connection's org
  --group-rule <group>=<orgId>:<role>
                                     Members of group also join orgId with role.
                                     Repeat it; it replaces every rule
  --clear-group-rules                Remove every group rule
  --domain <domain>                  Email domain the connection serves
  --issuer <url>                     OIDC issuer
  --client-id <id>                   OIDC client id
  --discovery-url <url>              OIDC discovery document, if not under the issuer
  --groups-claim <claim>             OIDC claim that lists groups. Default groups
  --entity-id <id>                   SAML identity provider entity id
  --sso-url <url>                    SAML sign-in URL
  --certificate-file <path>          SAML signing certificate, PEM
  --groups-attribute <name>          SAML attribute that lists groups. Default groups
  --output <json|text>               Force JSON or text output

${GLOBAL_OPTIONS}`;
export const SSO_VERBS = [
  "get",
  "set",
  "add-oidc",
  "add-saml",
  "remove",
  "portal",
] as const;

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

// `<group>=<orgId>:<role>`, split at the last `=` and `:` so a group may hold both, as a DN does.
export function parseGroupRule(value: string): SsoGroupRule {
  const colon = value.lastIndexOf(":");
  const equals = colon < 0 ? -1 : value.lastIndexOf("=", colon);
  const group = value.slice(0, Math.max(equals, 0)).trim();
  const orgId = value.slice(equals + 1, colon).trim();
  const role = SSO_ROLES.find(
    (known): boolean => known === value.slice(colon + 1).trim(),
  );
  if (equals < 0 || !group || !orgId || !role) {
    throw new Error(
      `--group-rule takes <group>=<orgId>:<admin|member>, not ${value}`,
    );
  }

  return { group: group, orgId: orgId, role: role };
}

// `broods signup`; here `--agent` is a bare flag, though other commands give it a value.
export async function signupCommand(args: string[]): Promise<void> {
  const [verb, code] = positionalArgs(
    args.filter((arg): boolean => arg !== "--agent"),
  );
  if (verb === "claim") {
    if (!code) throw new Error(`Missing claim code.\n\n${SIGNUP_HELP}`);
    const claimed = await (await accountClient(args)).claimAgentSignup(code);
    printResult(
      args,
      claimed,
      `Claimed ${claimed.name}: it is now your organization (${claimed.orgId})`,
    );

    return;
  }
  if (verb !== undefined || !hasFlag(args, "--agent"))
    throw new Error(SIGNUP_HELP);
  const runtime = loadBroodsRuntimeConfig();
  const baseUrl =
    optionValue(args, "--base-url") ??
    process.env.BROODS_BASE_URL ??
    gatewayUrlForDashboard(
      optionValue(args, "--dashboard-url") ??
        runtime.dashboardUrl ??
        DEFAULT_DASHBOARD_URL,
    );
  const signup = await signupAgent({
    ...(baseUrl ? { baseUrl: baseUrl } : {}),
    ...(optionValue(args, "--name")
      ? { name: optionValue(args, "--name") }
      : {}),
  });
  const saved =
    baseUrl !== undefined && readStoredAuth(baseUrl) === null
      ? await writeStoredAuth({
          baseUrl: baseUrl,
          token: signup.secret,
          createdAt: new Date().toISOString(),
          account: { id: signup.accountId, username: signup.accountId },
        }).then((): true => true)
      : false;
  printResult(
    args,
    { ...signup, saved: saved },
    [
      saved
        ? "Signed up; this machine is now logged in as the new account."
        : `Signed up. Account key (shown once): ${signup.secret}`,
      `Claim code: ${signup.claimCode}`,
      signup.claim,
    ].join("\n"),
  );
}

export async function ssoCommand(args: string[]): Promise<void> {
  const [verb = "get", target] = positionalArgs(args);
  if (!SSO_VERBS.some((known): boolean => known === verb)) {
    throw new Error(`Unknown sso subcommand: ${verb}\n\n${SSO_HELP}`);
  }
  if (verb === "add-oidc" || verb === "add-saml") {
    const input =
      verb === "add-oidc" ? await oidcInput(args) : await samlInput(args);
    const connection = await (
      await accountClient(args)
    ).addSsoConnection(input);
    printResult(args, { connection: connection }, connectionText(connection));

    return;
  }
  if (verb === "remove") {
    if (!target) throw new Error(`Missing domain.\n\n${SSO_HELP}`);
    if (!(await (await accountClient(args)).removeSsoConnection(target))) {
      throw new Error(`No SSO connection for ${target}.`);
    }
    printResult(
      args,
      { deleted: true, id: target },
      `Removed the SSO connection for ${target}`,
    );

    return;
  }
  if (verb === "portal") {
    const intent = SSO_PORTAL_INTENTS.find(
      (known): boolean => known === (target ?? "sso"),
    );
    if (!intent) {
      throw new Error(
        `portal takes sso, dsync or domain_verification, not ${target}`,
      );
    }
    const url = await (await accountClient(args)).ssoPortalLink(intent);
    printResult(args, { url: url }, url);

    return;
  }
  const patch = verb === "set" ? settingsPatch(args) : null;
  const client = await accountClient(args);
  const sso = patch ? await client.updateSso(patch) : await client.getSso();
  printResult(args, { sso: sso }, ssoText(sso));
}

function connectionText(connection: SsoConnection): string {
  return [
    `${connection.domain}  ${connection.type}  ${connection.issuer}`,
    `  ${connection.type === "oidc" ? "Redirect URI" : "ACS URL"}: ${connection.callbackUrl}`,
    ...(connection.metadataUrl
      ? [`  SP entity id and metadata: ${connection.metadataUrl}`]
      : []),
  ].join("\n");
}

async function oidcInput(args: string[]): Promise<SsoConnectionInput> {
  const domain = requiredOption(args, "--domain");
  const issuer = requiredOption(args, "--issuer");
  const clientId = requiredOption(args, "--client-id");
  const discoveryUrl = optionValue(args, "--discovery-url");
  const groupsClaim = optionValue(args, "--groups-claim");

  return {
    type: "oidc",
    domain: domain,
    issuer: issuer,
    clientId: clientId,
    clientSecret: await promptSecret("Client secret"),
    ...(discoveryUrl ? { discoveryUrl: discoveryUrl } : {}),
    ...(groupsClaim ? { groupsClaim: groupsClaim } : {}),
  };
}

function requiredOption(args: string[], name: string): string {
  const value = optionValue(args, name);
  if (!value) throw new Error(`Missing ${name}.\n\n${SSO_HELP}`);

  return value;
}

async function samlInput(args: string[]): Promise<SsoConnectionInput> {
  const groupsAttribute = optionValue(args, "--groups-attribute");

  return {
    type: "saml",
    domain: requiredOption(args, "--domain"),
    entityId: requiredOption(args, "--entity-id"),
    ssoUrl: requiredOption(args, "--sso-url"),
    certificate: await readFile(
      requiredOption(args, "--certificate-file"),
      "utf8",
    ),
    ...(groupsAttribute ? { groupsAttribute: groupsAttribute } : {}),
  };
}

function settingsPatch(args: string[]): SsoSettingsPatch {
  const roleValue = optionValue(args, "--default-role");
  const defaultRole = SSO_ROLES.find((known): boolean => known === roleValue);
  if (roleValue !== undefined && !defaultRole) {
    throw new Error(`--default-role takes admin or member, not ${roleValue}`);
  }
  const rules = optionValues(args, "--group-rule").map(parseGroupRule);
  const clear = hasFlag(args, "--clear-group-rules");
  if (clear && rules.length > 0) {
    throw new Error("Pass --group-rule or --clear-group-rules, not both");
  }
  if (!defaultRole && !clear && rules.length === 0) {
    throw new Error(`Nothing to change.\n\n${SSO_HELP}`);
  }

  return {
    ...(defaultRole ? { defaultRole: defaultRole } : {}),
    ...(clear || rules.length > 0 ? { groupRules: rules } : {}),
  };
}

function ssoText(sso: SsoSettings): string {
  const rules = sso.groupRules.map(
    (rule): string =>
      `  ${rule.group} -> ${rule.orgName} (${rule.orgId}) as ${rule.role}`,
  );
  const connections = sso.connections.map(connectionText);

  return [
    `Provider: ${sso.provider}`,
    ...(sso.provider === "workos"
      ? [
          `WorkOS organization: ${sso.workosOrganizationId ?? "none yet; run broods sso portal"}`,
        ]
      : []),
    `Default role: ${sso.defaultRole}`,
    `Group rules:${rules.length > 0 ? "" : " none"}`,
    ...rules,
    `Connections:${connections.length > 0 ? "" : " none"}`,
    ...connections.map((text): string => text.replace(/^/gm, "  ")),
  ].join("\n");
}
