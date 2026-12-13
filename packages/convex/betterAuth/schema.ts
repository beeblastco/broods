import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

// Better Auth's core tables plus the SSO plugin's `ssoProvider`, in the shape its Convex
// adapter writes. Field names are Better Auth's; change them only through its options.
export const tables = {
  user: defineTable({
    name: v.string(),
    email: v.string(),
    emailVerified: v.boolean(),
    image: v.optional(v.union(v.null(), v.string())),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("email_name", ["email", "name"])
    .index("name", ["name"]),
  session: defineTable({
    expiresAt: v.number(),
    token: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
    ipAddress: v.optional(v.union(v.null(), v.string())),
    userAgent: v.optional(v.union(v.null(), v.string())),
    userId: v.string(),
  })
    .index("expiresAt", ["expiresAt"])
    .index("expiresAt_userId", ["expiresAt", "userId"])
    .index("token", ["token"])
    .index("userId", ["userId"]),
  account: defineTable({
    accountId: v.string(),
    providerId: v.string(),
    userId: v.string(),
    accessToken: v.optional(v.union(v.null(), v.string())),
    refreshToken: v.optional(v.union(v.null(), v.string())),
    idToken: v.optional(v.union(v.null(), v.string())),
    accessTokenExpiresAt: v.optional(v.union(v.null(), v.number())),
    refreshTokenExpiresAt: v.optional(v.union(v.null(), v.number())),
    scope: v.optional(v.union(v.null(), v.string())),
    password: v.optional(v.union(v.null(), v.string())),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("accountId", ["accountId"])
    .index("accountId_providerId", ["accountId", "providerId"])
    .index("accountId_providerId_userId", ["accountId", "providerId", "userId"])
    .index("providerId_userId", ["providerId", "userId"])
    .index("userId", ["userId"]),
  verification: defineTable({
    identifier: v.string(),
    value: v.string(),
    expiresAt: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("expiresAt", ["expiresAt"])
    .index("identifier", ["identifier"]),
  ssoProvider: defineTable({
    issuer: v.string(),
    oidcConfig: v.optional(v.union(v.null(), v.string())),
    samlConfig: v.optional(v.union(v.null(), v.string())),
    userId: v.optional(v.union(v.null(), v.string())),
    providerId: v.string(),
    organizationId: v.optional(v.union(v.null(), v.string())),
    domain: v.string(),
    domainVerified: v.optional(v.union(v.null(), v.boolean())),
  })
    .index("providerId", ["providerId"])
    .index("organizationId", ["organizationId"])
    .index("domain", ["domain"]),
};

const schema = defineSchema(tables);

export default schema;
