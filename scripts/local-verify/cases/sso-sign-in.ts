import { BroodsAccountClient } from "../../../packages/broods/src/account.ts";
import { broodsCli } from "../cli.ts";
import {
  SELF_HOST_IDENTITY,
  adminRun,
  assertStep,
  cliLogin,
  convexResult,
  pollUntil,
  type VerifyContext,
} from "../harness.ts";

// A pinned mock OIDC provider: its login form takes any username and the claims to sign.
const IDENTITY_PROVIDER_IMAGE =
  "ghcr.io/navikt/mock-oauth2-server@sha256:65d4ed47ce094cc3849e41e03499bfb32372d69c726ec22b3d5a19eba9bc787e";

interface Member {
  email: string;
  role: string;
}

// Self-hosted SSO through Better Auth on the stack's Convex: a first sign-in lands by domain
// with the default role and by group rule in a second org, a later one changes nothing, an
// address outside the connection's domain is refused, and the admin key still signs in.
export async function ssoSignIn(context: VerifyContext): Promise<void> {
  const port = context.identityProviderPort;
  const container = `broods-sso-idp-${context.runId}`;
  // The backend reaches the host at host.docker.internal; a host network container is there.
  const issuer = `http://host.docker.internal:${port}/idp`;
  const domain = `sso-${context.runId.replace(/[^a-z0-9]/g, "")}.test`;
  const asAdmin = <T>(fn: string, args: Record<string, unknown>): T =>
    convexResult<T>(
      context,
      fn,
      args,
      `${fn} answers the admin`,
      SELF_HOST_IDENTITY,
    );

  docker([
    "run",
    "-d",
    "--rm",
    "--name",
    container,
    "--network",
    "host",
    "-e",
    `SERVER_PORT=${port}`,
    IDENTITY_PROVIDER_IMAGE,
  ]);
  const orgIds: string[] = [];
  const previous = asAdmin<{ _id: string } | null>(
    "dashboardReads:activeOrg",
    {},
  );
  try {
    const ready = await pollUntil(
      { initialIntervalMs: 200, maxIntervalMs: 1_000, timeoutMs: 60_000 },
      async (): Promise<true | null> => {
        const response = await fetch(
          `http://127.0.0.1:${port}/idp/.well-known/openid-configuration`,
        ).catch((): null => null);

        return response?.ok ? true : null;
      },
    );
    assertStep(
      "the identity provider serves discovery",
      ready === true,
      container,
    );
    convexEnv(context, [
      "set",
      "BROODS_SSO_TRUSTED_ORIGINS",
      `http://host.docker.internal:${port}`,
    ]);

    asAdmin("user:ensureSynced", {});
    for (const name of [
      `sso-${context.runId}`,
      `sso-${context.runId}-research`,
    ]) {
      orgIds.push(String(asAdmin("org/orgs:create", { name: name })));
    }
    const [orgId, researchOrgId] = orgIds;
    // The connection's client secret is sealed under the org's account key.
    asAdmin("org/orgs:setActive", { orgId: orgId });
    context.convex(adminRun("org/lifecycle:provision", { orgId: orgId }));
    const connection = asAdmin<{ callbackUrl: string }>(
      "sso/settings:addConnection",
      {
        orgId: orgId,
        connection: {
          type: "oidc",
          domain: domain,
          issuer: issuer,
          clientId: "broods",
          clientSecret: "local-sso-secret",
        },
      },
    );
    assertStep(
      "the connection's callback is the dashboard's",
      connection.callbackUrl ===
        `${context.dashboardUrl}/api/auth/sso/callback/${domain}`,
      JSON.stringify(connection),
    );
    asAdmin("sso/settings:update", {
      orgId: orgId,
      defaultRole: "member",
      groupRules: [{ group: "research", orgId: researchOrgId, role: "admin" }],
    });

    // The agent interfaces answer what the dashboard shows, to the owner's own login only.
    const login = await cliLogin(context);
    const dashboard = asAdmin("sso/settings:get", { orgId: orgId });
    const owner = new BroodsAccountClient({
      baseUrl: context.edgeUrl,
      sessionToken: login,
    });
    const sdk = await owner.getSso();
    const audit = await owner.readAudit({ limit: 50 });
    const ssoEvents = new Set(
      audit.events
        .filter((event) => event.summary?.startsWith("SSO") === true)
        .map((event) => event.action),
    );
    assertStep(
      "adding the connection and setting its rules land in the audit ledger",
      ssoEvents.has("connection-added") && ssoEvents.has("updated"),
      JSON.stringify(audit.events),
    );
    const cli = await broodsCli({ ...context, accountSecret: login }, [
      "sso",
      "get",
      "--output",
      "json",
    ]);
    assertStep(
      "the SDK and CLI show the dashboard's SSO settings",
      JSON.stringify(sdk) === JSON.stringify(dashboard) &&
        JSON.stringify(JSON.parse(cli.stdout)) ===
          JSON.stringify({ sso: dashboard }),
      `${JSON.stringify(sdk)} ${cli.stdout} ${cli.stderr}`,
    );
    const asKey = await context.account.getSso().then(
      (): string => "allowed",
      (error: unknown): string => String(error),
    );
    assertStep(
      "an account key cannot read SSO settings",
      asKey.includes("403"),
      asKey,
    );

    const alice = await signIn(context, port, `alice@${domain}`, []);
    const bob = await signIn(context, port, `bob@eng.${domain}`, ["research"]);
    assertStep(
      "SSO sign-ins end on the dashboard's done route",
      alice.landing === "/auth/sso/done" && bob.landing === "/auth/sso/done",
      `${alice.landing} ${bob.landing}`,
    );
    const members = (id: string | undefined): Member[] =>
      asAdmin<Member[]>("org/members:list", { orgId: id }).filter((member) =>
        member.email.endsWith(domain),
      );
    const roles = (list: Member[]): string =>
      list
        .map((member) => `${member.email}:${member.role}`)
        .sort()
        .join(",");
    assertStep(
      "the domain lands both with the default role, the group rule adds bob to research as admin",
      roles(members(orgId)) ===
        `alice@${domain}:member,bob@eng.${domain}:member` &&
        roles(members(researchOrgId)) === `bob@eng.${domain}:admin`,
      `${roles(members(orgId))} | ${roles(members(researchOrgId))}`,
    );

    await signIn(context, port, `alice@${domain}`, ["research"]);
    assertStep(
      "a later sign-in changes no membership",
      roles(members(researchOrgId)) === `bob@eng.${domain}:admin`,
      roles(members(researchOrgId)),
    );

    const stranger = await signIn(
      context,
      port,
      `carol@${domain}`,
      [],
      "carol@elsewhere.test",
    );
    assertStep(
      "an address outside the connection's domain is refused",
      stranger.landing === "/auth/key" && !stranger.signedIn,
      JSON.stringify(stranger),
    );

    const accounts = await fetch(`${context.edgeUrl}/v1/accounts`, {
      headers: { Authorization: `Bearer ${context.adminSecret}` },
    });
    assertStep(
      "the admin key still answers the API",
      accounts.status === 200,
      String(accounts.status),
    );
    const keyLogin = await fetch(`${context.dashboardUrl}/auth/session`, {
      method: "POST",
      body: new URLSearchParams({ key: context.adminSecret, returnTo: "/" }),
      redirect: "manual",
    }).catch((): null => null);
    if (keyLogin) {
      assertStep(
        "the admin key still signs in to the dashboard",
        keyLogin.status === 303 &&
          keyLogin.headers
            .getSetCookie()
            .some((cookie) => cookie.startsWith("broods-session=")),
        String(keyLogin.status),
      );
    }
  } finally {
    if (previous) asAdmin("org/orgs:setActive", { orgId: previous._id });
    for (const orgId of orgIds) asAdmin("org/orgs:remove", { orgId: orgId });
    convexEnv(context, ["remove", "BROODS_SSO_TRUSTED_ORIGINS"]);
    docker(["rm", "-f", container]);
  }
}

