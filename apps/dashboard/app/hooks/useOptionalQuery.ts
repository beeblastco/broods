"use client";

import { useQuery_experimental } from "convex/react";
import type {
  FunctionArgs,
  FunctionReference,
  FunctionReturnType,
} from "convex/server";

// A dashboard ahead of its backend can render without these optional readings.
export function useOptionalQuery<Query extends FunctionReference<"query">>(
  query: Query,
  args: FunctionArgs<Query> | "skip",
): FunctionReturnType<Query> | undefined {
  const result = useQuery_experimental({ query: query, args: args });

  return result.status === "success" ? result.data : undefined;
}
