import type { TestConvex } from "convex-test";
import type { Id } from "../_generated/dataModel";
import type schema from "../schema";

export async function seedOwnerAccount(
  t: TestConvex<typeof schema>,
  secretHash: string,
  ownerAuthId: string,
): Promise<Id<"accounts">> {
  return await t.run(async (ctx) => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "beeblast",
      slug: "beeblast",
      ownerAuthId: ownerAuthId,
      plan: "free",
      createdAt: now,
    });
    const userId = await ctx.db.insert("users", {
      authId: ownerAuthId,
      email: "owner@example.com",
      name: "Owner",
      plan: "free",
    });
    await ctx.db.insert("orgMembers", {
      orgId: orgId,
      userId: userId,
      role: "owner",
      createdAt: now,
    });

    return await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "beeblast-dev",
      secretHash: secretHash,
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
  });
}
