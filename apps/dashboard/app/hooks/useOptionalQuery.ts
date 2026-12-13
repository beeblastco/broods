"use client";

import { useConvex } from "convex/react";
import type {
  FunctionArgs,
  FunctionReference,
  FunctionReturnType,
} from "convex/server";
import { useCallback, useMemo, useSyncExternalStore } from "react";

const unsubscribed = (): void => {};
const nothing = (): undefined => undefined;

/**
 * `useQuery` for data a page can do without: a failed query reads as still loading instead of
 * throwing. A dashboard deployed ahead of its backend asks for functions that are not there yet.
 */
export function useOptionalQuery<Query extends FunctionReference<"query">>(
  query: Query,
  args: FunctionArgs<Query> | "skip",
): FunctionReturnType<Query> | undefined {
  const convex = useConvex();
  const key = args === "skip" ? null : JSON.stringify(args);
  const watch = useMemo(
    () =>
      key === null
        ? null
        : convex.watchQuery(query, JSON.parse(key) as FunctionArgs<Query>),
    [convex, query, key],
  );
  const subscribe = useCallback(
    (onChange: () => void) => watch?.onUpdate(onChange) ?? unsubscribed,
    [watch],
  );
  const read = useCallback((): FunctionReturnType<Query> | undefined => {
    try {
      return watch?.localQueryResult();
    } catch {
      return undefined;
    }
  }, [watch]);

  return useSyncExternalStore(subscribe, read, nothing);
}
