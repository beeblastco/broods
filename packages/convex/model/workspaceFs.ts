// Every workspace file op goes through the deployment's file server, own buckets included.
// Node runtime only: import from `"use node"` actions alone.

import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { randomToken, sha256Hex } from "./accountSecrets";
import { diskLimits } from "./diskLimits";
import { assumeScopedS3Credentials, platformBucketKeys } from "./aws";
import { listS3Folders } from "./s3";
import {
  FileSystemFileTooLargeError,
  NoIsolatedDiskError,
  fileSystemDisk,
  fileSystemServer,
  destroyFileSystemWorkspace,
  importLegacyFilesWith,
  isolatedFolderCandidates,
  isolatedFolders,
  undeleteFileSystemWorkspace,
  type FileSystemDisk,
  type FileSystemLimits,
  type FileSystemFile,
  type FileSystemPlainStore,
} from "./file-system";
import {
  DOWNLOAD_ROUTE_PREFIX,
  MAX_WORKSPACE_FILE_BYTES,
  normalizeFilePath,
  normalizeWorkspacePrefix,
  ownBucketStore,
  workspaceNamespace,
  workspaceStorageOwnAuth,
  type WorkspaceBucketKeys,
  type WorkspaceStorageConfig,
} from "./workspaceRules";
import { ClientError } from "./clientError";

// As long as a presigned S3 link lasted.
const DOWNLOAD_URL_TTL_MS = 300_000;
const LISTS_AT_ONCE = 8;

importLegacyFilesWith(platformBucketKeys, listS3Folders);

export interface WorkspaceFileEntry {
  path: string;
  name: string;
  isFolder: boolean;
  /** An isolated agent's or user's folder: a disk of its own. */
  isolated?: true;
  sizeBytes?: number;
  updatedAt?: string;
}

export interface WorkspaceFsRef {
  accountId: string;
  workspaceId: string;
  storage?: WorkspaceStorageConfig;
  /** Set by withStorageAccess on an own-bucket workspace. */
  plain?: FileSystemPlainStore;
  /** What a managed disk made for it may hold (`diskLimits`). */
  limits?: FileSystemLimits;
}

export interface ListOptions {
  /**
   * Isolated agents' and users' folders to list the files of. Unset lists every one's; a folder
   * left out is only named, so nothing is asked of its disk.
   */
  isolated?: readonly string[];
  /** Only paths starting with it are wanted: no isolated folder outside it is opened. */
  prefix?: string;
  /** Only the entries right at `prefix` are wanted, not what their folders hold. */
  shallow?: boolean;
}

export async function deleteWorkspacePath(
  ref: WorkspaceFsRef,
  rawPath: unknown,
): Promise<number> {
  const path = normalizeFilePath(rawPath);
  const at = await workspacePathDisk(ref, path);

  return await at.disk.remove(at.path);
}

export function filesystemBucketName(): string {
  const bucket = process.env.FILESYSTEM_BUCKET_NAME;
  if (!bucket)
    throw new Error(
      "Workspace filesystem requires FILESYSTEM_BUCKET_NAME in the Convex deployment environment",
    );

  return bucket;
}

// The shared files, then each isolated agent's or user's disk as a folder at the path its files
// had before every isolated namespace became its own disk.
export async function listWorkspaceFiles(
  ref: WorkspaceFsRef,
  options: ListOptions = {},
): Promise<WorkspaceFileEntry[]> {
  const namespace = await workspaceNamespace(ref.accountId, ref.workspaceId);
  const disk = await workspaceDisk(ref);
  const labels = await isolatedFolders(fileSystemServer(), namespace);
  const folders = labels.map((label): string => label.replace(/\/$/, ""));
  // The folder every wanted path is in: a prefix may end inside a name.
  const inPrefix = (options.prefix ?? "").replace(/\/?[^/]*$/, "");
  const opened = folders.filter((folder) => opens(folder, options));
  const files = async (folder: string): Promise<WorkspaceFileEntry[]> =>
    (
      await listUnder(
        await isolatedDisk(ref, namespace, folder),
        inPrefix.startsWith(`${folder}/`)
          ? inPrefix.slice(folder.length + 1)
          : "",
        options.shallow,
      )
    ).map((file) => fileEntry({ ...file, path: `${folder}/${file.path}` }));
  const shared = folders.some((it) => `${inPrefix}/`.startsWith(`${it}/`))
    ? []
    : await listUnder(disk, inPrefix, options.shallow);
  const listed: WorkspaceFileEntry[][] = [];
  for (let next = 0; next < opened.length; next += LISTS_AT_ONCE)
    listed.push(
      ...(await Promise.all(
        opened.slice(next, next + LISTS_AT_ONCE).map(files),
      )),
    );
  // A path in an isolated folder is read from that folder's disk, so only that one lists it.
  const entries = new Map(
    shared
      .filter((file) => !folders.some((it) => file.path.startsWith(`${it}/`)))
      .map((file) => [file.path, fileEntry(file)]),
  );
  for (const folder of folders) {
    const parts = folder.split("/");
    for (let depth = 1; depth <= parts.length; depth++) {
      const path = parts.slice(0, depth).join("/");
      entries.set(path, {
        ...(entries.get(path) ?? {
          path: path,
          name: parts[depth - 1]!,
          isFolder: true,
        }),
        ...(path === folder ? { isolated: true } : {}),
      });
    }
  }
  for (const entry of listed.flat()) entries.set(entry.path, entry);

  return [...entries.values()];
}

