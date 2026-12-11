"use client";

import type { Chunk } from "@/app/lib/chunk";
import { useSyncExternalStore, type ComponentType } from "react";

class ChunkFailure {
  readonly error: unknown;

  constructor(error: unknown) {
    this.error = error;
  }
}

/**
 * Renders a chunked component with no Suspense: a chunk already in renders in the same commit.
 * React.lazy shows its fallback first, then holds the content back for up to 300 ms.
 */
export function lazyComponent<P extends object>(
  load: Chunk<ComponentType<P>>,
  Loading: ComponentType,
  Failed?: ComponentType<P>,
): ComponentType<P> {
  let failure: ChunkFailure | undefined;
  const subscribe = (notify: () => void): (() => void) => {
    let live = true;
    load().then(
      () => {
        if (live) notify();
      },
      (error: unknown) => {
        failure = new ChunkFailure(error);
        if (live) notify();
      },
    );

    return () => {
      live = false;
    };
  };
  const read = (): ComponentType<P> | ChunkFailure | undefined =>
    load.loaded ?? failure;

  return function LazyComponent(props: P): React.JSX.Element {
    const Loaded = useSyncExternalStore(subscribe, read, () => undefined);
    if (Loaded === undefined) return <Loading />;
    if (!(Loaded instanceof ChunkFailure)) return <Loaded {...props} />;
    // No `Failed`: the nearest error boundary takes it, as it does for React.lazy.
    if (Failed === undefined) throw Loaded.error;

    return <Failed {...props} />;
  };
}
