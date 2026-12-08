import { expect, test } from "bun:test";
import { parseReturnTo } from "../app/lib/authConfig";

test("a return path that resolves to another origin is refused", () => {
  for (const value of [
    "//evil.com",
    "/\\evil.com",
    "/.//evil.com",
    "/%2e//evil.com",
    "/a/..//evil.com",
    "https://evil.com",
  ]) {
    expect(parseReturnTo(value)).toBeNull();
  }
});

test("an in-app return path keeps its query and hash", () => {
  expect(parseReturnTo("/p1/canvas?node=a#x")).toBe("/p1/canvas?node=a#x");
  expect(parseReturnTo("/a/../settings/org")).toBe("/settings/org");
});
