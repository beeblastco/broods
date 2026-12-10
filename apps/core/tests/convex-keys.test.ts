import { describe, expect, it } from "bun:test";
import { convexToJson, jsonToConvex, type Value } from "convex/values";
import { restoredKeys, storableValue } from "../src/shared/convex/keys.ts";

describe("Convex key escape", () => {
  it.each([
    ["a leading $", { filters: { $startsWith: "docs/" } }],
    ["a key that grows past 1,024 characters", { [`$${" ".repeat(341)}`]: 1 }],
    ["a key over 1,024 characters", { ["k".repeat(1_100)]: 1 }],
    ["a lone surrogate beside U+FFFD", { "\ud800": 1, "�": 2 }],
    ["`~` keys beside a refused key", { "~": 1, "~tag": 2, $eq: 3, tag: 4 }],
  ])("stores %s and restores it exactly", (_, value) => {
    const stored = jsonToConvex(convexToJson(storableValue(value) as Value));

    expect(restoredKeys(stored)).toEqual(value);
  });

  it("reads a row written before escaping as it is", () => {
    const legacy = { tag: 1, "~tag": 2, "~%24eq": 3 };

    expect(restoredKeys(legacy)).toEqual(legacy);
  });
});
