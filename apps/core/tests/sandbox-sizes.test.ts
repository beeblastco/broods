import { describe, expect, it } from "bun:test";
import { configuredSandboxSpecs } from "../src/harness/sandbox/utils.ts";
import {
  resolveSandboxSpecs,
  SANDBOX_SIZES,
} from "../src/shared/sandbox-sizes.ts";

describe("configuredSandboxSpecs", () => {
  const controlPlane = {
    accountId: "acct_1",
    name: "box",
    specs: SANDBOX_SIZES.xsmall,
  };

  it("states the size only where Broods sets it", () => {
    for (const provider of ["sandbox", "lambda", "cloudflare"] as const) {
      expect(
        configuredSandboxSpecs({
          provider: provider,
          controlPlane: controlPlane,
        }),
      ).toEqual(SANDBOX_SIZES.xsmall);
    }
    // These size machines themselves or run on hardware Broods cannot see.
    for (const provider of [
      "daytona",
      "e2b",
      "vercel",
      "machine",
      "custom",
    ] as const) {
      expect(
        configuredSandboxSpecs({
          provider: provider,
          controlPlane: controlPlane,
        }),
      ).toBeUndefined();
    }
  });
});

describe("resolveSandboxSpecs", () => {
  it("returns the catalog specs for a pinned size", () => {
    expect(resolveSandboxSpecs({ size: "large" })).toEqual(SANDBOX_SIZES.large);
  });

  it("gives workdir the larger sizes whole", () => {
    expect(
      resolveSandboxSpecs({ provider: "sandbox", size: "xlarge" }),
    ).toEqual({ vcpu: 8, memoryMb: 16384, storageGb: 64 });
    expect(
      resolveSandboxSpecs({ provider: "sandbox", size: "4xlarge" }),
    ).toEqual({ vcpu: 32, memoryMb: 65536, storageGb: 64 });
  });

  it("derives specs from explicit options, defaulting missing dimensions from xsmall", () => {
    expect(resolveSandboxSpecs({ options: { cpu: 2, diskGb: 32 } })).toEqual({
      vcpu: 2,
      memoryMb: SANDBOX_SIZES.xsmall.memoryMb,
      storageGb: 32,
    });
  });

  it("reports a lambda MicroVM's real size whatever the config asks for", () => {
    const real = { vcpu: 4, memoryMb: 8192, storageGb: 8 };
    expect(resolveSandboxSpecs({ provider: "lambda" })).toEqual(real);
    expect(
      resolveSandboxSpecs({
        provider: "lambda",
        size: "tiny",
        options: { cpu: 1 },
      }),
    ).toEqual(real);
  });

  it("reports the one size a V8 Worker command runs in, whatever the config says", () => {
    const fixed = { vcpu: 1, memoryMb: 128, storageGb: 0 };

    expect(resolveSandboxSpecs({ provider: "worker" })).toEqual(fixed);
    expect(resolveSandboxSpecs({ provider: "worker", size: "large" })).toEqual(
      fixed,
    );
  });

  it("reports the Cloudflare instance type a size starts", () => {
    expect(resolveSandboxSpecs({ provider: "cloudflare" })).toEqual({
      vcpu: 0.5,
      memoryMb: 4096,
      storageGb: 8,
    });
    expect(
      resolveSandboxSpecs({ provider: "cloudflare", size: "large" }),
    ).toEqual({ vcpu: 4, memoryMb: 12288, storageGb: 20 });
  });

  it("bills a workdir sandbox the resources its VM is created with", () => {
    // Explicit options win over the size, and the size's vcpu clamps like the VM's.
    expect(
      resolveSandboxSpecs({
        provider: "sandbox",
        size: "large",
        options: { cpu: 1, memoryMb: 3000 },
      }),
    ).toEqual({ vcpu: 1, memoryMb: 3000, storageGb: 32 });
    expect(resolveSandboxSpecs({ provider: "sandbox", size: "tiny" })).toEqual({
      vcpu: 0.5,
      memoryMb: 512,
      storageGb: 8,
    });
    expect(resolveSandboxSpecs({ provider: "sandbox", size: "large" })).toEqual(
      { vcpu: 4, memoryMb: 8192, storageGb: 32 },
    );
    expect(resolveSandboxSpecs({ provider: "sandbox" })).toEqual(
      SANDBOX_SIZES.xsmall,
    );
  });

  it("ignores zero or negative resource options instead of billing nothing", () => {
    expect(
      resolveSandboxSpecs({
        provider: "e2b",
        options: { cpu: 0, memoryMb: -1, diskGb: 0 },
      }),
    ).toEqual(SANDBOX_SIZES.xsmall);
    expect(
      resolveSandboxSpecs({ provider: "sandbox", options: { cpu: 0 } }),
    ).toEqual(SANDBOX_SIZES.xsmall);
  });
});
