// The file server's admin API in memory, for tests of any runtime: its routes, statuses and
// answers.

type Files = Map<string, Uint8Array>;

interface FakeDisk {
  files: Files;
  /** Checkpoint name to the files it holds. */
  snapshots: Map<string, Files>;
  label?: string;
  limits?: unknown;
  /** When a save is answered; unset is the server's own default, `local`. */
  ack?: "store" | "local";
  /** The patterns of the folders a plain disk hides; unset on a managed one. */
  patterns?: string[];
  /** The old objects a managed disk was made over; unset until its listing worked. */
  import?: { store: string; patterns: string[]; keys?: string[] };
  revokedSubs: string[];
  /** Session to the first `iat_ms` it takes, for a revoke of its earlier tokens alone. */
  subBefore?: Record<string, number>;
  /** The highest fence of a delete or an undelete, kept in the trash too. */
  fence?: number;
  /** The first `iat_ms` the disk takes. */
  tokensFrom?: number;
  /** Tells the disk from every other that has or had its id. */
  identity?: string;
  /** When it was made; unset on one that a test put there. */
  made?: number;
  /** The disk's `head_seq`, and the files it had when that was last asked for. */
  head?: { seq: number; files: Files };
  /** Its purge began: it is in the trash, and only a purge still reaches it. */
  purging?: true;
  /** The `iat_ms` of its writable mount's token; the mount is gone once the disk refuses that. */
  writerFrom?: number;
}

export interface FakeFileSystemServer {
  /** Live disks to their files, full path to bytes; folders are implied by the paths. */
  disks: Map<string, Files>;
  /** Deleted disks, until a purge or an undelete. */
  trash: Map<string, Files>;
  /** The body each plain disk was created with. */
  plain: Map<string, unknown>;
  /** What else a disk has, live or in the trash. */
  settings: Map<string, Omit<FakeDisk, "files">>;
  /** Object key to bytes of the one bucket imports and plain disks read, whatever its name. */
  bucket: Files;
  /**
   * Set, a create with an import leaves its disk unlisted and answers 502, as the file server does.
   */
  unlistable?: boolean;
  /** Set, a purge begins and answers 503 before it is done, as with an upload nobody answered. */
  stopsPurge?: boolean;
  /** How far its clock is ahead of this process's, below 0 behind. */
  aheadMs: number;
  /** Set, it is a file server from before `exclude_patterns`, which it ignores. */
  old?: boolean;
  /** `METHOD /v1/disks/...` of every request in order, a ranged read ending in its range. */
  requests: string[];
  /** Runs before a request is answered; a response it gives stands in for the answer. */
  before?: (
    method: string,
    path: string,
  ) => Response | undefined | Promise<Response | undefined>;
  handle(request: Request): Promise<Response>;
}

interface Entry {
  path: string;
  kind: "dir" | "file";
  size: number;
}

const BEING_PURGED = "the disk is being purged: its id is free again soon";
const DEFAULT_PAGE = 1000;
const CREDENTIALS = [
  "access_key_id",
  "secret_access_key",
  "session_token",
  "expires_at",
  "service_account_key",
  "account_key",
  "tenant_id",
  "client_id",
  "client_secret",
];
const LOCATION = ["store", "region", "endpoint"];
const BUCKET = [
  ...LOCATION,
  "exclude",
  "exclude_patterns",
  "anonymous",
  "credentials",
];
// What each call takes, by method and route with a checkpoint's name left out, as in the file
// server's `admin.rs`: its request structs refuse any other field, and `no_stray_query` a query
// on a call that is not here with one.
const QUERY_FIELDS: Record<string, readonly string[]> = {
  "GET /v1/disks": ["prefix", "usage"],
  "PUT ": ["mode", "uid", "gid"],
  "DELETE ": [
    "fence",
    "made_before",
    "purge",
    "if_seq",
    "if_identity",
    "files",
  ],
  "GET diff": ["from", "to", "path", "cursor", "max_keys", "format"],
  "GET file": ["path", "at"],
  "HEAD file": ["path", "at"],
  "PUT file": ["path", "mode", "uid", "gid", "if_version"],
  "POST file": ["path", "append", "create", "mode", "uid", "gid", "if_version"],
  "PATCH file": ["path", "mode", "if_version"],
  "DELETE file": ["path", "recursive", "if_version"],
  "GET files": ["path", "at", "recursive", "limit", "cursor"],
  "POST rename": ["if_version"],
  "POST snapshots/restore": ["save_as"],
  "POST undelete": ["before", "fence"],
};
// A body is checked by its path in the JSON: `PUT .plain` is `plain` in the body of a create.
const BODY_FIELDS: Record<string, readonly string[]> = {
  "PUT ": ["plain", "import", "label", "limits", "ack"],
  "PUT .plain": BUCKET,
  "PUT .plain.credentials": CREDENTIALS,
  "PUT .import": BUCKET,
  "PUT .import.credentials": CREDENTIALS,
  "PUT .limits": ["bytes", "inodes"],
  "PATCH ": ["immutable", "ack"],
  "POST branches": ["new_disk", "from_snapshot"],
  "PUT credentials": [...LOCATION, ...CREDENTIALS],
  "POST exclude": ["add", "remove", "add_patterns", "remove_patterns"],
  "POST rename": ["from", "to", "replace"],
  "POST revoke": ["before", "sub"],
  "POST snapshots": ["name"],
};
// A file's version is its bytes' identity: a write of new bytes is a new version, a rename none.
const versions = new WeakMap<Uint8Array, number>();
let lastVersion = 0;

