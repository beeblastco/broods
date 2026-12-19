/// <reference types="vite/client" />

import { convexTest } from "convex-test";
import { describe, expect, it } from "vitest";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { clientErrorData } from "../model/clientError";
import { toPublicSandboxConfigResponse } from "../model/responses";
import {
  browserSandboxRefusal,
  normalizeCreateSandboxConfigInput,
  normalizeSandboxConfig,
  normalizeUpdateSandboxConfigInput,
  parseSandboxListFilter,
  type SandboxConfig,
} from "../model/sandboxRules";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

describe("sandbox config", () => {
  it("accepts a predefined size and rejects an unknown one", () => {
    expect(
      normalizeSandboxConfig({ provider: "sandbox", size: "medium" }).size,
    ).toBe("medium");
    expect(
      normalizeSandboxConfig({ provider: "sandbox" }).size,
    ).toBeUndefined();
    expect(() =>
      normalizeSandboxConfig({ provider: "sandbox", size: "huge" }),
    ).toThrow("config.size must be one of");
  });

  it("keeps the sizes above large on sandbox, up to the operator's largest", () => {
    expect(
      normalizeSandboxConfig({ provider: "sandbox", size: "xlarge" }).size,
    ).toBe("xlarge");
    expect(() =>
      normalizeSandboxConfig({ provider: "lambda", size: "xlarge" }),
    ).toThrow(
      "config.size xlarge needs the sandbox provider; the largest size on lambda is large",
    );
    const create = (size: string): unknown =>
      normalizeCreateSandboxConfigInput({
        name: "big",
        config: { provider: "sandbox", size: size },
      }).config.size;
    expect(() => create("xlarge")).toThrow(
      "config.size xlarge is larger than this deployment allows; the largest size is large",
    );
    process.env.BROODS_MAX_SANDBOX_SIZE = "xlarge";
    try {
      expect(create("xlarge")).toBe("xlarge");
      expect(() => create("2xlarge")).toThrow("the largest size is xlarge");
    } finally {
      delete process.env.BROODS_MAX_SANDBOX_SIZE;
    }
  });

  it("accepts a snapshot/image pin and rejects a non-string one", () => {
    expect(
      normalizeSandboxConfig({ provider: "sandbox", snapshot: "img_curated" })
        .snapshot,
    ).toBe("img_curated");
    expect(
      normalizeSandboxConfig({ provider: "sandbox" }).snapshot,
    ).toBeUndefined();
    expect(
      normalizeSandboxConfig({ provider: "sandbox", snapshot: "  " }).snapshot,
    ).toBeUndefined();
    expect(() =>
      normalizeSandboxConfig({ provider: "sandbox", snapshot: 7 }),
    ).toThrow("config.snapshot must be a string");
  });

  it("accepts a platform image variant on lambda only, alone", () => {
    expect(
      normalizeSandboxConfig({ provider: "lambda", image: "obscura" }).image,
    ).toBe("obscura");
    expect(() =>
      normalizeSandboxConfig({ provider: "lambda", image: "firefox" }),
    ).toThrow("config.image must be one of");
    expect(() =>
      normalizeSandboxConfig({ provider: "sandbox", image: "obscura" }),
    ).toThrow("config.image applies to the lambda provider only");
    expect(
      normalizeSandboxConfig({
        provider: "lambda",
        image: "obscura",
        snapshot: "arn:aws:lambda:us-east-1:123456789012:microvm-image:x",
      }),
    ).toMatchObject({
      image: "obscura",
      snapshot: "arn:aws:lambda:us-east-1:123456789012:microvm-image:x",
    });
    expect(() =>
      normalizeSandboxConfig({
        provider: "lambda",
        image: "obscura",
        fallbackProvider: "sandbox",
      }),
    ).toThrow("config.image cannot be set with config.fallbackProvider");
  });

  it("accepts only the lambda options the MicroVM executor reads", () => {
    expect(
      normalizeSandboxConfig({
        provider: "lambda",
        options: { workspaceRoot: "/mnt/ws" },
      }).options,
    ).toEqual({ workspaceRoot: "/mnt/ws" });
    for (const key of ["imageIdentifier", "imageVersion"]) {
      expect(() =>
        normalizeSandboxConfig({
          provider: "lambda",
          options: { [key]: "arn:aws:lambda:us-east-1:1:microvm-image:x" },
        }),
      ).toThrow(`config.options.${key} is not supported`);
    }

    expect(() =>
      normalizeSandboxConfig({
        provider: "lambda",
        options: { functionNames: { noMountNet: "other-function" } },
      }),
    ).toThrow("config.options.functionNames is not supported");
    expect(() =>
      normalizeSandboxConfig({
        provider: "lambda",
        options: { executionRoleArn: "arn:aws:iam::1:role/build" },
      }),
    ).toThrow("config.options.executionRoleArn is not supported");
    expect(() =>
      normalizeSandboxConfig({
        provider: "lambda",
        options: { logGroup: "/aws/lambda-microvms/other" },
      }),
    ).toThrow("config.options.logGroup is not supported");
  });

  it("picks every provider's boot image with config.snapshot", () => {
    for (const [provider, snapshot] of [
      ["daytona", "fuse-s3"],
      ["e2b", "runtime-template"],
      ["vercel", "vercel/sandbox/python:3.14"],
      ["vercel", "snap_abc"],
    ]) {
      expect(
        normalizeSandboxConfig({
          provider: provider,
          network: { mode: "allow-all" },
          snapshot: snapshot,
        }).snapshot,
      ).toBe(snapshot);
    }
    expect(() =>
      normalizeSandboxConfig({ provider: "cloudflare", snapshot: "img" }),
    ).toThrow("config.snapshot does not apply to the cloudflare provider");
  });

  it("refuses the provider options snapshot replaced", () => {
    for (const [provider, key] of [
      ["daytona", "snapshot"],
      ["e2b", "template"],
      ["e2b", "templateId"],
      ["vercel", "image"],
      ["vercel", "runtime"],
    ]) {
      expect(() =>
        normalizeSandboxConfig({
          provider: provider,
          network: { mode: "allow-all" },
          options: { [key]: "x" },
        }),
      ).toThrow(`config.options.${key} was removed; set config.snapshot`);
    }
  });

  it("refuses the Daytona options SDK 2.x dropped", () => {
    for (const key of ["apiUrl", "organizationId", "target"]) {
      expect(() =>
        normalizeSandboxConfig({
          provider: "daytona",
          network: { mode: "allow-all" },
          options: { [key]: "x" },
        }),
      ).toThrow(`config.options.${key} was removed`);
    }
  });

  it("builds a Daytona sandbox from options.image or boots a snapshot, never both", () => {
    expect(
      normalizeSandboxConfig({
        provider: "daytona",
        options: { image: "python:3.12" },
      }).options,
    ).toEqual({ image: "python:3.12" });
    expect(() =>
      normalizeSandboxConfig({ provider: "daytona", options: { image: 24 } }),
    ).toThrow("config.options.image must be a string");
    expect(() =>
      normalizeSandboxConfig({
        provider: "daytona",
        snapshot: "fuse-s3",
        options: { image: "python:3.12" },
      }),
    ).toThrow("config.snapshot and config.options.image cannot both be set");
  });

  it("redacts env vars, sensitive provider option names and resolved headers", () => {
    const doc = {
      _id: "sb_1",
      _creationTime: 0,
      accountId: "acct_1",
      name: "secure",
      createdAt: Date.parse("2026-01-01T00:00:00.000Z"),
      updatedAt: Date.parse("2026-01-01T00:00:00.000Z"),
    } as unknown as Doc<"sandboxConfigs">;
    const config: SandboxConfig = {
      provider: "sandbox",
      envVars: { API_BASE: "https://api.example.com" },
      options: {
        apiKey: "base64-token",
        credentials: "secret-json",
        private_key: "pem",
        workspaceRoot: "/mnt/workspaces",
      },
    };

    expect(toPublicSandboxConfigResponse(doc, config).config).toEqual({
      provider: "sandbox",
      envVars: { API_BASE: "********" },
      options: {
        apiKey: "********",
        credentials: "********",
        private_key: "********",
        workspaceRoot: "/mnt/workspaces",
      },
    });
    // A code sync stores a custom server's credential header with its ref resolved.
    expect(
      toPublicSandboxConfigResponse(doc, {
        provider: "custom",
        options: {
          endpoint: "https://sandbox.example.com",
          headers: {
            authorization: "Bearer sk_live_abc",
            "x-api-key": "k_live_abc",
            "x-auth-ref": "Bearer ${SANDBOX_TOKEN}",
            "x-team": "ops",
          },
        },
      }).config,
    ).toEqual({
      provider: "custom",
      options: {
        endpoint: "https://sandbox.example.com",
        headers: {
          authorization: "********",
          "x-api-key": "********",
          "x-auth-ref": "Bearer ${SANDBOX_TOKEN}",
          // A sync resolves a ref whatever the header is called.
          "x-team": "********",
        },
      },
    });
  });
});

