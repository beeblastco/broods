// Buckets, namespaces and limits match core's workdir mount, own buckets included.
// Node runtime only: import from `"use node"` actions alone.

import type { HeadObjectCommandOutput } from "@aws-sdk/client-s3";
import { internal } from "../_generated/api";
import type { ActionCtx } from "../_generated/server";
import {
  assumeScopedS3Credentials,
  type AssumedCredentials,
  type S3Access,
} from "./aws";
import {
  bareETag,
  copyS3Object,
  deleteS3Object,
  deleteS3Prefix,
  ensureS3DirectoryMarkers,
  findS3Object,
  forEachS3,
  getS3ObjectUrl,
  headS3Object,
  listS3Prefix,
  readS3Bytes,
  readS3Object,
  s3ObjectExists,
  s3ObjectSize,
  writeS3Object,
  type S3ObjectInfo,
} from "./s3";
import {
  MAX_WORKSPACE_FILE_BYTES,
  normalizeFilePath,
  normalizeWorkspacePrefix,
  workspaceNamespace,
  workspaceStorageOwnAuth,
  type WorkspaceStorageConfig,
} from "./workspaceRules";
import { ClientError } from "./clientError";

// Two files are held in memory to compare them; larger ones only compare by ETag.
const MAX_COMPARED_BYTES = 16 * 1024 * 1024;
// S3 copies a larger object only in parts.
const MAX_COPIED_BYTES = 5 * 1024 ** 3;
const MAX_KEY_BYTES = 1024;

export interface WorkspaceFileEntry {
  path: string;
  name: string;
  isFolder: boolean;
  sizeBytes?: number;
  updatedAt?: string;
}

export interface WorkspaceFsRef {
  accountId: string;
  workspaceId: string;
  storage?: WorkspaceStorageConfig;
  r2Credentials?: AssumedCredentials;
  externalId?: string;
}

interface WorkspaceFsTarget {
  bucket: string;
  prefix: string;
  access: S3Access;
}

interface Move {
  from: S3ObjectInfo;
  to: string;
}

export async function deleteWorkspacePath(
  ref: WorkspaceFsRef,
  rawPath: unknown,
): Promise<number> {
  const path = normalizeFilePath(rawPath);
  const target = await resolveTarget(ref);
  const key = `${target.prefix}${path}`;
  const descendants = await deleteS3Prefix(
    target.bucket,
    `${key}/`,
    target.access,
  );
  if (await s3ObjectExists(target.bucket, key, target.access)) {
    await deleteS3Object(target.bucket, key, target.access);

    return descendants + 1;
  }

  return descendants;
}

export function filesystemBucketName(): string {
  const bucket = process.env.FILESYSTEM_BUCKET_NAME;
  if (!bucket)
    throw new Error(
      "Workspace filesystem requires FILESYSTEM_BUCKET_NAME in the Convex deployment environment",
    );

  return bucket;
}

export async function listWorkspaceFiles(
  ref: WorkspaceFsRef,
): Promise<WorkspaceFileEntry[]> {
  const target = await resolveTarget(ref);
  const objects = await listS3Prefix(
    target.bucket,
    target.prefix,
    target.access,
  );
  const entries = new Map<string, WorkspaceFileEntry>();

  for (const object of objects) {
    const path = object.key.slice(target.prefix.length).replace(/\/$/, "");
    if (!path) continue;
    const parts = path.split("/");
    for (let index = 1; index < parts.length; index += 1) {
      const folderPath = parts.slice(0, index).join("/");
      entries.set(folderPath, {
        path: folderPath,
        name: parts[index - 1]!,
        isFolder: true,
      });
    }
    const isFolder = object.key.endsWith("/");
    entries.set(path, {
      path: path,
      name: parts[parts.length - 1]!,
      isFolder: isFolder,
      ...(isFolder || object.size === undefined
        ? {}
        : { sizeBytes: object.size }),
      ...(object.lastModified ? { updatedAt: object.lastModified } : {}),
    });
  }

  return [...entries.values()];
}

export async function purgeWorkspaceFilesystem(
  ref: WorkspaceFsRef,
): Promise<number> {
  const target = await resolveTarget(ref);
  // An own bucket with no prefix is the whole bucket: never recursive-delete it.
  if (!target.prefix) {
    throw new Error(
      "Refusing to purge a workspace bucket without a key prefix",
    );
  }

  return await deleteS3Prefix(target.bucket, target.prefix, target.access);
}

