// Node runtime only ("use node" actions). Metadata must match core's src/shared/s3.ts.

import {
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type HeadObjectCommandOutput,
  type _Object,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { s3Client, type S3Access } from "./aws";
import { ClientError } from "./clientError";

// The workdir FUSE mount presents these to the sandbox guest as file owner and group.
const SANDBOX_GID = "990";
const SANDBOX_UID = "993";
const RETRYABLE_DELETE_CODES = new Set([
  "InternalError",
  "ServiceUnavailable",
  "SlowDown",
]);
const DELETE_ATTEMPTS = 3;
// Under the SDK's 50 sockets per client and far under S3's 3,500 writes a second per prefix.
const S3_CONCURRENCY = 16;

export interface S3ObjectInfo {
  key: string;
  size?: number;
  lastModified?: string;
  etag?: string;
}

/** An ETag without its quotes, and without the mark of a weak one: a store can send both forms. */
export function bareETag(etag: string | undefined): string | undefined {
  return etag?.replace(/^(W\/)?"|"$/g, "");
}

/** The copy keeps the source's content type and POSIX metadata, as S3 does by default. */
export async function copyS3Object(
  sourceBucket: string,
  sourceKey: string,
  destinationBucket: string,
  destinationKey: string,
  access?: S3Access,
): Promise<void> {
  const client = await s3Client(access);
  await client.send(
    new CopyObjectCommand({
      Bucket: destinationBucket,
      Key: destinationKey,
      CopySource: `${sourceBucket}/${encodeURIComponent(sourceKey).replace(/%2F/g, "/")}`,
    }),
  );
}

export async function deleteS3Object(
  bucket: string,
  key: string,
  access?: S3Access,
): Promise<void> {
  const client = await s3Client(access);
  await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}

export async function deleteS3Prefix(
  bucket: string,
  prefix: string,
  access?: S3Access,
): Promise<number> {
  const client = await s3Client(access);
  let deleted = 0;
  let continuationToken: string | undefined;
  do {
    const page = await client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
        MaxKeys: 1000,
      }),
    );
    let keys = (page.Contents ?? []).flatMap((item) =>
      item.Key ? [item.Key] : [],
    );
    const pageSize = keys.length;
    for (let attempt = 1; keys.length > 0; attempt += 1) {
      if (attempt > 1) {
        await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** attempt));
      }
      const { Errors: errors = [] } = await client.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: keys.map((key) => ({ Key: key })), Quiet: true },
        }),
      );
      const [first] = errors;
      if (
        first &&
        (attempt === DELETE_ATTEMPTS ||
          errors.some(
            (error) =>
              !error.Key || !RETRYABLE_DELETE_CODES.has(error.Code ?? ""),
          ))
      ) {
        throw new Error(
          `S3 could not delete ${errors.length} of ${pageSize} objects under ${prefix} in ${bucket}, first ${first.Key}: ${first.Code} ${first.Message ?? ""}`.trim(),
        );
      }
      keys = errors.flatMap((error) => (error.Key ? [error.Key] : []));
    }
    deleted += pageSize;
    continuationToken = page.NextContinuationToken;
  } while (continuationToken);

  return deleted;
}

// `root` ends in "/" or is empty. Keys scoped to a customer's prefix cannot write above it.
// Skips the folders in `marked` and adds those it writes, so one set can serve many keys.
export async function ensureS3DirectoryMarkers(
  bucket: string,
  key: string,
  root: string,
  access?: S3Access,
  marked: Set<string> = new Set(),
): Promise<void> {
  // Cut by one, as a marker's own key ends in a slash. Empty parts stay: `a//b` is not `a/b`.
  const parts = key.slice(0, -1).split("/");
  parts.pop();

  let prefix = "";
  for (const part of parts) {
    prefix = prefix ? `${prefix}/${part}` : part;
    const marker = `${prefix}/`;
    if (!part || !marker.startsWith(root) || marked.has(marker)) continue;
    // Before the write, so calls that run side by side do not write it twice.
    marked.add(marker);
    await writeS3Object(
      bucket,
      marker,
      "",
      { contentType: "application/x-directory" },
      access,
    );
  }
}

/** One object without its body. A list, because a role that may list only under a prefix gets 403,
 * not 404, for a HEAD on a key that does not exist. */
export async function findS3Object(
  bucket: string,
  key: string,
  access?: S3Access,
): Promise<S3ObjectInfo | null> {
  const client = await s3Client(access);
  const result = await client.send(
    new ListObjectsV2Command({ Bucket: bucket, Prefix: key, MaxKeys: 1 }),
  );
  // The key itself sorts before every longer one.
  const [item] = result.Contents ?? [];

  return item?.Key === key ? objectInfo(item, key) : null;
}

/**
 * Runs a few at a time. After a failure it starts no more, and rejects once none is running, with
 * the error that is meant for the caller if there is one.
 */
