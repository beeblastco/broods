// One GitHub Actions job on a fresh sandbox: Convex hands over a JIT runner config, core runs
// the runner once and reports when its sandbox is gone. In-cluster only, like apply runs.

import { z } from "zod";
import { extractBearerToken, isServiceToken } from "../shared/auth.ts";
import { adminMutation, internal } from "../shared/convex/client.ts";
import {
  errorResponse,
  jsonResponse,
  methodNotAllowed,
  type CoreRequest,
} from "../shared/http.ts";
import { waitUntil } from "../shared/in-flight.ts";
import { logError } from "../shared/log.ts";
import { workspaceSandboxLimits } from "../shared/sandbox.ts";
import { getStorage } from "../shared/storage.ts";
import { sandboxControlPlane } from "../shared/workspaces.ts";
import { createSandboxExecutor } from "./sandbox/index.ts";

export const RUNNER_JOB_PATH = "/v1/runner-jobs";

const OUTPUT_TAIL = 2000;
// The JIT config and download URL ride the exec's own env, never the script text.
const RUNNER_SCRIPT = [
  "set -eu",
  'dir="$(mktemp -d)"',
  'cd "$dir"',
  'curl -fsSL "$BROODS_RUNNER_URL" -o runner.tar.gz',
  "tar xzf runner.tar.gz",
  "export RUNNER_ALLOW_RUNASROOT=1",
  './run.sh --jitconfig "$BROODS_RUNNER_JIT"',
].join("\n");

const runnerJobSchema = z.object({
  jobRowId: z.string(),
  accountId: z.string(),
  sandboxId: z.string(),
  jitConfig: z.string().min(1),
  runnerUrl: z.string().url(),
});

/** `POST /v1/runner-jobs`: 202 once the job's sandbox is starting; Convex hears when it ends. */
export async function handleRunnerJobRequest(
  request: CoreRequest,
): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowed(["POST"]);
  const token = extractBearerToken(request.headers.authorization);
  if (!token || !isServiceToken(request.headers, token))
    return errorResponse(401, "Unauthorized");
  const parsed = runnerJobSchema.safeParse(JSON.parse(request.body));
  if (!parsed.success) return errorResponse(400, "Invalid runner job");
  const job = parsed.data;
  const record = await getStorage().sandboxConfigs.getById(
    job.accountId,
    job.sandboxId,
  );
  if (!record) return errorResponse(404, "Sandbox not found");
  const config = {
    ...record.config,
    persistent: false,
    controlPlane: sandboxControlPlane(job.accountId, record),
  };
  waitUntil(
    (async (): Promise<void> => {
      let error: string | undefined;
      try {
        const result = await createSandboxExecutor(config).run({
          code: RUNNER_SCRIPT,
          timeoutSeconds: workspaceSandboxLimits(config.provider)
            .maxTimeoutSeconds,
          outputLimitBytes: OUTPUT_TAIL,
          env: {
            BROODS_RUNNER_JIT: job.jitConfig,
            BROODS_RUNNER_URL: job.runnerUrl,
          },
        });
        if (result.exitCode !== 0)
          error = `Runner exited ${result.exitCode}: ${result.stderr.slice(-OUTPUT_TAIL)}`;
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      await adminMutation(internal.githubRunners.finish, {
        jobRowId: job.jobRowId,
        ...(error ? { error: error } : {}),
      }).catch((err: unknown): void => {
        logError("Runner job end was not recorded", {
          jobRowId: job.jobRowId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    })(),
  );

  return jsonResponse(202, { accepted: true });
}
