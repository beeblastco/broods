// The one client of a file server's API: core and the config plane both call it.
// A workspace namespace is one disk; a sandbox mounts that disk, everything else comes here.
// An own-bucket workspace is a plain disk: the file server keeps its files as plain objects there.

import { sha256Hex } from "./accountSecrets";
import { ClientError } from "./clientError";
import type { WorkspaceSaves } from "./workspaceRules";

const DISK_ROOT_MODE = 0o777;
const EXECUTABLE_MODE = 0o777;
const SUFFIX_HEX_LENGTH = 20;
// After a revoke the file server keeps a connection its 5 s token grace, then the writer's lease 5
// s more.
const WRITER_GRACE_MS = 15_000;
const DESTROY_RETRY_MS = 500;
const STILL_FAST =
  "The workspace's disk could not be made safe, so a save would count before it is in the bucket. Retry in a few seconds";
const WAIT_SECONDS = {
  // Over the file server's own 45 s wait for a mount to share its lease, with time to send 64 MiB.
  answer: 90,
  // A save waits for the bucket. Under the 255 s after which core's server drops a silent call.
  save: 240,
  // A listing, an import and a relist work before they answer; a file's bytes take long to come.
  slow: 600,
};
// The query fields that `forward` passes on, by call: the file server refuses one with another.
const FORWARDED_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "GET /file": ["path"],
  "HEAD /file": ["path"],
  "PUT /file": ["path", "mode", "uid", "gid", "if_version"],
  "POST /file": [
    "path",
    "append",
    "create",
    "mode",
    "uid",
    "gid",
    "if_version",
  ],
  "PATCH /file": ["path", "mode", "if_version"],
  "DELETE /file": ["path", "recursive", "if_version"],
  "GET /files": ["path", "recursive", "limit", "cursor"],
  "POST /rename": ["if_version"],
};
const SAVE_ROUTE = /^(?:$|\?mode=|\/(?:files?|rename|snapshots|branches)\b)/;
const SLOW_ROUTE = /^\/(?:files|import\/|relist)/;
// The most entries one page of a recursive listing takes.
const LIST_PAGE = 10_000;
const LEGACY_KEYS_SECONDS = 30;
// A managed workspace's folder in the platform bucket before the file system.
const LEGACY_FOLDER = /^fs-[0-9a-f]{40}\/$/;
// How the file server words a failure of the bucket behind a disk, and not its own.
const BUCKET_FAILED = /"bucket: /;
const UNLISTED = /"code": ?"listing"/;
const FILE_ROUTE =
  /^\/(?:files?|rename|grep|snapshots|diff|changes|branches)\b/;
const JSON_HEADERS = { "Content-Type": "application/json" };
const VERSION_HEADER = "x-file-system-version";
const WORKSPACE_DISK_ID = /^(fs-[0-9a-f]{40})(?:-[0-9a-f]{20})?$/;
// An isolated namespace's suffix is pairs of `<folder>/fs-<hash>`: `agent/…`, `users/…`, an alias.
const NAMESPACE_SEGMENT = /^fs-[0-9a-f]{40}$/;
// The same folders as key prefixes of the disk around them, by name: one with no disk of its own
// yet, or that comes from outside, is as private as the others.
const PRIVATE_FOLDERS = "*/fs-[0-9a-f]{40}/";
// The names Broods gives the checkpoints it takes on its own: before each turn and each restore.
const AUTOMATIC_CHECKPOINT =
  /^(?:turn|before-restore)-\d{8}-\d{6}-[0-9a-f]{6}$/;

// Managed disks this process found fit to open, asked about again while the cutover import is on.
const openedDisks = new Set<string>();
let legacyKeys: LegacyKeys | undefined;
let noOldFiles = false;
let platformFolders:
  | ((bucket: string, prefix: string) => Promise<string[]>)
  | undefined;

/** A sandbox user is not the API's uid 0, so files it must edit are writable by all. */
export const FILE_MODE = 0o666;
/** Automatic checkpoints kept per disk; one a person or an agent named is never pruned. */
export const AUTOMATIC_CHECKPOINTS_KEPT = 20;
/** Starts a name `pruneAutomaticCheckpoints` may delete, so nobody else may take one. */
export const AUTOMATIC_CHECKPOINT_PREFIX = /^(?:turn|before-restore)-/;
export const RESERVED_CHECKPOINT_NAME =
  "Checkpoint names starting with turn- or before-restore- are for the checkpoints Broods takes and deletes on its own";
/**
 * The file server's refusal to delete a folder with entries, as `FileSystemDisk.unlink` throws it.
 */
export const DIRECTORY_NOT_EMPTY = "directory not empty";
/** How every refused file call starts, so a shell can answer EACCES. */
export const PERMISSION_DENIED = "Permission denied";
/**
 * How a file call the file server did not answer fails, so no caller takes it for a missing file.
 */
export const WORKSPACE_UNREACHABLE = "The workspace could not be reached";
/** How a write over the disk's limit is refused, so a shell can answer EDQUOT. */
export const WORKSPACE_FULL = "The workspace is full";

/**
 * What one disk may hold; the file server refuses a write past either with EDQUOT (507 over HTTP).
 */
export interface FileSystemDiskLimits {
  bytes?: number;
  inodes?: number;
}

export interface FileSystemCheckpoint {
  name: string;
  /** RFC 3339. */
  created: string;
}

export interface FileSystemChanges {
  /** `path` starts at the disk root with a slash, and so does `from`, a rename's old path. */
  changes: {
    path: string;
    change: "added" | "changed" | "removed" | "renamed";
    from?: string;
    kind: "file" | "dir" | "symlink" | "fifo" | "socket" | "whiteout";
  }[];
  truncated: boolean;
}

export interface FileSystemFile {
  path: string;
  isFolder: boolean;
  executable: boolean;
  size: number;
  updatedAt: string;
}

/** A disk as an API caller sees it: what it holds, who writes it, what its bucket still lacks. */
export interface FileSystemDiskSummary {
  bytes: number;
  inodes: number;
  writers: number;
  /** One mount holds the whole disk; unset while it is shared or not mounted. */
  exclusiveWriter: boolean;
  /** Every change is in the store, so a crash of the server loses nothing. */
  inStore: boolean;
  /** An own-bucket disk only: changes its bucket does not hold yet. */
  pendingUploads?: number;
  /** An own-bucket disk only: names that cannot be object keys stay on the disk, at most 1,000. */
  notMirrored?: FileSystemSkipped[];
  notMirroredCount?: number;
  /** An own-bucket disk only: keys the files cannot hold stay in the bucket, at most 1,000. */
  notImported?: FileSystemSkipped[];
  notImportedCount?: number;
  /**
   * Files copying in from where the workspace kept them before the file system; unset once none
   * were.
   */
  import?: FileSystemImportProgress;
}

/** A key that stays on one side of an own bucket, and why. */
export interface FileSystemSkipped {
  key: string;
  reason: string;
}

/** A disk made over files that lived elsewhere: they show at once and copy in behind. */
export interface FileSystemImportProgress {
  state: "listing" | "copying" | "complete";
  files: number;
  bytes: number;
  filesDone: number;
  bytesDone: number;
  /** Files that cannot be copied, because their object changed or went away since the listing. */
  errorCount: number;
  /** RFC 3339, once an operator verified every copy. */
  verifiedAt?: string;
  /** Objects an operator deleted from the old place, once that ran. */
  sourceDeleted?: number;
}

/** What a verify of a complete import found; `mismatched` lists at most 1,000. */
export interface FileSystemImportReport {
  verified: boolean;
  files: number;
  bytes: number;
  matched: number;
  mismatched: FileSystemSkipped[];
  mismatched_count: number;
  /** Never copied, so not among `files`: no file reads them any more. At most 1,000. */
  left_out?: FileSystemSkipped[];
  left_out_count?: number;
}

/**
 * The old objects an import did not copy, and why. The file server names at most 1,000 of each
 * count.
 */
export interface FileSystemImportSkips {
  /** Changed or gone before the copy, and a file still reads them: the import cannot end. */
  errors: FileSystemSkipped[];
  /** The same, but no file reads them any more. */
  leftOut: FileSystemSkipped[];
  leftOutCount: number;
}

export interface FileSystemDiskListing {
  disks: string[];
  /** The file server's own time (Unix ms) just before it listed; unset by one that is too old. */
  now?: number;
  /** Disk id to the folder an isolated disk holds. */
  labels: Record<string, string>;
  /**
   * Disks in the trash, which `disks` leaves out, with when each was deleted (Unix seconds). One
   * whose purge began is `purging`: it never comes back.
   */
  trash: Record<string, { deleted_at: number; purging?: boolean }>;
  /** Disk id to the bytes it holds, when asked for; a disk never measured is not in it. */
  usage: Record<string, { bytes: number }>;
}

