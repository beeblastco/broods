// The file server's API for one bearer, in memory: the routes `FileSystemDisk` calls, with their
// statuses.

interface Node {
  kind: "file" | "dir";
  bytes: Uint8Array;
  mode: number;
  version?: number;
}

const DISK_ROUTE = /^(?:.*)\/v1\/disks\/([a-z0-9-]+)\/(file|files|rename)$/;

export interface FakeFileSystem {
  /** Every call as `METHOD route path`, in order. */
  calls: string[];
  /** Runs after each call is answered, as another writer acting between two calls would. */
  afterCall?: (call: string) => void;
  /**
   * A key prefix another disk owns: file calls under it answer 403, as the file server's exclude
   * does.
   */
  excluded?: string;
  /** Answers a call with this status instead of doing it, as a limiter or a broken server does. */
  failWith?: (call: string) => number | undefined;
  /** Every write answers 507, as a disk past its limit does. */
  full?: boolean;
  handle(request: Request): Promise<Response>;
  read(path: string): string | null;
  mode(path: string): number | null;
  write(path: string, text: string, mode?: number): void;
}

export function fakeFileSystem(disk: string, bearer: string): FakeFileSystem {
  const nodes = new Map<string, Node>();
  const calls: string[] = [];
  let versions = 0;
  const put = (path: string, node: Node): boolean => {
    const names = path.split("/");
    for (let index = 1; index < names.length; index++) {
      const parent = names.slice(0, index).join("/");
      const found = nodes.get(parent);
      if (found?.kind === "file") return false;
      if (!found)
        nodes.set(parent, {
          kind: "dir",
          bytes: new Uint8Array(),
          mode: 0o777,
        });
    }
    nodes.set(path, { ...node, version: ++versions });

    return true;
  };
  const children = (path: string): string[] =>
    [...nodes.keys()].filter(
      (key) =>
        key.startsWith(path ? `${path}/` : "") &&
        !key.slice(path ? path.length + 1 : 0).includes("/"),
    );

  const fake: FakeFileSystem = {
    calls: calls,
    read: (path: string): string | null => {
      const node = nodes.get(path);

      return node?.kind === "file"
        ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(node.bytes)
        : null;
    },
    mode: (path: string): number | null => nodes.get(path)?.mode ?? null,
    write: (path: string, text: string, mode = 0o666): void => {
      put(path, {
        kind: "file",
        bytes: new TextEncoder().encode(text),
        mode: mode,
      });
    },
    handle: async (request: Request): Promise<Response> => {
      const response = await answer(request);
      const call = calls.at(-1);
      if (call) fake.afterCall?.(call);

      return response;
    },
  };
  const answer = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const match = DISK_ROUTE.exec(url.pathname);
    if (request.headers.get("authorization") !== `Bearer ${bearer}`)
      return Response.json({ error: "wrong bearer" }, { status: 401 });
    if (!match || match[1] !== disk)
      return Response.json({ error: "no such disk" }, { status: 404 });
    const path = (url.searchParams.get("path") ?? "")
      .split("/")
      .filter(Boolean)
      .join("/");
    const call = `${request.method} ${match[2]} ${path}`;
    calls.push(call);
    const failed = fake.failWith?.(call);
    if (failed)
      return Response.json({ error: "try later" }, { status: failed });
    const node = path ? nodes.get(path) : undefined;
    const isDir = path === "" || node?.kind === "dir";
    if (fake.excluded && path.startsWith(fake.excluded))
      return Response.json(
        { error: "that path belongs to another disk" },
        { status: 403 },
      );
    if (fake.full && request.method !== "GET" && request.method !== "HEAD")
      return Response.json({ error: "disk quota exceeded" }, { status: 507 });
    const ifVersion = url.searchParams.get("if_version");
    if (ifVersion !== null && String(node?.version) !== ifVersion)
      return Response.json(
        { error: "changed", version: String(node?.version ?? "") },
        { status: 412 },
      );
    if (match[2] === "files") {
      if (!isDir)
        return Response.json(
          { error: "not a dir" },
          { status: node ? 400 : 404 },
        );

      const recursive = url.searchParams.get("recursive") === "1";
      const listed = recursive
        ? [...nodes.keys()]
            .filter((key) => key.startsWith(path ? `${path}/` : ""))
            .sort()
        : children(path);

      return Response.json({
        ...(recursive ? { next_cursor: null } : {}),
        files: listed.map((key) => {
          const child = nodes.get(key)!;

          return {
            ...(recursive ? { path: `/${key}` } : {}),
            name: key.slice(key.lastIndexOf("/") + 1),
            kind: child.kind,
            mode: child.mode,
            size: child.bytes.byteLength,
            mtime_ns: 0,
          };
        }),
      });
    }
    if (match[2] === "rename") {
      const { from, to } = (await request.json()) as {
        from: string;
        to: string;
      };
      if (!nodes.has(from))
        return Response.json({ error: "missing" }, { status: 404 });
      const moving = [...nodes].filter(
        ([key]) => key === from || key.startsWith(`${from}/`),
      );
      for (const [key] of moving) nodes.delete(key);
      for (const [key, moved] of moving)
        put(`${to}${key.slice(from.length)}`, moved);

      return Response.json({ seq: 1 });
    }
    if (request.method === "POST" && url.searchParams.get("append") === "1") {
      if (node?.kind === "dir")
        return Response.json({ error: "is a dir" }, { status: 400 });
      if (!node && url.searchParams.get("create") !== "1")
        return Response.json({ error: "missing" }, { status: 404 });
      const added = new Uint8Array(await request.arrayBuffer());
      const bytes = new Uint8Array([...(node?.bytes ?? []), ...added]);
      if (!put(path, { kind: "file", bytes: bytes, mode: node?.mode ?? 0o666 }))
        return Response.json({ error: "parent is a file" }, { status: 400 });

      return Response.json({ size: bytes.byteLength });
    }
    if (request.method === "PATCH") {
      if (!node) return Response.json({ error: "missing" }, { status: 404 });
      node.mode = Number(url.searchParams.get("mode"));

      return Response.json({ seq: 1 });
    }
    if (request.method === "PUT") {
      if (node?.kind === "dir")
        return Response.json({ error: "is a dir" }, { status: 400 });
      const mode = url.searchParams.get("mode");
      // Without a mode an existing file keeps its own.
      const written = put(path, {
        kind: "file",
        bytes: new Uint8Array(await request.arrayBuffer()),
        mode: mode === null ? (node?.mode ?? 0o644) : Number(mode),
      });

      return written
        ? Response.json({ seq: 1 })
        : Response.json({ error: "parent is a file" }, { status: 400 });
    }
    if (!node) return Response.json({ error: "missing" }, { status: 404 });
    if (request.method === "DELETE") {
      const below = [...nodes.keys()].filter((key) =>
        key.startsWith(`${path}/`),
      );
      if (below.length > 0 && url.searchParams.get("recursive") !== "1")
        return Response.json({ error: "directory not empty" }, { status: 409 });
      for (const key of [path, ...below]) nodes.delete(key);

      return Response.json({ seq: 1 });
    }
    if (node.kind === "dir")
      return Response.json({ error: "is a dir" }, { status: 400 });

    return new Response(request.method === "HEAD" ? null : node.bytes.slice(), {
      headers: {
        "content-length": String(node.bytes.byteLength),
        "x-file-system-version": String(node.version),
      },
    });
  };

  return fake;
}
