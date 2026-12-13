import { v, type Infer } from "convex/values";
import { z } from "zod/mini";
import { ClientError } from "./clientError";
import { nonEmptyString, parseInput } from "./inputSchema";
import { ssoRoleValidator } from "../schema";

// The Better Auth routes the dashboard may forward; every other one, like provider registration,
// stays unreachable so connections change only through Broods' own checks.
const SSO_AUTH_ROUTES = [
  /^\/api\/auth\/sign-in\/sso$/,
  /^\/api\/auth\/sso\/callback\/[^/]+$/,
  /^\/api\/auth\/sso\/saml2\/sp\/acs\/[^/]+$/,
  /^\/api\/auth\/sso\/saml2\/sp\/metadata$/,
  /^\/api\/auth\/get-session$/,
  /^\/api\/auth\/sign-out$/,
];
const DOMAIN =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const DEFAULT_GROUPS_CLAIM = "groups";
const MAX_GROUP_RULES = 100;

export const ssoConnectionInput = v.union(
  v.object({
    type: v.literal("oidc"),
    domain: v.string(),
    issuer: v.string(),
    clientId: v.string(),
    clientSecret: v.string(),
    discoveryUrl: v.optional(v.string()),
    groupsClaim: v.optional(v.string()),
  }),
  v.object({
    type: v.literal("saml"),
    domain: v.string(),
    entityId: v.string(),
    ssoUrl: v.string(),
    certificate: v.string(),
    groupsAttribute: v.optional(v.string()),
  }),
);

export const ssoGroupRuleInput = v.object({
  group: v.string(),
  orgId: v.string(),
  role: ssoRoleValidator,
});

export const ssoConnectionView = v.object({
  id: v.string(),
  type: v.union(v.literal("oidc"), v.literal("saml")),
  domain: v.string(),
  issuer: v.string(),
  callbackUrl: v.string(),
  metadataUrl: v.optional(v.string()),
});

export const ssoSettingsView = v.object({
  provider: v.union(v.literal("self-host"), v.literal("workos")),
  defaultRole: ssoRoleValidator,
  groupRules: v.array(
    v.object({
      group: v.string(),
      orgId: v.string(),
      orgName: v.string(),
      role: ssoRoleValidator,
    }),
  ),
  connections: v.array(ssoConnectionView),
  workosOrganizationId: v.union(v.null(), v.string()),
});

export type SsoConnectionInput = Infer<typeof ssoConnectionInput>;
export type SsoConnectionView = Infer<typeof ssoConnectionView>;
export type SsoGroupRuleInput = Infer<typeof ssoGroupRuleInput>;
export type SsoSettingsView = Infer<typeof ssoSettingsView>;
export type SsoRole = Infer<typeof ssoRoleValidator>;

// The `ssoProvider` row Better Auth's SSO plugin reads, in its own field names.
export interface SsoProviderRow {
  issuer: string;
  oidcConfig?: string | null;
  samlConfig?: string | null;
  providerId: string;
  organizationId?: string | null;
  domain: string;
  domainVerified?: boolean | null;
}

const ROLE = z.enum(["admin", "member"]);
const CONNECTION_INPUT = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("oidc"),
    domain: nonEmptyString,
    issuer: nonEmptyString,
    clientId: nonEmptyString,
    clientSecret: nonEmptyString,
    discoveryUrl: z.optional(nonEmptyString),
    groupsClaim: z.optional(nonEmptyString),
  }),
  z.object({
    type: z.literal("saml"),
    domain: nonEmptyString,
    entityId: nonEmptyString,
    ssoUrl: nonEmptyString,
    certificate: nonEmptyString,
    groupsAttribute: z.optional(nonEmptyString),
  }),
]);
const SETTINGS_INPUT = z.object(
  {
    defaultRole: z.optional(ROLE),
    groupRules: z.optional(
      z.array(
        z.object({ group: nonEmptyString, orgId: nonEmptyString, role: ROLE }),
      ),
    ),
  },
  { error: "Request body must be an object" },
);
const PORTAL_INPUT = z.object(
  { intent: z.enum(["sso", "dsync", "domain_verification"]) },
  { error: "Request body must be an object" },
);

export function dashboardOrigin(): string {
  const origin = process.env.DASHBOARD_ORIGIN?.trim();
  if (!origin) throw new Error("DASHBOARD_ORIGIN is not set");

  return new URL(origin).origin;
}

export function isSsoAuthPath(path: string): boolean {
  return SSO_AUTH_ROUTES.some((route) => route.test(path));
}

// The SSO plugin's own rule: a connection serves its domain and the domain's subdomains.
export function domainServes(domain: string, email: string): boolean {
  const host = email.slice(email.lastIndexOf("@") + 1).toLowerCase();

  return host === domain || host.endsWith(`.${domain}`);
}

