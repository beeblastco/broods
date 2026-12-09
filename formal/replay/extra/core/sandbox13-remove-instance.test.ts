import { afterEach, describe, expect, mock, test } from "bun:test";
import type { getFunctionName as NameOf } from "convex/server";

process.env.CONVEX_URL = "https://convex.test";
process.env.CONVEX_DEPLOY_KEY = "prod:test|key";

const CLIENT_PATH = import.meta
  .resolve("../../../../apps/core/src/shared/convex/client.ts");
const realClient = await import(CLIENT_PATH);
const { getFunctionName } = (await import(
  Bun.resolveSync("convex/server", `${import.meta.dir}/../../../../apps/core`)
)) as { getFunctionName: typeof NameOf };
const adminMutation = mock(
  async (..._args: unknown[]): Promise<unknown> => true,
);
await mock.module(CLIENT_PATH, () => ({
  ...realClient,
  adminMutation: adminMutation,
}));

// Lazy so the module mock above is in place first.
const instances =
  await import("../../../../apps/core/src/shared/convex/sandbox-instances.ts");

afterEach((): void => {
  adminMutation.mockReset();
});

describe("removeSandboxInstance retries", () => {
  test("a lost remove is sent again and stops at the first success", async (): Promise<void> => {
    adminMutation
      .mockRejectedValueOnce(new Error("blip"))
      .mockResolvedValueOnce(true);
    await instances.removeSandboxInstance("acct_1", "key_1", "ext_1");
    expect(adminMutation).toHaveBeenCalledTimes(2);
    // Convex function references are proxies that compare equal, so match on the name.
    const [reference, ...rest] = adminMutation.mock.lastCall ?? [];
    expect(getFunctionName(reference as Parameters<typeof NameOf>[0])).toBe(
      "sandbox/instances:remove",
    );
    expect(rest).toEqual([
      { accountId: "acct_1", reservationKey: "key_1", externalId: "ext_1" },
      { skipQueue: true },
    ]);
  });

  test("three failures are logged, not thrown", async (): Promise<void> => {
    adminMutation.mockRejectedValue(new Error("down"));
    await instances.removeSandboxInstance("acct_1", "key_2");
    expect(adminMutation).toHaveBeenCalledTimes(3);
  });
});
