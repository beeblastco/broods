/** A chunk loader that keeps what it loaded, so a render can read it without awaiting. */
export interface Chunk<T> {
  (): Promise<T>;
  loaded?: T;
}

/** Wraps a dynamic import so repeat calls share one load; a failed load is tried again. */
export function chunk<T>(load: () => Promise<T>): Chunk<T> {
  let pending: Promise<T> | undefined;
  const cached: Chunk<T> = (): Promise<T> => {
    pending ??= load().then(
      (value): T => {
        cached.loaded = value;

        return value;
      },
      (error: unknown): never => {
        pending = undefined;
        throw error;
      },
    );

    return pending;
  };

  return cached;
}
