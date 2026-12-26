import {
  DIRECTORY_NOT_EMPTY,
  PERMISSION_DENIED,
  WORKSPACE_UNREACHABLE,
  type FileSystemFile,
} from "../../../packages/convex/model/file-system.ts";
import {
  InMemoryFs,
  type CpOptions,
  type FileContent,
  type FsStat,
  type IFileSystem,
  type MkdirOptions,
  type RmOptions,
} from "just-bash/browser";
import type { WorkspaceFiles } from "./contract.ts";
import { MAX_FS_BYTES } from "./limits.ts";

const FILE_MODE = 0o644;
const EXECUTABLE_MODE = 0o755;
const DIR_MODE = 0o755;
const ROOT_ENTRY: FileSystemFile = {
  path: "",
  isFolder: true,
  executable: false,
  size: 0,
  updatedAt: new Date(0).toISOString(),
};

type Dirent = Awaited<
  ReturnType<NonNullable<IFileSystem["readdirWithFileTypes"]>>
>[number];
type ReadOptions = Parameters<IFileSystem["readFile"]>[1];
type WriteOptions = Parameters<IFileSystem["writeFile"]>[2];

/**
 * A workspace disk as just-bash sees it for one command, which caches what it reads. A write
 * goes to the file server before it returns and names the version read, so it never overwrites a
 * change. `lost` aborts on the first call the file server did not answer, and every later call then
 * fails: a shell takes one for a missing file, and `cat x || echo default > x` would overwrite x.
 */
export class RemoteFs implements IFileSystem {
  readonly #files: WorkspaceFiles;
  readonly #lost = new AbortController();
  // Paths here are the mount's own ("/a/b"); it holds the bytes of files read or written.
  readonly #cache = new InMemoryFs();
  readonly #listings = new Map<string, Promise<Map<string, FileSystemFile>>>();
  // The version of each file in `#cache` as the file server served it, by key.
  readonly #versions = new Map<string, string>();

  constructor(files: WorkspaceFiles) {
    this.#files = files;
  }

  get lost(): AbortSignal {
    return this.#lost.signal;
  }

  /** Lists the root first: a shell reads any failed call as a missing file, this fails loudly. */
  static async open(files: WorkspaceFiles): Promise<RemoteFs> {
    const fs = new RemoteFs(files);
    await fs.#listing("/");

    return fs;
  }