// Read here, not through a presigned URL, so the bucket needs no CORS rule for the dashboard.
export async function readWorkspaceFile(
  ref: WorkspaceFsRef,
  rawPath: unknown,
): Promise<string> {
  const path = normalizeFilePath(rawPath);
  const target = await resolveTarget(ref);
  const key = `${target.prefix}${path}`;
  // Sized first, so a multi-gigabyte file is refused without pulling it into memory.
  const size = await s3ObjectSize(target.bucket, key, target.access);
  if (size === null)
    throw new ClientError("Workspace file not found", "not_found");
  if (size > MAX_WORKSPACE_FILE_BYTES)
    throw new ClientError("Workspace files over 512 KiB cannot be previewed");

  return new TextDecoder().decode(
    await readS3Bytes(target.bucket, key, target.access),
  );
}

export async function renameWorkspacePath(
  ref: WorkspaceFsRef,
  rawPath: unknown,
  rawNewPath: unknown,
): Promise<number> {
  const path = normalizeFilePath(rawPath);
  const newPath = normalizeFilePath(rawNewPath);
  if (newPath === path || newPath.startsWith(`${path}/`))
    throw new ClientError("Invalid destination path");
  const target = await resolveTarget(ref);
  const sourceKey = `${target.prefix}${path}`;
  const destinationKey = `${target.prefix}${newPath}`;
  // First, because each folder in this path costs two lookups below.
  if (Buffer.byteLength(destinationKey) > MAX_KEY_BYTES)
    throw new ClientError(
      `The new path is over ${MAX_KEY_BYTES} bytes, too long to store, so this move changed nothing`,
    );
  const above = foldersOf(destinationKey, target.prefix);
  const sourceAbove = new Set(foldersOf(sourceKey, target.prefix));
  // The source already sits below the others, so a file of that name is no new clash.
  const newAbove = above.filter((key) => !sourceAbove.has(key));
  const sources = new Map<string, S3ObjectInfo>();
  const taken = new Map<string, S3ObjectInfo>();
  const existing = new Set<string>();
  await forEachS3(
    [
      { key: sourceKey, below: sources },
      { key: destinationKey, below: taken },
      ...[
        ...newAbove,
        ...(target.prefix ? [target.prefix] : []),
        ...above.map((key) => `${key}/`),
      ].map((key) => ({ key: key, below: undefined })),
    ],
    async ({ key, below }): Promise<void> => {
      const object = await findS3Object(target.bucket, key, target.access);
      if (!below) {
        if (object) existing.add(key);

        return;
      }
      for (const found of [
        ...(await listS3Prefix(target.bucket, `${key}/`, target.access)),
        ...(object ? [object] : []),
      ])
        below.set(found.key, found);
    },
  );
  if (sources.size === 0)
    throw new ClientError("Workspace path not found", "not_found");
  const moves = [...sources.values()].map((from) => ({
    from: from,
    to: `${destinationKey}${from.key.slice(sourceKey.length)}`,
  }));
  // Run again after a cut, such a move could not tell a moved file from one still to move.
  const returning = moves.find(({ to }) =>
    `${to}/`.startsWith(`${sourceKey}/`),
  );
  if (returning) {
    const [name] = returning.from.key.slice(sourceKey.length + 1).split("/");
    throw new ClientError(
      `${path}/${name} would land inside ${path} again. Rename ${path}/${name} first`,
      "conflict",
    );
  }
  const tooLarge = moves.find(
    ({ from }) => (from.size ?? Infinity) > MAX_COPIED_BYTES,
  );
  if (tooLarge)
    throw new ClientError(
      `${tooLarge.from.key.slice(target.prefix.length)} is over 5 GiB, too large to move, so this move changed nothing`,
    );
  const tooLong = moves.find(({ to }) => Buffer.byteLength(to) > MAX_KEY_BYTES);
  if (tooLong)
    throw new ClientError(
      `${tooLong.from.key.slice(target.prefix.length)} would get a path over ${MAX_KEY_BYTES} bytes, too long to store, so this move changed nothing`,
    );
  const blocker =
    newAbove.find((key) => existing.has(key)) ??
    (await findBlocker(target, moves, taken, destinationKey, sourceAbove));
  if (blocker !== undefined) {
    const maybeCopy = moves.some(
      ({ from, to }) =>
        to === blocker &&
        (from.size ?? 0) > MAX_COMPARED_BYTES &&
        from.size === taken.get(to)?.size,
    );
    throw new ClientError(
      `${blocker.slice(target.prefix.length)} already exists${maybeCopy ? " with the same size, maybe from a move that was cut off" : ""}, so this move changed nothing`,
      "conflict",
    );
  }

  // Each source goes right after its own copy, so running a cut off move again finishes it.
  const marked = new Set([
    ...taken.keys(),
    ...existing,
    // A marker that moves can have content, which an empty one written beside it would replace.
    ...moves.map(({ to }) => to),
  ]);
  await forEachS3(moves, async ({ from, to }): Promise<void> => {
    const copy = taken.get(to);
    if (!copy) {
      await ensureS3DirectoryMarkers(
        target.bucket,
        to,
        target.prefix,
        target.access,
        marked,
      );
      await copyS3Object(
        target.bucket,
        from.key,
        target.bucket,
        to,
        target.access,
      );
    }
    await assertUnchanged(target, from, copy);
    await deleteS3Object(target.bucket, from.key, target.access);
  });

  return moves.length;
}