export interface FileSystemServer {
  url: string;
  /** The admin secret, or a disk token where `url` is core's token-checked pass-through. */
  bearer: string;
}

export type FileSystemPlainKeysState = "valid" | "expired" | "missing";

/**
 * What a disk refuses, in Unix milliseconds of a token's `iat_ms`: any issued before `before`, any
 * of `subs`, and one of a session in `sub_before` issued before its time there.
 */
export interface FileSystemRevocation {
  before?: number;
  subs?: string[];
  sub_before?: Record<string, number>;
}

export interface FileSystemDestroyOptions {
  /** Deletes the disk now instead of moving it to the file server's trash. */
  purge?: boolean;
  /** Of the workspace's delete: the disk does nothing once it took a higher one. */
  fence?: number;
  /** Ends the disk's tokens issued before this (Unix ms) first, so a mount frees it. */
  before?: number;
  /** Only a disk made before this, by the file server's clock: not one that took its id since. */
  madeBefore?: number;
  /** With `purge`: only while the disk is as it was at this `mark`, so nothing newer is lost. */
  since?: FileSystemDiskMark;
  /** With `since`, for an own bucket: the files the disk shows go from the bucket too. */
  files?: boolean;
}

/** One state of one disk: a change raises `seq`, and a disk made again has another `identity`. */
export interface FileSystemDiskMark {
  seq: number;
  identity: string;
}

/** What a delete did: `missing` had no disk to delete, `overtaken` did nothing. */
export type FileSystemDestroyed = "deleted" | "missing" | "overtaken";

/** A file's bytes and the version a conditional write names. */
export interface FileSystemVersioned {
  bytes: Uint8Array;
  version: string;
}

/** `keep` sends no mode: an existing file keeps its own, a new one gets the file server's 0644. */
export interface FileSystemWriteOptions {
  mode?: "file" | "executable" | "keep";
  /** Write only if the file is still at this version, else `FileSystemChangedError`. */
  ifVersion?: string;
}

/** Where a plain disk keeps its files, and the keys the file server reaches them with. */
export interface FileSystemPlainStore {
  /** `s3` when unset. */
  scheme?: "s3" | "gs" | "az";
  /** On `az` the storage account and the container: `account/container`. */
  bucket: string;
  /** Ends in "/", or is empty for the whole bucket. */
  prefix: string;
  region?: string;
  endpoint?: string;
  /** Unset for a public bucket read with none: the disk is then read-only. */
  credentials?: FileSystemPlainCredentials;
}

export type FileSystemPlainCredentials =
  | FileSystemS3Keys
  | { serviceAccountKey: string }
  | { accountKey: string }
  | { tenantId: string; clientId: string; clientSecret: string };

export interface FileSystemS3Keys {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiresAt?: Date;
}

interface FileSystemAppended {
  /** The file's size after the append. */
  size: number;
}

interface FileSystemDiskStatus {
  ack?: "store" | "local";
  head_seq: number;
  identity: string;
  bytes: number;
  inodes: number;
  in_store: boolean;
  lease_holder: string | null;
  label?: string;
  revoked?: FileSystemRevocation;
  /** The lowest `iat_ms` the disk takes, in Unix milliseconds. */
  tokens_from?: number;
  /** Mounts holding a lease on the disk. */
  writers: number;
  /** Set for a disk over a bucket: false until that was listed once, whole. */
  listed?: boolean;
  plain?: {
    credentials: FileSystemPlainKeysState;
    exclude_patterns?: string[];
    /** Folders the patterns hide that hold objects, at most 1,000. */
    hidden?: string[];
    hidden_count?: number;
    pending: number;
    not_mirrored?: FileSystemSkipped[];
    not_mirrored_count?: number;
    not_imported?: FileSystemSkipped[];
    not_imported_count?: number;
  };
  import?: {
    store: string;
    region: string | null;
    endpoint: string | null;
    exclude_patterns?: string[];
    credentials: FileSystemPlainKeysState;
    state: FileSystemImportProgress["state"];
    files: number;
    bytes: number;
    files_done: number;
    bytes_done: number;
    error_count: number;
    errors?: FileSystemSkipped[];
    left_out?: FileSystemSkipped[];
    left_out_count?: number;
    verified_at?: number;
    source_deleted?: number;
  };
}

interface FileSystemPlainKeys {
  access_key_id?: string;
  secret_access_key?: string;
  session_token?: string;
  expires_at?: number;
  service_account_key?: string;
  account_key?: string;
  tenant_id?: string;
  client_id?: string;
  client_secret?: string;
}

interface FileSystemListing {
  files: FileSystemListed[];
  /** A recursive listing only; null on its last page. */
  next_cursor?: string | null;
}

interface FileSystemListed {
  name: string;
  kind: "file" | "dir" | "symlink";
  mode: number;
  size: number;
  mtime_ns: number;
  /** From the disk's root, with a slash; a recursive listing only. */
  path?: string;
}

/**
 * Platform keys that read and delete one prefix of the platform bucket, for the file server alone.
 */
export type LegacyKeys = (prefix: string) => Promise<FileSystemS3Keys>;

/** What a disk made now may hold; asked only when one is made. */
export type FileSystemLimits = () => Promise<FileSystemDiskLimits | undefined>;

/** What a managed disk has in force from the next `create` on. */
export interface FileSystemDiskSettings {
  limits?: FileSystemLimits;
  /**
   * When a save counts as the caller has it, and what asks the config plane to look at a disk that
   * does otherwise. Only the config plane says it to a disk: a run's copy can be an old one.
   */
  saves?: {
    asked: WorkspaceSaves | undefined;
    /** `isWaited`: answers once the disk does as the workspace says, and fails when it cannot. */
    apply: (disk: string, isWaited: boolean) => Promise<unknown>;
  };
}

/** One disk, reached over the admin API. Paths are relative to its root, no leading slash. */
export class FileSystemDisk {
  readonly id: string;
  readonly #server: FileSystemServer;
  readonly #reattach: ((disk: FileSystemDisk) => Promise<void>) | undefined;
  readonly #namespace: string | undefined;
  readonly #settings: FileSystemDiskSettings;

  /**
   * `reattach` hands a plain disk its keys again: the file server holds them in memory only. A
   * managed disk is made with the folder of its `namespace` as label, that namespace's pre-file
   * server files and its `settings`.
   */
  constructor(
    server: FileSystemServer,
    id: string,
    reattach?: (disk: FileSystemDisk) => Promise<void>,
    namespace?: string,
    settings: FileSystemDiskSettings = {},
  ) {
    this.id = id;
    this.#server = server;
    this.#reattach = reattach;
    this.#namespace = namespace;
    this.#settings = settings;
  }

  /**
   * Adds bytes at the file's end under the file server's commit lock; `create` makes a missing
   * file, never a missing disk.
   */
  async append(
    path: string,
    body: Uint8Array | string,
    create = false,
  ): Promise<number> {
    const response = await this.#call(
      "POST",
      `/file?path=${encode(path)}&append=1${create ? "&create=1" : ""}`,
      { body: typeof body === "string" ? body : new Blob([body.slice()]) },
    );
    await settled(response, "append");

