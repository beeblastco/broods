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

// The dashboard's billing view on the agent interfaces: the owner's login sees the pool. The
// same login reaches core's sandbox and raw file routes.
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
    const login = await cliLogin(context);
    const owner = await new BroodsAccountClient({
      baseUrl: context.edgeUrl,
      sessionToken: login,
    }).getBilling();
    assertStep(
      "the owner's own login sees seats and developers",
      owner.kind === "owner" && owner.developers >= 0,
      JSON.stringify(owner),
    );
    // A 404 past authentication: core takes the login on the routes the CLI calls it on.
    const status = async (method: string, path: string): Promise<number> => {
      const response = await fetch(`${context.edgeUrl}${path}`, {
        method: method,
        headers: { Authorization: `Bearer ${login}` },
        ...(method === "POST" ? { body: "{}" } : {}),
      });
      await response.body?.cancel();

      return response.status;
    };
    const lifecycle = await status("POST", "/v1/sandboxes/missing/refresh");
    const file = await status("GET", "/v1/workspaces/missing/file?path=a");
    assertStep(
      "core takes a CLI login for sandbox verbs and raw files",
      lifecycle === 404 && file === 404,
      `${lifecycle} ${file}`,
    );
  } finally {
    if (previous) asAdmin("org/orgs:setActive", { orgId: previous._id });
    asAdmin("org/orgs:remove", { orgId: orgId });
  }
}