  async appendFile(
    path: string,
    content: FileContent,
    options?: WriteOptions,
  ): Promise<void> {
    const entry = await this.#entry(path);
    if (entry?.isFolder) throw fsError("EISDIR", "write", path);
    if (!entry) await this.#needParent(path, "open");
    const bytes = await bytesOf(content, options);
    await this.#allowed(
      path,
      "open",
      this.#call((files) => files.append(keyOf(path), bytes, true)),
    );
    await this.#forget(path);
  }

  async chmod(path: string, mode: number): Promise<void> {
    const entry = await this.#existing(path, "chmod");
    const executable = (mode & 0o111) !== 0;
    if (entry.isFolder || entry.executable === executable) return;
    await this.#allowed(
      path,
      "chmod",
      this.#call((files) => files.chmod(keyOf(path), executable)),
    );
    // A mode change is a new version: the next write reads the file again first.
    await this.#forget(path);
  }

  async cp(src: string, dest: string, options?: CpOptions): Promise<void> {
    const entry = await this.#existing(src, "cp");
    if (!entry.isFolder) {
      // Copied as the file server holds it now, not as this command first read it.
      await this.#cache.rm(src, { force: true });
      await this.writeFile(dest, await this.readFileBuffer(src));

      return;
    }
    if (!options?.recursive) throw fsError("EISDIR", "cp", src);
    await this.mkdir(dest, { recursive: true });
    for (const name of await this.readdir(src))
      await this.cp(`${src}/${name}`, `${dest}/${name}`, options);
  }

  async exists(path: string): Promise<boolean> {
    return (await this.#entry(path)) !== undefined;
  }

  getAllPaths(): string[] {
    return [];
  }

  async link(_existingPath: string, newPath: string): Promise<void> {
    throw fsError("ENOTSUP", "link", newPath);
  }

  async lstat(path: string): Promise<FsStat> {
    return stat(await this.#existing(path, "lstat"));
  }

  async mkdir(path: string, options?: MkdirOptions): Promise<void> {
    const entry = await this.#entry(path);
    if (entry) {
      if (entry.isFolder && options?.recursive) return;
      throw fsError("EEXIST", "mkdir", path);
    }
    if (!options?.recursive) await this.#needParent(path, "mkdir");
    // The file server's API has no mkdir: a put makes the missing parents, the delete keeps them.
    const marker = `${keyOf(path)}/.file-system-mkdir-${crypto.randomUUID()}`;
    await this.#allowed(
      path,
      "mkdir",
      this.#call((files) => files.write(marker, new Uint8Array())),
    );
    await this.#call((files) => files.unlink(marker));
    this.#listings.clear();
  }

  // just-bash makes its working directory with this; the mount's root always exists.
  mkdirSync(path: string): void {
    if (keyOf(path) !== "") throw fsError("ENOTSUP", "mkdir", path);
  }

  async mv(src: string, dest: string): Promise<void> {
    await this.#existing(src, "mv");
    await this.#allowed(
      dest,
      "rename",
      this.#call((files) => files.rename(keyOf(src), keyOf(dest))),
    );
    await this.#forget(src, dest);
  }

  async readdir(path: string): Promise<string[]> {
    return (await this.readdirWithFileTypes(path)).map(
      (entry): string => entry.name,
    );
  }

  async readdirWithFileTypes(path: string): Promise<Dirent[]> {
    const entry = await this.#existing(path, "scandir");
    if (!entry.isFolder) throw fsError("ENOTDIR", "scandir", path);

    return [...(await this.#listing(path)).entries()]
      .sort(([a], [b]): number => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, child]): Dirent => ({
        name: name,
        isFile: !child.isFolder,
        isDirectory: child.isFolder,
        isSymbolicLink: false,
      }));
  }

  async readFile(path: string, options?: ReadOptions): Promise<string> {
    await this.#cached(path, await this.#existing(path, "open"));

    return await this.#cache.readFile(path, options);
  }

  async readFileBuffer(path: string): Promise<Uint8Array> {
    await this.#cached(path, await this.#existing(path, "open"));

    return await this.#cache.readFileBuffer(path);
  }

  async readFileBytes(path: string): ReturnType<InMemoryFs["readFileBytes"]> {
    await this.#cached(path, await this.#existing(path, "open"));

    return await this.#cache.readFileBytes(path);
  }

  async readlink(path: string): Promise<string> {
    await this.#existing(path, "readlink");
    throw fsError("EINVAL", "readlink", path);
  }

  async realpath(path: string): Promise<string> {
    await this.#existing(path, "realpath");

    return `/${keyOf(path)}`;
  }

  resolvePath(base: string, path: string): string {
    return this.#cache.resolvePath(base, path);
  }

  // Without `recursive`, one delete the file server refuses on a folder with entries: a file
  // another writer adds after this command listed the folder is never deleted with it.
  async rm(path: string, options?: RmOptions): Promise<void> {
    const entry = await this.#entry(path);
    if (!entry) {
      if (options?.force) return;
      throw fsError("ENOENT", "rm", path);
    }
    const key = keyOf(path);
    if (!options?.recursive) {
      // The root is the mount itself: it is never deleted.
      if (key === "") {
        if ((await this.#listing(path)).size > 0)
          throw fsError("ENOTEMPTY", "rm", path);
      } else await this.#unlink(path);
      await this.#forget(path);

      return;
    }
    const removed = key
      ? [key]
      : [...(await this.#listing(path)).values()].map(
          (child): string => child.path,
        );
    for (const each of removed)
      await this.#allowed(
        path,
        "rm",
        this.#call((files) => files.remove(each)),
      );
    await this.#forget(path);
  }

  async stat(path: string): Promise<FsStat> {
    return stat(await this.#existing(path, "stat"));
  }

  async symlink(_target: string, linkPath: string): Promise<void> {
    throw fsError("ENOTSUP", "symlink", linkPath);
  }

  // The file server's API cannot set a time; a write is what moves it.
  async utimes(path: string): Promise<void> {
    await this.#existing(path, "utimes");
  }

  async writeFile(
    path: string,
    content: FileContent,
    options?: WriteOptions,
  ): Promise<void> {
    const entry = await this.#entry(path);
    if (entry?.isFolder) throw fsError("EISDIR", "write", path);
    if (!entry) await this.#needParent(path, "open");
    await this.#cache.mkdir(parentOf(path), { recursive: true });
    await this.#cache.writeFile(path, content, options);
    await this.#upload(path, entry !== undefined);
  }

  // The file server refuses a folder an isolated agent or user owns; the shell reads that as
  // EACCES. A write past the disk's limit stays "The workspace is full", which fails the command
  // whole.
  async #allowed<T>(
    path: string,
    syscall: string,
    call: Promise<T>,
  ): Promise<T> {
    try {
      return await call;
    } catch (error) {
      throw permissionError(error, syscall, path);
    }
  }

  async #call<T>(run: (files: WorkspaceFiles) => Promise<T>): Promise<T> {
    this.#lost.signal.throwIfAborted();
    try {
      return await run(this.#files);
    } catch (error) {
      // Over RPC an error keeps only its message.
      if (
        error instanceof Error &&
        error.message.startsWith(WORKSPACE_UNREACHABLE)
      )
        this.#lost.abort(error);
      throw error;
    }
  }

  async #cached(path: string, entry: FileSystemFile): Promise<void> {
    if (entry.isFolder) throw fsError("EISDIR", "read", path);
    if (await this.#cache.exists(path)) return;
    const read = await this.#allowed(
      path,
      "open",
      this.#call((files) => files.readVersioned(keyOf(path), MAX_FS_BYTES)),
    );
    if (read === null) throw fsError("ENOENT", "open", path);
    await this.#cache.mkdir(parentOf(path), { recursive: true });
    await this.#cache.writeFile(path, read.bytes);
    if (read.version) this.#versions.set(keyOf(path), read.version);
  }

  async #entry(path: string): Promise<FileSystemFile | undefined> {
    const key = keyOf(path);
    if (key === "") return ROOT_ENTRY;
    const parent = await this.#entry(parentOf(path));
    if (!parent?.isFolder) return undefined;

    return (await this.#listing(parentOf(path))).get(nameOf(key));
  }

  async #existing(path: string, syscall: string): Promise<FileSystemFile> {
    const entry = await this.#entry(path);
    if (!entry) throw fsError("ENOENT", syscall, path);

    return entry;
  }

  async #forget(...paths: string[]): Promise<void> {
    for (const path of paths) {
      await this.#cache.rm(path, { recursive: true, force: true });
      const key = keyOf(path);
      for (const known of this.#versions.keys())
        if (!key || known === key || known.startsWith(`${key}/`))
          this.#versions.delete(known);
    }
    this.#listings.clear();
  }

  #listing(path: string): Promise<Map<string, FileSystemFile>> {
    const key = keyOf(path);
    let listing = this.#listings.get(key);
    if (!listing) {
      listing = this.#call((files) => files.entries(key)).then(
        (entries): Map<string, FileSystemFile> =>
          new Map(entries.map((entry) => [nameOf(entry.path), entry])),
      );
      this.#listings.set(key, listing);
      // A failed listing is not kept: the next call asks again.
      listing.catch((): void => {
        this.#listings.delete(key);
      });
    }

    return listing;
  }

  async #needParent(path: string, syscall: string): Promise<void> {
    if (!(await this.#entry(parentOf(path)))?.isFolder)
      throw fsError("ENOENT", syscall, path);
  }

  async #unlink(path: string): Promise<void> {
    try {
      await this.#call((files) => files.unlink(keyOf(path)));
    } catch (error) {
      // Over RPC an error keeps only its message.
      if (error instanceof Error && error.message === DIRECTORY_NOT_EMPTY)
        throw fsError("ENOTEMPTY", "rm", path);
      throw permissionError(error, "rm", path);
    }
  }

  // An existing file keeps its mode, whatever this command last listed for it. Its new version is
  // unknown, so a later read in this command reads it from the file server again.
  async #upload(path: string, exists: boolean): Promise<void> {
    const bytes = await this.#cache.readFileBuffer(path);
    const ifVersion = this.#versions.get(keyOf(path));
    try {
      await this.#allowed(
        path,
        "open",
        this.#call((files) =>
          files.write(keyOf(path), bytes, {
            mode: exists ? "keep" : "file",
            ...(ifVersion ? { ifVersion: ifVersion } : {}),
          }),
        ),
      );
    } finally {
      await this.#forget(path);
    }
  }
}