    return ((await response.json()) as FileSystemAppended).size;
  }

  /** Sets a file's mode and nothing else. */
  async chmod(path: string, executable: boolean): Promise<void> {
    const mode = executable ? EXECUTABLE_MODE : FILE_MODE;
    await settled(
      await this.#call("PATCH", `/file?path=${encode(path)}&mode=${mode}`),
      "chmod",
    );
  }

  // Its tokens go first, so a live mount stops writing; the file server 409s until the mount's
  // lease ends. A failed revoke costs only that wait: the delete below still says if a mount holds
  // the disk.
  /**
   * Moves the disk to the file server's trash, undoable for 7 days; `purge` deletes it now. No
   * other disk shows an isolated own-bucket folder after either: what is left of it stays in the
   * bucket. `overtaken` once a restore came after it; with `madeBefore` also a new disk, and with
   * `since` a write or the trash.
   */
  async destroy(
    options: FileSystemDestroyOptions = {},
  ): Promise<FileSystemDestroyed> {
    await this.revoke(options.before ?? Date.now() + 1).catch((): void => {});
    const query = [
      ...(options.purge ? ["purge=1"] : []),
      ...(options.fence === undefined ? [] : [`fence=${options.fence}`]),
      ...(options.madeBefore === undefined
        ? []
        : [`made_before=${options.madeBefore}`]),
      ...(options.since
        ? [
            `if_seq=${options.since.seq}`,
            `if_identity=${options.since.identity}`,
          ]
        : []),
      ...(options.files ? ["files=1"] : []),
    ].join("&");
    const deadline = Date.now() + WRITER_GRACE_MS;
    for (;;) {
      const response = await this.#call("DELETE", query && `?${query}`);
      if (response.status === 404) return "missing";
      if (response.status === 409 && (await isOvertaken(response)))
        return "overtaken";
      // 503 is a purge that waits for the bucket, begun or not; the next call goes on with it.
      if (![409, 503].includes(response.status) || Date.now() >= deadline) {
        await settled(response, "delete disk");

        return "deleted";
      }
      await response.body?.cancel();
      await new Promise((resolve): void => {
        setTimeout(resolve, DESTROY_RETRY_MS);
      });
    }
  }

  /** The files and folders right inside `path`. A missing path or a file is empty. */
  async entries(path = ""): Promise<FileSystemFile[]> {
    const response = await this.#call("GET", `/files?path=${encode(path)}`);
    if (response.status === 404 || response.status === 400) return [];
    await settled(response, "list");
    const listing = (await response.json()) as FileSystemListing;

    return listing.files.map((entry): FileSystemFile =>
      listedFile(entry, path ? `${path}/${entry.name}` : entry.name),
    );
  }

  /** Every file and folder under `path`, parents before children. A missing path is empty. */
  async list(path = ""): Promise<FileSystemFile[]> {
    const found: FileSystemFile[] = [];
    let cursor: string | null | undefined;
    do {
      const response = await this.#call(
        "GET",
        `/files?path=${encode(path)}&recursive=1&limit=${LIST_PAGE}${cursor ? `&cursor=${encode(cursor)}` : ""}`,
      );
      if (response.status === 404 || response.status === 400) {
        await response.body?.cancel();

        return found;
      }
      await settled(response, "list");
      const page = (await response.json()) as FileSystemListing;
      for (const entry of page.files)
        found.push(listedFile(entry, (entry.path ?? "").replace(/^\//, "")));
      cursor = page.next_cursor;
    } while (cursor);

    return found;
  }

  /** The file's bytes as a stream, or only its first `firstBytes`. Null when there is no file. */
  async open(path: string, firstBytes?: number): Promise<Response | null> {
    const response = await this.#call(
      "GET",
      `/file?path=${encode(path)}`,
      firstBytes ? { headers: { Range: `bytes=0-${firstBytes - 1}` } } : {},
    );
    if (response.status === 404) return null;
    // An empty file has no first byte to serve.
    if (response.status === 416) return new Response(new Uint8Array());
    await settled(response, "read");

    return response;
  }

  /** Makes a missing disk. A plain one by its keys, as `create` would make it a managed one. */
  async make(): Promise<void> {
    await (this.#reattach ? this.#reattach(this) : this.create());
  }

  /** The disk as it is now, for a purge of nothing newer; null when there is none. */
  async mark(): Promise<FileSystemDiskMark | null> {
    const status = await this.#status();

    return status && { seq: status.head_seq, identity: status.identity };
  }

  /** Where a disk without a mark is: in the trash, there while its purge ends, or nowhere. */
  async inTrash(): Promise<"trashed" | "purging" | null> {
    const { trash } = await listFileSystemDisks(this.#server, this.id);
    const held = trash[this.id];

    return held ? (held.purging ? "purging" : "trashed") : null;
  }

  /** Null when there is no file. Past `maxBytes` it throws, by the header or by what came. */
  async read(path: string, maxBytes?: number): Promise<Uint8Array | null> {
    return (await this.readVersioned(path, maxBytes))?.bytes ?? null;
  }

  /** `read`, with the version a conditional write names. */
  async readVersioned(
    path: string,
    maxBytes?: number,
  ): Promise<FileSystemVersioned | null> {
    const response = await this.open(path);
    if (!response) return null;
    const size = Number(response.headers.get("content-length"));
    if (maxBytes !== undefined && size > maxBytes) {
      await response.body?.cancel();
      throw new FileSystemFileTooLargeError(path, size, maxBytes);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (maxBytes !== undefined && bytes.byteLength > maxBytes)
      throw new FileSystemFileTooLargeError(path, bytes.byteLength, maxBytes);

    return {
      bytes: bytes,
      version: response.headers.get(VERSION_HEADER) ?? "",
    };
  }

  /** Deletes a file, or a folder with all it holds. Answers how many of both went, 0 if none. */
  async remove(path: string): Promise<number> {
    const response = await this.#call(
      "DELETE",
      `/file?path=${encode(path)}&recursive=1`,
    );
    if (response.status === 404) {
      await response.body?.cancel();

      return 0;
    }
    await settled(response, "delete");

    return ((await response.json()) as { deleted: number }).deleted;
  }

  /**
   * Deletes a file or an empty folder in one call; false when there is none. With `ifVersion` only
   * while it is still at that version, else `FileSystemChangedError`.
   */
  async unlink(path: string, ifVersion?: string): Promise<boolean> {
    const response = await this.#call(
      "DELETE",
      `/file?path=${encode(path)}${ifVersion === undefined ? "" : `&if_version=${encode(ifVersion)}`}`,
    );
    if (response.status === 404) return false;
    if (response.status === 409) {
      await response.body?.cancel();
      throw new ClientError(DIRECTORY_NOT_EMPTY, "conflict");
    }
    await settled(response, "delete");

    return true;
  }

  /**
   * Moves a file or a folder in one commit. Answers how many files went. Without `replace` a taken
   * name is refused; an empty folder is not in a folder's way.
   */
  async rename(
    path: string,
    newPath: string,
    options: { replace: boolean } = { replace: true },
  ): Promise<number> {
    const inside = await this.list(path);
    const response = await this.#call("POST", "/rename", {
      body: JSON.stringify({
        from: path,
        to: newPath,
        ...(options.replace ? {} : { replace: false }),
      }),
      headers: JSON_HEADERS,
    });
    if (response.status === 404) return 0;
    await settled(response, "rename");

    return inside.filter((file) => !file.isFolder).length || 1;
  }

  /** A file's size in bytes. Null for a folder or a path that is not there. */
  async size(path: string): Promise<number | null> {
    const response = await this.#call("HEAD", `/file?path=${encode(path)}`);
    if (response.status === 404 || response.status === 400) return null;
    await settled(response, "stat");

    return Number(response.headers.get("content-length"));
  }

  /** Writes a whole file and its missing parent folders; the disk is made on first write. */
  async write(
    path: string,
    body: Uint8Array | string,
    options: FileSystemWriteOptions = {},
  ): Promise<void> {
    const mode = options.mode ?? "file";
    if (options.ifVersion === "")
      throw new Error(
        "this file server reports no file versions, so a write cannot check the file first: update the file server",
      );
    const query = [
      `path=${encode(path)}`,
      ...(mode === "keep"
        ? []
        : [`mode=${mode === "executable" ? EXECUTABLE_MODE : FILE_MODE}`]),
      ...(options.ifVersion === undefined
        ? []
        : [`if_version=${encode(options.ifVersion)}`]),
    ].join("&");
    const put = (): Promise<Response> =>
      this.#call("PUT", `/file?${query}`, {
        body: typeof body === "string" ? body : new Blob([body.slice()]),
      });
    let response = await put();
    if (response.status === 404) {
      await response.body?.cancel();
      // A disk made here would not hold the version that was read.
      if (options.ifVersion !== undefined) throw new FileSystemChangedError();
      await this.make();
      response = await put();
    }
    await settled(response, "write");
  }

  /**
   * Makes the disk, or answers the one there is, with its folder as label and its limits, which
   * replace what it had. A new one is safe: its saves count once they are in the bucket. Answers
   * the lowest `iat_ms` a token of it may have.
   */
  async create(): Promise<number> {
    const label = this.#namespace && isolatedFolder(this.#namespace);
    const { limits: askLimits, saves } = this.#settings;
    const limits = askLimits ? await askLimits() : undefined;
    const legacy = await this.#legacyImport();
    const body = {
      ...(label ? { label: label } : {}),
      ...(limits ? { limits: limits } : {}),
      ack: "store",
      ...(legacy ? { import: legacy } : {}),
    };
    const made = await this.#make(body);
    await this.refuseUnreadImport(made);
    await settled(made, "create disk");
    const {
      ack,
      import: from,
      tokens_from: tokensFrom,
    } = await this.#hidden(made, legacy ? "import" : undefined);
    if (from) assertOpen(from);
    // Waited for where the disk is still fast, or a save would count early. Else it is only slower.
    const isEarly = ack === "local";
    if (saves && ack && ack !== ackOf(saves.asked))
      await saves.apply(this.id, isEarly).catch((error: unknown): void => {
        console.warn(`the saves setting of ${this.id} is not set yet`, error);
        if (isEarly) throw new ClientError(STILL_FAST, "service_unavailable");
      });

    return tokensFrom ?? 0;
  }

  /** Checks every copy of a complete import against its old object; 409 until complete. */
  async verifyImport(): Promise<FileSystemImportReport> {
    await this.#ownImport();
    const response = await this.#call("POST", "/import/verify");
    await settled(response, "verify import");

    return (await response.json()) as FileSystemImportReport;
  }

  /**
   * Deletes an import's old objects once every copy verifies; the file server refuses it otherwise.
   */
  async deleteImportSource(): Promise<number> {
    await this.#ownImport();
    const response = await this.#call("POST", "/import/delete-source");
    if (response.status === 409) {
      const refusal = (await response.json()) as {
        error?: string;
        report?: FileSystemImportReport;
      };
      throw new ClientError(
        `${refusal.error ?? "the import does not verify"}: ${refusal.report?.mismatched_count ?? 0} files differ`,
        "conflict",
      );
    }
    await settled(response, "delete import source");

    return ((await response.json()) as { deleted: number }).deleted;
  }

  /**
   * Sends an unfinished import fresh platform keys, or with `complete` a finished one too, whose
   * old objects are still to be read; false when the disk imports nothing.
   */
  async refreshImport(complete = false): Promise<boolean> {
    const status = await this.#status();
    if (
      !process.env.LEGACY_WORKSPACE_BUCKET ||
      !legacyKeys ||
      !status?.import ||
      (status.import.state === "complete" && !complete)
    )
      return false;
    const source = status.import;
    const prefix = new URL(source.store).pathname.replace(/^\//, "");
    await settled(
      await this.#send("PUT", "/credentials", {
        body: JSON.stringify({
          store: source.store,
          ...(source.region ? { region: source.region } : {}),
          ...(source.endpoint ? { endpoint: source.endpoint } : {}),
          ...plainCredentials(await legacyKeys(`${prefix}/`)),
        }),
        headers: JSON_HEADERS,
      }),
      "refresh import keys",
    );

    return true;
  }

  // A managed workspace kept its files under `<namespace>/` of the platform bucket before the file
  // system. Its disk is made over them once, less the isolated folders inside, each its own disk's
  // to import. A listing that failed is asked for again; an unfinished copy gets keys the file
  // server lacks.
  async #legacyImport(): Promise<
    | (ReturnType<typeof plainLocation> & {
        credentials: FileSystemPlainKeys;
        exclude_patterns: string[];
      })
    | null
  > {
    if (!this.#namespace) return null;
    if (!process.env.LEGACY_WORKSPACE_BUCKET) {
      await assertNoOldFiles(this);

      return null;
    }
    const status = await this.#status();
    if (!status) await assertNoOldFiles();
    if (!legacyKeys) {
      // Made without its import, a first disk would hide the old files for good.
      if (!status) throw legacyBucketUnread("this process has no keys to it");

      return null;
    }
    if (status && (!status.import || status.import.state === "complete"))
      return null;
    if (
      status?.import?.state === "copying" &&
      status.import.credentials === "valid"
    )
      return null;
    const store = legacyStore(this.#namespace);

    return {
      ...plainLocation(store),
      credentials: plainCredentials(await legacyKeys(store.prefix)),
      // The file server ignores it on a listed disk, and one purged since is made here.
      exclude_patterns: [PRIVATE_FOLDERS],
    };
  }

  /** Throws the old bucket's refusal when what failed on a managed disk came from there. */
  async refuseUnreadImport(response: Response): Promise<void> {
    // The only bucket behind a managed disk is the old one it imports from.
    if (!this.#namespace || this.#reattach || response.ok) return;
    const answer = await response.clone().text();
    if (UNLISTED.test(answer) || BUCKET_FAILED.test(answer))
      throw legacyBucketUnread(answer);
  }

  /**
   * Hands a plain disk fresh keys, naming the store they are for so the file server refuses keys
   * for another one. A missing disk is made only when `create`; otherwise, or in the trash, false.
   * An isolated disk is made with its folder as `label`. No plain disk shows a private folder.
   * One whose bucket was never listed is refused, unless the caller comes to `relists` it.
   */
  async attachPlain(
    store: FileSystemPlainStore,
    create = true,
    label?: string,
    relists = false,
  ): Promise<boolean> {
    const location = plainLocation(store);
    const credentials = store.credentials;
    // A public bucket has no keys to refresh; a PUT on the disk there would reset its exclude.
    const refreshed = credentials
      ? await this.#send("PUT", "/credentials", {
          body: JSON.stringify({
            ...location,
            ...plainCredentials(credentials),
          }),
          headers: JSON_HEADERS,
        })
      : await this.#send("GET", "");
    const isKnown = refreshed.status !== 404;
    if (isKnown) await settled(refreshed, "refresh keys");
    await refreshed.body?.cancel();
    if (isKnown && (await this.#hidePrivate(relists))) return true;
    if (!create) return false;
    const made = await this.#make({
      plain: {
        ...location,
        exclude_patterns: [PRIVATE_FOLDERS],
        ...(credentials
          ? { credentials: plainCredentials(credentials) }
          : { anonymous: true }),
      },
      ...(label ? { label: label } : {}),
    });
    await settled(made, "create plain disk");
    await this.#hidden(made, "plain");

    return true;
  }

  /** Refuses every token of one sandbox (`sub`) and ends the mounts holding one. */
  async revokeSub(sub: string): Promise<void> {
    const response = await this.#call("POST", "/revoke", {
      body: JSON.stringify({ sub: sub }),
      headers: JSON_HEADERS,
    });
    if (response.status === 404) {
      await response.body?.cancel();

      return;
    }
    await settled(response, "revoke a sandbox's tokens");
  }

  /**
   * Refuses the tokens of one sandbox (`sub`) issued before `before`, in Unix ms. Its mounts wait
   * for a newer one with what they hold.
   */
  async endSubBefore(sub: string, before: number): Promise<void> {
    const response = await this.#call("POST", "/revoke", {
      body: JSON.stringify({ sub: sub, before: before }),
      headers: JSON_HEADERS,
    });
    if (response.status !== 404)
      await settled(response, "end a sandbox's old tokens");
    await response.body?.cancel();
  }

  /**
   * Changes when the disk answers a save. Once `safe` is answered, all saved before is in the
   * bucket too. A disk that is gone has nothing to change.
   */
  async setSaves(saves: WorkspaceSaves | undefined): Promise<void> {
    const response = await this.#call("PATCH", "", {
      body: JSON.stringify({ ack: ackOf(saves) }),
      headers: JSON_HEADERS,
    });
    if (response.status === 404) {
      await response.body?.cancel();

      return;
    }
    await settled(response, "change when saves count");
  }

  /** Refuses every token issued before `before` (Unix ms) and ends mounts holding one. */
  async revoke(before: number): Promise<void> {
    const response = await this.#call("POST", "/revoke", {
      body: JSON.stringify({ before: before }),
      headers: JSON_HEADERS,
    });
    if (response.status === 404) {
      await response.body?.cancel();

      return;
    }
    await settled(response, "revoke tokens");
  }

  /**
   * The private folders in a plain disk's bucket, with a disk of their own yet or not. The file
   * server names at most 1,000 of `count`.
   */
  async privateFolders(): Promise<{ folders: string[]; count: number }> {
    const plain = (await this.#status())?.plain;
    const folders = plain?.hidden ?? [];

    return { folders: folders, count: plain?.hidden_count ?? folders.length };
  }

  /** What the disk's import did not copy; empty when it imports nothing. */
  async importSkips(): Promise<FileSystemImportSkips> {
    const copy = (await this.#status())?.import;

    return {
      errors: copy?.errors ?? [],
      leftOut: copy?.left_out ?? [],
      leftOutCount: copy?.left_out_count ?? 0,
    };
  }

  /** Bytes the disk holds; null when it was never made. */
  async bytes(): Promise<number | null> {
    return (await this.#status())?.bytes ?? null;
  }

  /**
   * Whether the file server holds live keys for this plain disk; null for a managed or missing
   * disk.
   */
  async plainKeys(): Promise<FileSystemPlainKeysState | null> {
    return (await this.#status())?.plain?.credentials ?? null;
  }

  /** What differs from checkpoint `from` to checkpoint `to`, or to live without one. */
  async changes(from: string, to?: string): Promise<FileSystemChanges> {
    const query = `from=${encode(from)}${to ? `&to=${encode(to)}` : ""}`;
    const response = await this.#call("GET", `/diff?${query}`);
    if (response.status === 404)
      throw new ClientError(
        `Checkpoint ${to && from !== to ? `${from} or ${to}` : from} not found`,
        "not_found",
      );
    await settled(response, "diff");

    return (await response.json()) as FileSystemChanges;
  }

  /** Empty for a disk that was never made. */
  async checkpoints(): Promise<FileSystemCheckpoint[]> {
    const response = await this.#call("GET", "/snapshots");
    if (response.status === 404) return [];
    await settled(response, "list checkpoints");

    return ((await response.json()) as { snapshots: FileSystemCheckpoint[] })
      .snapshots;
  }

  /** The disk is made first when it was never written. */
  async createCheckpoint(name: string): Promise<void> {
    const post = (): Promise<Response> =>
      this.#call("POST", "/snapshots", {
        body: JSON.stringify({ name: name }),
        headers: JSON_HEADERS,
      });
    let response = await post();
    if (response.status === 404) {
      await this.create();
      response = await post();
    }
    if (response.status === 409)
      throw new ClientError(
        `A checkpoint named ${name} already exists`,
        "conflict",
      );
    await settled(response, "create checkpoint");
  }

  /** Makes disk `newDisk` a branch of this one at checkpoint `name`: a copy sharing its data. */
  async branch(name: string, newDisk: string): Promise<void> {
    const response = await this.#call("POST", "/branches", {
      body: JSON.stringify({ new_disk: newDisk, from_snapshot: name }),
      headers: JSON_HEADERS,
    });
    if (response.status === 404) {
      await response.body?.cancel();
      throw new ClientError(`Checkpoint ${name} not found`, "not_found");
    }
    await settled(response, "fork checkpoint");
  }

  /**
   * Makes room for one more automatic checkpoint: of the others the newest stay, so that
   * `AUTOMATIC_CHECKPOINTS_KEPT` are left with it. `restoring` stays too.
   */
  async pruneAutomaticCheckpoints(restoring?: string): Promise<number> {
    const stale = (await this.checkpoints())
      .filter((checkpoint): boolean =>
        AUTOMATIC_CHECKPOINT.test(checkpoint.name),
      )
      .sort((a, b): number => Date.parse(b.created) - Date.parse(a.created))
      .slice(AUTOMATIC_CHECKPOINTS_KEPT - 1)
      .filter((checkpoint): boolean => checkpoint.name !== restoring);
    for (const checkpoint of stale)
      await this.deleteCheckpoint(checkpoint.name);

    return stale.length;
  }

  async deleteCheckpoint(name: string): Promise<boolean> {
    const response = await this.#call(
      "DELETE",
      `/snapshots/${encodeURIComponent(name)}`,
    );
    if (response.status === 404) return false;
    await settled(response, "delete checkpoint");

    return true;
  }

  /** Saves live as `saveAs` and puts the checkpoint back, in one step; live mounts reload. */
  async restoreCheckpoint(name: string, saveAs: string): Promise<void> {
    const response = await this.#call(
      "POST",
      `/snapshots/${encodeURIComponent(name)}/restore?save_as=${encode(saveAs)}`,
    );
    if (response.status === 404)
      throw new ClientError(`Checkpoint ${name} not found`, "not_found");
    if (response.status === 409) {
      await response.body?.cancel();
      throw new ClientError(
        `A checkpoint named ${saveAs} already exists`,
        "conflict",
      );
    }
    await settled(response, "restore checkpoint");
  }

  /** The tokens the disk refuses; null for a disk that was never made. */
  async revocation(): Promise<FileSystemRevocation | null> {
    const status = await this.#status();
    if (!status) return null;
    const { revoked, tokens_from: from = 0 } = status;

    return { ...revoked, before: Math.max(from, revoked?.before ?? 0) };
  }

  /** The lowest `iat_ms` a token of the disk may have; 0 for a disk that was never made. */
  async tokensFrom(): Promise<number> {
    return (await this.#status())?.tokens_from ?? 0;
  }

  /** Null for a disk that was never made. */
  async summary(): Promise<FileSystemDiskSummary | null> {
    const status = await this.#status();

    return status ? diskSummary(status) : null;
  }

  /** Lists an own bucket now and brings in what changed there; null for a missing disk. */
  async relist(): Promise<FileSystemDiskSummary | null> {
    const response = await this.#call("POST", "/relist");
    if (response.status === 404) {
      await response.body?.cancel();

      return null;
    }
    if (response.status === 409) {
      await response.body?.cancel();
      throw new ClientError(
        "Only a workspace in your own bucket is listed again: the managed one holds every change already",
        "conflict",
      );
    }
    await settled(response, "relist");

    return diskSummary((await response.json()) as FileSystemDiskStatus);
  }

  async writers(): Promise<number> {
    return (await this.#status())?.writers ?? 0;
  }

  /**
   * One call with its body streamed and its refusals left to the caller; a query field it does not
   * take is left out. A 502 sends a plain disk's keys again: without a body the call is repeated,
   * else it throws that nothing was written. A change is given up when no answer came in time.
   */
  async forward(
    method: string,
    route: string,
    init: {
      body?: ReadableStream<Uint8Array>;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    const url = `${this.#server.url}/v1/disks/${this.id}${knownFields(method, route)}`;
    const headers = {
      ...init.headers,
      Authorization: `Bearer ${this.#server.bearer}`,
    };
    const send = (): Promise<Response> => {
      if (init.body)
        return reachStreaming(url, {
          method: method,
          headers: headers,
          body: init.body,
        });

      return waitFor(method, route) === "save"
        ? reach(url, { method: method, headers: headers }, "save")
        : fetch(url, { method: method, headers: headers });
    };
    const response = await send();
    if (response.status !== 502 || !this.#reattach) return response;
    await this.#reattach(this);
    if (!init.body) {
      await response.body?.cancel();

      return await send();
    }
    // Refused for the bucket, nothing was changed yet. A proxy's 502 does not say.
    if (!BUCKET_FAILED.test(await response.clone().text())) return response;
    throw new ClientError(
      "The file server had lost its keys to this workspace's bucket and has them again. Nothing was written: send it again",
      "service_unavailable",
    );
  }

  // A 502 is the file server failing to reach a plain disk's bucket, which a restart that lost its
  // keys causes too: the keys go again once and the call is retried.
  async #call(
    method: string,
    route: string,
    init: { body?: Blob | string; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    if (FILE_ROUTE.test(route)) await this.openImport();
    const response = await this.#send(method, route, init);
    if (response.status === 502 && this.#reattach) {
      await response.body?.cancel();
      await this.#reattach(this);

      return await this.#send(method, route, init);
    }
    await this.refuseUnreadImport(response);

    return response;
  }

  // A disk from before the pattern gets it before anyone reads it. Asked at every attach, as no
  // process knows what another made. `#send`, as a 502 here must not attach again. False when no
  // disk is there.
  async #hidePrivate(relists: boolean): Promise<boolean> {
    const status = await this.#send("GET", "");
    if (status.status === 404) return false;
    await settled(status, "status");
    const { plain, listed } = (await status.json()) as FileSystemDiskStatus;
    if (listed === false && !relists) throw bucketUnlisted();
    if (hidesPrivate(plain)) return true;
    const changed = await this.#send("POST", "/exclude", {
      body: JSON.stringify({ add_patterns: [PRIVATE_FOLDERS] }),
      headers: JSON_HEADERS,
    });
    if (changed.status === 404 || changed.status === 405)
      throw fileSystemTooOldToHide();
    if (changed.status === 409) {
      // It names a file of a private folder, so only the log has it.
      console.error(
        "The file server cannot hide a folder",
        await changed.text(),
      );
      throw new ClientError(
        "A private folder of this workspace holds a file its bucket cannot take, so it cannot be kept apart: the operator's log names the file to rename or remove",
        "conflict",
      );
    }
    await settled(changed, "hide private folders");
    if (!hidesPrivate((await changed.json()) as FileSystemDiskStatus["plain"]))
      throw fileSystemTooOldToHide();

    return true;
  }

  /**
   * Refuses a managed disk whose old files were never listed, or may show private folders. A
   * missing one is made over its old files, by a process with the old bucket's keys or by `make`.
   * Every file call here does this; so must a caller that asks the file server for files itself.
   */
  async openImport(make?: () => Promise<unknown>): Promise<void> {
    if (!this.#namespace) return;
    if (openedDisks.has(this.id) && !process.env.LEGACY_WORKSPACE_BUCKET)
      return;
    const status = await this.#status();
    const isListing = status?.import?.state === "listing";
    if (make && (!status || isListing)) {
      await make();

      return;
    }
    const oldBucket = process.env.LEGACY_WORKSPACE_BUCKET;
    if (!status && !oldBucket) return await assertNoOldFiles();
    if (!status || (isListing && oldBucket && legacyKeys)) await this.create();
    else if (status.import) assertOpen(status.import);
    openedDisks.add(this.id);
  }

  // A create's answer. A file server that does not know the pattern ignores it, so a disk it just
  // made over a bucket goes again; one that was there stays, and nobody opens it.
  async #hidden(
    made: Response,
    asked: "import" | "plain" | undefined,
  ): Promise<FileSystemDiskStatus> {
    const status = (await made.json()) as FileSystemDiskStatus;
    if (!asked || hidesPrivate(status[asked])) return status;
    if (made.status === 201)
      await settled(await this.#send("DELETE", "?purge=1"), "delete disk");
    throw fileSystemTooOldToHide();
  }

  // One that took private folders in holds other disks' old files: nobody may delete them by it.
  async #ownImport(): Promise<void> {
    const source = (await this.#status())?.import;
    if (source) assertOpen(source);
  }

  // The create call. Where a purge is not through with the old disk, it is ended first, once. That
  // purge names no real disk, so it spares one that somebody made meanwhile.
  async #make(body: object): Promise<Response> {
    const put = (): Promise<Response> =>
      this.#send("PUT", `?mode=${DISK_ROOT_MODE}`, {
        body: JSON.stringify(body),
        headers: JSON_HEADERS,
      });
    const made = await put();
    if ((await codeOf(made)) !== "purging") return made;
    const purged = await this.#send(
      "DELETE",
      "?purge=1&if_seq=0&if_identity=none",
    );
    await purged.body?.cancel();

    return await put();
  }

  #send(
    method: string,
    route: string,
    init: { body?: Blob | string; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    return reach(
      `${this.#server.url}/v1/disks/${this.id}${route}`,
      {
        method: method,
        headers: {
          ...init.headers,
          Authorization: `Bearer ${this.#server.bearer}`,
        },
        ...(init.body === undefined ? {} : { body: init.body }),
      },
      waitFor(method, route),
    );
  }

  async #status(): Promise<FileSystemDiskStatus | null> {
    const response = await this.#call("GET", "");
    if (response.status === 404) return null;
    await settled(response, "status");

    return (await response.json()) as FileSystemDiskStatus;
  }
}