describe("sandbox network deny lists and idle action", () => {
  it("keeps deny lists beside allow-all on sandbox, deny CIDRs on vercel", () => {
    expect(
      normalizeSandboxConfig({
        provider: "sandbox",
        network: {
          mode: "allow-all",
          denyDomains: ["*.Tracker.example"],
          denyCidrs: ["203.0.113.0/24", "2001:db8::/32"],
        },
      }).network,
    ).toEqual({
      mode: "allow-all",
      denyDomains: ["*.tracker.example"],
      denyCidrs: ["203.0.113.0/24", "2001:db8::/32"],
    });
    expect(
      normalizeSandboxConfig({
        provider: "vercel",
        network: {
          mode: "restricted",
          allowDomains: ["api.example.com"],
          denyCidrs: ["10.1.0.0/16"],
        },
      }).network?.denyCidrs,
    ).toEqual(["10.1.0.0/16"]);
  });

  it("refuses deny lists a provider cannot enforce, and with deny-all", () => {
    const refusal =
      (network: Record<string, unknown>, provider = "sandbox") =>
      (): unknown =>
        normalizeSandboxConfig({ provider: provider, network: network });

    expect(refusal({ mode: "deny-all", denyCidrs: ["1.2.3.4"] })).toThrow(
      "need config.network.mode allow-all or restricted",
    );
    expect(
      refusal({ mode: "allow-all", denyDomains: ["x.example"] }, "vercel"),
    ).toThrow(
      "vercel cannot enforce config.network.denyDomains; use denyCidrs",
    );
    expect(
      refusal({ mode: "allow-all", denyCidrs: ["1.2.3.4"] }, "daytona"),
    ).toThrow("daytona cannot enforce config.network.denyCidrs");
    expect(
      refusal({
        mode: "restricted",
        allowDomains: ["a.example"],
        denyDomains: ["b.a.example"],
      }),
    ).toThrow("deny lists with config.network.mode allow-all only");
  });

  it("refuses a URL, a port, a bare or inner wildcard, and a bad CIDR", () => {
    for (const entry of [
      "https://x.example",
      "x.example:443",
      "*",
      "a.*.example",
      "**.example",
    ]) {
      expect(() =>
        normalizeSandboxConfig({
          provider: "sandbox",
          network: { mode: "allow-all", denyDomains: [entry] },
        }),
      ).toThrow("must be a hostname or *.hostname");
    }
    for (const entry of ["10.0.0.0/33", "10.0.0/8", "example.com", "::1/129"]) {
      expect(() =>
        normalizeSandboxConfig({
          provider: "sandbox",
          network: { mode: "allow-all", denyCidrs: [entry] },
        }),
      ).toThrow("must be an IP address or CIDR");
    }
  });

  it("keeps an allow entry stored before the checks through an unrelated update", () => {
    const stored = {
      provider: "sandbox" as const,
      network: {
        mode: "restricted" as const,
        allowDomains: ["legacy entry"],
      },
    };

    expect(
      normalizeSandboxConfig(
        { ...stored, network: { ...stored.network } },
        stored,
      ).network?.allowDomains,
    ).toEqual(["legacy entry"]);
    expect(() =>
      normalizeSandboxConfig({
        provider: "sandbox",
        network: { mode: "restricted", allowDomains: ["new entry"] },
      }),
    ).toThrow("must be a hostname or *.hostname");
  });

  it("takes onTimeout suspend or terminate on a persistent sandbox", () => {
    expect(
      normalizeSandboxConfig({
        provider: "sandbox",
        persistent: true,
        lifecycle: { idleTimeoutSeconds: 60, onTimeout: "terminate" },
      }).lifecycle,
    ).toEqual({ idleTimeoutSeconds: 60, onTimeout: "terminate" });
    expect(() =>
      normalizeSandboxConfig({
        provider: "sandbox",
        persistent: true,
        lifecycle: { onTimeout: "delete" },
      }),
    ).toThrow("onTimeout");
  });
});

