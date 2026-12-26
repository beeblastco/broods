import { z } from "zod";
import {
  MAX_OUTPUT_BYTES,
  MAX_TIMEOUT_MS,
} from "../../../../cloudflare-worker/src/limits.ts";
import type { WorkerWorkspace } from "../../../../cloudflare-worker/src/contract.ts";
import type { SandboxExecResponse } from "../../shared/domain/sandbox-config.ts";
import { getHarnessPublicUrl } from "../../shared/env.ts";
import type { SandboxRunMetadata } from "../../shared/sandbox-sizes.ts";
import { FILE_SYSTEM_FILES_PREFIX } from "../../file-system-files.ts";
import { recordUsage } from "../plan-limits.ts";
import {
  fileSystemDiskToken,
  revokeSandboxTokens,
} from "./file-system-mount.ts";
import { getSandboxExternalId } from "./instance-store.ts";
import {
  callPlatformWorker,
  PlatformWorkerError,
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
  assertNamesWorkspace,
  execRunResult,
  mergeSandboxEnv,
  parseExecResponse,
  requiredWorkspacePath,
  requestNamespace,
  sandboxReservationKey,
} from "./utils.ts";

const LABEL = "cloudflare v8 worker";
const WORKER_OVERHEAD_MS = 15_000;
// Worker answers after its isolate ran: a store conflict, a disk too large, a runtime failure.
// A released sandbox answers 410 before anything runs, so it is not here.
const RAN_STATUSES: ReadonlySet<number> = new Set([409, 413, 500]);
// So two commands never start from the same stored files; the Worker's conditional write backs it.
const runsByReservation = new Map<string, Promise<unknown>>();

const statusResult = z.object({ exists: z.boolean() });

export function workerConnection(): PlatformWorkerConnection {
  return platformWorkerConnection(
    "CLOUDFLARE_WORKER_URL",
    "CLOUDFLARE_WORKER_API_KEY",
    "worker",
  );
}

export class WorkerSandboxExecutor implements SandboxExecutor {
  readonly #config: SandboxExecutorConfig;

  constructor(config: SandboxExecutorConfig) {
    this.#config = config;
  }

  async run(request: SandboxRunRequest): Promise<SandboxRunResult> {
    const startedAt = Date.now();
    const key = sandboxReservationKey(request, this.#config);
    if (key)
      assertNamesWorkspace(
        request,
        key,
        "A worker sandbox has its workspace only while a command of its agent runs, so only its agent can run one",
      );
    const reserved =
      this.#config.persistent === true && key !== undefined
        ? await reservePlatformSandbox(
            "worker",
            this.#config.controlPlane?.accountId,
            key,
          )
        : undefined;
    if (reserved === undefined || key === undefined) {
      const result = await this.#exec(
        `fp-e-${crypto.randomUUID()}`,
        request,
        false,
      );

      return execRunResult(request, result, "worker", startedAt);
    }
    const result = await serializedByReservation(
      reserved,
      (): Promise<SandboxExecResponse> => this.#exec(reserved, request, true),
    );
    this.#mirror(key, reserved, request.metadata);

    return execRunResult(request, result, "worker", startedAt);
  }

