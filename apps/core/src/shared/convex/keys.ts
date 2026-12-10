// Field names Convex refuses: a leading `$` (tool inputs like `{"$startsWith": ...}`), a character
// outside printable ASCII, or more than 1,024 characters.
const REFUSED_KEY = /^\$|[^\x20-\x7e]|^[\s\S]{1025}/;
// What escapedKeys moves into pairs: refused names, and `~` names so a `~` key marks pairs alone.
const PAIRED_KEY = /^[$~]|[^\x20-\x7e]|^[\s\S]{1025}/;
const PAIRS = "~";

// An object holding a key Convex refuses, or a `~` key, is stored as `{"~": [[key, value], ...]}`:
// keys become strings, which Convex stores as they are. Values stay as they are.
export function escapedKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map(escapedKeys) as T;
  if (!storedByField(value)) return value;
  const entries = Object.entries(value).filter(
    ([, item]) => item !== undefined,
  );
  const escaped = entries.map(([key, item]) => [key, escapedKeys(item)]);

  return (
    entries.some(([key]) => PAIRED_KEY.test(key))
      ? { [PAIRS]: escaped }
      : Object.fromEntries(escaped)
  ) as T;
}

export function holdsRefusedKey(value: unknown): boolean {
  return holdsKey(value, REFUSED_KEY);
}

// Undoes escapedKeys: only an object whose one key is `~` holding pairs changes.
export function restoredKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map(restoredKeys) as T;
  if (!storedByField(value)) return value;
  const pairs: unknown = Reflect.get(value, PAIRS);
  if (Object.keys(value).length === 1 && Array.isArray(pairs)) {
    return Object.fromEntries(
      pairs.map(([key, item]: [string, unknown]) => [key, restoredKeys(item)]),
    ) as T;
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, restoredKeys(item)]),
  ) as T;
}

// For a field read without a flag: escaped when it holds a refused or `~` key, so a stored `~`
// key always marks pairs. Each writer calls it once; readers call restoredKeys.
export function storableValue<T>(value: T): T {
  return holdsKey(value, PAIRED_KEY) ? escapedKeys(value) : value;
}

// A `for...in` walk: `Object.entries` costs about 4x more on a large tool result. A field set to
// `undefined` is dropped by Convex, so its key is no reason.
function holdsKey(value: unknown, pattern: RegExp): boolean {
  if (Array.isArray(value))
    return value.some((item) => holdsKey(item, pattern));
  if (!storedByField(value)) return false;
  for (const key in value) {
    const item: unknown = Reflect.get(value, key);
    if (item === undefined) continue;
    if (pattern.test(key) || holdsKey(item, pattern)) return true;
  }

  return false;
}

// What Convex stores field by field: an object whose constructor is `Object`, as Convex checks it.
function storedByField(value: unknown): value is object {
  if (typeof value !== "object" || value === null) return false;
  const prototype: { constructor?: { name?: string } } | null =
    Object.getPrototypeOf(value);

  return prototype === null || prototype.constructor?.name === "Object";
}