describe("sandbox config defaults & validation", () => {
  it("defaults to lambda + ask when config is empty or null", () => {
    expect(normalizeSandboxConfig(undefined)).toEqual({
      provider: "lambda",
      permissionMode: "ask",
      network: { mode: "deny-all" },
    });
    expect(normalizeSandboxConfig(null)).toEqual({
      provider: "lambda",
      permissionMode: "ask",
      network: { mode: "deny-all" },
    });
    expect(normalizeSandboxConfig({})).toEqual({
      provider: "lambda",
      permissionMode: "ask",
      network: { mode: "deny-all" },
    });
  });

  it("accepts a fallback provider only for ephemeral configs, and never the same one", () => {
    expect(
      normalizeSandboxConfig({
        provider: "lambda",
        fallbackProvider: "sandbox",
      }).fallbackProvider,
    ).toBe("sandbox");
    expect(
      normalizeSandboxConfig({ provider: "lambda" }).fallbackProvider,
    ).toBeUndefined();
    expect(() =>
      normalizeSandboxConfig({
        provider: "lambda",
        fallbackProvider: "fargate",
      }),
    ).toThrow("config.fallbackProvider must be one of");
    expect(() =>
      normalizeSandboxConfig({
        provider: "lambda",
        fallbackProvider: "lambda",
      }),
    ).toThrow("config.fallbackProvider must differ from config.provider");
    expect(() =>
      normalizeSandboxConfig({
        provider: "lambda",
        fallbackProvider: "sandbox",
        persistent: true,
      }),
    ).toThrow("config.fallbackProvider requires config.persistent to be false");
  });

  it("refuses a fallback provider that cannot enforce the config's network policy", () => {
    expect(() =>
      normalizeSandboxConfig({
        provider: "sandbox",
        fallbackProvider: "e2b",
        network: { mode: "deny-all" },
      }),
    ).toThrow("e2b cannot enforce egress restrictions");
    expect(
      normalizeSandboxConfig({
        provider: "sandbox",
        fallbackProvider: "e2b",
        network: { mode: "allow-all" },
      }).fallbackProvider,
    ).toBe("e2b");
  });

  it("rejects unknown providers, permission modes, and runtimes", () => {
    expect(() => normalizeSandboxConfig({ provider: "fargate" })).toThrow(
      "config.provider must be one of",
    );
    expect(() => normalizeSandboxConfig({ permissionMode: "auto" })).toThrow(
      "config.permissionMode must be one of",
    );
    expect(() =>
      normalizeSandboxConfig({ runtimes: ["bash", "rust"] }),
    ).toThrow("config.runtimes must be a non-empty array");
    expect(() => normalizeSandboxConfig({ runtimes: [] })).toThrow(
      "config.runtimes must be a non-empty array",
    );
  });

  it("rejects non-string env vars, non-object options, and the removed internet field", () => {
    expect(() => normalizeSandboxConfig({ envVars: { OK: 1 } })).toThrow(
      "config.envVars must be an object with string values",
    );
    expect(() => normalizeSandboxConfig({ options: "nope" })).toThrow(
      "config.options must be an object",
    );
    expect(() => normalizeSandboxConfig({ internet: true })).toThrow(
      "config.internet is no longer supported",
    );
  });

  it("defaults network to deny-all and validates restricted allowlists", () => {
    expect(normalizeSandboxConfig({ provider: "lambda" }).network).toEqual({
      mode: "deny-all",
    });
    expect(
      normalizeSandboxConfig({
        provider: "vercel",
        network: {
          mode: "restricted",
          allowDomains: ["api.example.com"],
          allowCidrs: ["10.0.0.0/8"],
        },
      }).network,
    ).toEqual({
      mode: "restricted",
      allowDomains: ["api.example.com"],
      allowCidrs: ["10.0.0.0/8"],
    });
    expect(() =>
      normalizeSandboxConfig({
        provider: "lambda",
        network: { mode: "allow-all", allowDomains: ["api.example.com"] },
      }),
    ).toThrow("only valid when config.network.mode is restricted");
  });

  it("rejects e2b configs that do not explicitly allow all network egress", () => {
    expect(() => normalizeSandboxConfig({ provider: "e2b" })).toThrow(
      "e2b cannot enforce egress restrictions",
    );
    expect(
      normalizeSandboxConfig({
        provider: "e2b",
        network: { mode: "allow-all" },
      }).network,
    ).toEqual({ mode: "allow-all" });
  });

  it("cloudflare takes on/off networking and only the platform options", () => {
    expect(
      normalizeSandboxConfig({ provider: "cloudflare", persistent: true }),
    ).toMatchObject({ provider: "cloudflare", network: { mode: "deny-all" } });
    expect(() =>
      normalizeSandboxConfig({
        provider: "cloudflare",
        network: { mode: "restricted", allowDomains: ["pypi.org"] },
      }),
    ).toThrow("deny-all or allow-all");
    expect(() =>
      normalizeSandboxConfig({
        provider: "cloudflare",
        options: { baseURL: "https://bridge.example.com" },
      }),
    ).toThrow("config.options.baseURL is not supported");
    expect(() =>
      normalizeSandboxConfig({
        provider: "cloudflare",
        persistent: true,
        onCreate: ["npm install"],
      }),
    ).toThrow("config.onCreate is not supported by the cloudflare provider");
    expect(() =>
      normalizeSandboxConfig({
        provider: "cloudflare",
        persistent: true,
        lifecycle: { idleTimeoutSeconds: 7 * 60 * 60 },
      }),
    ).toThrow("must be at most 21600 on the cloudflare provider");
  });

  it("refuses the retired mountAwsS3Buckets on every provider that took it", () => {
    for (const provider of ["daytona", "sandbox"])
      expect(() =>
        normalizeSandboxConfig({
          provider: provider,
          options: { mountAwsS3Buckets: true },
        }),
      ).toThrow(
        "config.options.mountAwsS3Buckets was removed; workspaces mount through the deployment's Byeol server",
      );
  });

  it("caps a vercel idle window at Vercel's 24 hour session limit", () => {
    expect(
      normalizeSandboxConfig({
        provider: "vercel",
        persistent: true,
        lifecycle: { idleTimeoutSeconds: 24 * 60 * 60 },
      }).lifecycle,
    ).toEqual({ idleTimeoutSeconds: 86400 });
    expect(() =>
      normalizeSandboxConfig({
        provider: "vercel",
        persistent: true,
        lifecycle: { idleTimeoutSeconds: 24 * 60 * 60 + 1 },
      }),
    ).toThrow("must be at most 86400 on the vercel provider");
  });

  it("takes a Secure Compute networkId on vercel only", () => {
    expect(
      normalizeSandboxConfig({
        provider: "vercel",
        options: { networkId: "net_1" },
      }).options,
    ).toEqual({ networkId: "net_1" });
    expect(() =>
      normalizeSandboxConfig({
        provider: "daytona",
        options: { networkId: "net_1" },
      }),
    ).toThrow(
      "config.options.networkId is only supported by the vercel provider",
    );
    expect(() =>
      normalizeSandboxConfig({ provider: "vercel", options: { networkId: 7 } }),
    ).toThrow("config.options.networkId must be a non-empty string");
  });

  it("isolate takes on/off networking, no hooks, no lifecycle and a 60 s timeout", () => {
    expect(
      normalizeSandboxConfig({ provider: "worker", persistent: true }),
    ).toMatchObject({ provider: "worker", network: { mode: "deny-all" } });
    expect(
      normalizeSandboxConfig({
        provider: "worker",
        network: { mode: "allow-all" },
        timeout: 60,
        persistent: true,
      }),
    ).toMatchObject({ timeout: 60, network: { mode: "allow-all" } });
    expect(() =>
      normalizeSandboxConfig({
        provider: "worker",
        persistent: true,
        lifecycle: { idleTimeoutSeconds: 3600 },
      }),
    ).toThrow("config.lifecycle is not supported by the worker provider");
    expect(() =>
      normalizeSandboxConfig({
        provider: "worker",
        network: { mode: "restricted", allowDomains: ["pypi.org"] },
      }),
    ).toThrow("deny-all or allow-all");
    // Like lambda, one fixed size: a `size` is kept and ignored.
    expect(
      normalizeSandboxConfig({ provider: "worker", size: "large" }).size,
    ).toBe("large");
    expect(() =>
      normalizeSandboxConfig({ provider: "worker", snapshot: "img" }),
    ).toThrow("config.snapshot does not apply to the worker provider");
    expect(() =>
      normalizeSandboxConfig({ provider: "worker", timeout: 61 }),
    ).toThrow("config.timeout");
    expect(() =>
      normalizeSandboxConfig({
        provider: "worker",
        options: { baseURL: "https://isolate.example.com" },
      }),
    ).toThrow("config.options.baseURL is not supported");
    expect(() =>
      normalizeSandboxConfig({
        provider: "worker",
        persistent: true,
        onCreate: ["npm install"],
      }),
    ).toThrow("config.onCreate is not supported by the worker provider");
  });

  it("machine sandbox takes only allow-all network, envVars and options.cwd", () => {
    expect(
      normalizeSandboxConfig({
        provider: "machine",
        network: { mode: "allow-all" },
        options: { cwd: "/Users/me/app" },
      }),
    ).toMatchObject({ provider: "machine", options: { cwd: "/Users/me/app" } });
    expect(() => normalizeSandboxConfig({ provider: "machine" })).toThrow(
      "machine cannot enforce egress restrictions",
    );
    for (const [field, value] of Object.entries({
      persistent: true,
      size: "small",
      snapshot: "img",
    })) {
      expect(() =>
        normalizeSandboxConfig({
          provider: "machine",
          network: { mode: "allow-all" },
          [field]: value,
        }),
      ).toThrow(`config.${field} does not apply to the machine provider`);
    }
    expect(() =>
      normalizeSandboxConfig({
        provider: "machine",
        network: { mode: "allow-all" },
        options: { cwd: " " },
      }),
    ).toThrow("config.options.cwd must be a non-empty string");
    expect(() =>
      normalizeSandboxConfig({
        provider: "lambda",
        fallbackProvider: "machine",
        network: { mode: "allow-all" },
      }),
    ).toThrow("config.fallbackProvider cannot be machine");
  });

  it("round-trips runtimes/network/envVars and trims name/description through create input", () => {
    expect(
      normalizeCreateSandboxConfigInput({
        name: "  build  ",
        description: "  builder  ",
        config: {
          provider: "lambda",
          network: { mode: "allow-all" },
          runtimes: ["bash", "node"],
          envVars: { TOKEN: "abc" },
        },
      }),
    ).toEqual({
      name: "build",
      description: "builder",
      config: {
        provider: "lambda",
        permissionMode: "ask",
        network: { mode: "allow-all" },
        runtimes: ["bash", "node"],
        envVars: { TOKEN: "abc" },
      },
    });
  });
});