/** A conditional write that lost: the file changed after the version it named was read. */
export class FileSystemChangedError extends ClientError {
  constructor() {
    super(
      "the file changed since it was read; read it again and retry",
      "conflict",
    );
  }
}

/** A write or a checkpoint of an isolated folder whose agent or user never made its disk. */
export class NoIsolatedDiskError extends ClientError {
  constructor(folder: string) {
    super(
      `${folder} is an isolated agent's or user's folder that does not exist yet: its first run makes it${process.env.LEGACY_WORKSPACE_BUCKET ? ", with the files it had before the file system" : ""}`,
      "not_found",
    );
  }
}

export class FileSystemFileTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(path: string, bytes: number, maxBytes: number) {
    super(`${path} is ${bytes} bytes, over the ${maxBytes} byte limit`);
    this.maxBytes = maxBytes;
  }
}

/** The disk that holds one workspace namespace (the string that is its S3 prefix elsewhere). */
export async function fileSystemDisk(
  namespace: string,
  reattach?: (disk: FileSystemDisk) => Promise<void>,
  settings?: FileSystemDiskSettings,
): Promise<FileSystemDisk> {
  return new FileSystemDisk(
    fileSystemServer(),
    await fileSystemDiskId(namespace),
    reattach,
    reattach ? undefined : namespace,
    settings,
  );
}