export async function uploadWorkspaceFile(
  ref: WorkspaceFsRef,
  input: { path: unknown; contentBase64: unknown; contentType?: unknown },
): Promise<WorkspaceFileEntry> {
  const path = normalizeFilePath(input.path);
  if (typeof input.contentBase64 !== "string")
    throw new ClientError("contentBase64 is required");
  const content = Buffer.from(input.contentBase64, "base64");
  if (content.byteLength > MAX_WORKSPACE_FILE_BYTES)
    throw new ClientError("Workspace uploads must not exceed 512 KiB");
  const target = await resolveTarget(ref);
  const key = `${target.prefix}${path}`;
  await ensureS3DirectoryMarkers(
    target.bucket,
    key,
    target.prefix,
    target.access,
  );
  await writeS3Object(
    target.bucket,
    key,
    content,
    typeof input.contentType === "string" && input.contentType
      ? { contentType: input.contentType }
      : {},
    target.access,
  );

  return {
    path: path,
    name: path.split("/").at(-1)!,
    isFolder: false,
    sizeBytes: content.byteLength,
  };
}

// Every action calls this before an op: only a ctx can mint R2 keys or read the external id.
export async function withStorageAccess<Ref extends WorkspaceFsRef>(
  ctx: ActionCtx,
  ref: Ref,
): Promise<Ref> {
  if (ref.storage?.auth?.type === "assumeRole") {
    return {
      ...ref,
      externalId: await ctx.runMutation(
        internal.account.storageTrust.externalId,
        { accountId: ref.accountId },
      ),
    };
  }
  if (ref.storage?.auth?.type !== "r2") return ref;
  const credentials = await ctx.runMutation(
    internal.workspace.configs.r2Credentials,
    {
      accountId: ref.accountId,
      workspaceId: ref.workspaceId,
      prefix: normalizeWorkspacePrefix(ref.storage.prefix),
    },
  );

  return {
    ...ref,
    r2Credentials: {
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
      sessionToken: credentials.sessionToken,
    },
  };
}

export async function workspaceFileDownloadUrl(
  ref: WorkspaceFsRef,
  rawPath: unknown,
): Promise<string> {
  const path = normalizeFilePath(rawPath);
  const target = await resolveTarget(ref);
  const key = `${target.prefix}${path}`;
  if (!(await s3ObjectExists(target.bucket, key, target.access)))
    throw new ClientError("Workspace file not found", "not_found");

  return await getS3ObjectUrl(target.bucket, key, {}, target.access);
}

/**
 * The last look before `from` is deleted: throws when it changed, or the equal `copy` that was
 * there before the move.
 */
async function assertUnchanged(
  target: WorkspaceFsTarget,
  from: S3ObjectInfo,
  copy: S3ObjectInfo | undefined,
): Promise<void> {
  const heads: HeadObjectCommandOutput[] = [];
  // The one to delete comes last, so that nothing runs between its look and its delete.
  for (const file of copy ? [copy, from] : [from]) {
    const head = await headS3Object(target.bucket, file.key, target.access);
    if (
      !head ||
      // Some stores leave the length out of a HEAD, and then only the ETag can tell.
      (head.ContentLength === undefined && !file.etag) ||
      (head.ContentLength ?? file.size) !== file.size ||
      // An upload rewrites the empty markers above it, which changes nothing in them.
      (!(isFolderMarker(file) && head.ContentLength === 0) &&
        bareETag(head.ETag) !== file.etag) ||
      // The ETag says nothing about the headers.
      (!isFolderMarker(from) && !hasSameHeaders(heads[0] ?? head, head))
    )
      throw new ClientError(
        `${from.key.slice(target.prefix.length)} or its copy changed during the move. Check both paths before you try again`,
        "conflict",
      );
    heads.push(head);
  }
}

