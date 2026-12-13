import { ClientError } from "@broods/convex/model/clientError";
import { workspaceSandboxLimits } from "../../shared/sandbox.ts";
import type {
  SandboxExecutor,
  SandboxFileRef,
  SandboxProvider,
  SandboxRunResult,
} from "./types.ts";
import { shellQuote } from "./utils.ts";

// Base64 of a chunk rides one shell word, which Linux caps at 128 KiB.
const UPLOAD_CHUNK_BYTES = 72 * 1024;
const MAX_DOWNLOAD_CHUNK_BYTES = 1024 * 1024;
const MISSING_EXIT = 44;
const CHUNK_TIMEOUT_SECONDS = 60;

export const MAX_SANDBOX_FILE_BYTES = 32 * 1024 * 1024;

/** A file's bytes out of a reservation, or null when there is no such file. */
export async function downloadSandboxFile(
  executor: SandboxExecutor,
  provider: SandboxProvider,
  ref: SandboxFileRef,
): Promise<Uint8Array | null> {
  if (executor.readFile) return await executor.readFile(ref);
  const path = shellQuote(ref.path);
  const sized = await run(
    executor,
    ref,
    `[ -f ${path} ] || exit ${MISSING_EXIT}; wc -c < ${path}`,
    1024,
  );
  if (sized.exitCode === MISSING_EXIT) return null;
  const size = Number(sized.stdout.trim());
  if (!sized.ok || !Number.isSafeInteger(size))
    throw new Error(`could not read ${ref.path}: ${sized.stderr.trim()}`);
  if (size > MAX_SANDBOX_FILE_BYTES) throw tooLarge();
  const outputLimit = workspaceSandboxLimits(provider).maxOutputLimitBytes;
  const chunk = Math.min(
    MAX_DOWNLOAD_CHUNK_BYTES,
    Math.floor((outputLimit * 3) / 4 / 1024) * 1024 - 1024,
  );
  const bytes = new Uint8Array(size);
  for (let offset = 0; offset < size; offset += chunk) {
    const part = await run(
      executor,
      ref,
      `dd if=${path} bs=${chunk} skip=${offset / chunk} count=1 2>/dev/null | base64 | tr -d '\\n'`,
      outputLimit,
    );
    if (!part.ok || part.truncated)
      throw new Error(`could not read ${ref.path}: ${part.stderr.trim()}`);
    bytes.set(Buffer.from(part.stdout.trim(), "base64"), offset);
  }

  return bytes;
}

/** Writes a whole file into a reservation, its parent directories made, replacing any file. */
export async function uploadSandboxFile(
  executor: SandboxExecutor,
  ref: SandboxFileRef,
  bytes: Uint8Array,
): Promise<void> {
  if (bytes.byteLength > MAX_SANDBOX_FILE_BYTES) throw tooLarge();
  if (executor.writeFile) {
    await executor.writeFile(ref, bytes);

    return;
  }
  const path = shellQuote(ref.path);
  const partial = shellQuote(
    `${ref.path}.broods-upload-${crypto.randomUUID().slice(0, 8)}`,
  );
  try {
    await expectOk(
      run(executor, ref, `mkdir -p "$(dirname ${path})" && : > ${partial}`),
      ref,
    );
    for (
      let offset = 0;
      offset < bytes.byteLength;
      offset += UPLOAD_CHUNK_BYTES
    ) {
      const encoded = Buffer.from(
        bytes.subarray(offset, offset + UPLOAD_CHUNK_BYTES),
      ).toString("base64");
      await expectOk(
        run(
          executor,
          ref,
          `printf '%s' '${encoded}' | base64 -d >> ${partial}`,
        ),
        ref,
      );
    }
    await expectOk(run(executor, ref, `mv -f ${partial} ${path}`), ref);
  } catch (error) {
    await run(executor, ref, `rm -f ${partial}`).catch(() => {});
    throw error;
  }
}

/** An absolute path with no NUL or newline, as the file routes take it. */
export function sandboxFilePath(value: string | null): string {
  if (!value || !value.startsWith("/") || /[\0\n\r]/.test(value))
    throw new ClientError(
      "path must be an absolute path without NUL or newline",
    );

  return value;
}

async function expectOk(
  pending: Promise<SandboxRunResult>,
  ref: SandboxFileRef,
): Promise<void> {
  const result = await pending;
  if (!result.ok)
    throw new Error(
      `could not write ${ref.path}: ${(result.stderr || result.stdout).trim()}`,
    );
}

function run(
  executor: SandboxExecutor,
  ref: SandboxFileRef,
  code: string,
  outputLimitBytes = 4096,
): Promise<SandboxRunResult> {
  return executor.run({
    code: code,
    reservationKey: ref.reservationKey,
    timeoutSeconds: CHUNK_TIMEOUT_SECONDS,
    outputLimitBytes: outputLimitBytes,
  });
}

function tooLarge(): ClientError {
  return new ClientError(
    `a sandbox file transfer takes up to ${MAX_SANDBOX_FILE_BYTES / 1024 / 1024} MiB`,
  );
}
