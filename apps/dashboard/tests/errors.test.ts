import { describe, expect, test } from "bun:test";
import { ClientError } from "@broods/convex/model/clientError";
import { toErrorMessage } from "../app/lib/errors";

describe("toErrorMessage", () => {
  test("shows only the sentence a Convex function threw", () => {
    const wrapped = new Error(
      [
        "[CONVEX M(agent/policies:create)] [Request ID: 5f1c] Server Error",
        'Uncaught Error: A policy named "a: b" already exists in this stage.',
        "    at handler (../convex/agent/policies.ts:76:6)",
        "",
        "  Called by client",
      ].join("\n"),
    );

    expect(toErrorMessage(wrapped)).toBe(
      'A policy named "a: b" already exists in this stage.',
    );
  });

  test("keeps a redacted error's request id, and every other message", () => {
    const redacted =
      "[CONVEX M(agent/policies:create)] [Request ID: 5f1c] Server Error\n  Called by client";

    expect(toErrorMessage(new Error(redacted))).toBe(redacted);
    expect(toErrorMessage(new Error("Failed to fetch"))).toBe(
      "Failed to fetch",
    );
    expect(toErrorMessage(new ClientError("Name is taken.", "conflict"))).toBe(
      "Name is taken.",
    );
  });
});
