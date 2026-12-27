import { listObjectsPage } from "../../apps/core/tests/helpers/fake-file-system.ts";

export type Bucket = "unset" | "right" | "wrong";
export type Net = "ok" | "lost" | "late" | "away";
export type ProcName = "core" | "convex";

export interface DiskView {
  folder: string;
  phase: string;
  source: string;
  fresh: boolean;
  files: string[];
  copied: string[];
}

interface Disk {
  label: string;
  /** Tells it from every other disk of its id, and counts what was written to it. */
  identity: string;
  seq: number;
  phase: "none" | "listing" | "copying" | "complete";
  source: Bucket;
  /** Where it imports from, and what it was told to leave out. */
  store: string;
  patterns: string[];
  fresh: boolean;
  deleting: boolean;
  items: Map<string, { version: number; copied: boolean }>;
  /** Path to the listed version it shows, or null for what was written since. */
  files: Map<string, number | null>;
  edited: Set<string>;
}

/** A running call or cleanup: the request it waits on, and what lets that one through. */
export interface Call {
  id: number;
  proc: ProcName;
  /** The one whose code runs now: another one makes the disk for `openImport(make)`. */
  runs: ProcName;
  waits?: string[];
  answer?: (net: Net) => void;
  arrived?: () => void;
}

export const FILE_SYSTEM = "http://file-system.test";
export const OLD_BUCKET = "old-files";
const BUCKETS: Record<Bucket, string> = {
  unset: "",
  right: OLD_BUCKET,
  wrong: "other-files",
};

/**
 * The file server, the old bucket and STS as the model has them. While a call runs (`turn`), each
 * request it sends waits for the model's answer; an operator's requests are answered at once.
 */
export class World {
  /** Object key to version. */
  readonly bucket = new Map<string, number>();
  readonly disks = new Map<string, Disk>();
  /** Disk id to the folder it held. */
  readonly trash = new Map<string, string>();
  /** The last purge of each disk that names the state it is for, sent or answered. */
  readonly #purges = new Map<string, URL>();
  /** The disk whose create was refused last. */
  #refused: string | undefined;
  turn: Call | undefined;
  /** Which delete of old objects is lost, counted from here on. */
  failsAt: number | null = null;

  constructor(readonly namespace: string) {}

  copy(id: string): void {
    const disk = this.disks.get(id);
    if (disk?.phase !== "copying" || !disk.fresh) return;
    for (const [path, item] of disk.items)
      item.copied ||= this.#oldVersion(disk, path) === item.version;
    const open = [...disk.items].some(
      ([path, item]): boolean => !item.copied && !disk.edited.has(path),
    );
    if (!open) disk.phase = "complete";
  }

  edit(id: string, path: string, remove: boolean): void {
    const disk = this.disks.get(id);
    if (!disk || disk.phase === "listing") return;
    disk.seq += 1;
    disk.edited.add(path);
    if (remove) disk.files.delete(path);
    else disk.files.set(path, null);
  }

  async fetch(input: string, init: RequestInit = {}): Promise<Response> {
    const url = new URL(input);
    const method = init.method ?? "GET";
    // It ends old mounts and changes no file; that it may get lost is left out.
    if (url.pathname.endsWith("/revoke")) return Response.json({});
    const [, , , id = "", ...rest] = url.pathname.split("/");
    const route = rest.join("/");
    if (url.searchParams.has("if_seq")) this.#purges.set(id, url);
    const body =
      typeof init.body === "string" && route !== "file"
        ? (JSON.parse(init.body) as DiskBody)
        : {};

    const act = (net: Net): Response =>
      this.#fileSystem(method, id, route, url, body, net);
    // It only words the refusal of a create, so the model has no request for it.
    if (id === "" && url.searchParams.get("prefix") === this.#refused) {
      this.#refused = undefined;

      return act("ok");
    }
    const answer = await this.#ask(
      id === "" ? ["disks"] : this.#kind(method, route, body.import),
      act,
    );
    if (method === "PUT" && route === "" && answer.status === 409)
      this.#refused = id;

