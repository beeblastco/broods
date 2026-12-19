// The one client of a Byeol server's admin file API: core and the config plane both call it.
// A workspace namespace is one disk; a sandbox mounts that disk, everything else comes here.
// An own-bucket workspace is a plain disk: Byeol keeps its files as plain objects there.

import { sha256Hex } from "./accountSecrets";
import { z } from "zod/mini";
import { ClientError } from "./clientError";
import { parseInput, positiveInteger } from "./inputSchema";

const DISK_ROOT_MODE = 0o777;
// A sandbox user is not the API's uid 0, so files it must edit are writable by all.
const FILE_MODE = 0o666;
const EXECUTABLE_MODE = 0o777;
const SUFFIX_HEX_LENGTH = 20;
// After a revoke Byeol keeps a connection its 5 s token grace, then the writer's lease 5 s more.
const WRITER_GRACE_MS = 15_000;
const DESTROY_RETRY_MS = 500;
const JSON_HEADERS = { "Content-Type": "application/json" };
const VERSION_HEADER = "x-byeol-version";
const WORKSPACE_DISK_ID = /^(fs-[0-9a-f]{40})(?:-[0-9a-f]{20})?$/;
const REPO_DISK_ID = /^git-[0-9a-f]{32}$/;
// An isolated namespace's suffix is pairs of `<folder>/fs-<hash>`: `agent/…`, `users/…`, an alias.
const NAMESPACE_SEGMENT = /^fs-[0-9a-f]{40}$/;

// Disks this process found need no import: made without one, or done copying.
const settledImports = new Set<string>();
let legacyKeys: LegacyKeys | undefined;

/** Byeol's refusal to delete a folder with entries, as `ByeolDisk.unlink` throws it. */
export const DIRECTORY_NOT_EMPTY = "directory not empty";
/** How every refused file call starts, so a shell can answer EACCES. */
export const PERMISSION_DENIED = "Permission denied";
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
  /** `path` starts at the disk root with a slash. */
  changes: {
    path: string;
    change: "added" | "changed" | "removed";
    kind: "file" | "dir" | "symlink";
  }[];
  truncated: boolean;
}

/** A page of Byeol's change feed: the paths the commits after `since` touched, up to `to`. */
export interface ByeolChangeFeed {
  since: number;
  to: number;
  head_seq: number;
  more: boolean;
  /** `path` starts at the disk root with a slash; `version` is set for a path still there. */
  changes: {
    path: string;
    change: "created" | "changed" | "removed";
    kind: "file" | "dir" | "symlink";
    version?: string;
  }[];
}

export interface ByeolFile {
  path: string;
  isFolder: boolean;
  executable: boolean;
  size: number;
  updatedAt: string;
  /** Changes whenever the file does, unlike a write's version; set by `entries`. */
  stamp?: string;
}

/** A disk as an API caller sees it: what it holds, who writes it, what its bucket still lacks. */
export interface ByeolDiskSummary {
  bytes: number;
  inodes: number;
  writers: number;
  /** One mount holds the whole disk; unset while it is shared or not mounted. */
  exclusiveWriter: boolean;
  /** Read-only for everyone: mounts, the file API and S3 all refuse changes. */
  immutable?: boolean;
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
}

