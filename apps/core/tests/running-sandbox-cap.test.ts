import { afterEach, expect, it, spyOn } from "bun:test";
import { runtime } from "../src/shared/convex/runtime.ts";
import { createSandboxExecutor } from "../src/harness/sandbox/index.ts";
import { E2BSandboxExecutor } from "../src/harness/sandbox/e2b-executor.ts";
import { HttpSandboxExecutor } from "../src/harness/sandbox/http-executor.ts";
import type { SandboxRunResult } from "../src/harness/sandbox/types.ts";
import type { SandboxControlPlane } from "../src/shared/sandbox-sizes.ts";

const REFUSAL =
  "This account already runs 1 sandboxes, the most this deployment allows; suspend or terminate one first";
const OK: SandboxRunResult = {
  ok: true,
  runtime: "bash",
  exitCode: 0,
  stdout: "",
  stderr: "",
  durationMs: 1,
  provider: "e2b",
};
const CONTROL_PLANE: SandboxControlPlane = {
  accountId: "acct_cap",
  name: "box",
  specs: { vcpu: 1, memoryMb: 1024 },
  ownCredentials: true,
};
const restores: (() => void)[] = [];
const asked: unknown[] = [];

afterEach((): void => {
  for (const restore of restores.splice(0)) restore();
  asked.length = 0;
});

function stubCap(refusal: string | null): void {
  const query = spyOn(runtime, "query").mockImplementation((async (
    name: string,
    args: unknown,
  ): Promise<number | string | null> => {
    asked.push({ name: name, args: args });

    return name === "runningSandboxCapSetting" ? 1 : refusal;
  }) as typeof runtime.query);
  restores.push((): void => query.mockRestore());
}

it("refuses a launch past the running-sandbox cap before the provider makes a machine", async () => {
  stubCap(REFUSAL);
  const launched = spyOn(E2BSandboxExecutor.prototype, "run").mockResolvedValue(
    OK,
  );
  restores.push((): void => launched.mockRestore());

  const refused = await createSandboxExecutor({
    provider: "e2b",
    controlPlane: CONTROL_PLANE,
  })
    .run({
      code: "true",
      reservationKey: "key-1",
      timeoutSeconds: 10,
      outputLimitBytes: 1024,
    })
    .catch((error: unknown): string => String(error));

  expect(refused).toContain("the most this deployment allows");
  expect(launched).not.toHaveBeenCalled();
  expect(asked).toContainEqual({
    name: "runningSandboxCapCheck",
    args: { accountId: "acct_cap", reservationKey: "key-1" },
  });
});

it("never asks for a custom server, which is no machine", async () => {
  stubCap(REFUSAL);
  const ran = spyOn(HttpSandboxExecutor.prototype, "run").mockResolvedValue(OK);
  restores.push((): void => ran.mockRestore());

  await createSandboxExecutor({
    provider: "custom",
    controlPlane: CONTROL_PLANE,
  }).run({ code: "true", timeoutSeconds: 10, outputLimitBytes: 1024 });

  expect(ran).toHaveBeenCalledTimes(1);
  expect(asked).toEqual([]);
});
