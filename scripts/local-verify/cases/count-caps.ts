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
  const sandboxes: string[] = [];
  const keys = [`caps-a-${context.runId}`, `caps-b-${context.runId}`];
  const e2bKey = `caps-e2b-${context.runId}`;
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

    // A paused e2b machine of the account; resuming it would make a second running one.
    const e2b = await context.account.createSandbox({
      name: `caps-e2b-${context.runId}`,
      config: { provider: "e2b", network: { mode: "allow-all" } },
    });
    sandboxes.push(e2b.sandboxId);
    for (const [fn, args] of [
      [
        "runtime:claimSandboxReservation",
        {
          accountId: accountId,
          provider: "e2b",
          reservationKey: e2bKey,
          externalId: `machine-${e2bKey}`,
        },
      ],
      [
        "sandbox/instances:upsert",
        {
          accountId: accountId,
          provider: "e2b",
          reservationKey: e2bKey,
          externalId: `machine-${e2bKey}`,
          name: e2bKey,
          specs: { vcpu: 1, memoryMb: 1024 },
          sandboxConfigId: e2b.sandboxId,
        },
      ],
      [
        "sandbox/instances:setStatus",
        { accountId: accountId, reservationKey: e2bKey, status: "suspended" },
      ],
    ] as const)
      convexResult(context, fn, args, `seed ${fn}`);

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

    // Core asks before the provider is called, so this deployment needs no E2B key.
    const launch = await context.account
      .execSandbox(e2b.sandboxId, e2bKey, "true")
      .catch((error: unknown): unknown => error);
    assertStep(
      "resuming an e2b machine past the cap is refused before the provider is called: 403 plan_limit_exceeded",
      launch instanceof BroodsApiError &&
        launch.status === 403 &&
        launch.code === "plan_limit_exceeded" &&
        launch.message.includes("the most this deployment allows"),
      String(launch),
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
    context.convex([
      "run",
      "runtime:deleteSandboxReservation",
      JSON.stringify({
        accountId: accountId,
        provider: "e2b",
        reservationKey: e2bKey,
      }),
    ]);
    for (const sandboxId of sandboxes)
      await context.account.deleteSandbox(sandboxId);
    for (const workspaceId of created) {
      await context.account.deleteWorkspace(workspaceId, { purge: true });
    }
  }
}

function setEnv(context: VerifyContext, name: string, value: string): void {
  const set = context.convex(["env", "set", name, value]);
  assertStep(`set ${name}`, set.ok, set.output.slice(-300));
}