export function fakeFileSystemServer(): FakeFileSystemServer {
  const fake: FakeFileSystemServer = {
    disks: new Map(),
    trash: new Map(),
    plain: new Map(),
    settings: new Map(),
    bucket: new Map(),
    aheadMs: 0,
    requests: [],
    handle: async (request): Promise<Response> => {
      const url = new URL(request.url);
      const range = request.headers.get("range");
      fake.requests.push(
        `${request.method} ${url.pathname}${range ? ` ${range}` : ""}`,
      );

      return (
        (await refuseUnknown(request)) ??
        (await fake.before?.(request.method, url.pathname + url.search)) ??
        (await answer(fake, request, url))
      );
    },
  };

  return fake;
}

/** The 400 of a call with a query or body field that the file server does not know there. */
export async function refuseUnknown(
  request: Request,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const [, , , id, route = "", ...rest] = url.pathname.split("/");
  const at = [route, ...(route === "snapshots" ? rest.slice(1) : rest)]
    .filter(Boolean)
    .join("/");
  const call = `${request.method} ${id === undefined ? url.pathname : at}`;
  const stray = [...url.searchParams.keys()].find(
    (field) => !QUERY_FIELDS[call]?.includes(field),
  );
  if (stray) return refuse(400, `unknown field \`${stray}\` in the query`);
  if (!BODY_FIELDS[call]) return undefined;
  const text = await request.clone().text();
  const field = text && unknownField(call, JSON.parse(text));

  return field ? refuse(400, `unknown field \`${field}\``) : undefined;
}

/** One ListObjectsV2 page over `objects`, two entries long so every caller has to page. */
export function listObjectsPage(
  objects: Iterable<string>,
  input: { Prefix?: string; Delimiter?: string; ContinuationToken?: string },
): {
  Contents: { Key: string }[];
  CommonPrefixes: { Prefix: string }[];
  NextContinuationToken?: string;
} {
  const prefix = input.Prefix ?? "";
  const found = new Set<string>();
  for (const key of objects) {
    if (!key.startsWith(prefix)) continue;
    const end = input.Delimiter
      ? key.indexOf(input.Delimiter, prefix.length)
      : -1;
    found.add(end < 0 ? key : key.slice(0, end + 1));
  }
  const rest = [...found]
    .sort()
    .filter((entry) => entry > (input.ContinuationToken ?? ""));
  const page = rest.slice(0, 2);
  const folder = (entry: string): boolean =>
    input.Delimiter !== undefined && entry.endsWith(input.Delimiter);

  return {
    Contents: page.filter((it) => !folder(it)).map((it) => ({ Key: it })),
    CommonPrefixes: page.filter(folder).map((it) => ({ Prefix: it })),
    ...(rest.length > page.length
      ? { NextContinuationToken: page.at(-1)! }
      : {}),
  };
}

