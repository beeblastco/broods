"use node";

import { sso } from "@better-auth/sso";
import { createClient } from "@convex-dev/better-auth";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { v } from "convex/values";
import { createHmac } from "node:crypto";
import { components, internal } from "../_generated/api";
import type { DataModel } from "../_generated/dataModel";
import { internalAction, type ActionCtx } from "../_generated/server";
import schema from "../betterAuth/schema";
import { dashboardOrigin, domainServes } from "../model/ssoRules";
import { withClientSecrets } from "./clientSecrets";

const headerList = v.array(v.object({ name: v.string(), value: v.string() }));

// Better Auth runs here, not in the dashboard's Node server, so it reaches its tables through the
// action's own ctx; the dashboard forwards `/api/auth/*` to the `http.ts` route that calls this.
export const handle = internalAction({
  args: {
    method: v.string(),
    path: v.string(),
    headers: headerList,
    body: v.optional(v.string()),
  },
  returns: v.object({
    status: v.number(),
    headers: headerList,
    body: v.string(),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{
    status: number;
    headers: { name: string; value: string }[];
    body: string;
  }> => {
    const request = new Request(`${dashboardOrigin()}${args.path}`, {
      method: args.method,
      headers: args.headers.map((header): [string, string] => [
        header.name,
        header.value,
      ]),
      body: args.body,
    });
    const response = await betterAuth(authOptions(ctx)).handler(request);

    return {
      status: response.status,
      headers: [...response.headers].map(([name, value]) => ({
        name: name,
        value: value,
      })),
      body: await response.text(),
    };
  },
});

function authOptions(ctx: ActionCtx): BetterAuthOptions {
  return {
    baseURL: dashboardOrigin(),
    basePath: "/api/auth",
    secret: authSecret(),
    database: withClientSecrets(
      (providerIds) =>
        ctx.runQuery(internal.sso.settings.sealedSecrets, {
          providerIds: providerIds,
        }),
      createClient<DataModel, typeof schema>(components.betterAuth, {
        local: { schema: schema },
      }).adapter(ctx),
    ),
    trustedOrigins: trustedIdentityProviders(),
    emailAndPassword: { enabled: false },
    databaseHooks: {
      user: {
        create: {
          // A connection's identity provider may sign people in for its own domain only.
          before: async (user, endpoint): Promise<boolean> => {
            const providerId = endpoint?.params?.providerId;

            return (
              typeof providerId === "string" &&
              domainServes(providerId, user.email)
            );
          },
        },
      },
    },
    plugins: [
      sso({
        // Broods checks the domain when a connection is added; the flag makes the plugin link
        // a returning person only when their address is in the connection's domain.
        domainVerification: { enabled: true },
        organizationProvisioning: { disabled: true },
        provisionUser: async ({ user, userInfo, provider }): Promise<void> => {
          await ctx.runMutation(internal.sso.settings.land, {
            authId: user.id,
            email: user.email,
            name: user.name,
            providerId: provider.providerId,
            groups: groupNames(userInfo.groups),
          });
        },
      }),
    ],
  };
}

// Keyed off a secret every stack already holds, so SSO adds no variable to configure.
function authSecret(): string {
  const root = process.env.ACCOUNT_CONFIG_ENCRYPTION_SECRET;
  if (!root) throw new Error("ACCOUNT_CONFIG_ENCRYPTION_SECRET is not set");

  return createHmac("sha256", root).update("broods-sso-session").digest("hex");
}

function groupNames(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [value];

  return list.filter((group): group is string => typeof group === "string");
}

// An identity provider on a private network is refused unless the operator lists its origin.
function trustedIdentityProviders(): string[] {
  return (process.env.BROODS_SSO_TRUSTED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
}