// The file server keeps the disks in its trash for 7 days unless `purge`; a plain disk's files stay
// in the customer's bucket.
export async function purgeWorkspaceFilesystem(
  ref: WorkspaceFsRef,
  options: Parameters<typeof destroyFileSystemWorkspace>[1] = {},
): Promise<number> {
  return await destroyFileSystemWorkspace(
    await workspaceNamespace(ref.accountId, ref.workspaceId),
    options,
  );
}

export async function undeleteWorkspaceFilesystem(
  ref: WorkspaceFsRef,
  expected?: number,
): Promise<number> {
  return await undeleteFileSystemWorkspace(
    await workspaceNamespace(ref.accountId, ref.workspaceId),
    expected,
  );
}

export async function readWorkspaceFile(
  ref: WorkspaceFsRef,
  rawPath: unknown,
): Promise<string> {
  const at = await workspacePathDisk(ref, normalizeFilePath(rawPath));
  const disk = at.disk;
  const path = at.path;
  // Sized first, so a multi-gigabyte file is refused without pulling it into memory.
  const size = await disk.size(path);
  if (size === null)
    throw new ClientError("Workspace file not found", "not_found");
  if (size > MAX_WORKSPACE_FILE_BYTES) throw tooLargeToPreview();
  // A writer can grow the file between the two calls.
  const bytes = await disk
    .read(path, MAX_WORKSPACE_FILE_BYTES)
    .catch((error: unknown): never => {
      throw error instanceof FileSystemFileTooLargeError
        ? tooLargeToPreview()
        : error;
    });
  if (bytes === null)
    throw new ClientError("Workspace file not found", "not_found");

  return new TextDecoder().decode(bytes);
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
  const from = await workspacePathDisk(ref, path);
  const to = await workspacePathDisk(ref, newPath, true);
  if (from.disk.id !== to.disk.id)
    throw new ClientError(
      "A file cannot move between an isolated agent's or user's folder and the shared files",
    );
  const renamed = await from.disk.rename(from.path, to.path);
  if (renamed === 0)
    throw new ClientError("Workspace path not found", "not_found");

  return renamed;
}

export async function uploadWorkspaceFile(
  ref: WorkspaceFsRef,
  input: { path: unknown; contentBase64: unknown },
): Promise<WorkspaceFileEntry> {
  const path = normalizeFilePath(input.path);
  if (typeof input.contentBase64 !== "string")
    throw new ClientError("contentBase64 is required");
  const content = Buffer.from(input.contentBase64, "base64");
  if (content.byteLength > MAX_WORKSPACE_FILE_BYTES)
    throw new ClientError("Workspace uploads must not exceed 512 KiB");
  const at = await workspacePathDisk(ref, path, true);
  const isNew = (await at.disk.size(at.path)) === null;
  await at.disk.write(at.path, content, { mode: isNew ? "file" : "keep" });

  return {
    path: path,
    name: path.split("/").at(-1)!,
    isFolder: false,
    sizeBytes: content.byteLength,
  };
}

// Every action calls this before an op: only a ctx can read stored keys or the external id.
export async function withStorageAccess<Ref extends WorkspaceFsRef>(
  ctx: ActionCtx,
  ref: Ref,
): Promise<Ref> {
  const storage = ref.storage;
  if (!storage?.bucket)
    return { ...ref, limits: diskLimits(ctx, ref.accountId) };
  const auth = workspaceStorageOwnAuth(storage);
  if (!auth) throw new Error("Workspace storage has no credentials of its own");
  const prefix = normalizeWorkspacePrefix(storage.prefix);
  const keys =
    auth.type === "anonymous"
      ? undefined
      : auth.type === "assumeRole"
        ? await assumeScopedS3Credentials({
            roleArn: auth.roleArn,
            bucket: storage.bucket,
            prefix: prefix,
            externalId: await ctx.runMutation(
              internal.account.storageTrust.externalId,
              { accountId: ref.accountId },
            ),
          }).then(({ expiresAt, ...rest }): WorkspaceBucketKeys => ({
            ...rest,
            ...(expiresAt ? { expiration: expiresAt.toISOString() } : {}),
          }))
        : await ctx.runMutation(internal.workspace.configs.bucketCredentials, {
            accountId: ref.accountId,
            workspaceId: ref.workspaceId,
            prefix: prefix,
          });

  return { ...ref, plain: ownBucketStore(storage, prefix, keys) };
}

/**
 * The workspace's disk, ready to use: an own-bucket one gets its fresh keys first. Only a caller
 * that `relists` gets one whose bucket was never listed.
 */