export interface ByeolDiskListing {
  disks: string[];
  /** Disk id to the folder an isolated disk holds. */
  labels: Record<string, string>;
  /** Disks in the trash, which `disks` leaves out, with when each was deleted (Unix seconds). */
  trash: Record<string, { deleted_at: number }>;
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
  | {
      accessKeyId: string;
      secretAccessKey: string;
      sessionToken?: string;
      expiresAt?: Date;
    }
  | { serviceAccountKey: string }
  | { accountKey: string }
  | { tenantId: string; clientId: string; clientSecret: string };

interface ByeolAppended {
  /** The file's size after the append. */
  size: number;
}

interface ByeolDiskStatus {
  head_seq: number;
  bytes: number;
  inodes: number;
  in_store: boolean;
  immutable?: boolean;
  lease_holder: string | null;
  label?: string;
  revoked?: ByeolRevocation;
  /** Mounts holding a lease on the disk. */
  writers: number;
  plain?: {
    credentials: ByeolPlainKeysState;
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
    credentials: ByeolPlainKeysState;
    state: ByeolImportProgress["state"];
    files: number;
    bytes: number;
    files_done: number;
    bytes_done: number;
    error_count: number;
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
  files: {
    name: string;
    ino: number;
    kind: "file" | "dir" | "symlink";
    mode: number;
    size: number;
    mtime_ns: number;
    ctime_ns: number;
  }[];
}

// The API's grep body, camelCase; Byeol's own is snake_case and caps the same numbers.
const WORKSPACE_GREP_INPUT = z.object({
  pattern: z.string().check(z.minLength(1)),
  directory: z.optional(z.string()),
  recursive: z.optional(z.boolean()),
  ignoreCase: z.optional(z.boolean()),
  multiline: z.optional(z.boolean()),
  globs: z.optional(z.array(z.string()).check(z.maxLength(32))),
  types: z.optional(z.array(z.string()).check(z.maxLength(32))),
  typesNot: z.optional(z.array(z.string()).check(z.maxLength(32))),
  contextBefore: z.optional(z.int().check(z.minimum(0), z.maximum(10))),
  contextAfter: z.optional(z.int().check(z.minimum(0), z.maximum(10))),
  maxResults: z.optional(positiveInteger(10_000)),
  maxDurationSeconds: z.optional(positiveInteger(30)),
  concurrency: z.optional(positiveInteger(100)),
});

export type WorkspaceGrepInput = z.output<typeof WORKSPACE_GREP_INPUT>;

/** Byeol's grep body: ripgrep regex syntax, `directory` a path on the disk. */
export interface ByeolGrepRequest {
  directory: string;
  pattern: string;
  recursive: boolean;
  ignore_case?: boolean;
  multiline?: boolean;
  globs?: string[];
  types?: string[];
  types_not?: string[];
  context_before?: number;
  context_after?: number;
  max_results?: number;
  max_duration_seconds?: number;
  concurrency?: number;
}

export interface ByeolGrepAnswer {
  matches: { path: string; line: number; end_line?: number; text: string }[];
  groups?: {
    path: string;
    lines: { line: number; text: string; match: boolean }[];
  }[];
  stopped_reason: "completed" | "max_results" | "deadline" | "incomplete";
  files_scanned: number;
  files_skipped: number;
  duration_ms: number;
}

/** A grep body as the API takes it; recursive unless it says otherwise. */
export function normalizeWorkspaceGrepInput(
  value: unknown,
): WorkspaceGrepInput {
  return parseInput(WORKSPACE_GREP_INPUT, value, "");
}

/** The grep request Byeol takes for an API body, aimed at `directory` on the disk. */
export function byeolGrepRequest(
  input: WorkspaceGrepInput,
  directory: string,
): ByeolGrepRequest {
  const optional = {
    ignore_case: input.ignoreCase,
    multiline: input.multiline,
    globs: input.globs,
    types: input.types,
    types_not: input.typesNot,
    context_before: input.contextBefore,
    context_after: input.contextAfter,
    max_results: input.maxResults,
    max_duration_seconds: input.maxDurationSeconds,
    concurrency: input.concurrency,
  };

  return {
    directory: directory,
    pattern: input.pattern,
    recursive: input.recursive ?? true,
    ...Object.fromEntries(
      Object.entries(optional).filter(([, entry]) => entry !== undefined),
    ),
  };
}

/** Platform keys that read and delete one prefix of the platform bucket, for Byeol alone. */
export type LegacyKeys = (prefix: string) => Promise<ByeolPlainCredentials>;

/** One disk, reached over the admin API. Paths are relative to its root, no leading slash. */
export class ByeolDisk {
  readonly id: string;
  readonly #server: ByeolServer;
  readonly #reattach: ((disk: ByeolDisk) => Promise<void>) | undefined;
  readonly #namespace: string | undefined;

  /**
   * `reattach` hands a plain disk its keys again: Byeol holds them in memory only. A managed
   * disk with its `namespace` imports that namespace's pre-Byeol files when first made.
   */
  constructor(
    server: ByeolServer,
    id: string,
    reattach?: (disk: ByeolDisk) => Promise<void>,
    namespace?: string,
  ) {
    this.id = id;
    this.#server = server;
    this.#reattach = reattach;
    this.#namespace = namespace;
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
  /** Moves the disk to Byeol's trash, undoable for 7 days; `purge` deletes it now. */
  async destroy(options: { purge?: boolean } = {}): Promise<void> {
    await this.revoke(Math.floor(Date.now() / 1000) + 1).catch((): void => {});
    const base = workspaceDiskBase(this.id);
    // An isolated plain disk's folder goes back to its base disk once the disk is gone; without
    // its status the base keeps hiding a folder nothing writes any more.
    const status =
      base && base !== this.id
        ? await this.#status().catch((): null => null)
        : null;
    const deadline = Date.now() + WRITER_GRACE_MS;
    for (;;) {
      const response = await this.#call(
        "DELETE",
        options.purge ? "?purge=1" : "",
      );
      if (response.status === 404) return;
      if (response.ok && status?.plain && status.label && base) {
        await response.body?.cancel();
        await new ByeolDisk(this.#server, base).exclude({
          remove: [status.label],
        });

        return;
      }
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

    return listing.files.map((entry): ByeolFile => ({
      path: path ? `${path}/${entry.name}` : entry.name,
      isFolder: entry.kind === "dir",
      executable: (entry.mode & 0o111) !== 0,
      size: entry.size,
      updatedAt: new Date(entry.mtime_ns / 1e6).toISOString(),
      stamp: `${entry.ino}-${entry.ctime_ns}-${entry.size}`,
    }));
  }