describe("sandbox config provider-aware limits", () => {
  it("bounds lambda (MicroVM) timeout at 600s", () => {
    expect(
      normalizeSandboxConfig({ provider: "lambda", timeout: 600 }).timeout,
    ).toBe(600);
    expect(() =>
      normalizeSandboxConfig({ provider: "lambda", timeout: 601 }),
    ).toThrow("config.timeout must be an integer from 1 to 600");
  });

  it("gives persistent providers a 600s ceiling", () => {
    expect(
      normalizeSandboxConfig({ provider: "daytona", timeout: 600 }).timeout,
    ).toBe(600);
    expect(() =>
      normalizeSandboxConfig({ provider: "daytona", timeout: 601 }),
    ).toThrow("config.timeout must be an integer from 1 to 600");
  });
});

describe("sandbox config persistent / lifecycle", () => {
  it("accepts persistent on sandbox/daytona/e2b/vercel", () => {
    expect(
      normalizeSandboxConfig({ provider: "sandbox", persistent: true })
        .persistent,
    ).toBe(true);
    expect(
      normalizeSandboxConfig({ provider: "daytona", persistent: true })
        .persistent,
    ).toBe(true);
    expect(
      normalizeSandboxConfig({
        provider: "e2b",
        persistent: true,
        network: { mode: "allow-all" },
      }).persistent,
    ).toBe(true);
    expect(
      normalizeSandboxConfig({ provider: "vercel", persistent: true })
        .persistent,
    ).toBe(true);
  });

  it("requires persistent when lifecycle is set, and bounds its intervals", () => {
    expect(() =>
      normalizeSandboxConfig({
        provider: "sandbox",
        lifecycle: { idleTimeoutSeconds: 600 },
      }),
    ).toThrow("config.lifecycle requires config.persistent");
    expect(
      normalizeSandboxConfig({
        provider: "sandbox",
        persistent: true,
        lifecycle: { idleTimeoutSeconds: 1800, maxLifetimeSeconds: 3600 },
      }).lifecycle,
    ).toEqual({ idleTimeoutSeconds: 1800, maxLifetimeSeconds: 3600 });
    expect(() =>
      normalizeSandboxConfig({
        provider: "sandbox",
        persistent: true,
        lifecycle: { idleTimeoutSeconds: 0 },
      }),
    ).toThrow("config.lifecycle.idleTimeoutSeconds must be a positive integer");
  });

  it("requires persistent when lifecycle hooks are set", () => {
    expect(() =>
      normalizeSandboxConfig({
        provider: "sandbox",
        onCreate: ["npm install"],
      }),
    ).toThrow("config.onCreate and config.onResume require config.persistent");
    expect(() =>
      normalizeSandboxConfig({
        provider: "sandbox",
        persistent: true,
        onResume: [],
      }),
    ).toThrow("config.onResume must be a non-empty array");
    expect(
      normalizeSandboxConfig({
        provider: "vercel",
        persistent: true,
        onCreate: ["npm install"],
        onResume: ["npm run dev &"],
      }),
    ).toMatchObject({ onCreate: ["npm install"], onResume: ["npm run dev &"] });
    expect(() =>
      normalizeSandboxConfig({
        provider: "e2b",
        persistent: true,
        network: { mode: "allow-all" },
        onCreate: ["npm install"],
      }),
    ).toThrow(
      "config.onCreate and config.onResume are not supported by the e2b provider",
    );
  });
});

