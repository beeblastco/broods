// Git's smart HTTP protocol and the Git LFS batch API for one repo, opened by a repo token only.

import { GIT_ZERO_SHA } from "@broods/convex/model/gitRepos";
import type { FunctionReturnType } from "convex/server";
import {
  adminMutation,
  adminQuery,
  internal,
} from "../shared/convex/client.ts";
import { getHarnessPublicUrl } from "../shared/env.ts";
import { readCappedBody } from "../shared/http.ts";
import { logError } from "../shared/log.ts";
import {
  GIT_MAX_PUSH_BYTES,
  gitText,
  openRepo,
  repoDisk,
  spawnGit,
  writeRepo,
} from "./store.ts";
import { openGitToken } from "./tokens.ts";
import { deliverPushes } from "./webhooks.ts";

export const GIT_PROTOCOL_ROUTE =
  /^\/v1\/git\/([a-z0-9]{1,64})\/([A-Za-z0-9._-]{1,100})\.git\/(info\/refs|git-upload-pack|git-receive-pack|info\/lfs\/objects\/batch|info\/lfs\/objects\/[0-9a-f]{64}|info\/lfs\/locks\/verify)$/;
const SERVICES = ["git-upload-pack", "git-receive-pack"] as const;
// A fetch's request is its wants and haves: far below a push.
const UPLOAD_PACK_REQUEST_BYTES = 64 * 1024 * 1024;
const LFS_BATCH_BYTES = 1024 * 1024;
const LFS_CHUNK_BYTES = 32 * 1024 * 1024;
const LFS_ACTION_SECONDS = 3600;
const GIT_PROTOCOL_HEADER = /^[A-Za-z0-9=:._-]{1,100}$/;
const LFS_JSON = "application/vnd.git-lfs+json";
const REALM = { "www-authenticate": 'Basic realm="Broods git"' };

type Service = (typeof SERVICES)[number];

export type RepoView = NonNullable<
  FunctionReturnType<typeof internal.git.repos.get>
>;

interface LfsBatchRequest {
  operation?: string;
  objects?: Partial<LfsObject>[];
}

interface LfsObject {
  oid: string;
  size: number;
}

interface RefUpdate {
  ref: string;
  before: string;
  after: string;
}

/** Answers one git or Git LFS request for `/v1/git/{accountId}/{repo}.git/...`. */
export async function handleGitProtocol(request: Request): Promise<Response> {
  const [, accountId, name, action] =
    GIT_PROTOCOL_ROUTE.exec(new URL(request.url).pathname) ?? [];
  if (!accountId || !name || !action) return text(404, "Not found");
  const token = credential(request);
  if (!token) return text(401, "Authentication required", REALM);
  const claims = await openGitToken(token);
  if (!claims) return text(401, "Token is invalid or expired", REALM);
  const repo = await adminQuery(internal.git.repos.get, {
    accountId: accountId,
    repo: name,
  }).catch((): null => null);
  if (!repo || repo.repoId !== claims.repoId || repo.name !== name)
    return text(404, "Repository not found");
  const url = new URL(request.url);
  if (action === "info/refs") {
    const service = SERVICES.find(
      (known) => known === url.searchParams.get("service"),
    );
    if (!service) return text(403, "Only the smart HTTP protocol is served");
    if (service === "git-receive-pack" && !claims.write)
      return text(403, "This token can only read");
    if (request.method !== "GET") return text(405, "Method not allowed");

    return await advertise(repo, service, request);
  }
  if (action === "git-upload-pack" || action === "git-receive-pack") {
    if (request.method !== "POST") return text(405, "Method not allowed");
    if (action === "git-receive-pack") {
      if (!claims.write) return text(403, "This token can only read");

      return await receivePack(accountId, repo, request);
    }

    return await uploadPack(repo, request);
  }
  if (action === "info/lfs/objects/batch") {
    if (request.method !== "POST") return text(405, "Method not allowed");

    return await lfsBatch(repo, request, claims.write);
  }
  if (action.startsWith("info/lfs/objects/")) {
    const oid = action.slice("info/lfs/objects/".length);
    if (request.method === "GET") return await lfsDownload(repo, oid);
    if (request.method !== "PUT") return text(405, "Method not allowed");
    if (!claims.write) return text(403, "This token can only read");

    return await lfsUpload(repo, oid, request);
  }

  return text(404, "Not found");
}

/** Where a repo's objects sit on its disk, named by their SHA-256. */
export function lfsPath(oid: string): string {
  return `lfs/objects/${oid.slice(0, 2)}/${oid.slice(2, 4)}/${oid}`;
}

/** The base URL a git client reaches this deployment at. */
export function publicBase(request: Request): string {
  const configured = getHarnessPublicUrl();
  if (configured) return configured;
  const host = request.headers.get("x-forwarded-host");
  const proto = request.headers.get("x-forwarded-proto") ?? "https";

  return host ? `${proto}://${host}` : new URL(request.url).origin;
}

