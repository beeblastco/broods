import { afterEach, expect, it, spyOn } from "bun:test";
import { ConvexHttpClient } from "convex/browser";
import { getStorage } from "../src/shared/storage.ts";

const savedEnv = { ...process.env };

afterEach((): void => {
  process.env = { ...savedEnv };
});

// Convex sends `memberPolicies` only below admin, so an empty list is still a member.
it.each([
  ["an owner", { observed: false }, { admin: true, readOnly: false }],
  [
    "a member with no policies",
    { memberPolicies: [], observed: false },
    { admin: false, readOnly: false },
  ],
  [
    "a lent login that read logs",
    { observed: true },
    { admin: true, readOnly: true },
  ],
])(
  "getByLogin reads the access of %s",
  async (_who, login, access): Promise<void> => {
    process.env.CONVEX_URL = "https://convex.example.com";
    process.env.CONVEX_DEPLOY_KEY = "dev:test|key";
    const mutation = spyOn(
      ConvexHttpClient.prototype,
      "mutation",
    ).mockResolvedValue({
      ...login,
      account: {
        _id: "acct_1",
        createdAt: 1,
        secretHash: "hash",
        status: "active",
        updatedAt: 1,
        username: "acme",
      },
      authId: "user_1",
      lentToAgent: login.observed,
    });

    try {
      expect(await getStorage().accounts.getByLogin("hash")).toMatchObject({
        ...access,
        account: { accountId: "acct_1" },
        authId: "user_1",
      });
    } finally {
      mutation.mockRestore();
    }
  },
);