/**
 * Refuses to go on while the platform bucket holds workspace files from before the file system, or
 * may, and `LEGACY_WORKSPACE_BUCKET` does not name it: a first disk would hide them. A `disk` that
 * exists passes. That there are none is kept for the life of the process.
 */
export async function assertNoOldFiles(disk?: FileSystemDisk): Promise<void> {
  const bucket = process.env.FILESYSTEM_BUCKET_NAME;
  const named = process.env.LEGACY_WORKSPACE_BUCKET;
  if (noOldFiles || !bucket || named === bucket) return;
  if (disk && (await disk.bytes()) !== null) return;
  if (!platformFolders)
    throw legacyBucketUnread("this process cannot list FILESYSTEM_BUCKET_NAME");
  const folders = await platformFolders(bucket, "fs-").catch(
    (error: unknown): never => {
      throw legacyBucketUnread(error);
    },
  );
  if (folders.some((folder) => LEGACY_FOLDER.test(folder)))
    throw legacyBucketUnread(
      `FILESYSTEM_BUCKET_NAME holds workspace files from before the file system, and LEGACY_WORKSPACE_BUCKET ${named ? "names another bucket" : "is not set to it"}`,
    );
  noOldFiles = true;
}

/**
 * Gives the cutover import this process's platform keys. It runs while `LEGACY_WORKSPACE_BUCKET`
 * names the bucket managed workspaces kept their files in, read at each use as an operator may set
 * it later. `folders` lists the platform bucket for `assertNoOldFiles`.
 */
