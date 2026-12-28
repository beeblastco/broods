/// <reference types="vite/client" />

import { describe, expect, test } from "vitest";
import {
  mergeCanvasSandboxConfig,
  sandboxDisplayConfig,
} from "../model/sandboxDisplayConfig";

describe("sandboxDisplayConfig", () => {
  test("keeps the fields the canvas renders", () => {
    const display = sandboxDisplayConfig({
      image: "obscura",
      network: { mode: "allow-all" },
      permissionMode: "bypass",
      persistent: true,
      provider: "lambda",
      snapshot: "snap-1",
    });

    expect(display).toEqual({
      image: "obscura",
      network: { mode: "allow-all" },
      permissionMode: "bypass",
      persistent: true,
      provider: "lambda",
      snapshot: "snap-1",
    });
  });

  test("drops credentials and everything else", () => {
    const display = sandboxDisplayConfig({
      network: { mode: "allow-all" },
      envVars: { GH_TOKEN: "ghp_secret" },
      options: { apiKey: "sk-secret" },
      onCreate: ["gh auth setup-git"],
      timeout: 60,
    });

    expect(display).toEqual({ network: { mode: "allow-all" } });
  });

  test("absent and non-object configs collapse to an empty projection", () => {
    expect(sandboxDisplayConfig({})).toEqual({});
    expect(sandboxDisplayConfig(undefined)).toEqual({});
    expect(sandboxDisplayConfig("allow-all")).toEqual({});
    expect(sandboxDisplayConfig([{ network: { mode: "allow-all" } }])).toEqual(
      {},
    );
  });
});

describe("mergeCanvasSandboxConfig", () => {
  const stored = {
    provider: "lambda",
    fallbackProvider: "daytona",
    snapshot: "snap-1",
    timeout: 60,
  };

  test("clears a shown field the card no longer sends", () => {
    expect(mergeCanvasSandboxConfig(stored, { provider: "lambda" })).toEqual({
      provider: "lambda",
      fallbackProvider: "daytona",
      timeout: 60,
    });
  });

  test("drops the fallback an image or a reserved sandbox cannot have", () => {
    for (const field of [{ image: "obscura" }, { persistent: true }]) {
      const sent = { provider: "lambda", ...field };

      expect(mergeCanvasSandboxConfig(stored, sent)).toEqual({
        ...sent,
        timeout: 60,
      });
    }
  });
});
