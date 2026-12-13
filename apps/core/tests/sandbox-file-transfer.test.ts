import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  downloadSandboxFile,
  sandboxFilePath,
  uploadSandboxFile,
} from "../src/harness/sandbox/file-transfer.ts";
import type {
  SandboxExecutor,
  SandboxRunRequest,
  SandboxRunResult,
} from "../src/harness/sandbox/types.ts";

// Runs each command in this machine's bash, as a provider with no file API would.
function localShell(): SandboxExecutor & { runs: number } {
  const executor = {
    runs: 0,
    run: async (request: SandboxRunRequest): Promise<SandboxRunResult> => {
      executor.runs += 1;
      const child = Bun.spawnSync(["bash", "-c", request.code]);
      const stdout = child.stdout.toString();

      return {
        ok: child.exitCode === 0,
        runtime: "bash",
        exitCode: child.exitCode,
        stdout: stdout.slice(0, request.outputLimitBytes),
        stderr: child.stderr.toString(),
        durationMs: 1,
        truncated: stdout.length > request.outputLimitBytes,
        provider: "machine",
      };
    },
  };

  return executor;
}

describe("sandbox file transfer through commands", () => {
  it("uploads and downloads 1 MiB of random bytes unchanged, in chunks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "broods-files-"));
    const path = join(dir, "nested", "f.bin");
    const bytes = crypto.getRandomValues(new Uint8Array(1024 * 1024));
    const shell = localShell();

    await uploadSandboxFile(shell, { reservationKey: "k", path: path }, bytes);

    expect(shell.runs).toBeGreaterThan(10);
    expect(Buffer.compare(readFileSync(path), bytes)).toBe(0);
    const read = await downloadSandboxFile(shell, "machine", {
      reservationKey: "k",
      path: path,
    });
    expect(Buffer.compare(Buffer.from(read ?? []), bytes)).toBe(0);
  });

  it("answers null for a missing file and replaces a file already there", async () => {
    const dir = mkdtempSync(join(tmpdir(), "broods-files-"));
    const path = join(dir, "f.txt");
    writeFileSync(path, "old contents that are longer");
    const shell = localShell();

    await uploadSandboxFile(
      shell,
      { reservationKey: "k", path: path },
      new TextEncoder().encode("new"),
    );

    expect(readFileSync(path, "utf8")).toBe("new");
    expect(
      await downloadSandboxFile(shell, "machine", {
        reservationKey: "k",
        path: join(dir, "missing"),
      }),
    ).toBeNull();
  });

  it("takes absolute paths only", () => {
    expect(sandboxFilePath("/tmp/a")).toBe("/tmp/a");
    expect(() => sandboxFilePath("tmp/a")).toThrow("absolute path");
    expect(() => sandboxFilePath("/tmp/a\nb")).toThrow("absolute path");
    expect(() => sandboxFilePath(null)).toThrow("absolute path");
  });
});