export function importLegacyFilesWith(
  keys: LegacyKeys,
  folders?: typeof platformFolders,
): void {
  platformFolders = folders;
  legacyKeys = (prefix): Promise<FileSystemS3Keys> =>
    fromLegacyBucket(keys(prefix));
}

/** The old bucket's static keys, which a self-hosted deployment gives instead of a role. */
export function staticPlatformKeys(): FileSystemS3Keys | undefined {
  const accessKeyId = process.env.LEGACY_WORKSPACE_BUCKET_ACCESS_KEY_ID;
  const secretAccessKey = process.env.LEGACY_WORKSPACE_BUCKET_SECRET_ACCESS_KEY;

  return accessKeyId && secretAccessKey
    ? { accessKeyId: accessKeyId, secretAccessKey: secretAccessKey }
    : undefined;
}

/** Where a managed namespace's files lived before the file system, in the platform bucket. */
export function legacyStore(namespace: string): FileSystemPlainStore {
  const region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
  const endpoint = process.env.LEGACY_WORKSPACE_BUCKET_ENDPOINT;

  return {
    bucket: process.env.LEGACY_WORKSPACE_BUCKET ?? "",
    prefix: `${namespace}/`,
    ...(region ? { region: region } : {}),
    ...(endpoint ? { endpoint: endpoint } : {}),
  };
}

// Disk ids are 1 to 64 of a-z, 0-9 and "-": the `fs-<hash>` base fits, a suffix is hashed.
export async function fileSystemDiskId(namespace: string): Promise<string> {
  const separator = namespace.indexOf("/");
  if (separator < 0) return namespace;
  const suffix = await sha256Hex(namespace.slice(separator + 1));

  return `${namespace.slice(0, separator)}-${suffix.slice(0, SUFFIX_HEX_LENGTH)}`;
}

export function fileSystemServer(): FileSystemServer {
  const url = process.env.FILE_SYSTEM_URL;
  const adminSecret = process.env.FILE_SYSTEM_ADMIN_SECRET;
  if (!url || !adminSecret)
    throw new ClientError(
      "This deployment has no file server, so workspaces cannot be used: set FILE_SYSTEM_URL and FILE_SYSTEM_ADMIN_SECRET",
    );

  return { url: url.replace(/\/+$/, ""), bearer: adminSecret };
}

/**
 * Deletes a workspace's disk and the disk of each of its isolated namespaces, to the trash.
 * `purge` deletes them now, those already in the trash too. `onlyIf` is asked once they are listed.
 * Answers how many are deleted now: without `purge`, those that a restore can bring back. Throws
 * when a disk is left, unless `fence` is of a delete that a restore may overtake.
 */
export async function destroyFileSystemWorkspace(
  baseNamespace: string,
  options: Pick<FileSystemDestroyOptions, "purge" | "fence"> & {
    onlyIf?: () => Promise<boolean>;
  } = {},
): Promise<number> {
  const server = fileSystemServer();
  // Of before `onlyIf`, so it ends no token of a workspace that is restored after that.
  const before = Date.now() + 1;
  const { disks, now, trash } = await listFileSystemDisks(
    server,
    baseNamespace,
  );
  if (now === undefined)
    throw new Error(
      "The file server does not tell its time, without which a delete could take a newer disk: update it",
    );
  const live = workspaceDiskIds(baseNamespace, disks);
  const trashed = workspaceDiskIds(baseNamespace, Object.keys(trash));
  if (options.onlyIf && !(await options.onlyIf())) return 0;
  const left: string[] = [];
  let deleted = options.purge
    ? 0
    : trashed.filter((id): boolean => !trash[id]?.purging).length;
  for (const id of options.purge ? [...live, ...trashed] : live) {
    const destroyed = await new FileSystemDisk(server, id).destroy({
      purge: options.purge,
      fence: options.fence,
      before: before,
      // So a folder that is purged and made again since the list stays.
      madeBefore: now + 1,
    });
    if (destroyed === "overtaken") left.push(id);
    if (destroyed === "deleted") deleted++;
  }
  if (left.length > 0) {
    const message = `disk ${left.join(", ")} is still there: it is newer than this delete, or a later one came first`;
    if (options.purge || options.fence === undefined) throw new Error(message);
    console.warn(message);
  }

  return deleted;
}

