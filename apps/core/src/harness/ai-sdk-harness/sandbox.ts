import {
  createBroodsSandbox,
  type BroodsSandboxProviderOptions,
} from "@broods/ai-sdk-sandbox";
import type { SandboxUsage } from "../sandbox/live-status.ts";
import { createMicrovmHarnessDriver } from "../sandbox/microvm-harness-driver.ts";
import type { SandboxExecutorConfig } from "../sandbox/types.ts";
import { configScopedKey } from "../sandbox/utils.ts";
import { createWorkdirHarnessDriver } from "../sandbox/workdir-harness-driver.ts";
import type { SandboxRunMetadata } from "../../shared/sandbox-sizes.ts";
import {
  harnessAdapterVersion,
  type AiSdkHarnessType,
} from "./adapters/index.ts";

const DEFAULT_HARNESS_BRIDGE_PORT = 4_321;
const ENSURE_HARNESS_WORKSPACE_COMMAND = "mkdir -p /workspace";
const ENSURE_PNPM_COMMAND =
  "command -v pnpm >/dev/null 2>&1 || npm install --global pnpm@10.34.5 --no-audit --no-fund";

export type AiSdkHarnessCompute =
  | (SandboxExecutorConfig & { provider: "sandbox"; persistent: true })
  | (SandboxExecutorConfig & { provider: "lambda"; persistent: true });

export interface AiSdkHarnessSandbox {
  bridgePort: number;
  reservationKey: string;
  sandbox: ReturnType<typeof createBroodsSandbox>;
}

export interface AiSdkHarnessSandboxOptions {
  bridgePort?: number;
  compute: AiSdkHarnessCompute;
  /** The adapter speaks harness-v2; its session id then outlives the machine and the adapter. */
  harnessV2: boolean;
  metadata?: SandboxRunMetadata;
  onUsage?: (usage: SandboxUsage) => void;
  reservationKey: string;
  shared?: boolean;
  type: AiSdkHarnessType;
}

export function createAiSdkHarnessSandbox(
  options: AiSdkHarnessSandboxOptions,
): AiSdkHarnessSandbox {
  return options.compute.provider === "lambda"
    ? createMicrovmHarnessSandbox({
        ...options,
        compute: options.compute,
      })
    : createWorkdirHarnessSandbox({
        ...options,
        compute: options.compute,
      });
}

export function requireAiSdkHarnessCompute(
  compute: SandboxExecutorConfig,
): AiSdkHarnessCompute {
  if (
    (compute.provider !== "sandbox" && compute.provider !== "lambda") ||
    compute.persistent !== true
  ) {
    throw new Error(
      "config.harness requires a persistent sandbox using the sandbox or lambda provider",
    );
  }

  return compute as AiSdkHarnessCompute;
}

function createMicrovmHarnessSandbox(
  options: AiSdkHarnessSandboxOptions & {
    compute: Extract<AiSdkHarnessCompute, { provider: "lambda" }>;
  },
): AiSdkHarnessSandbox {
  const bridgePort = options.bridgePort ?? DEFAULT_HARNESS_BRIDGE_PORT;
  const reservationKey = versionScopedReservationKey(
    options.reservationKey,
    options.type,
    options.compute.controlPlane?.sandboxConfigId,
  );
  const compute = {
    ...options.compute,
    onCreate: [
      ENSURE_HARNESS_WORKSPACE_COMMAND,
      ENSURE_PNPM_COMMAND,
      ...(options.compute.onCreate ?? []),
    ],
  };
  const sandbox = createBroodsSandbox({
    driver: createMicrovmHarnessDriver({
      reservationKey: reservationKey,
      config: compute,
      metadata: options.metadata,
      onUsage: options.onUsage,
      ports: [bridgePort],
      bridge: !options.harnessV2,
      shared: options.shared,
    }),
    providerId: `broods-microvm-${options.type}`,
    ...harnessV2Session(options),
  });

  return {
    bridgePort: bridgePort,
    reservationKey: reservationKey,
    sandbox: sandbox,
  };
}

function createWorkdirHarnessSandbox(
  options: AiSdkHarnessSandboxOptions & {
    compute: Extract<AiSdkHarnessCompute, { provider: "sandbox" }>;
  },
): AiSdkHarnessSandbox {
  const bridgePort = options.bridgePort ?? DEFAULT_HARNESS_BRIDGE_PORT;
  const reservationKey = versionScopedReservationKey(
    options.reservationKey,
    options.type,
    options.compute.controlPlane?.sandboxConfigId,
  );
  const compute = {
    ...options.compute,
    onCreate: [ENSURE_PNPM_COMMAND, ...(options.compute.onCreate ?? [])],
  };
  const sandbox = createBroodsSandbox({
    driver: createWorkdirHarnessDriver({
      reservationKey: reservationKey,
      config: compute,
      metadata: options.metadata,
      onUsage: options.onUsage,
      ports: [bridgePort],
      bridge: !options.harnessV2,
      shared: options.shared,
    }),
    providerId: `broods-workdir-${options.type}`,
    ...harnessV2Session(options),
  });

  return {
    bridgePort: bridgePort,
    reservationKey: reservationKey,
    sandbox: sandbox,
  };
}

function harnessV2Session(
  options: AiSdkHarnessSandboxOptions,
): Pick<BroodsSandboxProviderOptions, "harnessV2"> {
  return options.harnessV2
    ? { harnessV2: { sandboxId: options.reservationKey } }
    : {};
}

// An adapter version bump reserves a fresh machine, and so does another sandbox config.
function versionScopedReservationKey(
  reservationKey: string,
  type: AiSdkHarnessType,
  sandboxConfigId: string | undefined,
): string {
  return configScopedKey(
    `${reservationKey}:${type}:${harnessAdapterVersion(type)}`,
    sandboxConfigId,
  );
}
