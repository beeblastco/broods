"use client";

import { useConvex } from "convex/react";
import {
  getFunctionName,
  makeFunctionReference,
  type FunctionArgs,
  type FunctionReference,
  type FunctionReturnType,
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
  // `api.a.b` is a new object on every read, so the subscription is keyed by its name.
  const name = getFunctionName(query);
  const watch = useMemo(
    () =>
      key === null
        ? null
        : convex.watchQuery<
            FunctionReference<
              "query",
              "public",
              FunctionArgs<Query>,
              FunctionReturnType<Query>
            >
          >(
            makeFunctionReference(name),
            JSON.parse(key) as FunctionArgs<Query>,
          ),
    [convex, name, key],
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