describe("sandbox config update merge", () => {
  const existing: SandboxConfig = {
    provider: "lambda",
    permissionMode: "ask",
    network: { mode: "deny-all" },
    envVars: { A: "1" },
  };

  it("deep-merges a config patch onto the existing config and re-validates", () => {
    const patched = normalizeUpdateSandboxConfigInput(existing, {
      config: { permissionMode: "bypass", envVars: { B: "2" } },
    });
    expect(patched.config).toEqual({
      provider: "lambda",
      permissionMode: "bypass",
      network: { mode: "deny-all" },
      envVars: { A: "1", B: "2" },
    });
  });

  it("keeps the existing config when no config patch is given and clears description with null", () => {
    const patched = normalizeUpdateSandboxConfigInput(existing, {
      name: "renamed",
      description: null,
    });
    expect(patched).toEqual({
      name: "renamed",
      description: null,
      config: existing,
    });
  });

  it("re-applies provider limits on update (lambda timeout > 600 rejected)", () => {
    expect(() =>
      normalizeUpdateSandboxConfigInput(existing, { config: { timeout: 601 } }),
    ).toThrow("config.timeout must be an integer from 1 to 600");
  });
});

describe("sandbox config custom provider", () => {
  const custom = {
    provider: "custom",
    network: { mode: "allow-all" },
    options: { endpoint: "https://sandbox.example.com" },
  };

  it("keeps the endpoint, token and headers", () => {
    expect(
      normalizeSandboxConfig({
        ...custom,
        options: {
          ...custom.options,
          token: "${SANDBOX_TOKEN}",
          headers: { "x-team": "ops" },
        },
      }).options,
    ).toEqual({
      endpoint: "https://sandbox.example.com",
      token: "${SANDBOX_TOKEN}",
      headers: { "x-team": "ops" },
    });
  });

  it("requires a public https endpoint", () => {
    expect(() =>
      normalizeSandboxConfig({ ...custom, options: undefined }),
    ).toThrow("config.options.endpoint is required for the custom provider");
    expect(() =>
      normalizeSandboxConfig({
        ...custom,
        options: { endpoint: "http://sandbox.example.com" },
      }),
    ).toThrow("config.options.endpoint must use https");
    expect(() =>
      normalizeSandboxConfig({
        ...custom,
        options: { endpoint: "https://10.0.0.8/exec" },
      }),
    ).toThrow(
      "config.options.endpoint must not point to a private or internal address",
    );
  });

  it("refuses an endpoint with a query or fragment, since /exec is appended", () => {
    expect(() =>
      normalizeSandboxConfig({
        ...custom,
        options: { endpoint: "https://sandbox.example.com/api?team=ops" },
      }),
    ).toThrow("config.options.endpoint must not carry a query or fragment");
  });

  it("refuses a malformed token or headers, and an inline secret in a header", () => {
    expect(() =>
      normalizeSandboxConfig({
        ...custom,
        options: { ...custom.options, token: "" },
      }),
    ).toThrow("config.options.token must be a non-empty string");
    expect(() =>
      normalizeSandboxConfig({
        ...custom,
        options: { ...custom.options, headers: { "x-n": 1 } },
      }),
    ).toThrow("headers values must be single-line strings");
    expect(() =>
      normalizeSandboxConfig({
        ...custom,
        options: { ...custom.options, headers: { "x-n": "a\r\nb" } },
      }),
    ).toThrow("headers values must be single-line strings");
    expect(() =>
      normalizeSandboxConfig({
        ...custom,
        options: {
          ...custom.options,
          headers: { authorization: "Bearer sk_live_abc" },
        },
      }),
    ).toThrow("must reference an account env var");
    expect(
      normalizeSandboxConfig({
        ...custom,
        options: {
          ...custom.options,
          headers: { authorization: "Bearer ${SANDBOX_TOKEN}" },
        },
      }).options,
    ).toEqual({
      endpoint: "https://sandbox.example.com",
      headers: { authorization: "Bearer ${SANDBOX_TOKEN}" },
    });
  });

  // A code sync stores the header with its ref resolved, and an update merges into that.
  it("keeps a resolved credential header through an update that leaves it alone", () => {
    const synced = normalizeSandboxConfig({
      ...custom,
      options: {
        ...custom.options,
        headers: { authorization: "Bearer ${SANDBOX_TOKEN}" },
      },
    });
    const resolved = {
      ...synced,
      options: {
        ...synced.options,
        headers: { authorization: "Bearer sk_live_abc" },
      },
    };

    expect(
      normalizeUpdateSandboxConfigInput(resolved, { config: { timeout: 60 } })
        .config,
    ).toEqual({ ...resolved, timeout: 60 });
    expect(() =>
      normalizeUpdateSandboxConfigInput(resolved, {
        config: {
          options: { headers: { authorization: "Bearer sk_live_other" } },
        },
      }),
    ).toThrow("must reference an account env var");
  });

  it("is stateless: no persistence, sizing or snapshot, and never a fallback", () => {
    expect(() =>
      normalizeSandboxConfig({ ...custom, persistent: true }),
    ).toThrow("config.persistent does not apply to the custom provider");
    expect(() => normalizeSandboxConfig({ ...custom, size: "small" })).toThrow(
      "config.size does not apply to the custom provider",
    );
    expect(() =>
      normalizeSandboxConfig({ ...custom, snapshot: "img" }),
    ).toThrow("config.snapshot does not apply to the custom provider");
    expect(() =>
      normalizeSandboxConfig({
        provider: "lambda",
        fallbackProvider: "custom",
      }),
    ).toThrow("config.fallbackProvider cannot be custom");
  });

  it("must declare allow-all, since Broods cannot enforce egress on the server", () => {
    expect(() =>
      normalizeSandboxConfig({ ...custom, network: undefined }),
    ).toThrow("custom cannot enforce egress restrictions");
  });
});

