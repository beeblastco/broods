import { v } from "convex/values";
import { internal } from "../_generated/api";
import { action, internalAction, type ActionCtx } from "../_generated/server";
import { authKit } from "../auth";
import { ClientError } from "../model/clientError";
import { authProvider } from "../model/selfHostAuth";

const intentValidator = v.union(
  v.literal("sso"),
  v.literal("dsync"),
  v.literal("domain_verification"),
);

// The managed service's SSO and directory setup: WorkOS's Admin Portal, opened for the org's
// own WorkOS organization, which is made on first use.
export const portalLink = action({
  args: { orgId: v.id("orgs"), intent: intentValidator },
  returns: v.object({ url: v.string() }),
  handler: async (ctx, args): Promise<{ url: string }> => {
    const user = await authKit.getAuthUser(ctx);
    if (!user) throw new Error("User not found or not authenticated");

    return await openPortal(ctx, user.id, args.orgId, args.intent);
  },
});

export const portalLinkFor = internalAction({
  args: { authId: v.string(), orgId: v.string(), intent: intentValidator },
  returns: v.object({ url: v.string() }),
  handler: async (ctx, args): Promise<{ url: string }> =>
    await openPortal(ctx, args.authId, args.orgId, args.intent),
});

async function openPortal(
  ctx: ActionCtx,
  authId: string,
  orgId: string,
  intent: "sso" | "dsync" | "domain_verification",
): Promise<{ url: string }> {
  if (authProvider() !== "workos") {
    throw new ClientError(
      "A self-hosted Broods adds SSO connections itself: there is no WorkOS portal",
    );
  }
  const target = await ctx.runQuery(internal.sso.settings.workosTarget, {
    authId: authId,
    orgId: orgId,
  });
  let organizationId = target.workosOrganizationId;
  if (!organizationId) {
    const organization = await authKit.workos.organizations.createOrganization({
      name: target.name,
      externalId: target.orgId,
    });
    organizationId = organization.id;
    await ctx.runMutation(internal.sso.settings.linkWorkos, {
      orgId: target.orgId,
      workosOrganizationId: organizationId,
    });
  }
  const { link } = await authKit.workos.adminPortal.generateLink({
    organization: organizationId,
    intent: intent,
  });

  return { url: link };
}
