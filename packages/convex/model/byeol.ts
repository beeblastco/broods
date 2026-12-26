// The one client of a Byeol server's admin file API: core and the config plane both call it.
// A workspace namespace is one disk; a sandbox mounts that disk, everything else comes here.
// An own-bucket workspace is a plain disk: Byeol keeps its files as plain objects there.

import { sha256Hex } from "./accountSecrets";
import { ClientError } from "./clientError";

const DISK_ROOT_MODE = 0o777;
const EXECUTABLE_MODE = 0o777;
const SUFFIX_HEX_LENGTH = 20;
// After a revoke Byeol keeps a connection its 5 s token grace, then the writer's lease 5 s more.
const WRITER_GRACE_MS = 15_000;
const DESTROY_RETRY_MS = 500;
// Over Byeol's own 45 s wait for a mount to share its lease, with time to send 64 MiB.
const ANSWER_SECONDS = 90;
// A listing, an import and a relist work before they answer; a file's bytes take long to come.
const SLOW_SECONDS = 600;
const SLOW_ROUTE = /^\/(?:files|import\/|relist)/;
// The most entries one page of a recursive listing takes.
const LIST_PAGE = 10_000;
const LEGACY_KEYS_SECONDS = 30;
// A managed workspace's folder in the platform bucket before Byeol.
const LEGACY_FOLDER = /^fs-[0-9a-f]{40}\/$/;
// How Byeol words a failure of the bucket behind a disk, and not its own.
const BUCKET_FAILED = /"bucket: /;
const UNLISTED = /"code": ?"listing"/;
const FILE_ROUTE =
  /^\/(?:files?|rename|grep|snapshots|diff|changes|branches)\b/;
const JSON_HEADERS = { "Content-Type": "application/json" };
const VERSION_HEADER = "x-byeol-version";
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
/** Byeol's refusal to delete a folder with entries, as `ByeolDisk.unlink` throws it. */
export const DIRECTORY_NOT_EMPTY = "directory not empty";
/** How every refused file call starts, so a shell can answer EACCES. */
export const PERMISSION_DENIED = "Permission denied";
/** How a file call Byeol did not answer fails, so no caller takes it for a missing file. */
export const WORKSPACE_UNREACHABLE = "The workspace could not be reached";
/** How a write over the disk's limit is refused, so a shell can answer EDQUOT. */
export const WORKSPACE_FULL = "The workspace is full";

/** What one disk may hold; Byeol refuses a write past either with EDQUOT (507 over HTTP). */
export interface ByeolDiskLimits {
  bytes?: number;
  inodes?: number;
}

export interface ByeolCheckpoint {
  name: string;
  /** RFC 3339. */
  created: string;
}

export interface ByeolChanges {
  /** `path` starts at the disk root with a slash, and so does `from`, a rename's old path. */
  changes: {
    path: string;
    change: "added" | "changed" | "removed" | "renamed";
    from?: string;
    kind: "file" | "dir" | "symlink" | "fifo" | "socket" | "whiteout";
  }[];
  truncated: boolean;
}

export interface ByeolFile {
  path: string;
  isFolder: boolean;
  executable: boolean;
  size: number;
  updatedAt: string;
}

/** A disk as an API caller sees it: what it holds, who writes it, what its bucket still lacks. */
export interface ByeolDiskSummary {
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
  notMirrored?: ByeolSkipped[];
  notMirroredCount?: number;
  /** An own-bucket disk only: keys the files cannot hold stay in the bucket, at most 1,000. */
  notImported?: ByeolSkipped[];
  notImportedCount?: number;
  /** Files copying in from where the workspace kept them before Byeol; unset once none were. */
  import?: ByeolImportProgress;
}

/** A key that stays on one side of an own bucket, and why. */
export interface ByeolSkipped {
  key: string;
  reason: string;
}

