// Field names Convex refuses: a leading `$` (tool inputs like `{"$startsWith": ...}`), a character
// outside printable ASCII, or more than 1,024 characters.
const REFUSED_KEY = /^\$|[^\x20-\x7e]|^[\s\S]{1025}/;
// What makes escapedKeys rename an object: refused names, and `~` names so a `~` key is ours.
const ESCAPED_KEY = /^[$~]|[^\x20-\x7e]|^[\s\S]{1025}/;
const NAMES = "~";

// An object holding a key Convex refuses, or a `~` key, is stored as
// `{"~": "<JSON of its keys>", "~0": value0, ...}`. Values keep their depth and stay as they are.
export function escapedKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map(escapedKeys) as T;
  if (!storedByField(value)) return value;
  const entries = Object.entries(value).filter(
    ([, item]) => item !== undefined,
  );
  const renamed = entries.some(([key]) => ESCAPED_KEY.test(key));

  return Object.fromEntries([
    ...(renamed ? [[NAMES, JSON.stringify(entries.map(([key]) => key))]] : []),
    ...entries.map(([key, item], index) => [
      renamed ? `~${index}` : key,
      escapedKeys(item),
    ]),
  ]) as T;
}

export function holdsRefusedKey(value: unknown): boolean {
  return holdsKey(value, REFUSED_KEY);
}

// Undoes escapedKeys. An object not in its exact shape keeps its keys.
export function restoredKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map(restoredKeys) as T;
  if (!storedByField(value)) return value;
  const names = escapedNames(value);
  const entries = names
    ? names.map((name, index) => [name, Reflect.get(value, `~${index}`)])
    : Object.entries(value);

  return Object.fromEntries(
    entries.map(([key, item]) => [key, restoredKeys(item)]),
  ) as T;
}

// For a field read without a flag: escaped when it holds a refused or `~` key, so a stored `~`
// key is always escapedKeys'. Each writer calls it once; readers call restoredKeys.
export function storableValue<T>(value: T): T {
  return holdsKey(value, ESCAPED_KEY) ? escapedKeys(value) : value;
}

function escapedNames(value: object): string[] | undefined {
  const stored: unknown = Reflect.get(value, NAMES);
  if (typeof stored !== "string") return undefined;
  let names: unknown;
  try {
    names = JSON.parse(stored);
  } catch {
    return undefined;
  }
  if (
    !Array.isArray(names) ||
    !names.every((name: unknown): name is string => typeof name === "string")
  ) {
    return undefined;
  }

  return Object.keys(value).length === names.length + 1 &&
    names.every((_, index) => Object.hasOwn(value, `~${index}`))
    ? names
    : undefined;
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