/**
 * Gives every disk of a workspace this restore's `fence`, those in the file server's trash and
 * those a delete never reached, and ends its tokens issued up to `before`. Brings back none when
 * there are fewer than `expected`; one whose purge began is gone.
 */
export async function undeleteFileSystemWorkspace(
  baseNamespace: string,
  options: { fence: number; before: number; expected?: number },
): Promise<void> {
  const { expected = 0 } = options;
  const server = fileSystemServer();
  const { disks, trash } = await listFileSystemDisks(server, baseNamespace);
  const owned = workspaceDiskIds(baseNamespace, [
    ...disks,
    ...Object.keys(trash).filter((id): boolean => !trash[id]?.purging),
  ]);
  const found = owned.length;
  if (found < expected)
    throw new ClientError(
      `${expected - found} of the workspace's ${expected} disks are gone from the trash, so it cannot be restored: create a new workspace`,
      "conflict",
    );
  const query = `fence=${options.fence}&before=${options.before}`;
  for (const id of owned) {
    const response = await reach(
      `${server.url}/v1/disks/${id}/undelete?${query}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${server.bearer}` },
      },
    );
    if (response.status === 404)
      throw new ClientError(
        "Files of the workspace are gone from the trash, so it cannot be restored: create a new workspace",
        "conflict",
      );
    if (response.status === 409 && (await isOvertaken(response)))
      throw new ClientError(
        "The workspace was deleted or restored again meanwhile",
        "conflict",
      );
    await settled(response, "undelete disk");
  }
}

/** Ends every token issued before `before` (Unix ms) on these workspaces' disks. */
export async function revokeFileSystemWorkspaces(
  baseNamespaces: readonly string[],
  before: number,
): Promise<number> {
  const server = fileSystemServer();
  let revoked = 0;
  for (const namespace of baseNamespaces) {
    const { disks } = await listFileSystemDisks(server, namespace);
    for (const id of workspaceDiskIds(namespace, disks)) {
      await new FileSystemDisk(server, id).revoke(before);
      revoked++;
    }
  }

  return revoked;
}

/** The disks whose id starts with `prefix`, or all; `usage` also asks for the bytes they hold. */
export async function listFileSystemDisks(
  server: FileSystemServer,
  prefix = "",
  usage = false,
): Promise<FileSystemDiskListing> {
  const query = [
    ...(prefix ? [`prefix=${encode(prefix)}`] : []),
    ...(usage ? ["usage=1"] : []),
  ].join("&");
  const response = await reach(
    `${server.url}/v1/disks${query ? `?${query}` : ""}`,
    {
      headers: { Authorization: `Bearer ${server.bearer}` },
    },
  );
  await settled(response, "list disks");
  const listing = (await response.json()) as Partial<FileSystemDiskListing>;

  return {
    disks: listing.disks ?? [],
    now: listing.now,
    labels: listing.labels ?? {},
    trash: listing.trash ?? {},
    usage: listing.usage ?? {},
  };
}

/** An isolated namespace's folder as its disk's label: `agent/fs-…/`. Undefined for a base one. */
export function isolatedFolder(namespace: string): string | undefined {
  const separator = namespace.indexOf("/");

  return separator < 0 ? undefined : `${namespace.slice(separator + 1)}/`;
}

/** The isolated folders a workspace path may sit in, deepest first, without their trailing `/`. */
export function isolatedFolderCandidates(path: string): string[] {
  const parts = path.split("/");
  const isolated = (depth: number): boolean =>
    parts.length > depth &&
    parts
      .slice(0, depth)
      .every(
        (part, index): boolean =>
          index % 2 === 0 || NAMESPACE_SEGMENT.test(part),
      );

  return [4, 2]
    .filter(isolated)
    .map((depth): string => parts.slice(0, depth).join("/"));
}

/** The folders of a workspace's labelled isolated disks. */
export async function isolatedFolders(
  server: FileSystemServer,
  baseNamespace: string,
): Promise<string[]> {
  const { disks, labels } = await listFileSystemDisks(server, baseNamespace);

  return workspaceDiskIds(baseNamespace, disks)
    .filter((id): boolean => id !== baseNamespace && Boolean(labels[id]))
    .map((id): string => labels[id]!);
}

/** The workspace namespace a disk belongs to: `fs-<hash>` for its own and its isolated disks. */
export function workspaceDiskBase(diskId: string): string | null {
  return WORKSPACE_DISK_ID.exec(diskId)?.[1] ?? null;
}

/** Workspace disks whose namespace no live workspace has. Any other disk is never one. */
export function orphanWorkspaceDisks(
  diskIds: readonly string[],
  liveNamespaces: ReadonlySet<string>,
): string[] {
  return diskIds.filter((id): boolean => {
    const base = workspaceDiskBase(id);

    return base !== null && !liveNamespaces.has(base);
  });
}

/** A workspace's own disk and its isolated namespaces' disks, out of every disk id. */
export function workspaceDiskIds(
  baseNamespace: string,
  diskIds: readonly string[],
): string[] {
  return diskIds.filter(
    (id) => id === baseNamespace || id.startsWith(`${baseNamespace}-`),
  );
}

function diskSummary(status: FileSystemDiskStatus): FileSystemDiskSummary {
  const plain = status.plain;
  const copy = status.import;

  return {
    bytes: status.bytes,
    inodes: status.inodes,
    writers: status.writers,
    exclusiveWriter: status.lease_holder !== null,
    inStore: status.in_store,
    ...(plain
      ? {
          pendingUploads: plain.pending,
          notMirrored: plain.not_mirrored ?? [],
          notMirroredCount: plain.not_mirrored_count ?? 0,
          notImported: plain.not_imported ?? [],
          notImportedCount: plain.not_imported_count ?? 0,
        }
      : {}),
    // An import of an empty prefix is every disk made while the cutover runs: not news.
    ...(copy && (copy.files > 0 || copy.state !== "complete")
      ? {
          import: {
            state: copy.state,
            files: copy.files,
            bytes: copy.bytes,
            filesDone: copy.files_done,
            bytesDone: copy.bytes_done,
            errorCount: copy.error_count,
            ...(copy.verified_at
              ? { verifiedAt: new Date(copy.verified_at * 1000).toISOString() }
              : {}),
            ...(copy.source_deleted !== undefined
              ? { sourceDeleted: copy.source_deleted }
              : {}),
          },
        }
      : {}),
  };
}

async function fromLegacyBucket(
  keys: Promise<FileSystemS3Keys>,
): Promise<FileSystemS3Keys> {
  let timer!: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_resolve, reject): void => {
    timer = setTimeout(
      (): void => reject(new Error(`no keys in ${LEGACY_KEYS_SECONDS} s`)),
      LEGACY_KEYS_SECONDS * 1000,
    );
  });
  try {
    return await Promise.race([keys, late]);
  } catch (error) {
    throw legacyBucketUnread(error);
  } finally {
    clearTimeout(timer);
  }
}

// The cause can name roles and hosts, so only the log has it.
function legacyBucketUnread(cause: unknown): ClientError {
  console.error("The old workspace files cannot be read", cause);

  return new ClientError(
    "The bucket that holds this deployment's old workspace files cannot be read, so this workspace cannot be opened yet. Its operator checks that LEGACY_WORKSPACE_BUCKET is the bucket FILESYSTEM_BUCKET_NAME names, LEGACY_WORKSPACE_BUCKET_ENDPOINT, AWS_REGION and the bucket's keys or role; the log has the cause",
    "service_unavailable",
  );
}

function listedFile(entry: FileSystemListed, path: string): FileSystemFile {
  return {
    path: path,
    isFolder: entry.kind === "dir",
    executable: (entry.mode & 0o111) !== 0,
    size: entry.size,
    updatedAt: new Date(entry.mtime_ns / 1e6).toISOString(),
  };
}

