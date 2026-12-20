import { describe, expect, test } from "bun:test";
import { sandboxHoldsWorkspace } from "../../../../packages/convex/model/sandboxProviders.ts";

const HOLDS: Record<string, boolean> = {
  machine: true,
  sandbox: true,
  daytona: true,
  vercel: true,
  worker: true,
  lambda: true,
  e2b: false,
  cloudflare: false,
  custom: false,
  unknown: false,
};

describe("sandboxHoldsWorkspace", (): void => {
  test.each(Object.entries(HOLDS))("%s", (provider, holds): void => {
    expect(sandboxHoldsWorkspace({ provider: provider })).toBe(holds);
  });
});