// The bytes just-bash means by `content` in `options`' encoding, as its own disk would store them.
async function bytesOf(
  content: FileContent,
  options: WriteOptions,
): Promise<Uint8Array> {
  const scratch = new InMemoryFs();
  await scratch.writeFile("/bytes", content, options);

  return await scratch.readFileBuffer("/bytes");
}

// A refused path as the errno a shell prints; anything else stays as it was.
function permissionError(
  error: unknown,
  syscall: string,
  path: string,
): unknown {
  if (!(error instanceof Error)) return error;
  if (error.message.startsWith(PERMISSION_DENIED))
    return fsError("EACCES", syscall, path);

  return error;
}

function fsError(code: string, syscall: string, path: string): Error {
  const reason: Record<string, string> = {
    EACCES: "permission denied",
    EEXIST: "file already exists",
    EINVAL: "invalid argument",
    EISDIR: "illegal operation on a directory",
    ENOENT: "no such file or directory",
    ENOTDIR: "not a directory",
    ENOTEMPTY: "directory not empty",
    ENOTSUP: "operation not supported on a workspace",
  };

  return new Error(`${code}: ${reason[code] ?? code}, ${syscall} '${path}'`);
}

function keyOf(path: string): string {
  return path.split("/").filter(Boolean).join("/");
}

function nameOf(key: string): string {
  return key.slice(key.lastIndexOf("/") + 1);
}

function parentOf(path: string): string {
  const key = keyOf(path);

  return `/${key.slice(0, Math.max(key.lastIndexOf("/"), 0))}`;
}

function stat(entry: FileSystemFile): FsStat {
  return {
    isFile: !entry.isFolder,
    isDirectory: entry.isFolder,
    isSymbolicLink: false,
    mode: entry.isFolder
      ? DIR_MODE
      : entry.executable
        ? EXECUTABLE_MODE
        : FILE_MODE,
    size: entry.size,
    mtime: new Date(entry.updatedAt),
  };
}