describe("sandbox config host boundary", () => {
  it("accepts options.docker only as a boolean on the sandbox provider", () => {
    expect(
      normalizeSandboxConfig({ provider: "sandbox", options: { docker: true } })
        .options,
    ).toEqual({ docker: true });
    expect(() =>
      normalizeSandboxConfig({
        provider: "sandbox",
        options: { docker: "yes" },
      }),
    ).toThrow("config.options.docker must be a boolean");
    expect(() =>
      normalizeSandboxConfig({ provider: "lambda", options: { docker: true } }),
    ).toThrow(
      "config.options.docker is only supported by the sandbox provider",
    );
  });

  it("refuses restricted allowlists on lambda, which cannot enforce them", () => {
    expect(() =>
      normalizeSandboxConfig({
        provider: "lambda",
        network: { mode: "restricted", allowDomains: ["api.example.com"] },
      }),
    ).toThrow("lambda (MicroVM) cannot enforce per-sandbox allowlists");
    expect(() =>
      normalizeSandboxConfig({
        provider: "lambda",
        network: { mode: "restricted", allowCidrs: ["10.0.0.0/8"] },
      }),
    ).toThrow("lambda (MicroVM) cannot enforce per-sandbox allowlists");
    expect(
      normalizeSandboxConfig({
        provider: "lambda",
        network: { mode: "restricted" },
      }).network,
    ).toEqual({ mode: "restricted" });
    expect(
      normalizeSandboxConfig({
        provider: "sandbox",
        network: { mode: "restricted", allowDomains: ["api.example.com"] },
      }).network,
    ).toEqual({ mode: "restricted", allowDomains: ["api.example.com"] });
  });
});