export function connectionView(row: SsoProviderRow): SsoConnectionView {
  const origin = dashboardOrigin();
  const id = encodeURIComponent(row.providerId);
  if (row.samlConfig) {
    return {
      id: row.providerId,
      type: "saml",
      domain: row.domain,
      issuer: row.issuer,
      callbackUrl: `${origin}/api/auth/sso/saml2/sp/acs/${id}`,
      metadataUrl: spEntityId(row.providerId),
    };
  }

  return {
    id: row.providerId,
    type: "oidc",
    domain: row.domain,
    issuer: row.issuer,
    callbackUrl: `${origin}/api/auth/sso/callback/${id}`,
  };
}

export function normalizeConnectionInput(
  input: SsoConnectionInput,
): SsoConnectionInput {
  const domain = input.domain.trim().toLowerCase();
  if (!DOMAIN.test(domain)) {
    throw new ClientError(
      `domain ${JSON.stringify(input.domain)} is not a domain name`,
    );
  }
  if (input.type === "oidc") {
    return {
      ...input,
      domain: domain,
      issuer: httpUrl(input.issuer, "issuer").replace(/\/$/, ""),
      clientId: input.clientId.trim(),
      ...(input.discoveryUrl
        ? { discoveryUrl: httpUrl(input.discoveryUrl, "discoveryUrl") }
        : {}),
    };
  }
  if (!input.certificate.includes("BEGIN CERTIFICATE")) {
    throw new ClientError("certificate must be a PEM certificate");
  }

  return {
    ...input,
    domain: domain,
    entityId: input.entityId.trim(),
    ssoUrl: httpUrl(input.ssoUrl, "ssoUrl"),
  };
}

export function normalizeGroupRules(
  rules: SsoGroupRuleInput[],
): SsoGroupRuleInput[] {
  if (rules.length > MAX_GROUP_RULES) {
    throw new ClientError(`At most ${MAX_GROUP_RULES} group rules`);
  }

  return rules.map((rule) => ({ ...rule, group: rule.group.trim() }));
}

export function parseConnectionInput(value: unknown): SsoConnectionInput {
  return parseInput(CONNECTION_INPUT, value, "");
}

export function parsePortalInput(value: unknown): {
  intent: "sso" | "dsync" | "domain_verification";
} {
  return parseInput(PORTAL_INPUT, value, "");
}

export function parseSettingsInput(value: unknown): {
  defaultRole?: SsoRole;
  groupRules?: SsoGroupRuleInput[];
} {
  return parseInput(SETTINGS_INPUT, value, "");
}

// The provider id is the domain: one connection per domain, so a connection made again for it
// keeps the accounts its people already have. An OIDC client secret is sealed in `ssoSecrets`.
export function providerRow(
  input: SsoConnectionInput,
  orgId: string,
): SsoProviderRow {
  const providerId = input.domain;
  if (input.type === "oidc") {
    return {
      providerId: providerId,
      organizationId: orgId,
      domain: input.domain,
      domainVerified: true,
      issuer: input.issuer,
      oidcConfig: JSON.stringify({
        issuer: input.issuer,
        pkce: true,
        clientId: input.clientId,
        discoveryEndpoint:
          input.discoveryUrl ??
          `${input.issuer}/.well-known/openid-configuration`,
        scopes: ["openid", "email", "profile"],
        mapping: {
          extraFields: { groups: input.groupsClaim ?? DEFAULT_GROUPS_CLAIM },
        },
      }),
    };
  }
  const entityId = spEntityId(providerId);

  return {
    providerId: providerId,
    organizationId: orgId,
    domain: input.domain,
    domainVerified: true,
    issuer: input.entityId,
    samlConfig: JSON.stringify({
      issuer: entityId,
      entryPoint: input.ssoUrl,
      cert: input.certificate,
      callbackUrl: "/auth/sso/done",
      idpMetadata: {
        entityID: input.entityId,
        cert: input.certificate,
        singleSignOnService: [
          {
            Binding: "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect",
            Location: input.ssoUrl,
          },
        ],
      },
      spMetadata: { entityID: entityId },
      mapping: {
        extraFields: { groups: input.groupsAttribute ?? DEFAULT_GROUPS_CLAIM },
      },
    }),
  };
}

function httpUrl(value: string, field: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new ClientError(`${field} must be a URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ClientError(`${field} must be an http or https URL`);
  }

  return url.toString();
}

function spEntityId(providerId: string): string {
  return `${dashboardOrigin()}/api/auth/sso/saml2/sp/metadata?providerId=${encodeURIComponent(providerId)}`;
}