function plainCredentials(
  credentials: FileSystemPlainCredentials,
): FileSystemPlainKeys {
  if ("serviceAccountKey" in credentials)
    return { service_account_key: credentials.serviceAccountKey };
  if ("accountKey" in credentials)
    return { account_key: credentials.accountKey };
  if ("tenantId" in credentials)
    return {
      tenant_id: credentials.tenantId,
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
    };
  const { accessKeyId, secretAccessKey, sessionToken, expiresAt } = credentials;

  return {
    access_key_id: accessKeyId,
    secret_access_key: secretAccessKey,
    ...(sessionToken ? { session_token: sessionToken } : {}),
    ...(expiresAt
      ? { expires_at: Math.floor(expiresAt.getTime() / 1000) }
      : {}),
  };
}

function plainLocation(store: FileSystemPlainStore): {
  store: string;
  region?: string;
  endpoint?: string;
} {
  return {
    store: `${store.scheme ?? "s3"}://${store.bucket}/${store.prefix}`.replace(
      /\/+$/,
      "",
    ),
    ...(store.region ? { region: store.region } : {}),
    ...(store.endpoint ? { endpoint: store.endpoint } : {}),
  };
}

function encode(path: string): string {
  return encodeURIComponent(path);
}

function assertOpen(from: NonNullable<FileSystemDiskStatus["import"]>): void {
  if (from.state === "listing")
    throw legacyBucketUnread("its files were never listed");
  if (!hidesPrivate(from)) throw fileSystemTooOldToHide();
}

function bucketUnlisted(): ClientError {
  return new ClientError(
    "The workspace's bucket is not listed yet, so its files cannot be shown. Retry in a few minutes; if this stays, check the bucket and its keys",
    "service_unavailable",
  );
}

function fileSystemTooOldToHide(): ClientError {
  return new ClientError(
    "This deployment's workspace file server cannot keep private folders apart, so this workspace cannot be opened. Its operator updates the file server to a build that knows exclude_patterns: see Upgrading the file system in the operations docs",
    "service_unavailable",
  );
}

function hidesPrivate(
  source: { exclude_patterns?: string[] } | undefined,
): boolean {
  return source?.exclude_patterns?.includes(PRIVATE_FOLDERS) === true;
}

// `route` with only the query fields that a call to it takes.
function knownFields(method: string, route: string): string {
  const [path = "", query] = route.split("?");
  const known = FORWARDED_FIELDS[`${method} ${path}`] ?? [];
  const kept = [...new URLSearchParams(query)].filter(([field]): boolean =>
    known.includes(field),
  );

  return kept.length > 0
    ? `${path}?${new URLSearchParams(kept).toString()}`
    : path;
}

function tooLate(wait: keyof typeof WAIT_SECONDS): ClientError {
  return new ClientError(
    `${WORKSPACE_UNREACHABLE}: the file server did not answer within ${WAIT_SECONDS[wait]} s. ${whatNext(wait)}`,
    "service_unavailable",
  );
}

function whatNext(wait: keyof typeof WAIT_SECONDS): string {
  return wait === "save"
    ? "The change may still arrive: look before you send it again"
    : "Retry in a few minutes";
}

function waitFor(method: string, route: string): keyof typeof WAIT_SECONDS {
  const isDelete = method === "DELETE" && !route.startsWith("/");
  if (!["GET", "HEAD"].includes(method) && !isDelete && SAVE_ROUTE.test(route))
    return "save";

  return SLOW_ROUTE.test(route) ? "slow" : "answer";
}

function ackOf(saves: WorkspaceSaves | undefined): "store" | "local" {
  return saves === "fast" ? "local" : "store";
}

/** The `code` a refusal carries, its body left to read. */
async function codeOf(response: Response): Promise<string | undefined> {
  if (response.ok) return undefined;
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as { code?: string } | null;

  return body?.code;
}

// The file server's refusal of a delete or a restore that a later one overtook, or of a purge that
// a write or the delete of the disk's workspace did.
async function isOvertaken(refusal: Response): Promise<boolean> {
  const code = await codeOf(refusal);

  return ["changed", "fenced", "trashed"].includes(code ?? "");
}

// `fetch` with a deadline on the answer, so a server that takes a call and hangs holds no turn.
async function reach(
  url: string,
  init: RequestInit,
  wait: keyof typeof WAIT_SECONDS = "answer",
): Promise<Response> {
  const seconds = WAIT_SECONDS[wait];
  let timer!: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_resolve, reject): void => {
    timer = setTimeout((): void => reject(tooLate(wait)), seconds * 1000);
  });
  try {
    return await Promise.race([
      fetch(url, {
        ...init,
        // A file's bytes may still come long after the answer; a write is given up with it.
        signal: AbortSignal.timeout(
          (seconds + (init.method === "GET" ? WAIT_SECONDS.slow : 1)) * 1000,
        ),
      }),
      late,
    ]);
  } catch (error) {
    if (error instanceof ClientError) throw error;
    // The reason names the server's address, so it goes to the log only.
    console.error("The file server cannot be reached", error);
    throw new ClientError(
      `${WORKSPACE_UNREACHABLE}: the file server is down or cannot be reached. ${whatNext(wait)}`,
      "service_unavailable",
    );
  } finally {
    clearTimeout(timer);
  }
}

// A save whose body is streamed. A slow sender may take long, so the wait starts at its last byte.
async function reachStreaming(
  url: string,
  init: RequestInit & { body: ReadableStream<Uint8Array> },
): Promise<Response> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let giveUp!: (error: ClientError) => void;
  const late = new Promise<never>((_resolve, reject): void => {
    giveUp = reject;
  });
  const body = init.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      flush: (): void => {
        timer = setTimeout(
          (): void => giveUp(tooLate("save")),
          WAIT_SECONDS.save * 1000,
        );
      },
    }),
  );
  try {
    return await Promise.race([fetch(url, { ...init, body: body }), late]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Throws a refused call: as a `ClientError` its caller may read, or a plain one for our fault. */
export async function settled(
  response: Response,
  action: string,
): Promise<void> {
  if (response.ok) return;
  // An empty body reads as null in some runtimes. Core's file route refuses in the API's own shape.
  const body = (await response.json().catch(() => null)) as {
    error?: string | { message: string };
    code?: string;
    path?: string;
  } | null;
  const error = body?.error;
  const message = typeof error === "string" ? error : error?.message;
  if (body?.code === "listing") throw bucketUnlisted();
  if (body?.code === "purging")
    throw new ClientError(
      "This folder is being cleared, so it cannot be used yet: try again in a minute",
      "service_unavailable",
    );
  if (body?.code === "trashed")
    throw new ClientError(
      "The workspace's files are in the trash: restore the workspace first",
      "conflict",
    );
  if (body?.code === "exists")
    throw new ClientError(
      `${body.path?.replace(/^\//, "") || "The new name"} already exists, so this move changed nothing`,
      "conflict",
    );
  if (response.status === 412) throw new FileSystemChangedError();
  if (response.status === 507)
    throw new ClientError(
      message?.includes("--max-snapshots")
        ? message
        : `${WORKSPACE_FULL}: delete files, or raise its storage limit, to write more`,
      "conflict",
    );
  if (response.status === 403)
    throw new ClientError(
      message === "that path belongs to another disk"
        ? `${PERMISSION_DENIED}: that folder is an isolated agent's or user's own, which the shared workspace cannot read or write`
        : `${PERMISSION_DENIED}: ${message ?? response.statusText}`,
      "forbidden",
    );
  if (response.status === 409 && message)
    throw new ClientError(message, "conflict");
  // A HEAD's refusal has no body.
  if (response.status === 400)
    throw new ClientError(message ?? "The path is not a file");
  // A body that arrived too slowly, or a bucket that refuses the disk's keys or is too slow.
  if ([408, 502, 504].includes(response.status) && message)
    throw new ClientError(message, "service_unavailable");
  // A mount that did not share the disk within 45 s, or a bucket a plain disk cannot reach yet.
  if (response.status === 503)
    throw new ClientError(
      "The workspace is busy: a sandbox mount is still sharing its writes, or its bucket cannot be reached. Retry in a few seconds",
      "service_unavailable",
    );
  if (response.status === 413)
    throw new ClientError(
      message?.startsWith("bucket: ")
        ? message
        : "The file server takes files up to 64 MiB through its API",
    );

  // The commit is made, and the file server goes on sending it.
  if (message?.startsWith("the store has taken nothing"))
    throw new ClientError(
      "The bucket takes nothing right now, so this change is on the file server's disk alone. It goes to the bucket by itself: look before you send it again",
      "service_unavailable",
    );

  throw new Error(
    `File server ${action} failed (${response.status}): ${message ?? response.statusText}`,
  );
}