    return answer;
  }

  /** The network hands the last purge of a disk over once more. */
  async repeatPurge(id: string): Promise<void> {
    const url = this.#purges.get(id);
    if (url) this.#fileSystem("DELETE", id, "", url, {}, "ok");
  }

  /**
   * `S3Client.send` for the old bucket, whichever one the setting names. `keysTo` is the bucket the
   * client's keys reach. A cleanup's page is the next two objects in the order they were put there.
   */
  async s3(
    command: { constructor: { name: string }; input: S3Input },
    keysTo: string,
  ): Promise<object> {
    const { input } = command;
    const objects =
      input.Bucket === OLD_BUCKET ? this.bucket : new Map<string, number>();
    const reach = (): void => {
      if (keysTo !== input.Bucket) throw new Error("injected: not these keys");
    };
    if (command.constructor.name === "DeleteObjectsCommand") {
      const keys = input.Delete!.Objects.map(({ Key: key }) => key);
      const short = keys.map((key) => key.slice(this.namespace.length + 1));

      return await this.#ask(["delete", ...short], (net): object => {
        reach();
        const [gone, left] =
          net === "away" ? [keys.slice(0, 1), keys.slice(1)] : [keys, []];
        for (const key of gone) objects.delete(key);

        return {
          Errors: left.map((key) => ({ Key: key, Code: "AccessDenied" })),
        };
      });
    }
    if (!input.Delimiter)
      return await this.#ask(["list"], (): object => {
        reach();
        const seen = (input.ContinuationToken ?? "").split("\n");
        const left = [...objects.keys()].filter(
          (key) => key.startsWith(input.Prefix ?? "") && !seen.includes(key),
        );
        const page = left.slice(0, 2);

        return {
          Contents: page.map((key) => ({ Key: key })),
          ...(left.length > 2
            ? { NextContinuationToken: [...seen, ...page].join("\n") }
            : {}),
        };
      });
    // The media of other features lives there too, and is no workspace's.
    const page = (): object =>
      listObjectsPage([...objects.keys(), "media/a.png"], input);
    if (!this.turn || input.ContinuationToken) return page();

    return await this.#ask(["folders", bucketOf(input.Bucket)], page);
  }

  /** `STSClient.send`: keys for the one prefix the policy names, or for Convex's own role. */
  async sts(command: { input: { Policy?: string } }): Promise<object> {
    const [, bucket, prefix] =
      /arn:aws:s3:::([^/"]*)\/([^*"]+)\*/.exec(command.input.Policy ?? "") ??
      [];
    const keys = (): object => ({
      Credentials: {
        AccessKeyId: prefix ?? "role",
        SecretAccessKey: bucket ?? "role",
        SessionToken: "token",
        Expiration: new Date(Date.now() + 3_600_000),
      },
    });

    return prefix ? await this.#ask(["keys", bucketOf(bucket)], keys) : keys();
  }

  view(folderOf: (label: string) => string): DiskView[] {
    return [...this.disks.values()].map((disk): DiskView => {
      const folder = folderOf(disk.label);
      const full = (path: string): string =>
        folder ? `${folder}/${path}` : path;

      return {
        folder: folder,
        phase: disk.phase,
        source: disk.source,
        fresh: disk.fresh || disk.phase === "none",
        files: [...disk.files.keys()].map(full).sort(),
        copied: [...disk.items]
          .filter(([, item]): boolean => item.copied)
          .map(([path]): string => full(path))
          .sort(),
      };
    });
  }

  async #ask<T>(kind: string[], act: (net: Net) => T): Promise<T> {
    const call = this.turn;
    if (!call) return act("ok");
    const net = await new Promise<Net>((resolve): void => {
      call.waits = kind;
      call.answer = resolve;
      call.arrived?.();
    });
    if (net === "lost") throw new Error("injected: the request is lost");
    const answer = act(net);
    if (net === "late") throw new Error("injected: the answer is lost");

    return answer;
  }

  #fileSystem(
    method: string,
    id: string,
    route: string,
    url: URL,
    body: DiskBody,
    net: Net,
  ): Response {
    const purge = url.searchParams.has("purge");
    if (id === "") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const disks = [...this.disks].filter(([key]) => key.startsWith(prefix));

      return Response.json({
        disks: disks.map(([key]) => key),
        labels: Object.fromEntries(
          disks.flatMap(([key, { label }]) => (label ? [[key, label]] : [])),
        ),
        trash: Object.fromEntries(
          [...this.trash.keys()].map((key) => [key, 1]),
        ),
      });
    }
    if (method === "PUT" && route === "") return this.#create(id, body, net);
    if (method === "DELETE" && purge) this.trash.delete(id);
    const disk = this.disks.get(id);
    if (!disk) return refuse(404, "no such disk");
    const { searchParams: query } = url;
    if (query.has("if_seq") !== query.has("if_identity"))
      return refuse(400, "if_seq and if_identity go together");
    if (
      query.has("if_seq") &&
      (query.get("if_seq") !== String(disk.seq) ||
        query.get("if_identity") !== disk.identity)
    )
      return Response.json(
        { error: "the disk changed", code: "changed", head_seq: disk.seq },
        { status: 409 },
      );
    switch (`${method} ${route}`) {
      case "GET ":
        return Response.json(status(disk));
      case "DELETE ":
        this.disks.delete(id);
        if (!purge) this.trash.set(id, disk.label);

        return new Response(null, { status: 204 });
      case "PUT credentials":
        if (body.access_key_id !== `${this.namespace}/${disk.label}`)
          return refuse(403, "bucket: not this prefix's keys");
        disk.fresh = true;

        return Response.json({});
      case "GET files":
        if (disk.phase === "listing") return unlisted();

        return Response.json({
          files: [...disk.files.keys()].map((path) => ({
            name: path,
            path: `/${path}`,
            kind: "file",
            mode: 0o666,
            size: 1,
            mtime_ns: 0,
          })),
          next_cursor: null,
        });
      case "PUT file":
        if (disk.phase === "listing") return unlisted();
        this.edit(id, url.searchParams.get("path") ?? "", false);

        return Response.json({ size: 1 });
      case "POST import/verify":
        if (disk.phase !== "complete" || !disk.fresh)
          return refuse(409, "the import cannot be verified yet");

        return Response.json(this.#report(disk));
      case "POST import/delete-source":
        return this.#deleteSource(disk);
      default:
        throw new Error(`the fake file server has no ${method} /${route}`);
    }
  }

  #create(id: string, body: DiskBody, net: Net): Response {
    if (this.trash.has(id)) return refuse(409, "the disk is in the trash");
    const there = this.disks.get(id);
    const answer = (disk: Disk): Response => {
      this.disks.set(id, disk);

      return Response.json(status(disk), { status: there ? 200 : 201 });
    };
    const from = body.import;
    const label = body.label ?? there?.label ?? "";
    if (!from) return answer(there ?? emptyDisk(label, "none", "unset"));
    const store = new URL(from.store);
    if (!store.host) return refuse(400, "bucket: it has no name");
    const source = bucketOf(store.host);
    const prefix = `${this.namespace}/${label}`;
    if (`${store.pathname.slice(1)}/` !== prefix)
      return refuse(400, "bucket: not this disk's prefix");
    if (from.credentials?.access_key_id !== prefix)
      return refuse(403, "bucket: not this prefix's keys");
    if (there && (there.phase === "none" || there.source !== source))
      return refuse(409, "the disk has another source");
    if (there && there.phase !== "listing") {
      there.fresh = true;

      return answer(there);
    }
    if (net === "away") {
      this.disks.set(id, there ?? emptyDisk(label, "listing", source, from));

      return refuse(502, "bucket: it cannot be listed");
    }
    const disk = emptyDisk(label, "complete", source, from);
    for (const [key, version] of source === "right" ? this.bucket : []) {
      const path = key.slice(prefix.length);
      if (!key.startsWith(prefix) || hides(from.exclude_patterns, path))
        continue;
      disk.phase = "copying";
      disk.items.set(path, { version: version, copied: false });
      disk.files.set(path, version);
    }

    return answer(disk);
  }

  #deleteSource(disk: Disk): Response {
    if (this.failsAt !== null && this.failsAt-- === 0)
      throw new Error("injected: the request is lost");
    if (!disk.fresh) return refuse(409, "the bucket cannot be read");
    const report = this.#report(disk);
    if (!report.verified)
      return Response.json(
        { error: "the import does not verify", report: report },
        { status: 409 },
      );
    const copied = [...disk.items].filter(([, item]) => item.copied);
    for (const [path] of copied)
      this.bucket.delete(`${this.namespace}/${disk.label}${path}`);
    disk.deleting = true;

    return Response.json({ deleted: copied.length });
  }

  #kind(method: string, route: string, from?: ImportBody): string[] {
    if (route === "files" || route === "file") return ["file"];
    if (method === "GET" && route === "") return ["status"];
    if (method === "DELETE") return ["drop"];
    if (method !== "PUT" || route !== "") return [method, route];

    return from ? ["put", bucketOf(new URL(from.store).host)] : ["put"];
  }

  #oldVersion(disk: Disk, path: string): number | undefined {
    return disk.source === "right"
      ? this.bucket.get(`${this.namespace}/${disk.label}${path}`)
      : undefined;
  }

  #report(disk: Disk): { verified: boolean; [field: string]: unknown } {
    const bad = [...disk.items].filter(([path, item]): boolean => {
      const now = this.#oldVersion(disk, path);

      return (
        item.copied &&
        now !== item.version &&
        !(disk.deleting && now === undefined)
      );
    });

    return {
      verified: disk.phase === "complete" && bad.length === 0,
      files: disk.items.size,
      bytes: 0,
      matched: disk.items.size - bad.length,
      mismatched: bad.map(([key]) => ({ key: key, reason: "changed" })),
      mismatched_count: bad.length,
    };
  }
}

