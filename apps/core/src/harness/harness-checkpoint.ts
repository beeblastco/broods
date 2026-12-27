import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { constants, zstdCompress, zstdDecompress } from "node:zlib";
import type { HarnessAgentNonDurableCheckpoint } from "@ai-sdk/harness/agent";
import { NODE_CRYPTO } from "../shared/node-aead.ts";
import { accountKey } from "./trace-content.ts";

const SEAL_INFO = "broods-harness-checkpoint";
const IV_BYTES = 12;
// Packing one takes some ten times this in memory, and core's pod has 1 GiB for every run.
export const MAX_RAW_CHECKPOINT_BYTES = 32 * 1_024 * 1_024;
// Sent base64-encoded, which must stay under the 16 MiB Convex takes as arguments.
const MAX_SEALED_CHECKPOINT_BYTES = 10 * 1_024 * 1_024;

// The SDK stores its log as base64 of base64, which hides that most of it repeats.
const BASE64_RUN = /[A-Za-z0-9+/]{64,}={0,2}/g;
const LENGTH_BYTES = 4;
// The log repeats a prompt and its images far apart: a 128 MiB window stores them once.
const COMPRESSION = {
  params: {
    [constants.ZSTD_c_enableLongDistanceMatching]: 1,
    [constants.ZSTD_c_windowLog]: 27,
  },
};
const compress = promisify(zstdCompress);
const decompress = promisify(zstdDecompress);

export interface HarnessCheckpoint {
  // Ids of the approvals the turn waits for: the SDK takes answers by id but does not list them.
  openApprovals: string[];
  state: HarnessAgentNonDurableCheckpoint;
}

// Whose checkpoint it is: its bytes open nowhere else.
export interface HarnessCheckpointScope {
  accountId: string;
  conversationKey: string;
}

export interface SealedHarnessCheckpoint {
  rawBytes: number;
  /** Null when the checkpoint is too big to keep. */
  sealed: Uint8Array<ArrayBuffer> | null;
}

// Null when nothing opens: another scope, or sealed under a rotated key.
export async function openHarnessCheckpoint(
  scope: HarnessCheckpointScope,
  sealed: Uint8Array,
): Promise<HarnessCheckpoint | null> {
  try {
    const packed = await NODE_CRYPTO.open(
      accountKey(scope.accountId, SEAL_INFO),
      sealed.subarray(0, IV_BYTES),
      checkpointAad(scope),
      sealed.subarray(IV_BYTES),
    );

    return JSON.parse(wrapBase64(await decompress(packed)).toString("utf8"));
  } catch {
    return null;
  }
}

export async function sealHarnessCheckpoint(
  scope: HarnessCheckpointScope,
  checkpoint: HarnessCheckpoint,
): Promise<SealedHarnessCheckpoint> {
  const raw = JSON.stringify(checkpoint);
  if (raw.length > MAX_RAW_CHECKPOINT_BYTES) {
    return { rawBytes: raw.length, sealed: null };
  }
  const iv = randomBytes(IV_BYTES);
  const sealed = await NODE_CRYPTO.seal(
    accountKey(scope.accountId, SEAL_INFO),
    iv,
    checkpointAad(scope),
    await compress(Buffer.concat(unwrapBase64(Buffer.from(raw))), COMPRESSION),
  );

  const bytes = IV_BYTES + sealed.byteLength;

  return {
    rawBytes: raw.length,
    sealed:
      bytes > MAX_SEALED_CHECKPOINT_BYTES
        ? null
        : Uint8Array.from(Buffer.concat([iv, sealed])),
  };
}

function checkpointAad(scope: HarnessCheckpointScope): Buffer {
  return Buffer.from(
    JSON.stringify([scope.accountId, scope.conversationKey]),
    "utf8",
  );
}

function isCanonicalBase64(run: string): boolean {
  const tail = run.slice(-4);

  return (
    run.length % 4 === 0 &&
    Buffer.from(tail, "base64").toString("base64") === tail
  );
}

// Length-prefixed parts that alternate: plain bytes, then a base64 run as what it decodes to.
function unwrapBase64(bytes: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  const push = (chunks: Buffer[]): void => {
    const length = Buffer.alloc(LENGTH_BYTES);
    length.writeUInt32LE(
      chunks.reduce((total, chunk): number => total + chunk.byteLength, 0),
    );
    parts.push(length);
    for (const chunk of chunks) parts.push(chunk);
  };
  let end = 0;
  for (const { 0: run, index } of bytes
    .toString("latin1")
    .matchAll(BASE64_RUN)) {
    if (!isCanonicalBase64(run)) continue;
    push([bytes.subarray(end, index)]);
    push(unwrapBase64(Buffer.from(run, "base64")));
    end = index + run.length;
  }
  push([bytes.subarray(end)]);

  return parts;
}

function wrapBase64(unwrapped: Buffer): Buffer {
  const parts: Buffer[] = [];
  let isRun = false;
  for (let start = 0; start < unwrapped.byteLength; isRun = !isRun) {
    const from = start + LENGTH_BYTES;
    start = from + unwrapped.readUInt32LE(start);
    const part = unwrapped.subarray(from, start);
    parts.push(isRun ? Buffer.from(wrapBase64(part).toString("base64")) : part);
  }

  return Buffer.concat(parts);
}
