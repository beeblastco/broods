// Field names Convex refuses: a leading `$` (tool inputs like `{"$startsWith": ...}`), a character
// outside printable ASCII, or more than 1,024 characters.
const REFUSED_KEY = /^\$|[^\x20-\x7e]|^[\s\S]{1025}/;
const NAMES = "~";

// An object holding a key Convex refuses is stored as `{"~": "<JSON of its keys>", "~0": value0,
// ...}`, and so is one already in that shape, so restoredKeys undoes exactly this.
export function escapedKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map(escapedKeys) as T;
  if (!storedByField(value)) return value;
  const entries = Object.entries(value).filter(
    ([, item]) => item !== undefined,
  );
  const renamed =
    entries.some(([key]) => REFUSED_KEY.test(key)) ||
    escapedNames(value) !== undefined;

  return Object.fromEntries([
    ...(renamed ? [[NAMES, JSON.stringify(entries.map(([key]) => key))]] : []),
    ...entries.map(([key, item], index) => [
      renamed ? `~${index}` : key,
      escapedKeys(item),
    ]),
  ]) as T;
}

// Whether a value nested from level `depth` fits `limit` bytes as Convex counts them (a number is
// 9, a field its name plus one) and Convex's shape. `escaped` measures it as escapedKeys stores it.
export function fitsConvex(
  value: unknown,
  depth: number,
  limit: number,
  escaped: boolean,
): boolean {
  let bytes = 0;
  const pending: [unknown, number][] = [[value, depth]];
  for (let next = pending.pop(); next && bytes <= limit; next = pending.pop()) {
    const [item, level] = next;
    if (typeof item === "string") bytes += 2 + Buffer.byteLength(item);
    else if (typeof item === "number") bytes += 9;
    else if (typeof item === "boolean" || item === null) bytes += 1;
    else if (Array.isArray(item)) {
      if (level > 16 || item.length > 8192) return false;
      bytes += 2;
      for (const child of item) pending.push([child, level + 1]);
    } else if (storedByField(item)) {
      const keys: string[] = [];
      for (const key in item) {
        const child: unknown = Reflect.get(item, key);
        if (child === undefined) continue;
        keys.push(key);
        pending.push([child, level + 1]);
      }
      const renamed =
        escaped &&
        (keys.some((key) => REFUSED_KEY.test(key)) ||
          escapedNames(item) !== undefined);
      let names = keys;
      bytes += 2;
      if (renamed) {
        names = [NAMES, ...keys.map((_, index) => `~${index}`)];
        bytes += 2 + Buffer.byteLength(JSON.stringify(keys));
      }
      if (level > 16 || names.length > 1024) return false;
      for (const name of names) bytes += 1 + Buffer.byteLength(name);
    }
  }

  return bytes <= limit;
}

export function holdsRefusedKey(value: unknown): boolean {
  return holdsEscape(value, false);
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

// The top-level fields of a stored value as restoredKeys reads them, their values left as stored.
export function restoredRoot(value: unknown): unknown {
  if (!storedByField(value)) return value;
  let root: object = value;
  for (let names = escapedNames(root); names; names = escapedNames(root)) {
    const stored = root;
    root = Object.fromEntries(
      names.map((name, index) => [name, Reflect.get(stored, `~${index}`)]),
    );
  }

  return root;
}

// For a field read without a flag: escaped when it holds a refused key or an object already in
// the escaped shape. Each writer calls it once; readers call restoredKeys.
export function storableValue<T>(value: T): T {
  return holdsEscape(value, true) ? escapedKeys(value) : value;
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

  const defined = Object.values(value).filter((field) => field !== undefined);

  return defined.length === names.length + 1 &&
    new Set(names).size === names.length &&
    names.every((_, index) => Reflect.get(value, `~${index}`) !== undefined)
    ? names
    : undefined;
}

// A `for...in` walk: `Object.entries` costs about 4x more on a large tool result. A field set to
// `undefined` is dropped by Convex, so its key is no reason. `named` also counts escaped shapes.
function holdsEscape(value: unknown, named: boolean): boolean {
  if (Array.isArray(value))
    return value.some((item) => holdsEscape(item, named));
  if (!storedByField(value)) return false;
  if (named && escapedNames(value)) return true;
  for (const key in value) {
    const item: unknown = Reflect.get(value, key);
    if (item === undefined) continue;
    if (REFUSED_KEY.test(key) || holdsEscape(item, named)) return true;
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