async function answer(
  fake: FakeFileSystemServer,
  request: Request,
  url: URL,
): Promise<Response> {
  if (url.pathname === "/v1/disks") return listDisks(fake, url);
  const [, , , id = "", route = "", ...rest] = url.pathname.split("/");
  if (route === "") return await diskRoute(fake, id, request, url.searchParams);
  if (route === "undelete") {
    const files =
      fake.trash.get(id) ??
      (url.searchParams.has("fence") ? fake.disks.get(id) : undefined);
    if (!files) return missing();
    const fenced = fenceRefusal(fake, id, url.searchParams);
    if (fenced) return fenced;
    if (settingsOf(fake, id).purging) return noDisk(fake, id);
    takeFence(fake, id, url.searchParams);
    fake.trash.delete(id);
    fake.disks.set(id, files);
    endTokens(fake, id, Number(url.searchParams.get("before") ?? -1) + 1);

    return new Response(null, { status: 204 });
  }
  const disk = liveDisk(fake, id);
  // A purge may wait for keys, so the trash takes them too.
  if (!disk && route === "credentials" && fake.trash.has(id))
    return Response.json({});
  if (!disk) return noDisk(fake, id);
  const { method } = request;
  if (route === "branches") {
    const body = (await request.json()) as {
      new_disk: string;
      from_snapshot: string;
    };
    const held = disk.snapshots.get(body.from_snapshot);
    if (!held) return missing();
    if (fake.disks.has(body.new_disk) || fake.trash.has(body.new_disk))
      return refuse(409, `disk ${body.new_disk} already exists`);
    fake.disks.set(body.new_disk, new Map(held));
    settingsOf(fake, body.new_disk).made = clock(fake);

    return Response.json({ id: body.new_disk }, { status: 201 });
  }
  switch (`${method} ${route}`) {
    case "PUT credentials":
      return disk.patterns || disk.import
        ? Response.json({})
        : refuse(409, "not a plain or importing disk");
    case "POST exclude": {
      if (!disk.patterns) return refuse(409, "not a plain disk");
      const change = (await request.json()) as { add_patterns?: string[] };
      if (fake.old) return Response.json({ exclude: [] });
      disk.patterns = [
        ...new Set([...disk.patterns, ...(change.add_patterns ?? [])]),
      ];
      for (const path of disk.files.keys())
        if (hides(disk.patterns, path)) disk.files.delete(path);

      return Response.json({ exclude: [], exclude_patterns: disk.patterns });
    }
    case "POST relist":
      if (!disk.patterns) return refuse(409, "not a plain disk");
      takeListing(fake, id);

      return Response.json(status(fake, id));
    case "POST revoke": {
      const { sub, before } = (await request.json()) as {
        sub?: string;
        before?: number;
      };
      if (before !== undefined && before < 1e11)
        return refuse(400, "`before` is in Unix milliseconds");
      if (sub && before !== undefined)
        disk.subBefore = { ...disk.subBefore, [sub]: before };
      else if (sub) disk.revokedSubs.push(sub);
      else endTokens(fake, id, before ?? 0);

      return Response.json({});
    }
    case "POST rename":
      return rename(
        disk.files,
        (await request.json()) as {
          from: string;
          to: string;
          replace?: false;
        },
      );
    case "GET files":
      return listFiles(disk, url.searchParams);
    case "POST import":
      return importRoute(fake, disk, rest[0]);
    case "GET diff":
      return diff(disk, url.searchParams);
  }
  if (route === "snapshots")
    return await snapshotRoute(disk, rest, request, url.searchParams);

  return route === "file"
    ? await fileRoute(disk, request, url.searchParams)
    : missing();
}

function diff(disk: FakeDisk, query: URLSearchParams): Response {
  const at = (name: string | null): Files | undefined =>
    name === null || name === "head" ? disk.files : disk.snapshots.get(name);
  const [old, now] = [at(query.get("from")), at(query.get("to"))];
  if (!old || !now) return missing();
  const moved = new Map([...old].map(([path, bytes]) => [bytes, path]));
  const changes: Record<string, unknown>[] = [];
  const renamed = new Set<string>();
  for (const [path, bytes] of now) {
    const from = moved.get(bytes);
    if (old.get(path) === bytes) continue;
    if (old.has(path)) changes.push(change(path, "changed"));
    else if (from !== undefined && !now.has(from)) {
      renamed.add(from);
      changes.push({ ...change(path, "renamed"), from: `/${from}` });
    } else changes.push(change(path, "added"));
  }
  for (const path of old.keys())
    if (!now.has(path) && !renamed.has(path))
      changes.push(change(path, "removed"));

  return Response.json({
    changes: changes.sort((a, b) => (String(a.path) < String(b.path) ? -1 : 1)),
    next_cursor: null,
    truncated: false,
  });
}