export async function forEachS3<T>(
  items: T[],
  run: (item: T) => Promise<void>,
): Promise<void> {
  const errors: unknown[] = [];
  let next = 0;
  const work = async (): Promise<void> => {
    while (next < items.length && errors.length === 0) {
      try {
        await run(items[next++]!);
      } catch (error) {
        errors.push(error);
      }
    }
  };
  await Promise.all(Array.from({ length: S3_CONCURRENCY }, work));
  if (errors.length > 0)
    throw errors.find((error) => error instanceof ClientError) ?? errors[0];
}

export async function getS3ObjectUrl(
  bucket: string,
  key: string,
  options: { expiresInSeconds?: number } = {},
  access?: S3Access,
): Promise<string> {
  const client = await s3Client(access);

  return getSignedUrl(
    client,
    new GetObjectCommand({ Bucket: bucket, Key: key }),
    {
      expiresIn: options.expiresInSeconds ?? 300,
    },
  );
}

export async function headS3Object(
  bucket: string,
  key: string,
  access?: S3Access,
): Promise<HeadObjectCommandOutput | null> {
  const client = await s3Client(access);
  try {
    return await client.send(
      new HeadObjectCommand({ Bucket: bucket, Key: key }),
    );
  } catch (err) {
    if (isMissingS3Error(err)) {
      return null;
    }
    throw err;
  }
}

export function isMissingS3Error(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }

  const candidate = error as {
    name?: string;
    code?: string;
    Code?: string;
    status?: number;
    $metadata?: { httpStatusCode?: number };
  };

  return (
    candidate.name === "NoSuchKey" ||
    candidate.name === "NotFound" ||
    (candidate.name === "S3Error" && candidate.status === 404) ||
    candidate.code === "NoSuchKey" ||
    candidate.Code === "NoSuchKey" ||
    candidate.$metadata?.httpStatusCode === 404
  );
}

export async function listS3Prefix(
  bucket: string,
  prefix: string,
  access?: S3Access,
): Promise<S3ObjectInfo[]> {
  const client = await s3Client(access);
  const objects: S3ObjectInfo[] = [];
  let continuationToken: string | undefined;

  do {
    const result = await client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
        MaxKeys: 1000,
      }),
    );

    for (const item of result.Contents ?? []) {
      if (!item.Key) {
        continue;
      }
      objects.push(objectInfo(item, item.Key));
    }

    continuationToken = result.NextContinuationToken;
  } while (continuationToken);

  return objects;
}

export async function readS3Bytes(
  bucket: string,
  key: string,
  access?: S3Access,
): Promise<Uint8Array> {
  return (await readS3Object(bucket, key, access)).bytes;
}

/** The bytes with the ETag they were sent under. */
export async function readS3Object(
  bucket: string,
  key: string,
  access?: S3Access,
): Promise<{ bytes: Uint8Array; etag?: string }> {
  const client = await s3Client(access);
  const result = await client.send(
    new GetObjectCommand({ Bucket: bucket, Key: key }),
  );
  if (!result.Body) {
    throw new Error(`S3 object has no body: ${key}`);
  }

  return {
    bytes: await result.Body.transformToByteArray(),
    etag: bareETag(result.ETag),
  };
}

export async function readS3Text(bucket: string, key: string): Promise<string> {
  return new TextDecoder().decode(await readS3Bytes(bucket, key));
}

export async function s3ObjectExists(
  bucket: string,
  key: string,
  access?: S3Access,
): Promise<boolean> {
  return (await findS3Object(bucket, key, access)) !== null;
}

/** Null when there is no object, Infinity when the store does not say its size. */
export async function s3ObjectSize(
  bucket: string,
  key: string,
  access?: S3Access,
): Promise<number | null> {
  const object = await findS3Object(bucket, key, access);

  return object ? (object.size ?? Infinity) : null;
}

export async function writeS3Object(
  bucket: string,
  key: string,
  body: string | Uint8Array,
  options: {
    contentType?: string;
    executable?: boolean;
    metadata?: Record<string, string>;
  } = {},
  access?: S3Access,
): Promise<number> {
  const size = typeof body === "string" ? body.length : body.byteLength;
  const client = await s3Client(access);
  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ...(options.contentType ? { ContentType: options.contentType } : {}),
      Metadata: {
        ...posixMetadata(
          key.endsWith("/") ? "directory" : "file",
          options.executable === true,
        ),
        ...options.metadata,
      },
    }),
  );

  return size;
}

function objectInfo(item: _Object, key: string): S3ObjectInfo {
  return {
    key: key,
    ...(item.Size !== undefined ? { size: item.Size } : {}),
    ...(item.LastModified !== undefined
      ? { lastModified: item.LastModified.toISOString() }
      : {}),
    ...(item.ETag !== undefined ? { etag: bareETag(item.ETag) } : {}),
  };
}

function posixMetadata(
  kind: "file" | "directory",
  executable = false,
): Record<string, string> {
  const now = `${Date.now()}000000ns`;

  return {
    "file-owner": SANDBOX_UID,
    "file-group": SANDBOX_GID,
    "file-permissions":
      kind === "directory" ? "0040777" : executable ? "0100777" : "0100666",
    "file-atime": now,
    "file-mtime": now,
  };
}
