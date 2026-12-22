// Byeol's admin API in memory, for tests of any runtime: its routes, statuses and answers.

type Files = Map<string, Uint8Array>;

interface FakeDisk {
  files: Files;
  /** Checkpoint name to the files it holds. */
  snapshots: Map<string, Files>;
  label?: string;
  limits?: unknown;
  /** The prefixes a plain disk leaves to others; unset on a managed one. */
  exclude?: string[];
  revokedSubs: string[];
}

export interface FakeByeolServer {
  /** Live disks to their files, full path to bytes; folders are implied by the paths. */
  disks: Map<string, Files>;
  /** Deleted disks, until a purge or an undelete. */
  trash: Map<string, Files>;
  /** The body each plain disk was created with. */
  plain: Map<string, unknown>;
  /** What else a disk has, live or in the trash. */
  settings: Map<string, Omit<FakeDisk, "files">>;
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

const DEFAULT_PAGE = 1000;
const TRASHED = {
  error: "the disk is in the trash: undelete it, or delete it with ?purge=1",
};
// A file's version is its bytes' identity: a write of new bytes is a new version, a rename none.
const versions = new WeakMap<Uint8Array, number>();
let lastVersion = 0;

export function fakeByeolServer(): FakeByeolServer {
  const fake: FakeByeolServer = {
    disks: new Map(),
    trash: new Map(),
    plain: new Map(),
    settings: new Map(),
    requests: [],
    handle: async (request): Promise<Response> => {
      const url = new URL(request.url);
      const range = request.headers.get("range");
      fake.requests.push(
        `${request.method} ${url.pathname}${range ? ` ${range}` : ""}`,
      );

      return (
        (await fake.before?.(request.method, url.pathname + url.search)) ??
        (await answer(fake, request, url))
      );
    },
  };

  return fake;
}

async function answer(
  fake: FakeByeolServer,
  request: Request,
  url: URL,
): Promise<Response> {
  if (url.pathname === "/v1/disks") return listDisks(fake, url);
  const [, , , id = "", route = "", ...rest] = url.pathname.split("/");
  if (route === "") return await diskRoute(fake, id, request, url.searchParams);
  if (route === "undelete") {
    const files = fake.trash.get(id);
    if (!files) return missing();
    fake.trash.delete(id);
    fake.disks.set(id, files);

    return new Response(null, { status: 204 });
  }
  const disk = liveDisk(fake, id);
  if (!disk) return missing();
  const { method } = request;
  if (route === "branches") {
    const body = (await request.json()) as {
      new_disk: string;
      from_snapshot: string;
    };
    const held = disk.snapshots.get(body.from_snapshot);
    if (!held) return missing();
    fake.disks.set(body.new_disk, new Map(held));

    return Response.json({ id: body.new_disk }, { status: 201 });
  }
  switch (`${method} ${route}`) {
    case "PUT credentials":
      return disk.exclude
        ? Response.json({})
        : refuse(409, "not a plain or importing disk");
    case "POST exclude": {
      if (!disk.exclude) return refuse(409, "not a plain disk");
      const change = (await request.json()) as {
        add?: string[];
        remove?: string[];
      };
      disk.exclude = [
        ...new Set([...disk.exclude, ...(change.add ?? [])]),
      ].filter((prefix) => !change.remove?.includes(prefix));

      return Response.json({ exclude: disk.exclude });
    }
    case "POST revoke": {
      const { sub } = (await request.json()) as { sub?: string };
      if (sub) disk.revokedSubs.push(sub);

      return Response.json({});
    }
    case "POST rename":
      return rename(
        disk.files,
        (await request.json()) as { from: string; to: string },
      );
    case "GET files":
      return listFiles(disk, url.searchParams);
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
  fake: FakeByeolServer,
  id: string,
  request: Request,
  query: URLSearchParams,
): Promise<Response> {
  const trashed = fake.trash.has(id);
  if (request.method === "PUT") {
    if (trashed) return Response.json(TRASHED, { status: 409 });
    const there = fake.disks.has(id);
    if (!there) fake.disks.set(id, new Map());
    const disk = liveDisk(fake, id)!;
    const text = await request.text();
    const body = (text ? JSON.parse(text) : {}) as {
      label?: string;
      limits?: unknown;
      plain?: { exclude?: string[] };
    };
    fake.settings.set(id, {
      snapshots: disk.snapshots,
      revokedSubs: disk.revokedSubs,
      label: body.label ?? disk.label,
      limits: body.limits ?? disk.limits,
      exclude: disk.exclude ?? (body.plain && (body.plain.exclude ?? [])),
    });
    if (body.plain) fake.plain.set(id, body);

    return Response.json(status(liveDisk(fake, id)!), {
      status: there ? 200 : 201,
    });
  }
  const files = fake.disks.get(id);
  if (request.method === "DELETE") {
    const purge = query.get("purge") === "1";
    if (!files && !(trashed && purge)) return missing();
    fake.disks.delete(id);
    if (purge) {
      fake.trash.delete(id);
      fake.settings.delete(id);
    } else if (files) fake.trash.set(id, files);

    return new Response(null, { status: 204 });
  }
  const disk = liveDisk(fake, id);

  return disk ? Response.json(status(disk)) : missing();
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
  const folder = `${path}/`;
  if (disk.exclude?.some((prefix) => folder.startsWith(prefix)))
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

function listDisks(fake: FakeByeolServer, url: URL): Response {
  const prefix = url.searchParams.get("prefix") ?? "";
  const under = (disks: Map<string, Files>): [string, Files][] =>
    [...disks].filter(([id]) => id.startsWith(prefix));
  const all = [...under(fake.disks), ...under(fake.trash)];

  return Response.json({
    disks: under(fake.disks).map(([id]) => id),
    labels: Object.fromEntries(
      all.flatMap(([id]) => {
        const label = fake.settings.get(id)?.label;

        return label ? [[id, label]] : [];
      }),
    ),
    trash: Object.fromEntries(
      under(fake.trash).map(([id]) => [id, { deleted_at: 1_797_000_000 }]),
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
function liveDisk(fake: FakeByeolServer, id: string): FakeDisk | undefined {
  const files = fake.disks.get(id);
  if (!files) return undefined;
  const settings = fake.settings.get(id) ?? {
    snapshots: new Map(),
    revokedSubs: [],
  };
  fake.settings.set(id, settings);

  return Object.assign(settings, { files: files });
}

function missing(): Response {
  return refuse(404, "no such file or directory");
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
      "x-byeol-version": versionOf(bytes),
    },
  });
}

function refuse(statusCode: number, error: string): Response {
  return Response.json({ error: error }, { status: statusCode });
}

function rename(files: Files, body: { from: string; to: string }): Response {
  const moved = [...files.keys()].filter(
    (name) => name === body.from || name.startsWith(`${body.from}/`),
  );
  if (moved.length === 0) return missing();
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

function status(disk: FakeDisk): Record<string, unknown> {
  return {
    bytes: size(disk.files),
    inodes: disk.files.size + 1,
    in_store: true,
    lease_holder: null,
    writers: 0,
    revoked: { before: 0, subs: disk.revokedSubs },
    ...(disk.label ? { label: disk.label } : {}),
    ...(disk.limits ? { limits: disk.limits } : {}),
    ...(disk.exclude
      ? {
          plain: { credentials: "valid", exclude: disk.exclude, pending: 0 },
        }
      : {}),
  };
}

function versionOf(bytes: Uint8Array): string {
  let version = versions.get(bytes);
  if (version === undefined) {
    version = ++lastVersion;
    versions.set(bytes, version);
  }

  return String(version);
}
