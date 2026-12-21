import { afterEach, expect, it, mock, spyOn } from "bun:test";
import { resolveCliLoginAuth } from "../src/shared/cli-login.ts";
import { resetConvexClientForTests } from "../src/shared/convex/client.ts";
import { getStorage } from "../src/shared/storage.ts";
import type { AccountRecord } from "../src/shared/domain/accounts.ts";

const ACCOUNT: AccountRecord = {
  accountId: "acct_1",
  username: "acme",
  secretHash: "hash",
  status: "active",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};
const savedEnv = { ...process.env };

afterEach((): void => {
  mock.restore();
  process.env = { ...savedEnv };
  resetConvexClientForTests();
});

it.each(["GET", "PUT"])(
  "refuses a custom-role member's login on %s",
  async (method): Promise<void> => {
    const login = loginAnswers({ memberPolicies: [] });

    const auth = await resolveCliLoginAuth("Bearer bcli_member", method);

    expect(login).toHaveBeenCalledTimes(1);
    expect(auth).toBeInstanceOf(Response);
    expect((auth as Response).status).toBe(403);
  },
);

it("gives an owner's or admin's login the account", async (): Promise<void> => {
  loginAnswers({});

  expect(await resolveCliLoginAuth("Bearer bcli_admin", "PUT")).toEqual({
    kind: "account",
    account: ACCOUNT,
  });
});

function loginAnswers(extra: {
  memberPolicies?: [];
}): ReturnType<typeof spyOn> {
  process.env.CONVEX_URL = "https://convex.example.com";
  process.env.CONVEX_DEPLOY_KEY = "dev:test|key";
  resetConvexClientForTests();
  spyOn(getStorage().accounts, "getById").mockResolvedValue(ACCOUNT);

  return spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (): Promise<Response> =>
        Response.json({
          status: "success",
          value: {
            account: { _id: ACCOUNT.accountId },
            authId: "user_1",
            lentToAgent: false,
            observed: false,
            ...extra,
          },
        }),
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
}