function change(path: string, kind: string): Record<string, unknown> {
  return { path: `/${path}`, change: kind, kind: "file" };
}

async function diskRoute(
  fake: FakeFileSystemServer,
  id: string,
  request: Request,
  query: URLSearchParams,
): Promise<Response> {
  const trashed = fake.trash.has(id);
  if (request.method === "PUT") {
    if (trashed && settingsOf(fake, id).purging)
      return coded(503, "purging", BEING_PURGED);
    if (trashed)
      return coded(
        409,
        "trashed",
        "the disk is in the trash: undelete it, or delete it with ?purge=1",
      );
    const there = fake.disks.has(id);
    if (!there) fake.disks.set(id, new Map());
    const disk = liveDisk(fake, id)!;
    const text = await request.text();
    const body = (text ? JSON.parse(text) : {}) as {
      label?: string;
      limits?: unknown;
      ack?: FakeDisk["ack"];
      plain?: { store: string; exclude_patterns?: string[] };
      import?: { store: string; exclude_patterns?: string[] };
    };
    const asked = (body.plain ?? body.import)?.exclude_patterns ?? [];
    const patterns = fake.old ? [] : asked;
    fake.settings.set(id, {
      ...settingsOf(fake, id),
      label: body.label ?? disk.label,
      limits: body.limits ?? disk.limits,
      ack: there ? disk.ack : body.ack,
      made: there ? disk.made : clock(fake),
      patterns: disk.patterns ?? (body.plain && patterns),
      import: disk.import,
    });
    // A listing is taken in once: a later create's import changes nothing.
    if (body.import && !(there && (!disk.import || disk.import.keys))) {
      const made = liveDisk(fake, id)!;
      const { store } = body.import;
      made.import = { store: store, patterns: patterns };
      if (fake.unlistable) return refuse(502, "bucket: it cannot be listed");
      const prefix = `${new URL(store).pathname.slice(1)}/`;
      made.import.keys = [...fake.bucket.keys()].filter(
        (key) =>
          key.startsWith(prefix) && !hides(patterns, key.slice(prefix.length)),
      );
      for (const key of made.import.keys)
        if (!made.files.has(key.slice(prefix.length)))
          made.files.set(key.slice(prefix.length), fake.bucket.get(key)!);
    }
    if (body.plain) {
      fake.plain.set(id, body);
      if (!there) takeListing(fake, id);
    }

    return Response.json(status(fake, id), {
      status: there ? 200 : 201,
    });
  }
  const files = fake.disks.get(id);
  if (request.method === "DELETE") {
    const purge = query.get("purge") === "1";
    const isBound = query.has("if_seq");
    if (
      isBound !== query.has("if_identity") ||
      (isBound && !purge) ||
      (query.get("files") === "1" && !isBound)
    )
      return refuse(400, "if_seq, if_identity and purge go together");
    if (!files && !trashed) return missing();
    const fenced = fenceRefusal(fake, id, query);
    if (fenced) return fenced;
    const { made = 0, purging } = settingsOf(fake, id);
    if (made >= Number(query.get("made_before") ?? Infinity))
      return coded(409, "changed", "the disk was made since");
    if (trashed && isBound && !purging)
      return coded(409, "trashed", "the disk is in the trash");
    if (trashed && !purge && (purging || !query.has("fence")))
      return noDisk(fake, id);
    if (isWritten(settingsOf(fake, id)))
      return refuse(409, "a writer is connected");
    const kept = files && purgeRefusal(fake, id, query);
    if (kept) return kept;
    takeFence(fake, id, query);
    endTokens(fake, id, clock(fake) + 1);
    fake.disks.delete(id);
    if (purge && fake.stopsPurge) {
      settingsOf(fake, id).purging = true;
      fake.trash.set(id, files ?? fake.trash.get(id)!);

      return refuse(503, "an upload to the bucket ended without an answer");
    }
    if (purge) {
      fake.trash.delete(id);
      fake.settings.delete(id);
    } else if (files) fake.trash.set(id, files);

    return new Response(null, { status: 204 });
  }
  const disk = liveDisk(fake, id);
  if (disk && request.method === "PATCH")
    disk.ack = ((await request.json()) as { ack: FakeDisk["ack"] }).ack;

  return disk ? Response.json(status(fake, id)) : noDisk(fake, id);
}

