import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJobRead, readScript } from "../../src/harness/sandbox/jobs.ts";
import type {
  SandboxJobRead,
  SandboxJobReadRequest,
} from "../../src/harness/sandbox/types.ts";

const JOB_ID = "job_1";

/** A job's files as its wrapper leaves them; without `exitCode` it is still running. */
export function jobFiles(log: string, exitCode?: number): string {
  const dir = mkdtempSync(join(tmpdir(), "broods-job-"));
  process.on("exit", (): void => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, `${JOB_ID}.log`), log);
  if (exitCode === undefined) {
    writeFileSync(join(dir, `${JOB_ID}.running`), "");
  } else writeFileSync(join(dir, `${JOB_ID}.exit`), `${exitCode}\n`);

  return dir;
}

/** Runs the real read script against `jobsDir`, as an executor does inside a machine. */
export async function readJobLocally(
  jobsDir: string,
  request: SandboxJobReadRequest,
): Promise<SandboxJobRead> {
  const child = Bun.spawn(["bash", "-c", readScript(jobsDir, request)], {
    stdout: "pipe",
  });

  return parseJobRead(request.jobId, await new Response(child.stdout).text());
}
