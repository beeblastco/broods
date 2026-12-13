import { BroodsAccountClient } from "../../../packages/broods/src/account.ts";
import { broodsCli } from "../cli.ts";
import {
  SELF_HOST_IDENTITY,
  adminRun,
  assertStep,
  cliLogin,
  convexResult,
  type VerifyContext,
} from "../harness.ts";
import { broodsMcpTools } from "../mcp-client.ts";

// The dashboard's billing view on the agent interfaces: the owner's login sees the pool.
export async function billing(context: VerifyContext): Promise<void> {
  const asKey = await context.account.getBilling();
  const cli = await broodsCli(context, ["billing"]);
  const tools = await broodsMcpTools(context);
  try {
    const mcp = await tools.call("get-billing", {});
    assertStep(
      "the account key sees only the status, the same on the SDK, CLI and MCP",
      asKey.kind === "member" &&
        JSON.stringify(JSON.parse(cli.stdout)) ===
          JSON.stringify({ billing: asKey }) &&
        mcp.text === JSON.stringify(asKey),
      `${JSON.stringify(asKey)} ${cli.stdout} ${cli.stderr} ${mcp.text}`,
    );
  } finally {
    await tools.close();
  }

  // The admin owns a fresh org, so its own login is the owner's.
  const asAdmin = (fn: string, args: Record<string, unknown>): unknown =>
    convexResult(
      context,
      fn,
      args,
      `${fn} answers the admin`,
      SELF_HOST_IDENTITY,
    );
  asAdmin("user:ensureSynced", {});
  const previous = asAdmin("dashboardReads:activeOrg", {}) as {
    _id: string;
  } | null;
  const orgId = String(
    asAdmin("org/orgs:create", { name: `billing-${context.runId}` }),
  );
  try {
    asAdmin("org/orgs:setActive", { orgId: orgId });
    context.convex(adminRun("org/lifecycle:provision", { orgId: orgId }));
    const owner = await new BroodsAccountClient({
      baseUrl: context.edgeUrl,
      sessionToken: await cliLogin(context),
    }).getBilling();
    assertStep(
      "the owner's own login sees seats and developers",
      owner.kind === "owner" && owner.developers >= 0,
      JSON.stringify(owner),
    );
  } finally {
    if (previous) asAdmin("org/orgs:setActive", { orgId: previous._id });
    asAdmin("org/orgs:remove", { orgId: orgId });
  }
}