describe("browser sandbox", () => {
  it("accepts only a first sandbox that can run Obscura", () => {
    const obscura = {
      provider: "lambda",
      image: "obscura",
      network: { mode: "allow-all" },
    };

    expect(browserSandboxRefusal(obscura)).toBeNull();
    expect(browserSandboxRefusal({ provider: "machine" })).toBeNull();
    expect(browserSandboxRefusal({ ...obscura, image: undefined })).toContain(
      'image: "obscura"',
    );
    expect(
      browserSandboxRefusal({ ...obscura, network: { mode: "deny-all" } }),
    ).toContain("network.mode to allow-all");
    expect(browserSandboxRefusal(undefined)).toContain('image: "obscura"');
  });
});

describe("sandbox names and labels", () => {
  it("holds a new name to the slug rule and generates one when none is given", () => {
    expect(normalizeCreateSandboxConfigInput({ name: "build-01" }).name).toBe(
      "build-01",
    );
    for (const name of ["Build", "-build", "build-", "a_b", "x".repeat(64)])
      expect(() => normalizeCreateSandboxConfigInput({ name: name })).toThrow(
        "lowercase letters, digits or hyphens",
      );
    expect(normalizeCreateSandboxConfigInput({}).name).toMatch(
      /^sandbox-[a-z0-9]{8}$/,
    );
  });

  it("caps labels at 32, keys at 63 safe characters and values at 256 bytes", () => {
    const many = Object.fromEntries(
      Array.from({ length: 33 }, (_, index) => [`k${index}`, "v"]),
    );
    expect(
      normalizeCreateSandboxConfigInput({ name: "a", labels: { team: "ml" } })
        .labels,
    ).toEqual({ team: "ml" });
    expect(() =>
      normalizeCreateSandboxConfigInput({ name: "a", labels: many }),
    ).toThrow("at most 32 labels");
    expect(() =>
      normalizeCreateSandboxConfigInput({ name: "a", labels: { "a.b": "v" } }),
    ).toThrow('Label key "a.b"');
    expect(() =>
      normalizeCreateSandboxConfigInput({
        name: "a",
        labels: { big: "é".repeat(129) },
      }),
    ).toThrow("over 256 bytes");
    expect(
      normalizeUpdateSandboxConfigInput(
        { provider: "sandbox", permissionMode: "ask" },
        { labels: null },
      ).labels,
    ).toBeNull();
  });

  it("reads name, prefix and every label of a list request", () => {
    expect(
      parseSandboxListFilter(
        new URLSearchParams("namePrefix=ci-&label=team=ml&label=env=a=b"),
      ),
    ).toEqual({ namePrefix: "ci-", labels: { team: "ml", env: "a=b" } });
    expect(() =>
      parseSandboxListFilter(new URLSearchParams("label=team")),
    ).toThrow("key=value");
  });

  it("answers 409 for a taken name and lists by name, prefix and labels", async () => {
    const t = convexTest(schema, modules);
    const accountId = await t.run(async (ctx) => {
      const now = Date.now();
      const orgId = await ctx.db.insert("orgs", {
        name: "org",
        slug: "org",
        ownerAuthId: "user_sandbox_names",
        plan: "free" as const,
        createdAt: now,
      });

      return await ctx.db.insert("accounts", {
        orgId: orgId,
        username: "sandbox-names",
        secretHash: "hash-sandbox-names",
        status: "active" as const,
        createdAt: now,
        updatedAt: now,
      });
    });
    const create = (
      name: string,
      labels?: Record<string, string>,
    ): Promise<unknown> =>
      t.mutation(internal.sandbox.configs.create, {
        accountId: accountId,
        name: name,
        ...(labels ? { labels: labels } : {}),
      });
    await create("ci-one", { team: "ml", env: "prod" });
    await create("ci-two", { team: "ml" });
    await create("web", { team: "web" });
    const conflict = await create("web").catch((error: unknown) => error);
    const names = async (filter: {
      name?: string;
      namePrefix?: string;
      labels?: Record<string, string>;
    }): Promise<string[]> =>
      (
        await t.query(internal.sandbox.configs.list, {
          accountId: accountId,
          ...filter,
        })
      ).map((row) => row.name);

    expect(clientErrorData(conflict)?.code).toBe("conflict");
    expect(await names({ namePrefix: "ci-" })).toEqual(["ci-one", "ci-two"]);
    expect(await names({ labels: { team: "ml" } })).toEqual([
      "ci-one",
      "ci-two",
    ]);
    expect(
      await names({ namePrefix: "ci-", labels: { team: "ml", env: "prod" } }),
    ).toEqual(["ci-one"]);
    expect(await names({ name: "web", namePrefix: "ci-" })).toEqual([]);
    await t.run(async (ctx) => {
      const now = Date.now();
      await ctx.db.insert("sandboxConfigs", {
        accountId: accountId,
        name: "web",
        createdAt: now,
        updatedAt: now,
      });
    });
    expect(
      (
        await t.query(internal.sandbox.configs.listNameDuplicates, {
          accountId: accountId,
        })
      ).map((entry) => [entry.name, entry.sandboxIds.length]),
    ).toEqual([["web", 2]]);
  });
});

