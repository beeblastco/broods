import { internal } from "../../_generated/api";
import type { ActionCtx } from "../../_generated/server";
import {
  parseConnectionInput,
  parsePortalInput,
  parseSettingsInput,
} from "../../model/ssoRules";
import {
  json,
  jsonError,
  methodNotAllowed,
  parseJsonRequest,
  requireSelfAccount,
} from "./shared";

export type SsoRoute =
  | { kind: "settings" }
  | { kind: "connections" }
  | { kind: "connection"; connectionId: string }
  | { kind: "portal" };

// The org's SSO settings, as its dashboard tab edits them. They decide who joins the org, so
// only a member's own CLI login with `members:write` reaches them, never a key or a role.
export async function handleSsoRoute(
  ctx: ActionCtx,
  req: Request,
  route: SsoRoute,
): Promise<Response> {
  const auth = await requireSelfAccount(ctx, req);
  if (auth instanceof Response) return auth;
  if (auth.kind !== "account" || !auth.cliLogin) {
    return jsonError(403, "SSO settings need a member's own CLI login");
  }
  const orgId = auth.account.orgId;
  const caller = { authId: auth.cliLogin.authId, orgId: orgId };

  if (route.kind === "settings") {
    if (req.method === "GET") {
      return json({
        sso: await ctx.runQuery(internal.sso.settings.getFor, caller),
      });
    }
    if (req.method === "PATCH") {
      const patch = parseSettingsInput(await parseJsonRequest(req));

      return json({
        sso: await ctx.runMutation(internal.sso.settings.updateFor, {
          ...caller,
          ...patch,
        }),
      });
    }

    return methodNotAllowed(["GET", "PATCH"]);
  }
  if (route.kind === "connections") {
    if (req.method !== "POST") return methodNotAllowed(["POST"]);
    const connection = parseConnectionInput(await parseJsonRequest(req));

    return json(
      {
        connection: await ctx.runMutation(
          internal.sso.settings.addConnectionFor,
          { ...caller, connection: connection },
        ),
      },
      201,
    );
  }
  if (route.kind === "connection") {
    if (req.method !== "DELETE") return methodNotAllowed(["DELETE"]);
    await ctx.runMutation(internal.sso.settings.removeConnectionFor, {
      ...caller,
      connectionId: route.connectionId,
    });

    return new Response(null, { status: 204 });
  }
  if (req.method !== "POST") return methodNotAllowed(["POST"]);
  const { intent } = parsePortalInput(await parseJsonRequest(req));

  return json(
    await ctx.runAction(internal.sso.workos.portalLinkFor, {
      ...caller,
      intent: intent,
    }),
  );
}

export function parseSsoRoute(pathname: string): SsoRoute | null {
  if (pathname === "/v1/account/sso") return { kind: "settings" };
  if (pathname === "/v1/account/sso/connections") {
    return { kind: "connections" };
  }
  if (pathname === "/v1/account/sso/portal") return { kind: "portal" };
  const connection = pathname.match(
    /^\/v1\/account\/sso\/connections\/([^/]+)$/,
  );
  if (connection?.[1]) {
    return {
      kind: "connection",
      connectionId: decodeURIComponent(connection[1]),
    };
  }

  return null;
}
