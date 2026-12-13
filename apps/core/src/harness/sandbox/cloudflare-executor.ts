// A Container that sleeps loses its disk: persistent means one warm machine, not durable files.

import { posix } from "node:path";
import { z } from "zod";
import {
  MAX_OUTPUT_BYTES,
  MAX_TIMEOUT_MS,
} from "../../../../cloudflare-sandbox/src/limits.ts";
import type { SandboxExecResponse } from "../../shared/domain/sandbox-config.ts";
import { toErrorMessage } from "../../shared/errors.ts";
import { waitUntil } from "../../shared/in-flight.ts";
import { logWarn } from "../../shared/log.ts";
import { resolveSandboxLifecycle } from "../../shared/sandbox.ts";
import { CLOUDFLARE_INSTANCE_TYPES } from "../../shared/sandbox-sizes.ts";
import {
  byeolDrainAllScript,
  byeolMount,
  revokeSandboxTokens,
  withDrain,
} from "./byeol-mount.ts";
import { getSandboxExternalId } from "./instance-store.ts";
import {
  callPlatformWorker,
  platformWorkerConnection,
  releasePlatformSandbox,
  reservePlatformSandbox,
  type PlatformWorkerConnection,
} from "./platform-worker.ts";
import type {
  SandboxExecutor,
  SandboxExecutorConfig,
  SandboxInstanceInfo,
  SandboxReleaseRequest,
  SandboxReservationRef,
  SandboxRunRequest,
  SandboxRunResult,
} from "./types.ts";
import { queueMirrorUpsert } from "./mirror-writes.ts";
import { mountAttribution } from "./s3-mount.ts";
import {
  configuredSandboxSpecs,
  execRunResult,
  mergeSandboxEnv,
  meterEphemeralSandbox,
  parseExecResponse,
  reachesByeol,
  requiredWorkspacePath,
  sandboxReservationKey,
  shellQuote,
} from "./utils.ts";

const RUN_IN_CWD =
  'mkdir -p -- "$1" && cd -- "$1" && exec bash -lc "$2" bash "${@:3}"';
const BRIDGE_OVERHEAD_MS = 60_000;
// How long an ephemeral Container outlives its command if its DELETE fails.
const EPHEMERAL_IDLE_GRACE_SECONDS = 60;
const LABEL = "cloudflare sandbox bridge";
const SETUP_TIMEOUT_SECONDS = 60;

const statusResult = z.object({ running: z.boolean() });

export function cloudflareConnection(): PlatformWorkerConnection {
  return platformWorkerConnection(
    "CLOUDFLARE_SANDBOX_URL",
    "CLOUDFLARE_SANDBOX_API_KEY",
    "cloudflare",
  );
}

export class CloudflareSandboxExecutor implements SandboxExecutor {
  readonly #config: SandboxExecutorConfig;

  constructor(config: SandboxExecutorConfig) {
    this.#config = config;
  }

  async run(request: SandboxRunRequest): Promise<SandboxRunResult> {
    const startedAt = Date.now();
    if (reachesByeol(request) && this.#config.network?.mode !== "allow-all")
      throw new Error(
        "a workspace mounts on a cloudflare sandbox only with network allow-all: a Container has no allow-list, and the mount dials the deployment's file server",
      );
    const key = sandboxReservationKey(request);
    const controlPlane = this.#config.controlPlane;
    const reserved =
      this.#config.persistent === true && key !== undefined
        ? await reservePlatformSandbox(
            "cloudflare",
            controlPlane?.accountId,
            key,
          )
        : undefined;
    const id = reserved ?? `fp-e-${crypto.randomUUID()}`;
    const endMeter = reserved
      ? undefined
      : meterEphemeralSandbox(
          controlPlane,
          "cloudflare",
          id,
          request.metadata,
          () => configuredSandboxSpecs(this.#config),
        );
    try {
      return await withDrain(async (drainWith) => {
        const drain = await this.#mountWorkspace(id, request, reserved);
        // The Container is destroyed next, so what the mount holds must reach Byeol first.
        if (!reserved && drain)
          drainWith(async (): Promise<void> => {
            await this.#setup(id, drain, {}, request, false, "drain");
          });
        const response = await this.#exec(
          id,
          [
            "bash",
            "-c",
            RUN_IN_CWD,
            "bash",
            requiredWorkspacePath(request, "/workspace"),
            request.code,
          ],
          request,
          reserved !== undefined,
        );
        if (reserved && key) this.#mirror(key, reserved, request.metadata);

        return execRunResult(request, response, "cloudflare", startedAt);
      });
    } finally {
      if (!reserved) {
        waitUntil(
          this.#destroy(id).then(
            (): void => endMeter?.(),
            (error: unknown): void =>
              logWarn("cloudflare sandbox destroy failed", {
                id: id,
                error: toErrorMessage(error),
              }),
          ),
        );
        waitUntil(revokeSandboxTokens(request.namespace, id));
      }
    }
  }