export async function workspaceDisk(
  ref: WorkspaceFsRef,
  relists = false,
): Promise<FileSystemDisk> {
  // A stored row that breaks the storage rule fails closed before any file server call.
  if (ref.storage) workspaceStorageOwnAuth(ref.storage);
  const plain = ref.storage?.bucket ? ref.plain : undefined;
  if (ref.storage?.bucket && !plain)
    throw new Error("Workspace storage credentials were not minted");
  const disk = await fileSystemDisk(
    await workspaceNamespace(ref.accountId, ref.workspaceId),
    plain
      ? async (self): Promise<void> => {
          await self.attachPlain(plain, true, undefined, relists);
        }
      : undefined,
    ref.limits,
  );
  if (plain) await disk.attachPlain(plain, true, undefined, relists);

  return disk;
}

/**
 * The disk a workspace path lives on and its path there: an isolated folder is its own disk. A
 * `write` into one with no disk yet is refused: that disk, once made, would hide the file. So is
 * a read during the cutover: its files are in the old bucket, not missing.
 */
export async function workspacePathDisk(
  ref: WorkspaceFsRef,
  path: string,
  write = false,
): Promise<{ disk: FileSystemDisk; path: string }> {
  const namespace = await workspaceNamespace(ref.accountId, ref.workspaceId);
  for (const folder of isolatedFolderCandidates(path)) {
    const disk = await isolatedDisk(ref, namespace, folder);
    if (disk) return { disk: disk, path: path.slice(folder.length + 1) };
    if (write || process.env.LEGACY_WORKSPACE_BUCKET)
      throw new NoIsolatedDiskError(folder);
  }

  return { disk: await workspaceDisk(ref), path: path };
}

// The file server has no presigned URL: the link is a download token the config plane redeems
// itself.
export async function workspaceFileDownloadUrl(
  ctx: ActionCtx,
  ref: WorkspaceFsRef & {
    accountId: Id<"accounts">;
    workspaceId: Id<"workspaceConfigs">;
  },
  rawPath: unknown,
): Promise<string> {
  const token = await workspaceFileLink(ctx, ref, rawPath, DOWNLOAD_URL_TTL_MS);

  return `${process.env.CONVEX_SITE_URL}${DOWNLOAD_ROUTE_PREFIX}${token}`;
}

/** A download token for an existing file; the caller joins it to the URL that redeems it. */
export async function workspaceFileLink(
  ctx: ActionCtx,
  ref: WorkspaceFsRef & {
    accountId: Id<"accounts">;
    workspaceId: Id<"workspaceConfigs">;
  },
  rawPath: unknown,
  ttlMs: number,
): Promise<string> {
  const path = normalizeFilePath(rawPath);
  const at = await workspacePathDisk(ref, path);
  if ((await at.disk.size(at.path)) === null)
    throw new ClientError("Workspace file not found", "not_found");
  const token = randomToken("");
  const now = Date.now();
  await ctx.runMutation(internal.workspace.files.createDownloadToken, {
    accountId: ref.accountId,
    workspaceId: ref.workspaceId,
    path: path,
    filename: path.split("/").at(-1)!,
    tokenHash: await sha256Hex(token),
    expiresAt: now + ttlMs,
    now: now,
  });

  return token;
}

function fileEntry(file: FileSystemFile): WorkspaceFileEntry {
  return {
    path: file.path,
    name: file.path.split("/").at(-1)!,
    isFolder: file.isFolder,
    ...(file.isFolder ? {} : { sizeBytes: file.size }),
    updatedAt: file.updatedAt,
  };
}

// Null when that folder has no disk; one made by a sandbox only, never here.
async function isolatedDisk(
  ref: WorkspaceFsRef,
  namespace: string,
  folder: string,
): Promise<FileSystemDisk | null> {
  const plain =
    ref.storage?.bucket && ref.plain
      ? { ...ref.plain, prefix: `${ref.plain.prefix}${folder}/` }
      : undefined;
  if (ref.storage?.bucket && !plain)
    throw new Error("Workspace storage credentials were not minted");
  const disk = await fileSystemDisk(
    `${namespace}/${folder}`,
    plain
      ? async (self): Promise<void> => {
          await self.attachPlain(plain, false);
        }
      : undefined,
    ref.limits,
  );
  if (plain) return (await disk.attachPlain(plain, false)) ? disk : null;

  return (await disk.bytes()) === null ? null : disk;
}

async function listUnder(
  disk: FileSystemDisk | null,
  folder: string,
  shallow: boolean | undefined,
): Promise<FileSystemFile[]> {
  if (!disk) return [];

  return shallow ? await disk.entries(folder) : await disk.list(folder);
}

// A folder's disk is asked for its files only when the caller wants a path inside it.
function opens(folder: string, options: ListOptions): boolean {
  if (options.isolated) return options.isolated.includes(folder);
  const prefix = options.prefix ?? "";
  const inside = `${folder}/`;

  return (
    prefix.startsWith(inside) ||
    (options.shallow !== true && inside.startsWith(prefix))
  );
}

function tooLargeToPreview(): ClientError {
  return new ClientError("Workspace files over 512 KiB cannot be previewed");
}