/** Queues a push for the repo's webhooks; a failed write is logged, the push stands. */
export async function recordPush(
  accountId: string,
  repo: RepoView,
  updates: RefUpdate[],
): Promise<void> {
  if (updates.length === 0) return;
  try {
    const queued = await adminMutation(internal.git.webhooks.recordPush, {
      accountId: accountId,
      repoId: repo.repoId,
      repoName: repo.name,
      updates: updates,
      pushedAt: Date.now(),
    });
    if (queued) deliverPushes(repo.repoId);
  } catch (err) {
    logError("Git push event was not recorded", {
      repoId: repo.repoId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Every ref and its object, for a before and after of a write. */
export async function refsOf(dir: string): Promise<Map<string, string>> {
  const listing = await gitText(dir, [
    "for-each-ref",
    "--format=%(objectname) %(refname)",
  ]);
  const refs = new Map<string, string>();
  for (const line of listing.split("\n")) {
    const space = line.indexOf(" ");
    if (space > 0) refs.set(line.slice(space + 1), line.slice(0, space));
  }

  return refs;
}

export function refUpdates(
  before: Map<string, string>,
  after: Map<string, string>,
): RefUpdate[] {
  const updates: RefUpdate[] = [];
  for (const ref of new Set([...before.keys(), ...after.keys()])) {
    const was = before.get(ref) ?? GIT_ZERO_SHA;
    const now = after.get(ref) ?? GIT_ZERO_SHA;
    if (was !== now) updates.push({ ref: ref, before: was, after: now });
  }

  return updates.sort((a, b) => a.ref.localeCompare(b.ref));
}

async function advertise(
  repo: RepoView,
  service: Service,
  request: Request,
): Promise<Response> {
  const env = protocolEnv(request);
  const v2 =
    service === "git-upload-pack" &&
    /(?:^|:)version=2(?::|$)/.test(env.GIT_PROTOCOL ?? "");
  const { dir, release } = await openRepo(repo);
  try {
    const refs = await gitText(
      dir,
      [service.slice(4), "--stateless-rpc", "--advertise-refs", "."],
      { env: env },
    );
    const header = v2 ? "" : `${pktLine(`# service=${service}\n`)}0000`;

    return new Response(header + refs, {
      headers: {
        "content-type": `application/x-${service}-advertisement`,
        "cache-control": "no-cache",
      },
    });
  } finally {
    release();
  }
}

function credential(request: Request): string | null {
  const header = request.headers.get("authorization") ?? "";
  if (/^bearer /i.test(header)) return header.slice(7).trim() || null;
  if (!/^basic /i.test(header)) return null;
  try {
    const decoded = atob(header.slice(6).trim());
    const colon = decoded.indexOf(":");

    return colon < 0 ? null : decoded.slice(colon + 1) || null;
  } catch {
    return null;
  }
}

async function lfsBatch(
  repo: RepoView,
  request: Request,
  write: boolean,
): Promise<Response> {
  const body = await readJson(request, LFS_BATCH_BYTES);
  const operation = body?.operation;
  const requested = body?.objects;
  if (
    (operation !== "download" && operation !== "upload") ||
    !Array.isArray(requested)
  )
    return lfsError(422, "Batch request needs an operation and objects");
  if (operation === "upload" && !write)
    return lfsError(403, "This token can only read");
  const base = `${publicBase(request)}${new URL(request.url).pathname.replace(/\/batch$/, "")}`;
  const auth = request.headers.get("authorization") ?? "";
  const disk = repoDisk(repo);
  const objects = await Promise.all(
    requested.map(async (entry) => {
      const oid = String(entry.oid ?? "");
      const size = Number(entry.size);
      if (
        !/^[0-9a-f]{64}$/.test(oid) ||
        !Number.isSafeInteger(size) ||
        size < 0
      )
        return {
          oid: oid,
          size: size,
          error: { code: 422, message: "Invalid oid or size" },
        };
      if (size > GIT_MAX_PUSH_BYTES)
        return {
          oid: oid,
          size: size,
          error: { code: 422, message: "Object is over the size limit" },
        };
      const stored = await disk.size(lfsPath(oid));
      const action = {
        href: `${base}/${oid}`,
        header: { Authorization: auth },
        expires_in: LFS_ACTION_SECONDS,
      };
      if (operation === "download")
        return stored === size
          ? {
              oid: oid,
              size: size,
              authenticated: true,
              actions: { download: action },
            }
          : {
              oid: oid,
              size: size,
              error: { code: 404, message: "Object does not exist" },
            };

      return stored === size
        ? { oid: oid, size: size, authenticated: true }
        : {
            oid: oid,
            size: size,
            authenticated: true,
            actions: { upload: action },
          };
    }),
  );

  return new Response(
    JSON.stringify({
      transfer: "basic",
      objects: objects,
      hash_algo: "sha256",
    }),
    { headers: { "content-type": LFS_JSON } },
  );
}

async function lfsDownload(repo: RepoView, oid: string): Promise<Response> {
  const stored = await repoDisk(repo).open(lfsPath(oid));
  if (!stored) return lfsError(404, "Object does not exist");

  return new Response(stored.body, {
    headers: {
      "content-type": "application/octet-stream",
      "content-length": stored.headers.get("content-length") ?? "",
    },
  });
}

function lfsError(status: number, message: string): Response {
  return new Response(JSON.stringify({ message: message }), {
    status: status,
    headers: { "content-type": LFS_JSON },
  });
}

// Streams to the disk in chunks, hashing as it goes; a body that is not its oid is deleted.
async function lfsUpload(
  repo: RepoView,
  oid: string,
  request: Request,
): Promise<Response> {
  const disk = repoDisk(repo);
  const path = lfsPath(oid);
  const hasher = new Bun.CryptoHasher("sha256");
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  let total = 0;
  let written = false;
  const flush = async (): Promise<void> => {
    const chunk = Buffer.concat(pending, pendingBytes);
    if (written) await disk.append(path, chunk);
    else await disk.write(path, chunk);
    written = true;
    pending = [];
    pendingBytes = 0;
  };
  for await (const chunk of request.body ?? new ReadableStream()) {
    total += chunk.byteLength;
    if (total > GIT_MAX_PUSH_BYTES) {
      if (written) await disk.unlink(path).catch((): boolean => false);

      return lfsError(413, "Object is over the size limit");
    }
    hasher.update(chunk);
    pending.push(chunk);
    pendingBytes += chunk.byteLength;
    if (pendingBytes >= LFS_CHUNK_BYTES) await flush();
  }
  await flush();
  if (hasher.digest("hex") !== oid) {
    await disk.unlink(path).catch((): boolean => false);

    return lfsError(422, "Body does not hash to its oid");
  }

  return new Response(null, { status: 200 });
}

function pktLine(line: string): string {
  return (new TextEncoder().encode(line).byteLength + 4)
    .toString(16)
    .padStart(4, "0")
    .concat(line);
}

function protocolEnv(request: Request): Record<string, string> {
  const protocol = request.headers.get("git-protocol") ?? "";

  return GIT_PROTOCOL_HEADER.test(protocol) ? { GIT_PROTOCOL: protocol } : {};
}

/** Feeds the request body to the process; false once it passes `maxBytes`. */
async function pump(
  request: Request,
  proc: ReturnType<typeof spawnGit>,
  maxBytes: number,
): Promise<boolean> {
  const raw = request.body ?? new ReadableStream<Uint8Array>();
  const body =
    request.headers.get("content-encoding") === "gzip"
      ? raw.pipeThrough(new DecompressionStream("gzip"))
      : raw;
  let total = 0;
  try {
    for await (const chunk of body) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        proc.kill();

        return false;
      }
      await proc.stdin.write(chunk);
      await proc.stdin.flush();
    }
  } finally {
    await Promise.resolve(proc.stdin.end()).catch((): void => {});
  }

  return true;
}

async function readJson(
  request: Request,
  maxBytes: number,
): Promise<LfsBatchRequest | null> {
  const body = await readCappedBody(
    new Response(request.body, { headers: request.headers }),
    maxBytes,
  );
  if (!body) return null;
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
}

async function receivePack(
  accountId: string,
  repo: RepoView,
  request: Request,
): Promise<Response> {
  let updates: RefUpdate[] = [];
  let refused = false;
  const output = await writeRepo(repo, async (dir): Promise<Uint8Array> => {
    const before = await refsOf(dir);
    const proc = spawnGit(dir, ["receive-pack", "--stateless-rpc", "."]);
    const stdout = new Response(proc.stdout).bytes();
    const stderr = new Response(proc.stderr).text();
    refused = !(await pump(request, proc, GIT_MAX_PUSH_BYTES));
    const [bytes, , code] = await Promise.all([stdout, stderr, proc.exited]);
    if (!refused && code === 0) updates = refUpdates(before, await refsOf(dir));

    return bytes;
  });
  if (refused) return text(413, "Push is over the size limit");
  await recordPush(accountId, repo, updates);

  return new Response(output, {
    headers: {
      "content-type": "application/x-git-receive-pack-result",
      "cache-control": "no-cache",
    },
  });
}

function text(
  status: number,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return new Response(`${message}\n`, {
    status: status,
    headers: { "content-type": "text/plain", ...headers },
  });
}

async function uploadPack(repo: RepoView, request: Request): Promise<Response> {
  const { dir, release } = await openRepo(repo);
  const proc = spawnGit(
    dir,
    ["upload-pack", "--stateless-rpc", "."],
    protocolEnv(request),
  );
  void proc.exited.finally(release);
  void new Response(proc.stderr).text();
  void pump(request, proc, UPLOAD_PACK_REQUEST_BYTES).catch((): void => {
    proc.kill();
  });

  return new Response(proc.stdout, {
    headers: {
      "content-type": "application/x-git-upload-pack-result",
      "cache-control": "no-cache",
    },
  });
}