  /** Every file and folder under `path`, parents before children. A missing path is empty. */
  async list(path = ""): Promise<ByeolFile[]> {
    const found: ByeolFile[] = [];
    for (const entry of await this.entries(path)) {
      found.push(entry);
      if (entry.isFolder) found.push(...(await this.list(entry.path)));
    }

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

  /** Deletes a file, or a folder with all it holds. Answers how many files went, 0 if none. */
  async remove(path: string): Promise<number> {
    const inside = (await this.list(path)).reverse();
    let files = 0;
    // An entry another writer removed first is gone all the same.
    for (const entry of inside)
      if ((await this.unlink(entry.path)) && !entry.isFolder) files++;
    const root = await this.unlink(path);

    return root || inside.length > 0 ? Math.max(files, 1) : 0;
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
   * Makes the disk, or answers the one there is; `label` names an isolated disk's folder and
   * `limits` caps what it holds. Sent again, both replace what the disk had.
   */
  async create(label?: string, limits?: ByeolDiskLimits): Promise<void> {
    const legacy = await this.#legacyImport();
    const body = {
      ...(label ? { label: label } : {}),
      ...(limits ? { limits: limits } : {}),
      ...(legacy ? { import: legacy } : {}),
    };
    await settled(
      await this.#call(
        "PUT",
        `?mode=${DISK_ROOT_MODE}`,
        Object.keys(body).length > 0
          ? { body: JSON.stringify(body), headers: JSON_HEADERS }
          : {},
      ),
      "create disk",
    );
  }

  /** Checks every copy of a complete import against its old object; 409 until complete. */
  async verifyImport(): Promise<ByeolImportReport> {
    const response = await this.#call("POST", "/import/verify");
    await settled(response, "verify import");

    return (await response.json()) as ByeolImportReport;
  }

  /** Deletes an import's old objects once every copy verifies; Byeol refuses it otherwise. */
  async deleteImportSource(): Promise<number> {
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

  /** Sends an unfinished import fresh platform keys; false when the disk imports nothing. */
  async refreshImport(): Promise<boolean> {
    const status = await this.#status();
    if (!legacyKeys || !status?.import || status.import.state === "complete")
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
  // Its disk is made over them once; an unfinished copy gets fresh keys whenever Byeol lacks them.
  async #legacyImport(): Promise<
    (ReturnType<typeof plainLocation> & { credentials: ByeolPlainKeys }) | null
  > {
    if (!legacyKeys || !this.#namespace || settledImports.has(this.id))
      return null;
    const status = await this.#status();
    if (status && (!status.import || status.import.state === "complete")) {
      settledImports.add(this.id);

      return null;
    }
    if (status?.import?.credentials === "valid") return null;
    const store = legacyStore(this.#namespace);

    return {
      ...plainLocation(store),
      credentials: plainCredentials(await legacyKeys(store.prefix)),
    };
  }

  /**
   * Hands a plain disk fresh keys, naming the store they are for so Byeol refuses keys for
   * another one. A missing disk is made only when `create`; otherwise this answers false.
   * An isolated disk is made with its folder as `label`, and the base disk stops showing it.
   */
  async attachPlain(
    store: ByeolPlainStore,
    create = true,
    label?: string,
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

      return true;
    }
    await refreshed.body?.cancel();
    if (!create) return false;
    const base = workspaceDiskBase(this.id);
    // A base disk made after its isolated disks starts out without their folders.
    const exclude =
      base === this.id ? await isolatedFolders(this.#server, base) : [];
    await settled(
      await this.#send("PUT", `?mode=${DISK_ROOT_MODE}`, {
        body: JSON.stringify({
          plain: {
            ...location,
            ...(exclude.length > 0 ? { exclude: exclude } : {}),
            ...(credentials
              ? { credentials: plainCredentials(credentials) }
              : { anonymous: true }),
          },
          ...(label ? { label: label } : {}),
        }),
        headers: JSON_HEADERS,
      }),
      "create plain disk",
    );
    if (base && base !== this.id && label)
      await new ByeolDisk(this.#server, base).exclude({ add: [label] });

    return true;
  }

  /** Changes the prefixes a plain disk leaves to other disks; false if missing or managed. */
  async exclude(change: {
    add?: string[];
    remove?: string[];
  }): Promise<boolean> {
    const response = await this.#call("POST", "/exclude", {
      body: JSON.stringify(change),
      headers: JSON_HEADERS,
    });
    if (response.status === 404 || response.status === 409) {
      await response.body?.cancel();

      return false;
    }
    await settled(response, "change exclude");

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

  /** Searches the disk next to its data; a server without grep is a 503 for the caller. */
  async grep(request: ByeolGrepRequest): Promise<ByeolGrepAnswer> {
    const response = await this.#call("POST", "/grep", {
      body: JSON.stringify(request),
      headers: { "content-type": "application/json" },
    });
    if (response.status === 404 || response.status === 405) {
      const message = (
        (await response.json().catch(() => null)) as {
          error?: string;
        } | null
      )?.error;
      if (response.status === 405 || !message) throw byeolTooOld("grep");
      throw new ClientError(message, "not_found");
    }
    if (response.status === 400)
      throw new ClientError(
        ((await response.json().catch(() => null)) as { error?: string } | null)
          ?.error ?? "grep refused the request",
      );
    await settled(response, "grep");

    return (await response.json()) as ByeolGrepAnswer;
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

  /**
   * What the commits after `since` touched, or null when the server cannot say: a Byeol
   * without the feed, a `since` older than the history it keeps (410), or a missing disk.
   */
  async changeFeed(
    since: number,
    limit: number,
  ): Promise<ByeolChangeFeed | null> {
    const response = await this.#call(
      "GET",
      `/changes?since=${since}&limit=${limit}`,
    );
    if ([400, 404, 405, 410].includes(response.status)) {
      await response.body?.cancel();

      return null;
    }
    await settled(response, "change feed");

    return (await response.json()) as ByeolChangeFeed;
  }

  /** The seq of the disk's latest commit, which moves on every change; null for a missing disk. */
  async headSeq(): Promise<number | null> {
    return (await this.#status())?.head_seq ?? null;
  }

  async summary(): Promise<ByeolDiskSummary | null> {
    const status = await this.#status();

    return status ? diskSummary(status) : null;
  }

  /** Makes the disk read-only for every writer, or lets changes in again; false when missing. */
  async setImmutable(immutable: boolean): Promise<boolean> {
    const response = await this.#call("PATCH", "", {
      body: JSON.stringify({ immutable: immutable }),
      headers: { "content-type": "application/json" },
    });
    if (response.status === 404) {
      await response.body?.cancel();

      return false;
    }
    if (response.status === 405) throw byeolTooOld("immutable workspaces");
    await settled(response, "set immutable");
    await response.body?.cancel();

    return true;
  }

