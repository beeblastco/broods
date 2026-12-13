import { createApi } from "@convex-dev/better-auth";
import schema from "./schema";

// The SSO plugin pulls in node:crypto, which this V8 component cannot load; Broods writes
// provider rows itself, so the adapter needs only the core tables' rules.
export const {
  create,
  findOne,
  findMany,
  updateOne,
  updateMany,
  deleteOne,
  deleteMany,
  consumeOne,
  incrementOne,
} = createApi(schema, () => ({}));