/** A disk made over files that lived elsewhere: they show at once and copy in behind. */
export interface ByeolImportProgress {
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
export interface ByeolImportReport {
  verified: boolean;
  files: number;
  bytes: number;
  matched: number;
  mismatched: ByeolSkipped[];
  mismatched_count: number;
  /** Never copied, so not among `files`: no file reads them any more. At most 1,000. */
  left_out?: ByeolSkipped[];
  left_out_count?: number;
}

/** The old objects an import did not copy, and why. Byeol names at most 1,000 of each count. */
export interface ByeolImportSkips {
  /** Changed or gone before the copy, and a file still reads them: the import cannot end. */
  errors: ByeolSkipped[];
  /** The same, but no file reads them any more. */
  leftOut: ByeolSkipped[];
  leftOutCount: number;
}

export interface ByeolDiskListing {
  disks: string[];
  /** Disk id to the folder an isolated disk holds. */
  labels: Record<string, string>;
  /** Disks in the trash, which `disks` leaves out, with when each was deleted (Unix seconds). */
  trash: Record<string, { deleted_at: number }>;
  /** Disk id to the bytes it holds, when asked for; a disk never measured is not in it. */
  usage: Record<string, { bytes: number }>;
}

export interface ByeolServer {
  url: string;
  /** The admin secret, or a disk token where `url` is core's token-checked pass-through. */
  bearer: string;
}

export type ByeolPlainKeysState = "valid" | "expired" | "missing";

/** What a disk refuses: tokens issued before `before` (Unix seconds), and any token of `subs`. */
export interface ByeolRevocation {
  before?: number;
  subs?: string[];
}

/** A file's bytes and the version a conditional write names. */
export interface ByeolVersioned {
  bytes: Uint8Array;
  version: string;
}

/** `keep` sends no mode: an existing file keeps its own, a new one gets Byeol's 0644. */
export interface ByeolWriteOptions {
  mode?: "file" | "executable" | "keep";
  /** Write only if the file is still at this version, else `ByeolChangedError`. */
  ifVersion?: string;
}

/** Where a plain disk keeps its files, and the keys Byeol reaches them with. */
export interface ByeolPlainStore {
  /** `s3` when unset. */
  scheme?: "s3" | "gs" | "az";
  /** On `az` the storage account and the container: `account/container`. */
  bucket: string;
  /** Ends in "/", or is empty for the whole bucket. */
  prefix: string;
  region?: string;
  endpoint?: string;
  /** Unset for a public bucket read with none: the disk is then read-only. */
  credentials?: ByeolPlainCredentials;
}

export type ByeolPlainCredentials =
  | ByeolS3Keys
  | { serviceAccountKey: string }
  | { accountKey: string }
  | { tenantId: string; clientId: string; clientSecret: string };

export interface ByeolS3Keys {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiresAt?: Date;
}

interface ByeolAppended {
  /** The file's size after the append. */
  size: number;
}

interface ByeolDiskStatus {
  bytes: number;
  inodes: number;
  in_store: boolean;
  lease_holder: string | null;
  label?: string;
  revoked?: ByeolRevocation;
  /** Mounts holding a lease on the disk. */
  writers: number;
  /** Set for a disk over a bucket: false until that was listed once, whole. */
  listed?: boolean;
  plain?: {
    credentials: ByeolPlainKeysState;
    exclude_patterns?: string[];
    /** Folders the patterns hide that hold objects, at most 1,000. */
    hidden?: string[];
    hidden_count?: number;
    pending: number;
    not_mirrored?: ByeolSkipped[];
    not_mirrored_count?: number;
    not_imported?: ByeolSkipped[];
    not_imported_count?: number;
  };
  import?: {
    store: string;
    region: string | null;
    endpoint: string | null;
    exclude_patterns?: string[];
    credentials: ByeolPlainKeysState;
    state: ByeolImportProgress["state"];
    files: number;
    bytes: number;
    files_done: number;
    bytes_done: number;
    error_count: number;
    errors?: ByeolSkipped[];
    left_out?: ByeolSkipped[];
    left_out_count?: number;
    verified_at?: number;
    source_deleted?: number;
  };
}

interface ByeolPlainKeys {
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

interface ByeolListing {
  files: ByeolListed[];
  /** A recursive listing only; null on its last page. */
  next_cursor?: string | null;
}

interface ByeolListed {
  name: string;
  kind: "file" | "dir" | "symlink";
  mode: number;
  size: number;
  mtime_ns: number;
  /** From the disk's root, with a slash; a recursive listing only. */
  path?: string;
}

/** Platform keys that read and delete one prefix of the platform bucket, for Byeol alone. */
export type LegacyKeys = (prefix: string) => Promise<ByeolS3Keys>;

/** What a disk made now may hold; asked only when one is made. */
export type ByeolLimits = () => Promise<ByeolDiskLimits | undefined>;

/** One disk, reached over the admin API. Paths are relative to its root, no leading slash. */
export class ByeolDisk {
  readonly id: string;
  readonly #server: ByeolServer;
  readonly #reattach: ((disk: ByeolDisk) => Promise<void>) | undefined;
  readonly #namespace: string | undefined;
  readonly #limits: ByeolLimits | undefined;

