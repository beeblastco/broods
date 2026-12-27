import type { TestConvex } from "convex-test";
import { vi, type Mock } from "vitest";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type schema from "../schema";

/** Stands in for core's admin `DELETE /v1/accounts/:id`: drains the rows, as core does last. */
export function stubCoreAccountDelete(
  t: TestConvex<typeof schema>,
): Mock<(url: string, init: RequestInit) => Promise<Response>> {
  const core = vi.fn(
    async (url: string, init: RequestInit): Promise<Response> => {
      const { Authorization } = init.headers as Record<string, string>;
      if (init.method !== "DELETE" || Authorization !== "Bearer secret") {
        return new Response("Unauthorized", { status: 401 });
      }
      const accountId = url.slice(url.lastIndexOf("/") + 1) as Id<"accounts">;
      let done = false;
      while (!done) {
        done = await t.mutation(internal.account.accounts.removeBatch, {
          accountId: accountId,
        });
      }

      return new Response(null, { status: 200 });
    },
  );
  vi.stubEnv("BROODS_ACCOUNT_MANAGE_URL", "https://core.test");
  vi.stubEnv("ADMIN_ACCOUNT_SECRET", "secret");
  vi.stubGlobal("fetch", core);

  return core;
}