  async getInstanceInfo(
    request: SandboxReservationRef,
  ): Promise<SandboxInstanceInfo | null> {
    const key = sandboxReservationKey(request);
    const id = key ? await getSandboxExternalId("cloudflare", key) : null;
    if (!id) return null;

    return (await this.#running(id))
      ? { externalId: id, state: "running" }
      : null;
  }

  async release(request: SandboxReleaseRequest): Promise<void> {
    await releasePlatformSandbox(
      "cloudflare",
      this.#config.controlPlane?.accountId,
      request,
      async (id): Promise<void> => {
        // A sleeping Container holds no mount, and a drain exec would only wake it.
        if (await this.#running(id))
          await this.#setup(
            id,
            byeolDrainAllScript(),
            {},
            { timeoutSeconds: SETUP_TIMEOUT_SECONDS },
            true,
            "drain",
          ).catch((error: unknown): void =>
            logWarn("cloudflare workspace drain before release failed", {
              id: id,
              error: toErrorMessage(error),
            }),
          );
        await this.#destroy(id);
        await revokeSandboxTokens(
          request.namespace ?? request.reservationKey,
          id,
        );
      },
    );
  }

  async #destroy(id: string): Promise<void> {
    await callPlatformWorker(
      cloudflareConnection(),
      LABEL,
      `/v1/sandboxes/${id}`,
      "DELETE",
    );
  }

  async #exec(
    id: string,
    argv: string[],
    request: Pick<
      SandboxRunRequest,
      "env" | "outputLimitBytes" | "principal" | "timeoutSeconds"
    >,
    reserved: boolean,
    accountEnv = true,
  ): Promise<SandboxExecResponse> {
    const timeoutMs = Math.min(request.timeoutSeconds * 1000, MAX_TIMEOUT_MS);
    const response = await callPlatformWorker(
      cloudflareConnection(),
      LABEL,
      `/v1/sandboxes/${id}/exec`,
      "POST",
      {
        argv: argv,
        env: accountEnv
          ? mergeSandboxEnv(this.#config.envVars, {
              principal: request.principal,
              ...(request.env ? { requestEnv: request.env } : {}),
            })
          : (request.env ?? {}),
        timeoutMs: timeoutMs,
        outputLimitBytes: Math.min(request.outputLimitBytes, MAX_OUTPUT_BYTES),
        idleTimeoutSeconds: reserved
          ? resolveSandboxLifecycle(this.#config.lifecycle).idleTimeoutSeconds
          : Math.ceil(timeoutMs / 1000) + EPHEMERAL_IDLE_GRACE_SECONDS,
        enableInternet: this.#config.network?.mode === "allow-all",
        instance: CLOUDFLARE_INSTANCE_TYPES[this.#config.size ?? "xsmall"].name,
      },
      timeoutMs + BRIDGE_OVERHEAD_MS,
    );

    return parseExecResponse(await response.text(), LABEL);
  }

  async #running(id: string): Promise<boolean> {
    const response = await callPlatformWorker(
      cloudflareConnection(),
      LABEL,
      `/v1/sandboxes/${id}`,
      "GET",
    );

    return statusResult.parse(await response.json()).running;
  }

  // Every call: a Container that slept lost its FUSE mount. The token rides only this setup
  // exec's env, never the agent's. Answers the drain script.
  async #mountWorkspace(
    id: string,
    request: SandboxRunRequest,
    reserved: string | undefined,
  ): Promise<string | undefined> {
    if (!request.namespace) return undefined;
    const path = requiredWorkspacePath(request, "/workspace");
    const mountPath = shellQuote(path);
    const mount = await byeolMount(
      this.#config.storage,
      request.namespace,
      (): string => mountPath,
      mountAttribution(this.#config, request),
      id,
      request.mount?.root,
    );
    await this.#setup(
      id,
      `mkdir -p ${shellQuote(posix.dirname(path))} ${mountPath}\n${mount.script}`,
      mount.env,
      request,
      reserved !== undefined,
      "mount",
    );

    return mount.drain;
  }

  // A setup exec gets only its own env: no run identity, no account variables.
  async #setup(
    id: string,
    script: string,
    env: Record<string, string>,
    request: Pick<SandboxRunRequest, "timeoutSeconds"> &
      Partial<Pick<SandboxRunRequest, "outputLimitBytes">>,
    reserved: boolean,
    step: "mount" | "drain",
  ): Promise<void> {
    const response = await this.#exec(
      id,
      ["bash", "-c", script],
      {
        env: env,
        outputLimitBytes: request.outputLimitBytes ?? MAX_OUTPUT_BYTES,
        timeoutSeconds: Math.min(request.timeoutSeconds, SETUP_TIMEOUT_SECONDS),
      },
      reserved,
      false,
    );
    if (response.exit_code !== 0)
      throw new Error(
        `Cloudflare workspace ${step} failed\n${[response.stderr, response.stdout].filter(Boolean).join("\n")}`,
      );
  }

  // Called only once the Container answered, so a start that failed is never billed.
  #mirror(
    key: string,
    id: string,
    metadata: SandboxRunRequest["metadata"],
  ): void {
    void queueMirrorUpsert({
      controlPlane: this.#config.controlPlane,
      provider: "cloudflare",
      reservationKey: key,
      externalId: id,
      metadata: metadata,
      options: { specs: configuredSandboxSpecs(this.#config) },
    });
  }
}
