import { expect, test } from "vitest";
import type { Id } from "../_generated/dataModel";
import {
  APPLY_SANDBOX_NAME,
  isProjectSandboxInstance,
} from "../model/platformSandboxes";

const CONFIG_ID = "config-1" as Id<"sandboxConfigs">;

test("the Sandboxes list keeps the stage's own rows and drops Apply's compile sandbox", () => {
  expect(isProjectSandboxInstance({ name: APPLY_SANDBOX_NAME })).toBe(false);
  expect(
    isProjectSandboxInstance({
      name: APPLY_SANDBOX_NAME,
      sandboxConfigId: CONFIG_ID,
    }),
  ).toBe(true);
  expect(
    isProjectSandboxInstance({
      name: "internal-sandbox",
      sandboxConfigId: CONFIG_ID,
    }),
  ).toBe(true);
  expect(isProjectSandboxInstance({ name: "internal-sandbox" })).toBe(true);
});