  /** The networks outside mounts may dial from; empty allows any. Sandbox tokens skip it. */
  async setAllowedIps(allowedIps: string[]): Promise<void> {
    const response = await this.#call("PUT", "/network", {
      body: JSON.stringify({ allowed_ips: allowedIps }),
      headers: { "content-type": "application/json" },
    });
    if (response.status === 404 || response.status === 405) {
      const message = (
        (await response.json().catch(() => null)) as {
          error?: string;
        } | null
      )?.error;
      if (response.status === 405 || !message)
        throw byeolTooOld("mount address allowlists");
    }
    await settled(response, "set allowed addresses");
    await response.body?.cancel();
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
    const response = await this.#send(method, route, init);
    if (response.status !== 502 || !this.#reattach) return response;
    await response.body?.cancel();
    await this.#reattach(this);

    return await this.#send(method, route, init);
  }

  #send(
    method: string,
    route: string,
    init: { body?: Blob | string; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    return fetch(`${this.#server.url}/v1/disks/${this.id}${route}`, {
      method: method,
      headers: {
        ...init.headers,
        Authorization: `Bearer ${this.#server.bearer}`,
      },
      ...(init.body === undefined ? {} : { body: init.body }),
    });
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
): Promise<ByeolDisk> {
  return new ByeolDisk(
    byeolServer(),
    await byeolDiskId(namespace),
    reattach,
    reattach ? undefined : namespace,
  );
}

/**
 * Turns the cutover import on in this process, which must mint platform keys: on while
 * `LEGACY_WORKSPACE_BUCKET` names the bucket managed workspaces kept their files in.
 */
export function importLegacyFilesWith(keys: LegacyKeys): void {
  legacyKeys = process.env.LEGACY_WORKSPACE_BUCKET ? keys : undefined;
}

/** The old bucket's static keys, which a self-hosted deployment gives instead of a role. */
export function staticPlatformKeys(): ByeolPlainCredentials | undefined {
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
 * `purge` deletes them now, those already in the trash too.
 */
export async function destroyByeolWorkspace(
  baseNamespace: string,
  options: { purge?: boolean } = {},
): Promise<number> {
  const server = byeolServer();
  const { disks, trash } = await listByeolDisks(server);
  const owned = workspaceDiskIds(
    baseNamespace,
    options.purge ? [...disks, ...Object.keys(trash)] : disks,
  );
  for (const id of owned) await new ByeolDisk(server, id).destroy(options);

  return owned.length;
}

/** Takes a workspace's disks out of Byeol's trash; tokens issued before the delete stay dead. */
export async function undeleteByeolWorkspace(
  baseNamespace: string,
): Promise<number> {
  const server = byeolServer();
  const owned = workspaceDiskIds(
    baseNamespace,
    Object.keys((await listByeolDisks(server)).trash),
  );
  for (const id of owned)
    await settled(
      await fetch(`${server.url}/v1/disks/${id}/undelete`, {
        method: "POST",
        headers: { Authorization: `Bearer ${server.bearer}` },
      }),
      "undelete disk",
    );

  return owned.length;
}

/** Ends every token issued before `before` (Unix seconds) on these workspaces' disks. */
export async function revokeByeolWorkspaces(
  baseNamespaces: readonly string[],
  before: number,
): Promise<number> {
  const server = byeolServer();
  const { disks } = await listByeolDisks(server);
  const owned = baseNamespaces.flatMap((namespace) =>
    workspaceDiskIds(namespace, disks),
  );
  for (const id of owned) await new ByeolDisk(server, id).revoke(before);

  return owned.length;
}

export async function listByeolDisks(
  server: ByeolServer,
): Promise<ByeolDiskListing> {
  const response = await fetch(`${server.url}/v1/disks`, {
    headers: { Authorization: `Bearer ${server.bearer}` },
  });
  await settled(response, "list disks");
  const listing = (await response.json()) as Partial<ByeolDiskListing>;

  return {
    disks: listing.disks ?? [],
    labels: listing.labels ?? {},
    trash: listing.trash ?? {},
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
  const { disks, labels } = await listByeolDisks(server);

  return workspaceDiskIds(baseNamespace, disks)
    .filter((id): boolean => id !== baseNamespace && Boolean(labels[id]))
    .map((id): string => labels[id]!);
}

/** The workspace namespace a disk belongs to: `fs-<hash>` for its own and its isolated disks. */
export function workspaceDiskBase(diskId: string): string | null {
  return WORKSPACE_DISK_ID.exec(diskId)?.[1] ?? null;
}

/** Git repo disks no repo row names. Any other disk is never one. */
export function orphanRepoDisks(
  diskIds: readonly string[],
  liveDiskIds: ReadonlySet<string>,
): string[] {
  return diskIds.filter(
    (id): boolean => REPO_DISK_ID.test(id) && !liveDiskIds.has(id),
  );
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
    ...(status.immutable ? { immutable: true } : {}),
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

function byeolTooOld(feature: string): ClientError {
  return new ClientError(
    `this deployment's workspace file server has no ${feature}; update Byeol`,
    "service_unavailable",
  );
}

async function settled(response: Response, action: string): Promise<void> {
  if (response.ok) return;
  // An empty body reads as null in some runtimes.
  const body = (await response.json().catch(() => null)) as {
    error?: string;
  } | null;
  const message = body?.error;
  if (response.status === 412) throw new ByeolChangedError();
  if (response.status === 507)
    throw new ClientError(
      `${WORKSPACE_FULL}: delete files, or raise its storage limit, to write more`,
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
  // A mount that did not share the disk within 45 s, or a bucket a plain disk cannot reach yet.
  if (response.status === 503)
    throw new ClientError(
      "The workspace is busy: a sandbox mount is still sharing its writes, or its bucket cannot be reached. Retry in a few seconds",
      "service_unavailable",
    );
  if (response.status === 413)
    throw new ClientError("Byeol takes files up to 64 MiB through its API");

  throw new Error(
    `Byeol ${action} failed (${response.status}): ${message ?? response.statusText}`,
  );
}
