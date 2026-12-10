// Keys Convex refuses: a leading `$` (tool inputs like `{"$startsWith": ...}`) or a character
// outside printable ASCII. Escaped, it and any `~` key become `~` + encodeURIComponent(key).
const CONVEX_REFUSED_KEY = /^\$|[^\x20-\x7e]/;

// Walks what Convex stores field by field: arrays and objects whose constructor is `Object`, as
// Convex checks it. A field set to `undefined` is dropped by Convex, so its key is no reason.
// A `for...in` walk: `Object.entries` costs about 4x more on a large tool result.
export function holdsRefusedKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsRefusedKey);
  if (typeof value !== "object" || value === null) return false;
  const prototype: { constructor?: { name?: string } } | null =
    Object.getPrototypeOf(value);
  if (prototype !== null && prototype.constructor?.name !== "Object") {
    return false;
  }
  for (const key in value) {
    const item: unknown = Reflect.get(value, key);
    if (item === undefined) continue;
    if (CONVEX_REFUSED_KEY.test(key) || holdsRefusedKey(item)) return true;
  }

  return false;
}

// Escapes or restores keys in what holdsRefusedKey walks. Values stay as they are. A lone
// surrogate becomes U+FFFD, and a `~` key that is not a valid escape is kept on restore.
export function renamedKeys<T>(value: T, escape: boolean): T {
  if (Array.isArray(value)) {
    return value.map((item: unknown) => renamedKeys(item, escape)) as T;
  }
  if (typeof value !== "object" || value === null) return value;
  const prototype: { constructor?: { name?: string } } | null =
    Object.getPrototypeOf(value);
  if (prototype !== null && prototype.constructor?.name !== "Object") {
    return value;
  }
  const entries = Object.entries(value).map(([key, item]) => {
    let name = key;
    if (escape && (CONVEX_REFUSED_KEY.test(key) || key.startsWith("~"))) {
      name = `~${encodeURIComponent(key.toWellFormed())}`;
    }
    if (!escape && key.startsWith("~")) {
      try {
        name = decodeURIComponent(key.slice(1));
      } catch {
        name = key;
      }
    }

    return [name, renamedKeys(item, escape)];
  });

  return Object.fromEntries(entries) as T;
}
