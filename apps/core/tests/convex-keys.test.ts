import { describe, expect, it } from "bun:test";
import {
  convexToJson,
  getConvexSize,
  jsonToConvex,
  type Value,
} from "convex/values";
import {
  escapedKeys,
  fitsConvex,
  restoredKeys,
  storableValue,
} from "../src/shared/convex/keys.ts";

describe("Convex key escape", () => {
  it.each([
    ["a leading $", { filters: { $startsWith: "docs/" } }],
    [
      "a key that grows past 1,024 characters",
      { [`$${" ".repeat(1_023)}`]: 1 },
    ],
    ["a key over 1,024 characters", { ["k".repeat(1_100)]: 1 }],
    [
      "a lone surrogate beside U+FFFD",
      { [String.fromCharCode(0xd800)]: 1, "�": 2 },
    ],
    ["`~` keys beside a refused key", { "~": 1, "~0": 2, $eq: 3, tag: 4 }],
    ["an object already in the escaped shape", { "~": '["a"]', "~0": 1 }],
    [
      "the escaped shape once undefined fields drop",
      { $eq: 1, other: { "~": '["x"]', "~0": 1, missing: undefined } },
    ],
    [
      "nested refused keys",
      { $and: [{ a: { $or: [{ $eq: { $in: [1, { $gt: 2 }] } }] } }] },
    ],
  ])("stores %s and restores it exactly", (_, value) => {
    const stored = storableValue(value);
    const wire = jsonToConvex(convexToJson(stored as Value));

    expect(JSON.stringify(restoredKeys(wire))).toBe(JSON.stringify(value));
    expect(depthOf(stored)).toBe(depthOf(value));
    expect(strings(stored).every((text) => text.isWellFormed())).toBe(true);
  });

  it.each([
    ["a row written before escaping", { tag: 1, "~tag": 2, "~%24eq": 3 }],
    ["round 5's pairs", { "~": [["$eq", 1]] }],
    ["malformed pairs", { "~": [null] }],
    ["names that are not JSON", { "~": "[", "~0": 1 }],
    ["names that are not strings", { "~": "[1]", "~0": 1 }],
    ["a missing value", { "~": '["a","b"]', "~0": 1 }],
    ["an extra field", { "~": '["a"]', "~0": 1, b: 2 }],
    ["repeated names", { "~": '["a","a"]', "~0": 1, "~1": 2 }],
  ])("reads %s as it is", (_, value) => {
    expect(restoredKeys(value)).toEqual(value);
  });

  it("stores `~` keys Convex accepts as they are, so a full object stays within its fields", () => {
    const value = Object.fromEntries(
      Array.from({ length: 1_024 }, (_, index) => [`~${index}`, index]),
    );

    expect(storableValue(value)).toBe(value);
  });

  it.each([
    ["plain values", { a: [1, "é", null, true, { b: "x".repeat(600) }] }],
    ["refused keys", { $and: [{ fé: { $in: [1, 2] } }], tag: "t" }],
    ["the escaped shape", { other: { "~": '["x"]', "~0": 1 }, $eq: 1 }],
    ["undefined fields", { $eq: 1, gone: undefined, kept: [2] }],
  ])("measures %s as Convex counts what is stored", (_, value) => {
    for (const escaped of [false, true]) {
      const size = getConvexSize(
        (escaped ? escapedKeys(value) : value) as Value,
      );

      expect(fitsConvex(value, 1, size, escaped)).toBe(true);
      expect(fitsConvex(value, 1, size - 1, escaped)).toBe(false);
    }
  });

  it("counts the name list as a field of an escaped object", () => {
    const value = Object.fromEntries(
      Array.from({ length: 1_024 }, (_, index) => [`$${index}`, index]),
    );

    expect(fitsConvex(value, 1, Infinity, false)).toBe(true);
    expect(fitsConvex(value, 1, Infinity, true)).toBe(false);
  });
});

function depthOf(value: unknown): number {
  if (typeof value !== "object" || value === null) return 0;
  const items = Array.isArray(value) ? value : Object.values(value);

  return 1 + Math.max(0, ...items.map(depthOf));
}

// Every key and string value, which Convex needs as well-formed Unicode.
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  if (Array.isArray(value)) return value.flatMap(strings);

  return Object.entries(value).flatMap(([key, item]) => [
    key,
    ...strings(item),
  ]);
}