  /**
   * `reattach` hands a plain disk its keys again: Byeol holds them in memory only. A managed
   * disk is made with the folder of its `namespace` as label, that namespace's pre-Byeol files
   * and what `limits` answers.
   */
  constructor(
    server: ByeolServer,
    id: string,
    reattach?: (disk: ByeolDisk) => Promise<void>,
    namespace?: string,
    limits?: ByeolLimits,
  ) {
    this.id = id;
    this.#server = server;
    this.#reattach = reattach;
    this.#namespace = namespace;
    this.#limits = limits;
  }

  /** Adds bytes at the file's end under Byeol's commit lock; `create` makes a missing file. */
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

    return ((await response.json()) as ByeolAppended).size;
  }

  /** Sets a file's mode and nothing else. */
  async chmod(path: string, executable: boolean): Promise<void> {
    const mode = executable ? EXECUTABLE_MODE : FILE_MODE;
    await settled(
      await this.#call("PATCH", `/file?path=${encode(path)}&mode=${mode}`),
      "chmod",
    );
  }

  // Its tokens go first, so a live mount stops writing; Byeol 409s until the mount's lease ends.
  // A failed revoke costs only that wait: the delete below still says if a mount holds the disk.
  /**
   * Moves the disk to Byeol's trash, undoable for 7 days; `purge` deletes it now. No other disk
   * shows an isolated own-bucket folder after either: what is left of it stays in the bucket.
   */
  async destroy(options: { purge?: boolean } = {}): Promise<void> {
    await this.revoke(Math.floor(Date.now() / 1000) + 1).catch((): void => {});
    const deadline = Date.now() + WRITER_GRACE_MS;
    for (;;) {
      const response = await this.#call(
        "DELETE",
        options.purge ? "?purge=1" : "",
      );
      if (response.status === 404) return;
      if (response.status !== 409 || Date.now() >= deadline)
        return await settled(response, "delete disk");
      await response.body?.cancel();
      await new Promise((resolve): void => {
        setTimeout(resolve, DESTROY_RETRY_MS);
      });
    }
  }

  /** The files and folders right inside `path`. A missing path or a file is empty. */
  async entries(path = ""): Promise<ByeolFile[]> {
    const response = await this.#call("GET", `/files?path=${encode(path)}`);
    if (response.status === 404 || response.status === 400) return [];
    await settled(response, "list");
    const listing = (await response.json()) as ByeolListing;

    return listing.files.map((entry): ByeolFile =>
      listedFile(entry, path ? `${path}/${entry.name}` : entry.name),
    );
  }

