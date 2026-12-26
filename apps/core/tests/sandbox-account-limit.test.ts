import { afterEach, describe, expect, it, spyOn, type Mock } from "bun:test";
import * as instances from "../src/shared/convex/sandbox-instances.ts";
import * as planLimits from "../src/harness/plan-limits.ts";
import type {
  SandboxExecutor,
  SandboxExecutorConfig,
  SandboxRunRequest,
  SandboxRunResult,
} from "../src/harness/sandbox/types.ts";
import { CloudflareSandboxExecutor } from "../src/harness/sandbox/cloudflare-executor.ts";
import { MachineSandboxExecutor } from "../src/harness/sandbox/machine-executor.ts";

const LIMIT = 3;
process.env.MAX_ACCOUNT_SANDBOXES = String(LIMIT);
const { createSandboxExecutor } =
  await import("../src/harness/sandbox/index.ts");

const spies: Array<Mock<(...args: never[]) => unknown>> = [];
let nextAccount = 0;

afterEach((): void => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

describe("running sandboxes per account", (): void => {
  it("refuses one more than the limit, and names the limit and what to do", async (): Promise<void> => {
    const { executor, launched } = setup();
    for (const key of ["a", "b", "c"]) await run(executor, key);

    await expect(run(executor, "d")).rejects.toThrow(
      "This account already runs 3 sandboxes, the most it can run at once. Stop or delete the ones you no longer need",
    );
    expect(launched).toEqual(["a", "b", "c"]);
  });

  it("keeps using a sandbox that already runs when the account is at the limit", async (): Promise<void> => {
    const { executor, launched } = setup();
    for (const key of ["a", "b", "c", "a"]) await run(executor, key);

    expect(launched).toEqual(["a", "b", "c", "a"]);
  });

  it("makes room once a sandbox stopped", async (): Promise<void> => {
    const { executor, rows } = setup();
    for (const key of ["a", "b", "c"]) await run(executor, key);
    rows.delete("a");

    await run(executor, "d");
    await expect(run(executor, "e")).rejects.toThrow("already runs 3");
  });

  it("counts sandboxes from before core started", async (): Promise<void> => {
    const { executor } = setup({ rows: ["x", "y", "z"] });

    await expect(run(executor, "a")).rejects.toThrow("already runs 3");
  });

  it("holds the limit when many start at once, before any has its row", async (): Promise<void> => {
    const { executor, launched, finish } = setup({ held: true });
    const runs = Promise.allSettled(
      Array.from({ length: 10 }, (_, index) => run(executor, `key-${index}`)),
    );
    await Bun.sleep(5);
    finish();
    const settled = await runs;

    expect(launched).toHaveLength(LIMIT);
    expect(
      settled.filter(({ status }): boolean => status === "rejected"),
    ).toHaveLength(10 - LIMIT);
  });

  it("counts a one-call sandbox only while its call runs", async (): Promise<void> => {
    const { executor, launched } = setup({ persistent: false });
    for (let index = 0; index < LIMIT * 3; index += 1) await run(executor);

    expect(launched).toHaveLength(LIMIT * 3);
  });

  it("asks Convex once for an account, not once per call", async (): Promise<void> => {
    const { executor, list } = setup();
    for (const key of ["a", "a", "b", "b", "a", "c"]) await run(executor, key);

    expect(list).toHaveBeenCalledTimes(1);
  });

  it("admits when the count cannot be read", async (): Promise<void> => {
    const { executor, launched, list } = setup();
    list.mockRejectedValue(new Error("convex down"));
    for (const key of ["a", "b", "c", "d"]) await run(executor, key);
    list.mockImplementation((): never => {
      throw new Error("convex not configured");
    });
    await run(executor, "e");

    expect(launched).toHaveLength(5);
  });

  it("does not count another account, an own provider key, or the user's own machine", async (): Promise<void> => {
    const { executor, launched } = setup({ rows: ["x", "y", "z"] });
    await expect(run(executor, "a")).rejects.toThrow("already runs 3");
    const other = setup({ launched: launched });
    const own = setup({ launched: launched, ownCredentials: true });
    const machine = setup({ launched: launched, provider: "machine" });

    await run(other.executor, "other");
    for (const key of ["1", "2", "3", "4"]) {
      await run(own.executor, `own-${key}`);
      await run(machine.executor, `machine-${key}`);
    }

    expect(launched).toHaveLength(9);
  });
});

interface SetupOptions {
  held?: boolean;
  launched?: string[];
  ownCredentials?: boolean;
  persistent?: boolean;
  provider?: "cloudflare" | "machine";
  rows?: string[];
}

// An executor on a fresh account whose machines are faked; `rows` is what Convex mirrors.
function setup(options: SetupOptions = {}): {
  executor: SandboxExecutor;
  finish: () => void;
  launched: string[];
  list: Mock<typeof instances.listRunningSandboxKeys>;
  rows: Set<string>;
} {
  const rows = new Set(options.rows);
  const launched = options.launched ?? [];
  const gate = Promise.withResolvers<void>();
  if (!options.held) gate.resolve();
  const accountId = `account_${(nextAccount += 1)}`;
  const provider = options.provider ?? "cloudflare";
  const persistent = options.persistent ?? true;
  const executorClass =
    provider === "machine" ? MachineSandboxExecutor : CloudflareSandboxExecutor;
  const list = spyOn(instances, "listRunningSandboxKeys").mockImplementation(
    async (): Promise<string[]> => [...rows],
  );
  spies.push(
    list as never,
    spyOn(planLimits, "assertSandboxBudget").mockResolvedValue() as never,
    spyOn(executorClass.prototype, "run").mockImplementation(
      async (request: SandboxRunRequest): Promise<SandboxRunResult> => {
        launched.push(request.namespace ?? "one-call");
        await gate.promise;
        if (persistent && request.namespace) rows.add(request.namespace);

        return { ok: true } as SandboxRunResult;
      },
    ) as never,
  );
  const config = {
    provider: provider,
    persistent: persistent,
    controlPlane: {
      accountId: accountId,
      name: "box",
      specs: { vcpu: 1, memoryMb: 1024 },
      ...(options.ownCredentials ? { ownCredentials: true } : {}),
    },
  } as SandboxExecutorConfig;

  return {
    executor: createSandboxExecutor(config),
    finish: gate.resolve,
    launched: launched,
    list: list,
    rows: rows,
  };
}

function run(
  executor: SandboxExecutor,
  namespace?: string,
): Promise<SandboxRunResult> {
  return executor.run({
    code: "true",
    timeoutSeconds: 1,
    outputLimitBytes: 1,
    ...(namespace ? { namespace: namespace } : {}),
  });
}
