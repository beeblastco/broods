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
  const open = { network: { mode: "allow-all" }, provider: "lambda" };
  const closed = { ...open, network: { mode: "deny-all" } };

  test("applies only what the card changed", () => {
    const stored = { ...closed, provider: "daytona", timeout: 60 };

    expect(
      mergeCanvasSandboxConfig(stored, open, {
        ...open,
        permissionMode: "bypass",
      }),
    ).toEqual({ ...stored, permissionMode: "bypass" });
  });

  test("removes a cleared field, and a hidden one sent as null", () => {
    const stored = { ...open, snapshot: "snap-1", timeout: 60 };
    const shown = { ...open, snapshot: "snap-1" };

    expect(mergeCanvasSandboxConfig(stored, shown, open)).toEqual({
      ...open,
      timeout: 60,
    });
    expect(
      mergeCanvasSandboxConfig(
        stored,
        { ...shown, timeout: 60 },
        { ...shown, timeout: null },
      ),
    ).toEqual(shown);
  });

  test("moves to another provider without the old one's options", () => {
    const stored = {
      ...open,
      envVars: { API_KEY: "kept" },
      options: { region: "eu-west-1" },
    };
    const sent = { ...open, provider: "daytona" };

    expect(mergeCanvasSandboxConfig(stored, open, sent)).toEqual({
      ...sent,
      envVars: stored.envVars,
    });
  });

  test("drops the hidden settings the new ones rule out, and no other", () => {
    const reserved = { ...open, persistent: true };
    const cases = [
      { hidden: { fallbackProvider: "daytona" }, from: open, to: reserved },
      { hidden: { fallbackProvider: "e2b" }, from: open, to: closed },
      { hidden: { onCreate: ["make"] }, from: reserved, to: open },
      {
        hidden: { lifecycle: { idleTimeoutSeconds: 600 } },
        from: reserved,
        to: open,
      },
    ];
    for (const { hidden, from, to } of cases) {
      const stored = { ...from, ...hidden, timeout: 60 };

      expect(mergeCanvasSandboxConfig(stored, from, to)).toEqual({
        ...to,
        timeout: 60,
      });
    }
  });

  test("moves to custom without stored secrets or what custom refuses", () => {
    const stored = {
      ...open,
      envVars: { API_KEY: "secret" },
      size: "large",
      timeout: 60,
    };
    const sent = {
      ...open,
      provider: "custom",
      options: { endpoint: "https://sandbox.example.com" },
    };

    expect(mergeCanvasSandboxConfig(stored, open, sent)).toEqual({
      ...sent,
      timeout: 60,
    });
  });

  test("drops a refused setting also when the edit before left the config invalid", () => {
    const reserved = { ...closed, persistent: true };
    const moved = { ...reserved, provider: "e2b" };
    const between = mergeCanvasSandboxConfig(
      { ...reserved, onCreate: ["make"] },
      reserved,
      moved,
    );
    const sent = { ...moved, network: open.network };

    expect(mergeCanvasSandboxConfig(between, moved, sent)).toEqual(sent);
  });

  test("drops only the option a snapshot rules out", () => {
    const shown = { ...open, provider: "daytona" };
    const stored = { ...shown, options: { image: "python", region: "eu" } };
    const sent = { ...shown, snapshot: "snap-1" };

    expect(mergeCanvasSandboxConfig(stored, shown, sent)).toEqual({
      ...sent,
      options: { region: "eu" },
    });
  });

  test("keeps a provider when the card clears everything", () => {
    const shown = { provider: "daytona", permissionMode: "bypass" };
    const stored = { ...shown, timeout: 60 };

    expect(mergeCanvasSandboxConfig(stored, shown, {})).toEqual({
      provider: "lambda",
      timeout: 60,
    });
  });
});
