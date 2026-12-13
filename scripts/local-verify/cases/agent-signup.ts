import {
  BroodsAccountClient,
  BroodsAccountApiError,
} from "../../../packages/broods/src/account.ts";
import { broodsCli } from "../cli.ts";
import {
  SELF_HOST_IDENTITY,
  assertStep,
  cliLogin,
  convexResult,
  type VerifyContext,
} from "../harness.ts";

// An agent signs itself up with no credential, works under the signup caps, and a person's own
// login claims the account, which lifts them; a used claim code is refused.
export async function agentSignup(context: VerifyContext): Promise<void> {
  convexEnv(context, ["set", "BROODS_AGENT_SIGNUP", "true"]);
  let orgId: string | undefined;
  try {
    const signedUp = await broodsCli(context, [
      "signup",
      "--agent",
      "--name",
      `agent-${context.runId}`,
      "--base-url",
      context.edgeUrl,
    ]);
    const signup = JSON.parse(signedUp.stdout || "{}") as {
      secret?: string;
      claimCode?: string;
    };
    assertStep(
      "broods signup --agent answers an account key and a claim code without a login",
      signedUp.status === 0 &&
        signup.secret?.startsWith("bask_") === true &&
        signup.claimCode?.startsWith("bclaim_") === true,
      `${signedUp.status} ${signedUp.stderr}`,
    );
    const agent = new BroodsAccountClient({
      baseUrl: context.edgeUrl,
      accountSecret: signup.secret,
    });
    const workspace = (name: string): Promise<number> =>
      agent.createWorkspace({ name: `${name}-${context.runId}` }).then(
        (): number => 201,
        (error: unknown): number =>
          error instanceof BroodsAccountApiError ? error.status : 0,
      );
    const capped = [
      await workspace("one"),
      await workspace("two"),
      await workspace("three"),
    ];
    assertStep(
      "the unclaimed account holds two workspaces, not three",
      JSON.stringify(capped) === "[201,201,403]",
      JSON.stringify(capped),
    );

    const login = await cliLogin(context);
    const claimed = await broodsCli({ ...context, accountSecret: login }, [
      "signup",
      "claim",
      signup.claimCode ?? "",
    ]);
    orgId = (JSON.parse(claimed.stdout || "{}") as { orgId?: string }).orgId;
    const again = await new BroodsAccountClient({
      baseUrl: context.edgeUrl,
      sessionToken: login,
    })
      .claimAgentSignup(signup.claimCode ?? "")
      .then(
        (): number => 200,
        (error: unknown): number =>
          error instanceof BroodsAccountApiError ? error.status : 0,
      );
    assertStep(
      "a person's login claims it once, and the caps lift",
      claimed.status === 0 &&
        orgId !== undefined &&
        again === 404 &&
        (await workspace("three")) === 201,
      `${claimed.status} ${claimed.stdout} ${claimed.stderr} ${again}`,
    );
  } finally {
    if (orgId)
      convexResult(
        context,
        "org/orgs:remove",
        { orgId: orgId },
        "org/orgs:remove answers the admin",
        SELF_HOST_IDENTITY,
      );
    convexEnv(context, ["remove", "BROODS_AGENT_SIGNUP"]);
  }
}

function convexEnv(context: VerifyContext, args: string[]): void {
  const result = context.convex(["env", ...args]);
  assertStep(
    `convex env ${args.slice(0, 2).join(" ")}`,
    result.ok,
    result.output.slice(-300),
  );
}