interface DiskBody {
  import?: ImportBody;
  label?: string;
  access_key_id?: string;
}

interface ImportBody {
  store: string;
  exclude_patterns?: string[];
  credentials?: { access_key_id?: string };
}

interface S3Input {
  Bucket?: string;
  Prefix?: string;
  Delimiter?: string;
  ContinuationToken?: string;
  Delete?: { Objects: { Key: string }[] };
}

/** What the setting named `bucket` is in the environment. */
export function bucketName(bucket: Bucket): string {
  return BUCKETS[bucket];
}

function bucketOf(name: string | undefined): Bucket {
  // Convex writes an unset name into its policy as text.
  if (!name || name === "undefined") return "unset";

  return name === OLD_BUCKET ? "right" : "wrong";
}

function emptyDisk(
  label: string,
  phase: Disk["phase"],
  source: Bucket,
  from?: ImportBody,
): Disk {
  return {
    label: label,
    identity: crypto.randomUUID(),
    seq: 0,
    phase: phase,
    source: source,
    store: from?.store ?? "",
    patterns: from?.exclude_patterns ?? [],
    fresh: true,
    deleting: false,
    items: new Map(),
    files: new Map(),
    edited: new Set(),
  };
}

// A pattern hides what is inside such a folder, not a file of that name.
function hides(patterns: string[] = [], path: string): boolean {
  return patterns.some((pattern): boolean => {
    const names = pattern.slice(0, -1).split("/");
    const parts = path.split("/");

    return (
      parts.length > names.length &&
      names.every(
        (name, at): boolean =>
          name === "*" || new RegExp(`^(?:${name})$`).test(parts[at]!),
      )
    );
  });
}

function refuse(code: number, error: string): Response {
  return Response.json({ error: error }, { status: code });
}

function status(disk: Disk): object {
  const copied = [...disk.items.values()].filter((item) => item.copied).length;

  return {
    head_seq: disk.seq,
    identity: disk.identity,
    bytes: 0,
    inodes: disk.files.size + 1,
    in_store: true,
    lease_holder: null,
    writers: 0,
    ...(disk.label ? { label: disk.label } : {}),
    ...(disk.phase === "none"
      ? {}
      : {
          import: {
            store: disk.store,
            region: null,
            endpoint: null,
            exclude_patterns: disk.patterns,
            credentials: disk.fresh ? "valid" : "expired",
            state: disk.phase,
            files: disk.items.size,
            bytes: 0,
            files_done: copied,
            bytes_done: 0,
            error_count: 0,
          },
        }),
  };
}

function unlisted(): Response {
  return Response.json(
    { error: "bucket: never listed", code: "listing" },
    { status: 503 },
  );
}