  /** Every file and folder under `path`, parents before children. A missing path is empty. */
  async list(path = ""): Promise<ByeolFile[]> {
    const found: ByeolFile[] = [];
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
      const page = (await response.json()) as ByeolListing;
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

  /** Null when there is no file. Past `maxBytes` it throws, by the header or by what came. */
  async read(path: string, maxBytes?: number): Promise<Uint8Array | null> {
    return (await this.readVersioned(path, maxBytes))?.bytes ?? null;
  }

  /** `read`, with the version a conditional write names. */
  async readVersioned(
    path: string,
    maxBytes?: number,
  ): Promise<ByeolVersioned | null> {
    const response = await this.open(path);
    if (!response) return null;
    const size = Number(response.headers.get("content-length"));
    if (maxBytes !== undefined && size > maxBytes) {
      await response.body?.cancel();
      throw new ByeolFileTooLargeError(path, size, maxBytes);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (maxBytes !== undefined && bytes.byteLength > maxBytes)
      throw new ByeolFileTooLargeError(path, bytes.byteLength, maxBytes);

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

  /** Deletes a file or an empty folder in one call; false when there is none. */
  async unlink(path: string): Promise<boolean> {
    const response = await this.#call("DELETE", `/file?path=${encode(path)}`);
    if (response.status === 404) return false;
    if (response.status === 409) {
      await response.body?.cancel();
      throw new ClientError(DIRECTORY_NOT_EMPTY, "conflict");
    }
    await settled(response, "delete");

    return true;
  }

  /** Moves a file or a folder in one commit. Answers how many files went. */
  async rename(path: string, newPath: string): Promise<number> {
    const inside = await this.list(path);
    const response = await this.#call("POST", "/rename", {
      body: JSON.stringify({ from: path, to: newPath }),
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
    options: ByeolWriteOptions = {},
  ): Promise<void> {
    const mode = options.mode ?? "file";
    if (options.ifVersion === "")
      throw new Error(
        "this Byeol server reports no file versions, so a write cannot check the file first: update Byeol",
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
    // A plain disk is made again only by its keys; a create here would make it a managed one.
    if (response.status === 404) {
      await response.body?.cancel();
      await (this.#reattach ? this.#reattach(this) : this.create());
      response = await put();
    }
    await settled(response, "write");
  }

  /**
   * Makes the disk, or answers the one there is, with its folder as label and its limits. Sent
   * again, both replace what the disk had.
   */
  async create(): Promise<void> {
    const label = this.#namespace && isolatedFolder(this.#namespace);
    const askLimits = this.#limits;
    const limits = askLimits ? await askLimits() : undefined;
    const legacy = await this.#legacyImport();
    const body = {
      ...(label ? { label: label } : {}),
      ...(limits ? { limits: limits } : {}),
      ...(legacy ? { import: legacy } : {}),
    };
    const made = await this.#call(
      "PUT",
      `?mode=${DISK_ROOT_MODE}`,
      Object.keys(body).length > 0
        ? { body: JSON.stringify(body), headers: JSON_HEADERS }
        : {},
    );
    await settled(made, "create disk");
    const { import: from } = await this.#hidden(
      made,
      legacy ? "import" : undefined,
    );
    if (from) assertOpen(from);
  }

  /** Checks every copy of a complete import against its old object; 409 until complete. */
  async verifyImport(): Promise<ByeolImportReport> {
    await this.#ownImport();
    const response = await this.#call("POST", "/import/verify");
    await settled(response, "verify import");

    return (await response.json()) as ByeolImportReport;
  }

  /** Deletes an import's old objects once every copy verifies; Byeol refuses it otherwise. */
  async deleteImportSource(): Promise<number> {
    await this.#ownImport();
    const response = await this.#call("POST", "/import/delete-source");
    if (response.status === 409) {
      const refusal = (await response.json()) as {
        error?: string;
        report?: ByeolImportReport;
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

  // A managed workspace kept its files under `<namespace>/` of the platform bucket before Byeol.
  // Its disk is made over them once, less the isolated folders inside, each its own disk's to
  // import. A listing that failed is asked for again; an unfinished copy gets keys Byeol lacks.
  async #legacyImport(): Promise<
    | (ReturnType<typeof plainLocation> & {
        credentials: ByeolPlainKeys;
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
      // Byeol ignores it on a listed disk, and one purged since is made here.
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
   * Hands a plain disk fresh keys, naming the store they are for so Byeol refuses keys for
   * another one. A missing disk is made only when `create`; otherwise this answers false.
   * An isolated disk is made with its folder as `label`. No plain disk shows a private folder.
   * One whose bucket was never listed is refused, unless the caller comes to `relists` it.
   */
  async attachPlain(
    store: ByeolPlainStore,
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
    if (refreshed.status !== 404) {
      await settled(refreshed, "refresh keys");
      await refreshed.body?.cancel();
      await this.#hidePrivate(relists);

      return true;
    }
    await refreshed.body?.cancel();
    if (!create) return false;
    const made = await this.#send("PUT", `?mode=${DISK_ROOT_MODE}`, {
      body: JSON.stringify({
        plain: {
          ...location,
          exclude_patterns: [PRIVATE_FOLDERS],
          ...(credentials
            ? { credentials: plainCredentials(credentials) }
            : { anonymous: true }),
        },
        ...(label ? { label: label } : {}),
      }),
      headers: JSON_HEADERS,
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

  /** Refuses every token issued before `before` (Unix seconds) and ends mounts holding one. */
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
   * The private folders in a plain disk's bucket, with a disk of their own yet or not. Byeol names
   * at most 1,000 of `count`.
   */
  async privateFolders(): Promise<{ folders: string[]; count: number }> {
    const plain = (await this.#status())?.plain;
    const folders = plain?.hidden ?? [];

    return { folders: folders, count: plain?.hidden_count ?? folders.length };
  }

  /** What the disk's import did not copy; empty when it imports nothing. */
  async importSkips(): Promise<ByeolImportSkips> {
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

  /** Whether Byeol holds live keys for this plain disk; null for a managed or missing disk. */
  async plainKeys(): Promise<ByeolPlainKeysState | null> {
    return (await this.#status())?.plain?.credentials ?? null;
  }

  /** What differs from checkpoint `from` to checkpoint `to`, or to live without one. */
  async changes(from: string, to?: string): Promise<ByeolChanges> {
    const query = `from=${encode(from)}${to ? `&to=${encode(to)}` : ""}`;
    const response = await this.#call("GET", `/diff?${query}`);
    if (response.status === 404)
      throw new ClientError(
        `Checkpoint ${to && from !== to ? `${from} or ${to}` : from} not found`,
        "not_found",
      );
    await settled(response, "diff");

    return (await response.json()) as ByeolChanges;
  }

  /** Empty for a disk that was never made. */
  async checkpoints(): Promise<ByeolCheckpoint[]> {
    const response = await this.#call("GET", "/snapshots");
    if (response.status === 404) return [];
    await settled(response, "list checkpoints");

    return ((await response.json()) as { snapshots: ByeolCheckpoint[] })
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
  async revocation(): Promise<ByeolRevocation | null> {
    const status = await this.#status();

    return status ? (status.revoked ?? {}) : null;
  }

  /** Null for a disk that was never made. */
  async summary(): Promise<ByeolDiskSummary | null> {
    const status = await this.#status();

    return status ? diskSummary(status) : null;
  }

  /** Lists an own bucket now and brings in what changed there; null for a missing disk. */
  async relist(): Promise<ByeolDiskSummary | null> {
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

    return diskSummary((await response.json()) as ByeolDiskStatus);
  }

  async writers(): Promise<number> {
    return (await this.#status())?.writers ?? 0;
  }

  // A 502 is Byeol failing to reach a plain disk's bucket, which a restart that lost its keys
  // causes too: the keys go again once and the call is retried.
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
  // process knows what another made. `#send`, as a 502 here must not attach again.
  async #hidePrivate(relists: boolean): Promise<void> {
    const status = await this.#send("GET", "");
    await settled(status, "status");
    const { plain, listed } = (await status.json()) as ByeolDiskStatus;
    if (listed === false && !relists) throw bucketUnlisted();
    if (hidesPrivate(plain)) return;
    const changed = await this.#send("POST", "/exclude", {
      body: JSON.stringify({ add_patterns: [PRIVATE_FOLDERS] }),
      headers: JSON_HEADERS,
    });
    if (changed.status === 404 || changed.status === 405)
      throw byeolTooOldToHide();
    if (changed.status === 409) {
      // It names a file of a private folder, so only the log has it.
      console.error("Byeol cannot hide a folder", await changed.text());
      throw new ClientError(
        "A private folder of this workspace holds a file its bucket cannot take, so it cannot be kept apart: the operator's log names the file to rename or remove",
        "conflict",
      );
    }
    await settled(changed, "hide private folders");
    if (!hidesPrivate((await changed.json()) as ByeolDiskStatus["plain"]))
      throw byeolTooOldToHide();
  }

  /**
   * Refuses a managed disk whose old files were never listed, or may show private folders. A
   * missing one is made over its old files, by a process with the old bucket's keys or by `make`.
   * Every file call here does this; so must a caller that asks Byeol for files itself.
   */
  async openImport(make?: () => Promise<void>): Promise<void> {
    if (!this.#namespace) return;
    if (openedDisks.has(this.id) && !process.env.LEGACY_WORKSPACE_BUCKET)
      return;
    const status = await this.#status();
    const isListing = status?.import?.state === "listing";
    if (make && (!status || isListing)) return await make();
    const oldBucket = process.env.LEGACY_WORKSPACE_BUCKET;
    if (!status && !oldBucket) return await assertNoOldFiles();
    if (!status || (isListing && oldBucket && legacyKeys)) await this.create();
    else if (status.import) assertOpen(status.import);
    openedDisks.add(this.id);
  }

  // A create's answer. A Byeol that does not know the pattern ignores it, so a disk it just made
  // over a bucket goes again; one that was there stays, and nobody opens it.
  async #hidden(
    made: Response,
    asked: "import" | "plain" | undefined,
  ): Promise<ByeolDiskStatus> {
    const status = (await made.json()) as ByeolDiskStatus;
    if (!asked || hidesPrivate(status[asked])) return status;
    if (made.status === 201)
      await settled(await this.#send("DELETE", "?purge=1"), "delete disk");
    throw byeolTooOldToHide();
  }

  // One that took private folders in holds other disks' old files: nobody may delete them by it.
  async #ownImport(): Promise<void> {
    const source = (await this.#status())?.import;
    if (source) assertOpen(source);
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
      SLOW_ROUTE.test(route),
    );
  }

  async #status(): Promise<ByeolDiskStatus | null> {
    const response = await this.#call("GET", "");
    if (response.status === 404) return null;
    await settled(response, "status");

    return (await response.json()) as ByeolDiskStatus;
  }
}

/** A conditional write that lost: the file changed after the version it named was read. */
export class ByeolChangedError extends ClientError {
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
      `${folder} is an isolated agent's or user's folder that does not exist yet: its first run makes it${process.env.LEGACY_WORKSPACE_BUCKET ? ", with the files it had before Byeol" : ""}`,
      "not_found",
    );
  }
}

export class ByeolFileTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(path: string, bytes: number, maxBytes: number) {
    super(`${path} is ${bytes} bytes, over the ${maxBytes} byte limit`);
    this.maxBytes = maxBytes;
  }
}

/** The disk that holds one workspace namespace (the string that is its S3 prefix elsewhere). */
export async function byeolDisk(
  namespace: string,
  reattach?: (disk: ByeolDisk) => Promise<void>,
  limits?: ByeolLimits,
): Promise<ByeolDisk> {
  return new ByeolDisk(
    byeolServer(),
    await byeolDiskId(namespace),
    reattach,
    reattach ? undefined : namespace,
    limits,
  );
}

/**
 * Refuses to go on while the platform bucket holds workspace files from before Byeol, or may, and
 * `LEGACY_WORKSPACE_BUCKET` does not name it: a first disk would hide them. A `disk` that exists
 * passes. That there are none is kept for the life of the process.
 */
export async function assertNoOldFiles(disk?: ByeolDisk): Promise<void> {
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
      `FILESYSTEM_BUCKET_NAME holds workspace files from before Byeol, and LEGACY_WORKSPACE_BUCKET ${named ? "names another bucket" : "is not set to it"}`,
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
  legacyKeys = (prefix): Promise<ByeolS3Keys> => fromLegacyBucket(keys(prefix));
}

/** The old bucket's static keys, which a self-hosted deployment gives instead of a role. */
export function staticPlatformKeys(): ByeolS3Keys | undefined {
  const accessKeyId = process.env.LEGACY_WORKSPACE_BUCKET_ACCESS_KEY_ID;
  const secretAccessKey = process.env.LEGACY_WORKSPACE_BUCKET_SECRET_ACCESS_KEY;

  return accessKeyId && secretAccessKey
    ? { accessKeyId: accessKeyId, secretAccessKey: secretAccessKey }
    : undefined;
}

/** Where a managed namespace's files lived before Byeol, in the platform bucket. */
export function legacyStore(namespace: string): ByeolPlainStore {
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
export async function byeolDiskId(namespace: string): Promise<string> {
  const separator = namespace.indexOf("/");
  if (separator < 0) return namespace;
  const suffix = await sha256Hex(namespace.slice(separator + 1));

  return `${namespace.slice(0, separator)}-${suffix.slice(0, SUFFIX_HEX_LENGTH)}`;
}

export function byeolServer(): ByeolServer {
  const url = process.env.BYEOL_URL;
  const adminSecret = process.env.BYEOL_ADMIN_SECRET;
  if (!url || !adminSecret)
    throw new ClientError(
      "This deployment has no Byeol server, so workspaces cannot be used: set BYEOL_URL and BYEOL_ADMIN_SECRET",
    );

  return { url: url.replace(/\/+$/, ""), bearer: adminSecret };
}

/**
 * Deletes a workspace's disk and the disk of each of its isolated namespaces, to the trash.
 * `purge` deletes them now, those already in the trash too. `onlyIf` is told how many there are
 * before the first goes. Answers how many are deleted, those in the trash before included.
 */
export async function destroyByeolWorkspace(
  baseNamespace: string,
  options: {
    purge?: boolean;
    onlyIf?: (disks: number) => Promise<boolean>;
  } = {},
): Promise<number> {
  const server = byeolServer();
  const { disks, trash } = await listByeolDisks(server, baseNamespace);
  const live = workspaceDiskIds(baseNamespace, disks);
  const trashed = workspaceDiskIds(baseNamespace, Object.keys(trash));
  if (options.onlyIf && !(await options.onlyIf(live.length + trashed.length)))
    return 0;
  for (const id of options.purge ? [...live, ...trashed] : live)
    await new ByeolDisk(server, id).destroy({ purge: options.purge });

  return live.length + trashed.length;
}

/**
 * Takes a workspace's disks out of Byeol's trash; tokens issued before the delete stay dead.
 * Answers how many disks it has now, those an earlier try brought back included, and brings back
 * none when that is under `expected`.
 */
export async function undeleteByeolWorkspace(
  baseNamespace: string,
  expected = 0,
): Promise<number> {
  const server = byeolServer();
  const { disks, trash } = await listByeolDisks(server, baseNamespace);
  const owned = workspaceDiskIds(baseNamespace, Object.keys(trash));
  const found = owned.length + workspaceDiskIds(baseNamespace, disks).length;
  if (found < expected)
    throw new ClientError(
      `${expected - found} of the workspace's ${expected} disks are gone from the trash, so it cannot be restored: create a new workspace`,
      "conflict",
    );
  for (const id of owned)
    await settled(
      await reach(`${server.url}/v1/disks/${id}/undelete`, {
        method: "POST",
        headers: { Authorization: `Bearer ${server.bearer}` },
      }),
      "undelete disk",
    );

  return found;
}

/** Ends every token issued before `before` (Unix seconds) on these workspaces' disks. */
export async function revokeByeolWorkspaces(
  baseNamespaces: readonly string[],
  before: number,
): Promise<number> {
  const server = byeolServer();
  let revoked = 0;
  for (const namespace of baseNamespaces) {
    const { disks } = await listByeolDisks(server, namespace);
    for (const id of workspaceDiskIds(namespace, disks)) {
      await new ByeolDisk(server, id).revoke(before);
      revoked++;
    }
  }

  return revoked;
}

/** The disks whose id starts with `prefix`, or all; `usage` also asks for the bytes they hold. */
export async function listByeolDisks(
  server: ByeolServer,
  prefix = "",
  usage = false,
): Promise<ByeolDiskListing> {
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
  const listing = (await response.json()) as Partial<ByeolDiskListing>;

  return {
    disks: listing.disks ?? [],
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
  server: ByeolServer,
  baseNamespace: string,
): Promise<string[]> {
  const { disks, labels } = await listByeolDisks(server, baseNamespace);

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

function diskSummary(status: ByeolDiskStatus): ByeolDiskSummary {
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
  keys: Promise<ByeolS3Keys>,
): Promise<ByeolS3Keys> {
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

function listedFile(entry: ByeolListed, path: string): ByeolFile {
  return {
    path: path,
    isFolder: entry.kind === "dir",
    executable: (entry.mode & 0o111) !== 0,
    size: entry.size,
    updatedAt: new Date(entry.mtime_ns / 1e6).toISOString(),
  };
}

function plainCredentials(credentials: ByeolPlainCredentials): ByeolPlainKeys {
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

function plainLocation(store: ByeolPlainStore): {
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

function assertOpen(from: NonNullable<ByeolDiskStatus["import"]>): void {
  if (from.state === "listing")
    throw legacyBucketUnread("its files were never listed");
  if (!hidesPrivate(from)) throw byeolTooOldToHide();
}

function bucketUnlisted(): ClientError {
  return new ClientError(
    "The workspace's bucket is not listed yet, so its files cannot be shown. Retry in a few minutes; if this stays, check the bucket and its keys",
    "service_unavailable",
  );
}

function byeolTooOldToHide(): ClientError {
  return new ClientError(
    "This deployment's workspace file server cannot keep private folders apart, so this workspace cannot be opened. Its operator updates Byeol to a build that knows exclude_patterns: see Upgrading Byeol in the operations docs",
    "service_unavailable",
  );
}

function hidesPrivate(
  source: { exclude_patterns?: string[] } | undefined,
): boolean {
  return source?.exclude_patterns?.includes(PRIVATE_FOLDERS) === true;
}

// `fetch` with a deadline on the answer, so a server that takes a call and hangs holds no turn.
async function reach(
  url: string,
  init: RequestInit,
  slow = false,
): Promise<Response> {
  const seconds = slow ? SLOW_SECONDS : ANSWER_SECONDS;
  let timer!: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_resolve, reject): void => {
    timer = setTimeout(
      (): void =>
        reject(
          new ClientError(
            `${WORKSPACE_UNREACHABLE}: the file server did not answer within ${seconds} s. Retry in a few minutes`,
            "service_unavailable",
          ),
        ),
      seconds * 1000,
    );
  });
  try {
    return await Promise.race([
      fetch(url, {
        ...init,
        // A file's bytes may still come long after the answer; a write is given up with it.
        signal: AbortSignal.timeout(
          (seconds + (init.method === "GET" ? SLOW_SECONDS : 1)) * 1000,
        ),
      }),
      late,
    ]);
  } catch (error) {
    if (error instanceof ClientError) throw error;
    // The reason names the server's address, so it goes to the log only.
    console.error("The file server cannot be reached", error);
    throw new ClientError(
      `${WORKSPACE_UNREACHABLE}: the file server is down or cannot be reached. Retry in a few minutes`,
      "service_unavailable",
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Throws a refused call: as a `ClientError` its caller may read, or a plain one for our fault. */
export async function settled(
  response: Response,
  action: string,
): Promise<void> {
  if (response.ok) return;
  // An empty body reads as null in some runtimes.
  const body = (await response.json().catch(() => null)) as {
    error?: string;
    code?: string;
  } | null;
  const message = body?.error;
  if (body?.code === "listing") throw bucketUnlisted();
  if (response.status === 412) throw new ByeolChangedError();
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
    throw new ClientError(
      message.includes("?purge=1")
        ? "The workspace's files are in the trash: restore the workspace first"
        : message,
      "conflict",
    );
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
        : "Byeol takes files up to 64 MiB through its API",
    );

  throw new Error(
    `Byeol ${action} failed (${response.status}): ${message ?? response.statusText}`,
  );
}