  // Nothing runs between calls, so a reservation with stored files is suspended, not running.
  async getInstanceInfo(
    request: SandboxReservationRef,
  ): Promise<SandboxInstanceInfo | null> {
    const key = sandboxReservationKey(request, this.#config);
    const id = key ? await getSandboxExternalId("worker", key) : null;
    if (!id) return null;
    const response = await callPlatformWorker(
      workerConnection(),
      LABEL,
      `/v1/sandboxes/${id}`,
      "GET",
    );
    const { exists } = statusResult.parse(await response.json());

    return exists ? { externalId: id, state: "suspended" } : null;
  }

  async release(request: SandboxReleaseRequest): Promise<void> {
    await releasePlatformSandbox(
      "worker",
      this.#config,
      request,
      async (id): Promise<void> => {
        await callPlatformWorker(
          workerConnection(),
          LABEL,
          `/v1/sandboxes/${id}`,
          "DELETE",
        );
        await revokeSandboxTokens(requestNamespace(request), id);
      },
    );
  }

  async #exec(
    id: string,
    request: SandboxRunRequest,
    persist: boolean,
  ): Promise<SandboxExecResponse> {
    const timeoutMs = Math.min(request.timeoutSeconds * 1000, MAX_TIMEOUT_MS);
    const startedAt = Date.now();
    const cwd = requiredWorkspacePath(request, "/workspace");
    const workspace = await this.#workspace(id, request, cwd, timeoutMs);
    try {
      const response = await callPlatformWorker(
        workerConnection(),
        LABEL,
        `/v1/sandboxes/${id}/exec`,
        "POST",
        {
          script: request.code,
          args: [],
          cwd: cwd,
          env: mergeSandboxEnv(this.#config.envVars, {
            principal: request.principal,
          }),
          timeoutMs: timeoutMs,
          outputLimitBytes: Math.min(
            request.outputLimitBytes,
            MAX_OUTPUT_BYTES,
          ),
          enableInternet: this.#config.network?.mode === "allow-all",
          persist: persist,
          ...(workspace ? { workspace: workspace } : {}),
        },
        timeoutMs + WORKER_OVERHEAD_MS,
      );
      const result = parseExecResponse(await response.text(), LABEL);
      this.#meter(result.duration_ms, request.metadata);

      return result;
    } catch (error) {
      if (
        error instanceof PlatformWorkerError &&
        RAN_STATUSES.has(error.status)
      )
        this.#meter(Date.now() - startedAt, request.metadata);
      throw error;
    }
  }

  // The platform pays for every isolate, so only a config with no account goes unmetered.
  #meter(durationMs: number, metadata: SandboxRunMetadata | undefined): void {
    const plane = this.#config.controlPlane;
    if (!plane) return;
    recordUsage(
      plane.accountId,
      { workerMs: durationMs, workerRequests: 1 },
      {
        ...(plane.projectId !== undefined
          ? { projectId: plane.projectId }
          : {}),
        ...(plane.sandboxConfigId !== undefined
          ? { sandboxConfigId: plane.sandboxConfigId }
          : {}),
        ...(metadata?.agentId !== undefined
          ? { agentId: metadata.agentId }
          : {}),
        ...(metadata?.workspaceId !== undefined
          ? { workspaceId: metadata.workspaceId }
          : {}),
      },
    );
  }

  // The Worker reaches the disk through core's pass-through, with a token that dies with the call
  // and names the sandbox, so a reserved one's release revokes it.
  async #workspace(
    id: string,
    request: SandboxRunRequest,
    path: string,
    timeoutMs: number,
  ): Promise<WorkerWorkspace | undefined> {
    if (!request.namespace) return undefined;
    const baseUrl = getHarnessPublicUrl();
    if (!baseUrl)
      throw new Error(
        "A worker sandbox reaches its workspace through core: set PUBLIC_BASE_URL",
      );
    const account = this.#config.controlPlane?.accountId;
    if (!account)
      throw new Error("A worker sandbox's workspace needs the run's account");
    const { disk, token } = await fileSystemDiskToken(
      this.#config.storage,
      request.namespace,
      Math.ceil((timeoutMs + WORKER_OVERHEAD_MS) / 1000),
      { aud: "files", account: account, sub: id },
      mountAttribution(this.#config, request),
    );

    return {
      path: path,
      url: `${baseUrl}${FILE_SYSTEM_FILES_PREFIX}`,
      disk: disk,
      token: token,
    };
  }

  #mirror(
    key: string,
    id: string,
    metadata: SandboxRunRequest["metadata"],
  ): void {
    void queueMirrorUpsert({
      controlPlane: this.#config.controlPlane,
      provider: "worker",
      reservationKey: key,
      externalId: id,
      metadata: metadata,
    });
  }
}

function serializedByReservation<T>(
  id: string,
  command: () => Promise<T>,
): Promise<T> {
  const previous = runsByReservation.get(id) ?? Promise.resolve();
  const run = previous.then(command, command);
  const settled = run.then(
    (): void => {},
    (): void => {},
  );
  runsByReservation.set(id, settled);
  void settled.then((): void => {
    if (runsByReservation.get(id) === settled) runsByReservation.delete(id);
  });

  return run;
}
