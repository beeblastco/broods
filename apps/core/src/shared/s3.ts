// The only module that imports the AWS S3 SDK.

import {
  S3Client as AwsS3Client,
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type GetObjectCommandOutput,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { optionalEnv } from "./env.ts";
import { S3ObjectTooLargeError, toErrorMessage } from "./errors.ts";
import { assertPublicHttpsUrl, publicHostLookup } from "./http.ts";
import { logDebug, logError } from "./log.ts";

const SANDBOX_UID = "993";
const SANDBOX_GID = "990";
// Per-key DeleteObjects codes only: whole-request failures are the SDK's to retry.
const RETRYABLE_DELETE_CODES = new Set([
  "InternalError",
  "ServiceUnavailable",
  "SlowDown",
]);
const DELETE_ATTEMPTS = 3;
const SIGNER_SESSION_SECONDS = 3600;
// Outlives the longest presign (the 600s snapshot capture), plus clock skew.
const SIGNER_REFRESH_MARGIN_MS = 15 * 60 * 1000;

let defaultClient: AwsS3Client | undefined;
const accessClients = new WeakMap<S3Access, AwsS3Client>();
let signer: { access: Promise<S3Access>; staleAt: number } | undefined;

// Clients are cached by this object's identity: pass it as is, since a copy builds a new client.
export interface S3Access {
  credentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
  region?: string;
  endpoint?: string;
}

export interface S3ObjectHead {
  contentLength?: number;
  contentType?: string;
}

export interface S3ObjectInfo {
  key: string;
  size?: number;
  lastModified?: string;
  etag?: string;
}

export async function copyS3Object(
  sourceBucket: string,
  sourceKey: string,
  destinationBucket: string,
  destinationKey: string,
  options: { contentType?: string; executable?: boolean } = {},
): Promise<void> {
  logDebug("s3.copy start", {
    sourceBucket: sourceBucket,
    sourceKey: sourceKey,
    destinationBucket: destinationBucket,
    destinationKey: destinationKey,
  });
  try {
    await awsClient().send(
      new CopyObjectCommand({
        Bucket: destinationBucket,
        Key: destinationKey,
        CopySource: `${sourceBucket}/${encodeURIComponent(sourceKey).replace(/%2F/g, "/")}`,
        MetadataDirective: "REPLACE",
        Metadata: posixMetadata(
          destinationKey.endsWith("/") ? "directory" : "file",
          options.executable === true,
        ),
        ...(options.contentType ? { ContentType: options.contentType } : {}),
      }),
    );
    logDebug("s3.copy success", {
      sourceBucket: sourceBucket,
      sourceKey: sourceKey,
      destinationBucket: destinationBucket,
      destinationKey: destinationKey,
    });
  } catch (err) {
    logError("s3.copy failed", {
      sourceBucket: sourceBucket,
      sourceKey: sourceKey,
      destinationBucket: destinationBucket,
      destinationKey: destinationKey,
      error: err instanceof Error ? err.message : String(err),
      errorName: err instanceof Error ? err.name : typeof err,
      errorStack: err instanceof Error ? err.stack : undefined,
      errorCause:
        err instanceof Error && err.cause
          ? toErrorMessage(err.cause)
          : undefined,
    });
    throw err;
  }
}

export async function deleteS3Object(
  bucket: string,
  key: string,
  access?: S3Access,
): Promise<void> {
  await awsClient(access).send(
    new DeleteObjectCommand({
      Bucket: bucket,
      Key: key,
    }),
  );
}

export async function deleteS3Prefix(
  bucket: string,
  prefix: string,
  access?: S3Access,
): Promise<number> {
  const client = awsClient(access);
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
      if (attempt > 1) await Bun.sleep(100 * 2 ** attempt);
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
export async function ensureS3DirectoryMarkers(
  bucket: string,
  key: string,
  root: string,
  access?: S3Access,
): Promise<void> {
  const parts = key.split("/").filter(Boolean);
  parts.pop();

  let prefix = "";
  for (const part of parts) {
    prefix = prefix ? `${prefix}/${part}` : part;
    if (!`${prefix}/`.startsWith(root)) continue;
    await putS3Object(bucket, `${prefix}/`, "", {
      contentType: "application/x-directory",
      metadata: posixMetadata("directory"),
      access: access,
    });
  }
}

export async function getS3ObjectUrl(
  bucket: string,
  key: string,
  options: { expiresInSeconds?: number; access?: S3Access } = {},
): Promise<string> {
  return getSignedUrl(
    options.access ? awsClient(options.access) : await signingClient(),
    new GetObjectCommand({ Bucket: bucket, Key: key }),
    { expiresIn: options.expiresInSeconds ?? 300 },
  );
}

export async function headS3Object(
  bucket: string,
  key: string,
  access?: S3Access,
): Promise<S3ObjectHead | null> {
  try {
    const result = await awsClient(access).send(
      new HeadObjectCommand({
        Bucket: bucket,
        Key: key,
      }),
    );

    return {
      ...(result.ContentLength !== undefined
        ? { contentLength: result.ContentLength }
        : {}),
      ...(result.ContentType !== undefined
        ? { contentType: result.ContentType }
        : {}),
    };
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
  logDebug("s3.list start", { bucket: bucket, prefix: prefix });
  const objects: S3ObjectInfo[] = [];
  let continuationToken: string | undefined;

  try {
    do {
      const result = await awsClient(access).send(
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
        objects.push({
          key: item.Key,
          ...(item.Size !== undefined ? { size: item.Size } : {}),
          ...(item.LastModified !== undefined
            ? { lastModified: item.LastModified.toISOString() }
            : {}),
          ...(item.ETag !== undefined
            ? { etag: item.ETag.replace(/^"|"$/g, "") }
            : {}),
        });
      }

      continuationToken = result.NextContinuationToken;
    } while (continuationToken);

    logDebug("s3.list success", {
      bucket: bucket,
      prefix: prefix,
      count: objects.length,
    });
  } catch (err) {
    logError("s3.list failed", {
      bucket: bucket,
      prefix: prefix,
      error: err instanceof Error ? err.message : String(err),
      errorName: err instanceof Error ? err.name : typeof err,
      errorStack: err instanceof Error ? err.stack : undefined,
      errorCause:
        err instanceof Error && err.cause
          ? toErrorMessage(err.cause)
          : undefined,
    });
    throw err;
  }

  return objects;
}

export async function putS3ObjectUrl(
  bucket: string,
  key: string,
  options: { expiresInSeconds?: number } = {},
): Promise<string> {
  return getSignedUrl(
    await signingClient(),
    new PutObjectCommand({ Bucket: bucket, Key: key }),
    { expiresIn: options.expiresInSeconds ?? 300 },
  );
}

export async function readS3Bytes(
  bucket: string,
  key: string,
  access?: S3Access,
  maxBytes?: number,
): Promise<Uint8Array> {
  const body = await readS3Body(bucket, key, access, maxBytes);

  return body.transformToByteArray();
}

export async function readS3Text(
  bucket: string,
  key: string,
  access?: S3Access,
  maxBytes?: number,
): Promise<string> {
  const body = await readS3Body(bucket, key, access, maxBytes);

  return body.transformToString();
}

// A store that ignores the range is refused by the maxBytes check.
export async function readS3TextHead(
  bucket: string,
  key: string,
  maxBytes: number,
  access?: S3Access,
): Promise<string> {
  const body = await readS3Body(
    bucket,
    key,
    access,
    maxBytes,
    `bytes=0-${maxBytes - 1}`,
  );

  return body.transformToString();
}

export async function s3ObjectExists(
  bucket: string,
  key: string,
  access?: S3Access,
): Promise<boolean> {
  logDebug("s3.exists start", { bucket: bucket, key: key });
  try {
    const head = await headS3Object(bucket, key, access);
    logDebug("s3.exists result", {
      bucket: bucket,
      key: key,
      exists: head !== null,
    });

    return head !== null;
  } catch (err) {
    const details: Record<string, unknown> = {
      bucket: bucket,
      key: key,
      error: err instanceof Error ? err.message : String(err),
      errorName: err instanceof Error ? err.name : typeof err,
      errorStack: err instanceof Error ? err.stack : undefined,
      errorCause:
        err instanceof Error && err.cause
          ? toErrorMessage(err.cause)
          : undefined,
    };
    if (err && typeof err === "object") {
      const e = err as Record<string, unknown>;
      const metadata = e.$metadata as Record<string, unknown> | undefined;
      details.statusCode = e.statusCode ?? e.status ?? metadata?.httpStatusCode;
      details.errorCode = e.code ?? e.Code;
      details.errorRequestId = e.requestId ?? metadata?.requestId;
      details.errorKeys = Object.keys(e);
    }
    logError("s3.exists failed", details);
    throw err;
  }
}

export async function writeS3Object(
  bucket: string,
  key: string,
  body: string | Uint8Array,
  options: {
    contentType?: string;
    executable?: boolean;
    createOnly?: boolean;
    access?: S3Access;
  } = {},
): Promise<number> {
  const size = typeof body === "string" ? body.length : body.byteLength;
  logDebug("s3.write start", {
    bucket: bucket,
    key: key,
    contentType: options.contentType,
    size: size,
  });
  try {
    await putS3Object(bucket, key, body, {
      createOnly: options.createOnly,
      contentType: options.contentType,
      metadata: posixMetadata(
        key.endsWith("/") ? "directory" : "file",
        options.executable === true,
      ),
      access: options.access,
    });
    logDebug("s3.write success", { bucket: bucket, key: key, result: size });

    return size;
  } catch (err) {
    logError("s3.write failed", {
      bucket: bucket,
      key: key,
      error: err instanceof Error ? err.message : String(err),
      errorName: err instanceof Error ? err.name : typeof err,
      errorStack: err instanceof Error ? err.stack : undefined,
      errorCause:
        err instanceof Error && err.cause
          ? toErrorMessage(err.cause)
          : undefined,
    });
    throw err;
  }
}

let cachedStsClient: STSClient | null = null;

function getStsClient(): STSClient {
  cachedStsClient ??= new STSClient({});

  return cachedStsClient;
}

async function assumeSigner(roleArn: string): Promise<S3Access> {
  const result = await getStsClient().send(
    new AssumeRoleCommand({
      RoleArn: roleArn,
      RoleSessionName: "broods-core-presign",
      DurationSeconds: SIGNER_SESSION_SECONDS,
    }),
  );
  const credentials = result.Credentials;
  if (
    !credentials?.AccessKeyId ||
    !credentials.SecretAccessKey ||
    !credentials.SessionToken
  ) {
    throw new Error("Failed to assume the presign role");
  }

  return {
    credentials: {
      accessKeyId: credentials.AccessKeyId,
      secretAccessKey: credentials.SecretAccessKey,
      sessionToken: credentials.SessionToken,
    },
  };
}

function awsClient(access?: S3Access): AwsS3Client {
  if (access) {
    const existing = accessClients.get(access);
    if (existing) return existing;
    const client = new AwsS3Client({
      region: access.region ?? process.env.AWS_REGION,
      ...(access.endpoint
        ? {
            endpoint: access.endpoint,
            forcePathStyle: true,
            ...publicEndpointOnly(access.endpoint),
          }
        : {}),
      ...(access.credentials ? { credentials: access.credentials } : {}),
    });
    accessClients.set(access, client);

    return client;
  }
  defaultClient ??= new AwsS3Client({ region: process.env.AWS_REGION });

  return defaultClient;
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

// The operator's own switch for a private object store turns this off.
function publicEndpointOnly(
  endpoint: string,
): Pick<S3ClientConfig, "requestHandler"> {
  if (process.env.ALLOW_PRIVATE_STORAGE_ENDPOINTS === "true") return {};
  assertPublicHttpsUrl(endpoint, "storage endpoint");

  return { requestHandler: { httpsAgent: { lookup: publicHostLookup } } };
}

async function putS3Object(
  bucket: string,
  key: string,
  body: string | Uint8Array,
  options: {
    contentType?: string;
    metadata?: Record<string, string>;
    createOnly?: boolean;
    access?: S3Access;
  } = {},
): Promise<void> {
  await awsClient(options.access).send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ...(options.createOnly ? { IfNoneMatch: "*" } : {}),
      ...(options.contentType ? { ContentType: options.contentType } : {}),
      ...(options.metadata ? { Metadata: options.metadata } : {}),
    }),
  );
}

async function readS3Body(
  bucket: string,
  key: string,
  access?: S3Access,
  maxBytes?: number,
  range?: string,
): Promise<NonNullable<GetObjectCommandOutput["Body"]>> {
  const result = await awsClient(access).send(
    new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      Range: range,
    }),
  );

  if (!result.Body) {
    throw new Error(`S3 object has no body: ${key}`);
  }
  const contentLength = result.ContentLength;
  if (
    maxBytes !== undefined &&
    (contentLength === undefined || contentLength > maxBytes)
  ) {
    await result.Body.transformToWebStream().cancel();
    throw new S3ObjectTooLargeError(key, contentLength, maxBytes);
  }

  return result.Body;
}

// Presigned URLs are fetched off the cluster, where prod IP-locks core's static keys but not
// the sessions of roles they assume. Without a session, core's keys still sign unlocked stages.
async function signingClient(): Promise<AwsS3Client> {
  const roleArn = optionalEnv("SANDBOX_MOUNT_ROLE_ARN");
  if (!roleArn) return awsClient();
  if (!signer || Date.now() >= signer.staleAt) {
    const access = assumeSigner(roleArn);
    signer = {
      access: access,
      staleAt:
        Date.now() + SIGNER_SESSION_SECONDS * 1000 - SIGNER_REFRESH_MARGIN_MS,
    };
    void access.catch((): void => {
      if (signer?.access === access) signer = undefined;
    });
  }

  try {
    return awsClient(await signer.access);
  } catch (err) {
    logError("s3.presign role assume failed", { error: toErrorMessage(err) });

    return awsClient();
  }
}