describe("sandbox config services", () => {
  it("takes services on a persistent sandbox or a machine, trimmed", () => {
    expect(
      normalizeSandboxConfig({
        provider: "sandbox",
        persistent: true,
        services: [
          { name: "web", command: " npm start ", port: 3000, ingress: true },
          { name: "worker", command: "node worker.js", cwd: "app" },
        ],
      }).services,
    ).toEqual([
      { name: "web", command: "npm start", port: 3000, ingress: true },
      { name: "worker", command: "node worker.js", cwd: "app" },
    ]);
    expect(
      normalizeSandboxConfig({
        provider: "machine",
        network: { mode: "allow-all" },
        services: [{ name: "web", command: "npm start" }],
      }).services,
    ).toEqual([{ name: "web", command: "npm start" }]);
  });

  it("refuses services a provider cannot keep running, or that are ill-formed", () => {
    const refusal = (config: Record<string, unknown>): string => {
      try {
        normalizeSandboxConfig(config);
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }

      return "";
    };
    const web = { name: "web", command: "serve" };
    expect(refusal({ provider: "sandbox", services: [web] })).toContain(
      "requires config.persistent",
    );
    expect(
      refusal({ provider: "e2b", persistent: true, services: [web] }),
    ).toContain("not supported by the e2b provider");
    expect(
      refusal({ provider: "machine", services: [web, { ...web }] }),
    ).toContain("must be unique");
    expect(
      refusal({ provider: "machine", services: [{ ...web, name: "Web" }] }),
    ).toContain("lowercase");
    expect(
      refusal({ provider: "machine", services: [{ ...web, ingress: true }] }),
    ).toContain("ingress requires");
    expect(
      refusal({ provider: "machine", services: [{ ...web, port: 70_000 }] }),
    ).toContain("at most 65535");
  });
});