function entriesUnder(files: Files, path: string, recursive: boolean): Entry[] {
  const prefix = path ? `${path}/` : "";
  const entries = new Map<string, Entry>();
  for (const [name, bytes] of files) {
    if (!name.startsWith(prefix)) continue;
    const parts = name.slice(prefix.length).split("/");
    for (let depth = 1; depth <= (recursive ? parts.length : 1); depth++) {
      const folder = depth < parts.length;
      const at = prefix + parts.slice(0, depth).join("/");
      entries.set(at, {
        path: at,
        kind: folder ? "dir" : "file",
        size: folder ? 0 : bytes.byteLength,
      });
    }
  }

  return [...entries.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
}

async function fileRoute(
  disk: FakeDisk,
  request: Request,
  query: URLSearchParams,
): Promise<Response> {
  const files = disk.files;
  const path = (query.get("path") ?? "").replace(/^\/+/, "");
  const ifVersion = query.get("if_version");
  const current = files.get(path);
  if (ifVersion !== null && (current ? versionOf(current) : "") !== ifVersion)
    return Response.json(
      { error: "changed", version: current ? versionOf(current) : null },
      { status: 412 },
    );
  if (hides(disk.patterns ?? [], path))
    return refuse(403, "that path belongs to another disk");
  switch (request.method) {
    case "PUT":
      files.set(path, new Uint8Array(await request.arrayBuffer()));

      return Response.json({ size: files.get(path)!.byteLength });
    case "POST": {
      if (query.get("append") !== "1") return missing();
      if (!current && query.get("create") !== "1") return missing();
      const added = new Uint8Array(await request.arrayBuffer());
      const bytes = new Uint8Array([...(current ?? []), ...added]);
      files.set(path, bytes);

      return Response.json({ size: bytes.byteLength });
    }
    case "GET":
    case "HEAD":
      return readFile(request, current);
    case "PATCH":
      return current ? Response.json({}) : missing();
    case "DELETE": {
      if (path === "") return refuse(400, "the root cannot be deleted");
      const inside = entriesUnder(files, path, true);
      if (files.delete(path)) return Response.json({ deleted: 1 });
      if (inside.length === 0) return missing();
      if (query.get("recursive") !== "1")
        return refuse(409, "directory not empty");
      for (const entry of inside) files.delete(entry.path);

      return Response.json({ deleted: inside.length + 1 });
    }
    default:
      return missing();
  }
}

function importRoute(
  fake: FakeFileSystemServer,
  disk: FakeDisk,
  verb: string | undefined,
): Response {
  const keys = disk.import?.keys;
  if (!keys) return refuse(409, "the import is not complete");
  if (verb === "delete-source") {
    for (const key of keys) fake.bucket.delete(key);

    return Response.json({ deleted: keys.length });
  }

  return Response.json({
    verified: true,
    files: keys.length,
    bytes: 0,
    matched: keys.length,
    mismatched: [],
    mismatched_count: 0,
    left_out: [{ key: "gone.md", reason: "no file reads it" }],
    left_out_count: 1,
  });
}

function listDisks(fake: FakeFileSystemServer, url: URL): Response {
  const prefix = url.searchParams.get("prefix") ?? "";
  const under = (disks: Map<string, Files>): [string, Files][] =>
    [...disks].filter(([id]) => id.startsWith(prefix));
  const all = [...under(fake.disks), ...under(fake.trash)];

  return Response.json({
    now: clock(fake),
    disks: under(fake.disks).map(([id]) => id),
    labels: Object.fromEntries(
      all.flatMap(([id]) => {
        const label = fake.settings.get(id)?.label;

        return label ? [[id, label]] : [];
      }),
    ),
    trash: Object.fromEntries(
      under(fake.trash).map(([id]) => [
        id,
        {
          deleted_at: 1_797_000_000,
          ...(fake.settings.get(id)?.purging ? { purging: true } : {}),
        },
      ]),
    ),
    ...(url.searchParams.get("usage") === "1"
      ? {
          usage: Object.fromEntries(
            all.map(([id, files]) => [id, { bytes: size(files) }]),
          ),
        }
      : {}),
  });
}

function listFiles(disk: FakeDisk, query: URLSearchParams): Response {
  const path = query.get("path");
  if (path === null) return refuse(400, "missing field `path`");
  if (disk.files.has(path)) return refuse(400, "not a directory");
  const recursive = query.get("recursive") === "1";
  const entries = entriesUnder(disk.files, path, recursive);
  if (path && entries.length === 0) return missing();
  const start = Number(query.get("cursor") ?? 0);
  const end = recursive
    ? start + Number(query.get("limit") ?? DEFAULT_PAGE)
    : entries.length;

  return Response.json({
    files: entries.slice(start, end).map((entry) => ({
      name: entry.path.slice(entry.path.lastIndexOf("/") + 1),
      ...(recursive ? { path: `/${entry.path}` } : {}),
      kind: entry.kind,
      mode: 0o666,
      size: entry.size,
      mtime_ns: 1_700_000_000_000_000_000,
    })),
    ...(recursive
      ? { next_cursor: end < entries.length ? String(end) : null }
      : {}),
  });
}

// A test may put a disk's files in `disks` itself: its settings are made here on first use.
function liveDisk(
  fake: FakeFileSystemServer,
  id: string,
): FakeDisk | undefined {
  const files = fake.disks.get(id);
  if (!files) return undefined;

  return Object.assign(settingsOf(fake, id), { files: files });
}

function settingsOf(
  fake: FakeFileSystemServer,
  id: string,
): Omit<FakeDisk, "files"> {
  const settings: Omit<FakeDisk, "files"> = fake.settings.get(id) ?? {
    snapshots: new Map(),
    revokedSubs: [],
  };
  settings.identity ??= crypto.randomUUID();
  fake.settings.set(id, settings);

  return settings;
}

/** The disk's `head_seq`: one more each time its files are found changed. */
function headSeq(fake: FakeFileSystemServer, id: string): number {
  const disk = liveDisk(fake, id)!;
  const before = disk.head;
  const changed =
    before?.files.size !== disk.files.size ||
    [...disk.files].some(([path, bytes]) => before.files.get(path) !== bytes);
  const head = changed
    ? { seq: (before?.seq ?? 0) + 1, files: new Map(disk.files) }
    : before!;
  settingsOf(fake, id).head = head;

  return head.seq;
}

/**
 * Refuses a purge whose `if_seq` or `if_identity` is not the disk's; `files=1` empties a plain
 * disk's bucket.
 */
function purgeRefusal(
  fake: FakeFileSystemServer,
  id: string,
  query: URLSearchParams,
): Response | undefined {
  const asked = query.get("if_seq");
  const takesFiles = query.get("files") === "1";
  if (asked === null) return undefined;
  const now = headSeq(fake, id);
  const settings = settingsOf(fake, id);
  if (Number(asked) !== now || query.get("if_identity") !== settings.identity)
    return Response.json(
      { error: "the disk changed", code: "changed", head_seq: now },
      { status: 409 },
    );
  const { patterns } = settings;
  const { plain } = (fake.plain.get(id) ?? {}) as {
    plain?: { anonymous?: boolean };
  };
  if (takesFiles && patterns && plain?.anonymous)
    return refuse(403, "a public bucket takes no deletes");
  if (takesFiles && patterns)
    for (const [path] of bucketFiles(fake, id))
      if (!hides(patterns, path)) fake.bucket.delete(bucketKey(fake, id, path));

  return undefined;
}

/** Refuses a fence under the highest one the disk took. */
function fenceRefusal(
  fake: FakeFileSystemServer,
  id: string,
  query: URLSearchParams,
): Response | undefined {
  const highest = settingsOf(fake, id).fence ?? 0;

  return Number(query.get("fence") ?? highest) < highest
    ? coded(409, "fenced", "a later call came first")
    : undefined;
}

/** Keeps the fence of a call that goes through; one that is refused leaves the disk's as it is. */
function takeFence(
  fake: FakeFileSystemServer,
  id: string,
  query: URLSearchParams,
): void {
  if (query.has("fence"))
    settingsOf(fake, id).fence = Number(query.get("fence"));
}

function endTokens(fake: FakeFileSystemServer, id: string, from: number): void {
  const settings = settingsOf(fake, id);
  settings.tokensFrom = Math.max(settings.tokensFrom ?? 0, from);
}

function isWritten(disk: Omit<FakeDisk, "files">): boolean {
  return (
    disk.writerFrom !== undefined && disk.writerFrom >= (disk.tokensFrom ?? 0)
  );
}

function clock(fake: FakeFileSystemServer): number {
  return Date.now() + fake.aheadMs;
}

function coded(statusCode: number, code: string, error: string): Response {
  return Response.json({ error: error, code: code }, { status: statusCode });
}

function missing(): Response {
  return refuse(404, "no such file or directory");
}

/** The 404 of a disk that is not live, with a code for one in the trash. */
function noDisk(fake: FakeFileSystemServer, id: string): Response {
  if (!fake.trash.has(id)) return missing();

  return settingsOf(fake, id).purging
    ? coded(404, "purging", BEING_PURGED)
    : coded(404, "trashed", "the disk is in the trash");
}

function readFile(request: Request, bytes: Uint8Array | undefined): Response {
  if (!bytes) return missing();
  const range = /^bytes=0-(\d+)$/.exec(request.headers.get("range") ?? "");
  const end = range ? Number(range[1]) + 1 : bytes.byteLength;
  if (range && bytes.byteLength === 0)
    return new Response(null, { status: 416 });
  const body = bytes.slice(0, end);

  return new Response(request.method === "HEAD" ? null : body, {
    status: range ? 206 : 200,
    headers: {
      "content-length": String(body.byteLength),
      "x-file-system-version": versionOf(bytes),
    },
  });
}

function refuse(statusCode: number, error: string): Response {
  return Response.json({ error: error }, { status: statusCode });
}

// With `replace: false` a taken name, or a file above it, answers `exists` and what is in the way.
function rename(
  files: Files,
  body: { from: string; to: string; replace?: false },
): Response {
  const moved = [...files.keys()].filter(
    (name) => name === body.from || name.startsWith(`${body.from}/`),
  );
  if (moved.length === 0) return missing();
  const parts = body.to.split("/");
  const above = parts
    .map((_, index) => parts.slice(0, index + 1).join("/"))
    .find((name) => files.has(name));
  const full = [...files.keys()].some((name) => name.startsWith(`${body.to}/`));
  if (body.replace === false && (above !== undefined || full))
    return Response.json(
      {
        error: "something has that name",
        code: "exists",
        path: `/${above ?? body.to}`,
      },
      { status: 409 },
    );
  if (full) return refuse(409, "destination directory is not empty");
  for (const name of moved) {
    files.set(`${body.to}${name.slice(body.from.length)}`, files.get(name)!);
    files.delete(name);
  }

  return Response.json({});
}

function size(files: Files): number {
  return [...files.values()].reduce(
    (sum, bytes): number => sum + bytes.byteLength,
    0,
  );
}

async function snapshotRoute(
  disk: FakeDisk,
  [name, verb]: string[],
  request: Request,
  query: URLSearchParams,
): Promise<Response> {
  const list = disk.snapshots;
  if (name === undefined) {
    if (request.method === "GET")
      return Response.json({
        snapshots: [...list.keys()].map((key) => ({
          name: key,
          created: "2026-12-01T00:00:00Z",
        })),
      });
    const body = (await request.json()) as { name: string };
    if (list.has(body.name)) return refuse(409, "snapshot already exists");
    list.set(body.name, new Map(disk.files));

    return Response.json({ name: body.name }, { status: 201 });
  }
  const held = list.get(name);
  if (!held) return missing();
  if (request.method === "DELETE") {
    list.delete(name);

    return new Response(null, { status: 204 });
  }
  if (verb !== "restore") return missing();
  const saveAs = query.get("save_as");
  if (saveAs) list.set(saveAs, new Map(disk.files));
  disk.files.clear();
  for (const [path, bytes] of held) disk.files.set(path, bytes);

  return Response.json({});
}

function status(
  fake: FakeFileSystemServer,
  id: string,
): Record<string, unknown> {
  const disk = liveDisk(fake, id)!;
  const { patterns } = disk;

  return {
    head_seq: headSeq(fake, id),
    identity: disk.identity,
    ack: disk.ack ?? "local",
    bytes: size(disk.files),
    inodes: disk.files.size + 1,
    in_store: true,
    lease_holder: null,
    writers: isWritten(disk) ? 1 : 0,
    tokens_from: disk.tokensFrom ?? 0,
    revoked: {
      before: 0,
      subs: disk.revokedSubs,
      sub_before: disk.subBefore ?? {},
    },
    ...(disk.label ? { label: disk.label } : {}),
    ...(disk.limits ? { limits: disk.limits } : {}),
    ...(disk.import
      ? {
          import: {
            store: disk.import.store,
            ...(fake.old ? {} : { exclude_patterns: disk.import.patterns }),
            region: null,
            endpoint: null,
            credentials: "valid",
            state: disk.import.keys ? "complete" : "listing",
            files: disk.import.keys?.length ?? 0,
            bytes: 0,
            files_done: disk.import.keys?.length ?? 0,
            bytes_done: 0,
            error_count: 0,
          },
        }
      : {}),
    ...(patterns
      ? {
          plain: {
            credentials: "valid",
            pending: 0,
            ...(fake.old
              ? {}
              : {
                  exclude_patterns: patterns,
                  hidden: hiddenFolders(fake, id, patterns),
                }),
          },
        }
      : {}),
  };
}

function takeListing(fake: FakeFileSystemServer, id: string): void {
  const disk = liveDisk(fake, id)!;
  for (const [path, bytes] of bucketFiles(fake, id))
    if (!hides(disk.patterns!, path)) disk.files.set(path, bytes);
}

/** What a plain disk's prefix of the bucket holds, by path from there. */
function bucketFiles(
  fake: FakeFileSystemServer,
  id: string,
): [string, Uint8Array][] {
  const prefix = bucketKey(fake, id, "");

  return [...fake.bucket]
    .filter(([key]) => key.startsWith(prefix))
    .map(([key, bytes]) => [key.slice(prefix.length), bytes]);
}

function bucketKey(
  fake: FakeFileSystemServer,
  id: string,
  path: string,
): string {
  const { store } = (fake.plain.get(id) as { plain: { store: string } }).plain;
  const root = new URL(store).pathname.slice(1);

  return `${root ? `${root}/` : ""}${path}`;
}

function hiddenFolders(
  fake: FakeFileSystemServer,
  id: string,
  patterns: string[],
): string[] {
  const depth = patterns[0]?.split("/").length ?? 1;
  const hidden = bucketFiles(fake, id)
    .filter(([path]) => hides(patterns, path))
    .map(([path]) => `${path.split("/", depth - 1).join("/")}/`);

  return [...new Set(hidden)].sort();
}

// A name of a pattern is `*` or a regular expression of the whole name.
function hides(patterns: string[], path: string): boolean {
  return patterns.some((pattern) =>
    pattern
      .slice(0, -1)
      .split("/")
      .every(
        (name, at) =>
          path.split("/")[at] !== undefined &&
          (name === "*" ||
            new RegExp(`^(?:${name})$`).test(path.split("/")[at]!)),
      ),
  );
}

function unknownField(at: string, body: object): string | undefined {
  for (const [field, value] of Object.entries(body)) {
    if (!BODY_FIELDS[at]?.includes(field)) return field;
    const inside = `${at}.${field}`;
    const unknown =
      BODY_FIELDS[inside] && value ? unknownField(inside, value) : undefined;
    if (unknown) return unknown;
  }

  return undefined;
}

function versionOf(bytes: Uint8Array): string {
  let version = versions.get(bytes);
  if (version === undefined) {
    version = ++lastVersion;
    versions.set(bytes, version);
  }

  return String(version);
}
