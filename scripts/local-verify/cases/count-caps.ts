import { BroodsApiError } from "../../../packages/broods/src/api-error.ts";
import { assertStep, convexResult, type VerifyContext } from "../harness.ts";

const CAPS = ["BROODS_MAX_WORKSPACES", "BROODS_MAX_RUNNING_SANDBOXES"] as const;

type ConvexCall = ReturnType<VerifyContext["convex"]>;

// The operator's per-account count caps: off by default, refused with plan_limit_exceeded when set.
export async function countCaps(context: VerifyContext): Promise<void> {
  const env = context.convex(["env", "list"]).output;
  const before = new Map(
    CAPS.map((name) => [
      name,
      env.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1],
    ]),
  );
  const { accountId } = await context.account.getAccount();
  const created: string[] = [];
  const keys = [`caps-a-${context.runId}`, `caps-b-${context.runId}`];
  try {
    const existing = (await context.account.listWorkspaces()).length;
    created.push(
      (await context.account.createWorkspace({ name: `caps-${context.runId}` }))
        .workspaceId,
    );
    setEnv(context, "BROODS_MAX_WORKSPACES", String(existing + 1));
    const refused = await context.account
      .createWorkspace({ name: `caps-over-${context.runId}` })
      .then((workspace): unknown => {
        created.push(workspace.workspaceId);

        return workspace;
      })
      .catch((error: unknown): unknown => error);
    assertStep(
      "a workspace past the cap answers 403 plan_limit_exceeded",
      refused instanceof BroodsApiError &&
        refused.status === 403 &&
        refused.code === "plan_limit_exceeded",
      String(refused),
    );

    setEnv(context, "BROODS_MAX_RUNNING_SANDBOXES", "1");
    const claim = (key: string): ConvexCall =>
      context.convex([
        "run",
        "runtime:claimSandboxReservation",
        JSON.stringify({
          accountId: accountId,
          provider: "daytona",
          reservationKey: key,
          externalId: `machine-${key}`,
        }),
      ]);
    convexResult(
      context,
      "runtime:claimSandboxReservation",
      {
        accountId: accountId,
        provider: "daytona",
        reservationKey: keys[0],
        externalId: `machine-${keys[0]}`,
      },
      "the first sandbox launches under a cap of 1",
    );
    const second = claim(keys[1]!);
    assertStep(
      "a second running sandbox is refused",
      !second.ok && second.output.includes("the most this deployment allows"),
      second.output.slice(-300),
    );
    const still = claim(keys[0]!);
    assertStep(
      "the first keeps its reservation",
      still.ok && still.output.trim().endsWith("false"),
      still.output.slice(-300),
    );
  } finally {
    for (const name of CAPS) {
      const value = before.get(name);
      context.convex(
        value === undefined
          ? ["env", "remove", name]
          : ["env", "set", name, value],
      );
    }
    for (const key of keys) {
      context.convex([
        "run",
        "runtime:deleteSandboxReservation",
        JSON.stringify({
          accountId: accountId,
          provider: "daytona",
          reservationKey: key,
        }),
      ]);
    }
    for (const workspaceId of created) {
      await context.account.deleteWorkspace(workspaceId, { purge: true });
    }
  }
}

function setEnv(context: VerifyContext, name: string, value: string): void {
  const set = context.convex(["env", "set", name, value]);
  assertStep(`set ${name}`, set.ok, set.output.slice(-300));
}
