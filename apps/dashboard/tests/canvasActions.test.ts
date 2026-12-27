import { describe, expect, test } from "bun:test";
import { canvasRefusal } from "../app/lib/canvasActions";

describe("canvasRefusal", () => {
  test("names the role first, and calls no loading owner a member", () => {
    expect(canvasRefusal("member", true)).toStartWith("Members read");
    expect(canvasRefusal(null, true)).toStartWith("Your role is still loading");
    expect(canvasRefusal("owner", true)).toStartWith("A past deploy");
    expect(canvasRefusal("owner", false)).toBeNull();
  });
});
