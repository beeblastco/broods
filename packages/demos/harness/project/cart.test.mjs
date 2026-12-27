import assert from "node:assert/strict";
import { test } from "node:test";
import { total } from "./cart.mjs";

await test("total counts every unit of an item", () => {
  const items = [
    { price: 5, quantity: 2 },
    { price: 3, quantity: 1 },
  ];

  assert.equal(total(items), 13);
});