/** The first taken path a move would overwrite, or need as a folder where a file is, or reverse. */
async function findBlocker(
  target: WorkspaceFsTarget,
  moves: Move[],
  taken: Map<string, S3ObjectInfo>,
  root: string,
  sourceAbove: Set<string>,
): Promise<string | undefined> {
  const leaving = new Set(moves.map(({ from }) => from.key));
  const takenFolders = new Set(
    [...taken.keys()]
      .filter((key) => !leaving.has(key))
      .flatMap((key) => foldersOf(key, root)),
  );
  for (const { from, to } of moves) {
    const file = foldersOf(to, root).find(
      (folder) => taken.has(folder) && !sourceAbove.has(folder),
    );
    if (file !== undefined) return file;
    if (isFolderMarker(from)) continue;
    if (takenFolders.has(to)) return to;
    // An equal file is what a cut off try of this move left behind.
    const there = taken.get(to);
    if (there && !(await isSameFile(target, from, there))) return to;
  }

  return undefined;
}

/**
 * The folders `key` sits in, from `root` down: `b/c/d.txt` under `b` sits in `b` and `b/c`. An
 * empty folder name counts as part of the next one, since `b/` is the marker of `b`.
 */
function foldersOf(key: string, root: string): string[] {
  const folders: string[] = [];
  for (
    let at = key.indexOf("/", root.length);
    at !== -1;
    at = key.indexOf("/", at + 1)
  )
    if (key[at - 1] !== "/") folders.push(key.slice(0, at));

  return folders;
}

// A bucket of the account's own can hold a file whose name ends in a slash.
function isFolderMarker({ key, size }: S3ObjectInfo): boolean {
  return key.endsWith("/") && size === 0;
}

/** Equal bytes, content type, encoding and mode, so either file can go. */
async function isSameFile(
  target: WorkspaceFsTarget,
  a: S3ObjectInfo,
  b: S3ObjectInfo,
): Promise<boolean> {
  // Without an ETag, `assertUnchanged` could not see an edit of the same length.
  if (a.size === undefined || a.size !== b.size || !a.etag || !b.etag)
    return false;
  if (a.etag !== b.etag) {
    // The ETag alone cannot tell: a file uploaded in parts gets another one when copied.
    if (a.size > MAX_COMPARED_BYTES) return false;
    const left = await readS3Object(target.bucket, a.key, target.access);
    const right = await readS3Object(target.bucket, b.key, target.access);
    // Bytes of another version say nothing about the listed one.
    if (left.etag !== a.etag || right.etag !== b.etag) return false;
    if (Buffer.compare(left.bytes, right.bytes) !== 0) return false;
  }

  return hasSameHeaders(
    await headS3Object(target.bucket, a.key, target.access),
    await headS3Object(target.bucket, b.key, target.access),
  );
}

function hasSameHeaders(
  a: HeadObjectCommandOutput | null,
  b: HeadObjectCommandOutput | null,
): boolean {
  return (
    a?.ContentType === b?.ContentType &&
    a?.ContentEncoding === b?.ContentEncoding &&
    a?.Metadata?.["file-permissions"] === b?.Metadata?.["file-permissions"]
  );
}

// Mirrors core's resolveS3ReadTarget, without the per-conversation isolation suffix.
async function resolveTarget(ref: WorkspaceFsRef): Promise<WorkspaceFsTarget> {
  const storage = ref.storage;
  if (storage?.provider === "disk")
    throw new ClientError(
      "This workspace's files live on its sandbox's disk, not in a bucket; the agent reads and writes them",
    );
  if (!storage?.bucket) {
    const namespace = await workspaceNamespace(ref.accountId, ref.workspaceId);

    return {
      bucket: filesystemBucketName(),
      prefix: `${namespace}/`,
      access: { credentials: "platform" },
    };
  }
  const auth = workspaceStorageOwnAuth(storage);
  if (!auth) throw new Error("Workspace storage has no credentials of its own");
  const prefix = normalizeWorkspacePrefix(storage.prefix);
  let credentials = ref.r2Credentials;
  if (auth.type === "assumeRole") {
    if (!ref.externalId)
      throw new Error("Workspace storage external id was not attached");
    credentials = await assumeScopedS3Credentials({
      roleArn: auth.roleArn,
      bucket: storage.bucket,
      prefix: prefix,
      externalId: ref.externalId,
    });
  }
  if (!credentials)
    throw new Error("Workspace storage credentials were not minted");
  const region = auth.type === "r2" ? "auto" : storage.region;

  return {
    bucket: storage.bucket,
    prefix: prefix,
    access: {
      credentials: credentials,
      ...(region ? { region: region } : {}),
      ...(storage.endpoint ? { endpoint: storage.endpoint } : {}),
    },
  };
}
