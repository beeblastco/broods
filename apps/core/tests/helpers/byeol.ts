// An in-memory Byeol admin API on loopback, for tests that touch workspace files.

export interface FakeByeol {
  /** Disk id to its files, full path to bytes; folders are implied by the paths. */
  disks: Map<string, Map<string, Uint8Array>>;
  /** The `plain` body each plain disk was created with. */
  plain: Map<string, unknown>;
  /** `METHOD /v1/disks/...` of every request in order, a ranged read ending in its range. */
  requests: string[];
  /** Each disk's immutable flag and outside-mount address list, as last set. */
  access: Map<string, { immutable?: boolean; allowedIps?: string[] }>;
  stop: () => void;
}

// A file's version is its bytes' identity: a write of new bytes is a new version.
const versions = new WeakMap<Uint8Array, number>();
let lastVersion = 0;

export function startFakeByeol(): FakeByeol {
  const disks = new Map<string, Map<string, Uint8Array>>();
  const plain = new Map<string, unknown>();
  const requests: string[] = [];
  const access: FakeByeol["access"] = new Map();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request: Request): Promise<Response> =>
      answer(request, disks, plain, requests, access),
  });
  process.env.BYEOL_URL = server.url.href.replace(/\/$/, "");
  process.env.BYEOL_ADMIN_SECRET = "admin-secret-0123456789abcdef0123456789";
  process.env.BYEOL_TOKEN_SECRET = "token-secret-0123456789abcdef0123456789";
  process.env.BYEOL_MOUNT_ADDRESS = "127.0.0.1:7001";

  return {
    disks: disks,
    plain: plain,
    requests: requests,
    access: access,
    stop: (): void => {
      void server.stop(true);
    },
  };
}

async function answer(
  request: Request,
  disks: Map<string, Map<string, Uint8Array>>,
  plain: Map<string, unknown>,
  requests: string[],
  access: FakeByeol["access"],
): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method;
  const range = request.headers.get("range");
  requests.push(`${method} ${url.pathname}${range ? ` ${range}` : ""}`);
  if (url.pathname === "/v1/disks")
    return Response.json({ disks: [...disks.keys()] });
  const [, , , id = "", route = ""] = url.pathname.split("/");
  const files = disks.get(id);
  if (route === "") {
    if (method === "PUT") {
      const body = await request.text();
      disks.set(id, files ?? new Map());
      if (body) plain.set(id, JSON.parse(body));
    }
    if (method === "DELETE") disks.delete(id);
    if ((method === "GET" || method === "PATCH") && !files) return missing();
    if (method === "PATCH") {
      const { immutable } = (await request.json()) as { immutable: boolean };
      access.set(id, { ...access.get(id), immutable: immutable });
    }

    return Response.json({
      bytes: [...(files?.values() ?? [])].reduce(
        (sum, bytes): number => sum + bytes.byteLength,
        0,
      ),
    });
  }
  if (!files) return missing();
  const path = url.searchParams.get("path") ?? "";
  const ifVersion = url.searchParams.get("if_version");
  const current = files.get(path);
  if (ifVersion !== null && (current ? versionOf(current) : "") !== ifVersion)
    return Response.json(
      { error: "changed", version: current ? versionOf(current) : null },
      { status: 412 },
    );
  const inside = [...files.keys()].filter((name) =>
    name.startsWith(`${path}/`),
  );
  switch (`${method} ${route}`) {
    case "PUT network": {
      const { allowed_ips } = (await request.json()) as {
        allowed_ips: string[];
      };
      access.set(id, { ...access.get(id), allowedIps: allowed_ips });

      return Response.json({ allowed_ips: allowed_ips });
    }
    case "PUT credentials":
      return plain.has(id) ? Response.json({}) : missing();
    case "PUT file":
      files.set(path, new Uint8Array(await request.arrayBuffer()));

      return Response.json({});
    case "POST file": {
      if (url.searchParams.get("append") !== "1") return missing();
      if (!current && url.searchParams.get("create") !== "1") return missing();
      const added = new Uint8Array(await request.arrayBuffer());
      const bytes = new Uint8Array([...(current ?? []), ...added]);
      files.set(path, bytes);

      return Response.json({ size: bytes.byteLength });
    }
    case "GET file":
    case "HEAD file":
      return readFile(request, files.get(path));
    case "DELETE file":
      if (files.delete(path)) return Response.json({});

      return inside.length > 0
        ? Response.json({ error: "directory not empty" }, { status: 409 })
        : missing();
    case "GET files":
      return listFolder(files, path);
    case "POST rename":
      return rename(files, (await request.json()) as RenameBody);
    case "POST grep":
      return grep(files, (await request.json()) as GrepBody);
    default:
      return missing();
  }
}

interface GrepBody {
  directory: string;
  pattern: string;
  recursive: boolean;
  ignore_case?: boolean;
}

// Byeol's grep over the fake's files: a JS regex per line, paths from the disk root.
function grep(files: Map<string, Uint8Array>, body: GrepBody): Response {
  const directory = body.directory.replace(/^\/+|\/+$/g, "");
  const prefix = directory ? `${directory}/` : "";
  const regex = new RegExp(body.pattern, body.ignore_case ? "i" : "");
  const matches = [...files]
    .filter(
      ([name]) =>
        name.startsWith(prefix) &&
        (body.recursive || !name.slice(prefix.length).includes("/")),
    )
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([name, bytes]) =>
      new TextDecoder()
        .decode(bytes)
        .split("\n")
        .flatMap((text, index) =>
          regex.test(text)
            ? [{ path: `/${name}`, line: index + 1, text: text }]
            : [],
        ),
    );

  return Response.json({
    matches: matches,
    stopped_reason: "completed",
    files_scanned: files.size,
    files_skipped: 0,
    duration_ms: 1,
  });
}

interface RenameBody {
  from: string;
  to: string;
}

function listFolder(files: Map<string, Uint8Array>, path: string): Response {
  const prefix = path ? `${path}/` : "";
  const entries = new Map<string, { kind: string; size: number }>();
  for (const [name, bytes] of files) {
    if (!name.startsWith(prefix)) continue;
    const [first = "", ...rest] = name.slice(prefix.length).split("/");
    entries.set(first, {
      kind: rest.length > 0 ? "dir" : "file",
      size: rest.length > 0 ? 0 : bytes.byteLength,
    });
  }
  if (path && entries.size === 0) return missing();

  return Response.json({
    files: [...entries].map(([name, entry]) => ({
      name: name,
      kind: entry.kind,
      mode: 0o666,
      size: entry.size,
      mtime_ns: 1_700_000_000_000_000_000,
    })),
  });
}

function missing(): Response {
  return Response.json({ error: "not found" }, { status: 404 });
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

function versionOf(bytes: Uint8Array): string {
  let version = versions.get(bytes);
  if (version === undefined) {
    version = ++lastVersion;
    versions.set(bytes, version);
  }

  return String(version);
}

function rename(files: Map<string, Uint8Array>, body: RenameBody): Response {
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