// Plays the browser: starts SSO by email at Better Auth, submits the provider's login form with
// the claims to sign, and follows the redirects back. Better Auth's routes are the dashboard's
// forwarded to Convex, so the case calls Convex's site directly and needs no dashboard.
async function signIn(
  context: VerifyContext,
  port: number,
  email: string,
  groups: string[],
  claimedEmail = email,
): Promise<{ landing: string; signedIn: boolean }> {
  const jar = new Map<string, string>();
  const send = async (
    url: string,
    init: RequestInit = {},
  ): Promise<Response> => {
    const target = url
      .replace(context.dashboardUrl, context.configPlaneUrl)
      .replace(
        `http://host.docker.internal:${port}`,
        `http://127.0.0.1:${port}`,
      );
    const headers = new Headers(init.headers);
    headers.set(
      "cookie",
      [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
    );
    const response = await fetch(target, {
      ...init,
      redirect: "manual",
      headers: headers,
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair = ""] = cookie.split(";");
      const at = pair.indexOf("=");
      jar.set(pair.slice(0, at), pair.slice(at + 1));
    }

    return response;
  };

  const start = await send(`${context.dashboardUrl}/api/auth/sign-in/sso`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: context.dashboardUrl,
    },
    body: JSON.stringify({
      email: email,
      callbackURL: "/auth/sso/done",
      errorCallbackURL: "/auth/key?sso=failed",
    }),
  });
  const { url } = (await start.json()) as { url?: string };
  assertStep(
    `SSO starts for ${email}`,
    typeof url === "string",
    String(start.status),
  );
  const login = await send(url ?? "", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      username: claimedEmail,
      claims: JSON.stringify({
        email: claimedEmail,
        name: claimedEmail,
        groups: groups,
      }),
    }),
  });
  const callback = await send(login.headers.get("location") ?? "");
  const landing = new URL(
    callback.headers.get("location") ?? "/",
    context.dashboardUrl,
  );
  const session = await send(`${context.dashboardUrl}/api/auth/get-session`);
  const body = (await session.json()) as { user?: { email: string } } | null;

  return { landing: landing.pathname, signedIn: body?.user?.email === email };
}

function convexEnv(context: VerifyContext, args: string[]): void {
  const result = context.convex(["env", ...args]);
  assertStep(
    `convex env ${args.slice(0, 2).join(" ")}`,
    result.ok,
    result.output.slice(-300),
  );
}

function docker(args: string[]): void {
  const result = Bun.spawnSync(["docker", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  assertStep(
    `docker ${args[0]}`,
    result.exitCode === 0,
    result.stderr.toString().slice(-300),
  );
}
