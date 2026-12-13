// Repos as an account resource: create, list, fork and delete them, mint their tokens, read and
// commit without a clone, and the account's push webhooks. Git itself is in protocol.ts.

import {
  roleDenial,
  rolePrincipal,
} from "@broods/convex/model/apiAuthorization";
import { clientErrorResponse } from "@broods/convex/model/clientError";
import {
  GIT_DEFAULT_BRANCH,
  GIT_TOKEN_DEFAULT_TTL_SECONDS,
  GIT_TOKEN_MAX_TTL_SECONDS,
  GIT_ZERO_SHA,
  normalizeBranchName,
  normalizeRepoName,
} from "@broods/convex/model/gitRepos";
import { nonEmptyString, parseInput } from "@broods/convex/model/inputSchema";
import { z } from "zod/mini";
import { workspaceDiskLimits } from "../harness/plan-limits.ts";
import type { AuthContext } from "../shared/auth.ts";
import { encryptAccountBlob } from "../shared/convex/account-keys.ts";
import {
  adminMutation,
  adminQuery,
  internal,
} from "../shared/convex/client.ts";
import { booleanEnv } from "../shared/env.ts";
import {
  assertPublicHttpsUrl,
  errorResponse,
  jsonResponse,
  methodNotAllowed,
  readCappedBody,
} from "../shared/http.ts";
import { logError } from "../shared/log.ts";
import { callerAuth } from "../workspace-files.ts";
import {
  GIT_PROTOCOL_ROUTE,
  handleGitProtocol,
  lfsPath,
  publicBase,
  recordPush,
  refsOf,
  type RepoView,
} from "./protocol.ts";
import {
  createRepoDisk,
  destroyRepoDisk,
  forkRepoDisk,
  git,
  gitText,
  openRepo,
  repoDisk,
  spawnGit,
  writeRepo,
} from "./store.ts";
import { mintGitToken } from "./tokens.ts";

const REPOS_ROUTE =
  /^\/v1\/repos(?:\/([^/]+)(?:\/(fork|tokens|refs|tree|blob|log|compare|commits)(?:\/([^/]+))?)?)?$/;
const WEBHOOKS_ROUTE = /^\/v1\/git\/webhooks(?:\/([^/]+))?$/;
const COMMIT_MAX_FILES = 10_000;
const COMMIT_MAX_BYTES = 64 * 1024 * 1024;
// Base64 grows a body by a third; JSON keys and paths ride on top.
const COMMIT_BODY_BYTES = 96 * 1024 * 1024;
const JSON_BODY_BYTES = 1024 * 1024;
const LOG_DEFAULT_LIMIT = 50;
const LOG_MAX_LIMIT = 500;
const PATCH_MAX_BYTES = 1024 * 1024;
const LFS_POINTER_MAX_BYTES = 1024;
const PATH_MAX_BYTES = 4096;
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const REF_PATTERN = /^(?!-)[A-Za-z0-9._/@{}^~-]{1,256}$/;
const LFS_POINTER =
  /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([0-9a-f]{64})\nsize (\d+)\n/;
const PERSON = z.object({ name: nonEmptyString, email: nonEmptyString });

const CREATE_INPUT = z.object(
  { name: z.unknown(), defaultBranch: z.optional(z.unknown()) },
  { error: "Request body must be an object" },
);
const FORK_INPUT = z.object(
  { name: z.unknown(), ref: z.optional(nonEmptyString) },
  { error: "Request body must be an object" },
);
const TOKEN_INPUT = z.object(
  {
    name: z.optional(nonEmptyString),
    write: z.optional(z.boolean()),
    ttlSeconds: z.optional(z.number()),
  },
  { error: "Request body must be an object" },
);
const WEBHOOK_INPUT = z.object(
  { url: nonEmptyString, repos: z.optional(z.array(nonEmptyString)) },
  { error: "Request body must be an object" },
);
const COMMIT_INPUT = z.object(
  {
    branch: nonEmptyString,
    message: nonEmptyString,
    author: PERSON,
    committer: z.optional(PERSON),
    baseRef: z.optional(nonEmptyString),
    expectedHead: z.optional(z.string()),
    files: z.array(
      z.object({
        path: nonEmptyString,
        delete: z.optional(z.boolean()),
        content: z.optional(z.string()),
        encoding: z.optional(z.enum(["utf-8", "base64"])),
        mode: z.optional(z.enum(["100644", "100755", "120000"])),
      }),
    ),
  },
  { error: "Request body must be an object" },
);

type Caller = Extract<AuthContext, { kind: "account" | "role" }>;
type CommitInput = z.infer<typeof COMMIT_INPUT>;

interface RepoRequest {
  auth: Caller;
  repo: RepoView;
  request: Request;
  url: URL;
}

class GitApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly extra: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** Deletes every repo disk of an account being deleted, forks before what they fork. */
export async function destroyAccountRepoDisks(
  accountId: string,
): Promise<number> {
  const repos = await adminQuery(internal.git.repos.list, {
    accountId: accountId,
  });
  const byId = new Map(repos.map((repo) => [repo.repoId, repo]));
  const depth = (repo: RepoView): number =>
    repo.forkOf && byId.has(repo.forkOf)
      ? 1 + depth(byId.get(repo.forkOf) ?? repo)
      : 0;
  const ordered = [...repos].sort((a, b) => depth(b) - depth(a));
  for (const repo of ordered) await destroyRepoDisk(repo);

  return ordered.length;
}

export function routesToGit(pathname: string): boolean {
  return (
    GIT_PROTOCOL_ROUTE.test(pathname) ||
    REPOS_ROUTE.test(pathname) ||
    WEBHOOKS_ROUTE.test(pathname)
  );
}

/** Git over HTTP for a repo token, and the repo API for an account key or a role. */
export async function handleGitRequest(request: Request): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (!GIT_PROTOCOL_ROUTE.test(pathname)) return await handleRepoApi(request);
  try {
    return await handleGitProtocol(request);
  } catch (err) {
    logError("Git request failed", {
      path: pathname,
      error: err instanceof Error ? err.message : String(err),
    });

    return new Response("Git request failed\n", { status: 502 });
  }
}

/** `/v1/repos/...` and `/v1/git/webhooks/...`, for an account key or a role. */
async function handleRepoApi(request: Request): Promise<Response> {
  const url = new URL(request.url);
  try {
    const auth = await callerAuth(request);
    if (auth instanceof Response) return auth;
    const webhook = WEBHOOKS_ROUTE.exec(url.pathname);
    if (webhook) return await webhooks(auth, request, webhook[1]);
    const [, rawRepo, sub, item] = REPOS_ROUTE.exec(url.pathname) ?? [];
    if (!rawRepo) {
      const denial = refusal(auth, request.method, undefined);
      if (denial) return denial;
      if (request.method === "GET")
        return jsonResponse(200, {
          repos: (
            await adminQuery(internal.git.repos.list, {
              accountId: auth.account.accountId,
            })
          ).map((repo) => withRemote(repo, auth, request)),
        });
      if (request.method === "POST") return await createRepo(auth, request);

      return methodNotAllowed(["GET", "POST"]);
    }
    const repo = await adminQuery(internal.git.repos.get, {
      accountId: auth.account.accountId,
      repo: decodeURIComponent(rawRepo),
    });
    if (!repo) return errorResponse(404, "Repo not found");
    const write = request.method !== "GET" && request.method !== "HEAD";
    const denial = refusal(
      auth,
      sub === "tokens" && request.method === "GET" ? "GET" : request.method,
      repo.repoId,
    );
    if (denial) return denial;
    const context = { auth: auth, repo: repo, request: request, url: url };
    switch (sub) {
      case undefined:
        if (request.method === "GET")
          return jsonResponse(200, withRemote(repo, auth, request));
        if (request.method === "DELETE") return await deleteRepo(context);

        return methodNotAllowed(["GET", "DELETE"]);
      case "fork":
        return request.method === "POST"
          ? await forkRepo(context)
          : methodNotAllowed(["POST"]);
      case "tokens":
        return await tokens(context, item);
      case "commits":
        return request.method === "POST"
          ? await commit(context)
          : methodNotAllowed(["POST"]);
    }
    if (write) return methodNotAllowed(["GET"]);
    if (sub === "refs") return await refs(context);
    if (sub === "tree") return await tree(context);
    if (sub === "blob") return await blob(context);
    if (sub === "log") return await log(context);
    if (sub === "compare") return await compare(context);

    return errorResponse(404, "Not found");
  } catch (err) {
    if (err instanceof GitApiError)
      return jsonResponse(err.status, {
        error: {
          message: err.message,
          type: err.status === 409 ? "conflict" : "invalid_request_error",
          code: err.code,
          ...err.extra,
        },
      });
    const client = clientErrorResponse(err);
    if (client) return client;
    logError("Repo request failed", {
      path: url.pathname,
      error: err instanceof Error ? err.message : String(err),
    });

    return errorResponse(502, "Repo request failed");
  }
}

function actorOf(auth: Caller): {
  kind: "apiAccountSecret" | "role";
  id?: string;
} {
  return auth.kind === "role"
    ? { kind: "role", id: auth.role.roleId }
    : { kind: "apiAccountSecret" };
}

async function blob({ repo, url }: RepoRequest): Promise<Response> {
  const path = requiredPath(url.searchParams.get("path"));
  const { dir, release } = await openRepo(repo);
  let streaming = false;
  try {
    const sha = await resolveCommit(dir, url.searchParams.get("ref"), repo);
    const object = `${sha}:${path}`;
    const type = await git(dir, ["cat-file", "-t", object]);
    if (type.code !== 0 || decode(type.stdout).trim() !== "blob")
      throw new GitApiError(404, "path_not_found", `No file at ${path}`);
    const size = Number(
      (await gitText(dir, ["cat-file", "-s", object])).trim(),
    );
    if (
      url.searchParams.get("lfs") === "resolve" &&
      size <= LFS_POINTER_MAX_BYTES
    ) {
      const pointer = LFS_POINTER.exec(
        await gitText(dir, ["cat-file", "blob", object]),
      );
      const stored = pointer
        ? await repoDisk(repo).open(lfsPath(pointer[1] ?? ""))
        : null;
      if (stored)
        return new Response(stored.body, {
          headers: {
            "content-type": "application/octet-stream",
            "x-git-lfs": "resolved",
          },
        });
    }
    const proc = spawnGit(dir, ["cat-file", "blob", object]);
    void proc.stdin.end();
    void new Response(proc.stderr).text();
    void proc.exited.finally(release);
    streaming = true;

    return new Response(proc.stdout, {
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(size),
      },
    });
  } finally {
    if (!streaming) release();
  }
}

// One commit from file writes and deletes on a branch, with no clone. Deletes apply first.
async function commit({ auth, repo, request }: RepoRequest): Promise<Response> {
  const body = await readCappedBody(
    new Response(request.body, { headers: request.headers }),
    COMMIT_BODY_BYTES,
  );
  if (!body)
    throw new GitApiError(413, "payload_too_large", "Commit is over 64 MiB");
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    throw new GitApiError(400, "bad_request", "Request body is not JSON");
  }
  const input = parseInput(COMMIT_INPUT, parsed, "");
  const branch = normalizeBranchName(input.branch, "branch");
  const files = commitFiles(input);
  const now = Math.floor(Date.now() / 1000);
  const result = await writeRepo(repo, async (dir) => {
    const ref = `refs/heads/${branch}`;
    const head = await revParse(dir, ref);
    if (
      input.expectedHead !== undefined &&
      input.expectedHead !== (head ?? GIT_ZERO_SHA)
    )
      throw new GitApiError(
        409,
        "head_mismatch",
        `${branch} is not at the expected head`,
        {
          currentHead: head ?? GIT_ZERO_SHA,
        },
      );
    let parent = head;
    if (!parent && input.baseRef !== undefined) {
      parent = await revParse(dir, `${checkedRef(input.baseRef)}^{commit}`);
      if (!parent)
        throw new GitApiError(
          422,
          "base_ref_not_found",
          `No ref ${input.baseRef}`,
        );
    }
    if (!parent && (await refsOf(dir)).size > 0)
      throw new GitApiError(
        422,
        "branch_not_found",
        `No branch ${branch}; name a baseRef to start it from`,
      );
    await checkPaths(dir, parent, files);
    const scratch = `refs/broods/commit-${crypto.randomUUID()}`;
    const committer = input.committer ?? input.author;
    const stream = fastImport(scratch, input, committer, parent, files, now);
    const imported = await git(
      dir,
      ["fast-import", "--quiet", "--done", "--date-format=raw"],
      {
        stdin: stream,
      },
    );
    if (imported.code !== 0)
      throw new Error(`fast-import failed: ${imported.stderr.trim()}`);
    const created = await revParse(dir, scratch);
    await gitText(dir, ["update-ref", "-d", scratch]);
    if (!created) throw new Error("fast-import made no commit");
    await gitText(dir, ["update-ref", ref, created, head ?? GIT_ZERO_SHA]);

    return { commit: created, parent: parent, branch: branch, head: head };
  });
  await recordPush(auth.account.accountId, repo, [
    {
      ref: `refs/heads/${branch}`,
      before: result.head ?? GIT_ZERO_SHA,
      after: result.commit,
    },
  ]);

  return jsonResponse(201, {
    commit: result.commit,
    parent: result.parent,
    branch: result.branch,
  });
}

function commitFiles(input: CommitInput): {
  deletes: string[];
  writes: { path: string; mode: string; content: Uint8Array }[];
} {
  if (input.files.length > COMMIT_MAX_FILES)
    throw new GitApiError(
      413,
      "payload_too_large",
      `At most ${COMMIT_MAX_FILES} files a commit`,
    );
  const seen = new Set<string>();
  const deletes: string[] = [];
  const writes: { path: string; mode: string; content: Uint8Array }[] = [];
  let bytes = 0;
  for (const file of input.files) {
    const path = requiredPath(file.path);
    if (seen.has(path))
      throw new GitApiError(400, "bad_request", `${path} is named twice`);
    seen.add(path);
    if (file.delete === true) {
      deletes.push(path);
      continue;
    }
    if (file.content === undefined)
      throw new GitApiError(
        400,
        "bad_request",
        `${path} needs content or delete`,
      );
    const content =
      file.encoding === "base64"
        ? new Uint8Array(Buffer.from(file.content, "base64"))
        : new TextEncoder().encode(file.content);
    bytes += content.byteLength;
    if (bytes > COMMIT_MAX_BYTES)
      throw new GitApiError(413, "payload_too_large", "Commit is over 64 MiB");
    writes.push({ path: path, mode: file.mode ?? "100644", content: content });
  }

  return { deletes: deletes, writes: writes };
}

// A write may not land under a file or on a folder; a delete must name a file.
async function checkPaths(
  dir: string,
  parent: string | null,
  files: ReturnType<typeof commitFiles>,
): Promise<void> {
  const written = new Set(files.writes.map((file) => file.path));
  const deleted = new Set(files.deletes);
  const prefixes = new Set<string>();
  for (const file of files.writes) {
    const parts = file.path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const prefix = parts.slice(0, i).join("/");
      if (written.has(prefix))
        throw new GitApiError(
          422,
          "path_conflict",
          `${file.path} sits under the file ${prefix}`,
        );
      prefixes.add(prefix);
    }
  }
  if (!parent) {
    if (files.deletes.length > 0)
      throw new GitApiError(
        422,
        "path_not_found",
        `No file at ${files.deletes[0]}`,
      );

    return;
  }
  const asked = [...new Set([...prefixes, ...written, ...deleted])];
  const types = await objectTypes(dir, parent, asked);
  for (const path of files.deletes)
    if (types.get(path) !== "blob")
      throw new GitApiError(422, "path_not_found", `No file at ${path}`);
  for (const prefix of prefixes)
    if (types.get(prefix) === "blob" && !deleted.has(prefix))
      throw new GitApiError(422, "path_conflict", `${prefix} is a file`);
  for (const path of written)
    if (types.get(path) === "tree")
      throw new GitApiError(422, "path_conflict", `${path} is a folder`);
}

function checkedRef(ref: string): string {
  if (!REF_PATTERN.test(ref) || ref.includes(".."))
    throw new GitApiError(400, "bad_request", `${ref} is not a ref`);

  return ref;
}

async function compare({ repo, url }: RepoRequest): Promise<Response> {
  const { dir, release } = await openRepo(repo);
  try {
    const base = await resolveCommit(dir, url.searchParams.get("base"), repo);
    const head = await resolveCommit(dir, url.searchParams.get("head"), repo);
    const mergeBase = await git(dir, ["merge-base", base, head]);
    const from = mergeBase.code === 0 ? decode(mergeBase.stdout).trim() : null;
    const [behind, ahead] = (
      await gitText(dir, [
        "rev-list",
        "--left-right",
        "--count",
        `${base}...${head}`,
      ])
    )
      .trim()
      .split(/\s+/)
      .map(Number);
    const status = await gitText(dir, [
      "diff",
      "--name-status",
      "-z",
      "--no-renames",
      from ?? EMPTY_TREE,
      head,
    ]);
    const fields = status.split("\0").filter(Boolean);
    const files: { path: string; status: string }[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2)
      files.push({ status: fields[i] ?? "", path: fields[i + 1] ?? "" });
    let patch: { text: string; truncated: boolean } | undefined;
    if (url.searchParams.get("patch") === "1") {
      const diff = await git(dir, [
        "diff",
        "--no-color",
        "--no-ext-diff",
        from ?? EMPTY_TREE,
        head,
      ]);
      patch = {
        text: decode(diff.stdout.slice(0, PATCH_MAX_BYTES)),
        truncated: diff.stdout.byteLength > PATCH_MAX_BYTES,
      };
    }

    return jsonResponse(200, {
      base: base,
      head: head,
      mergeBase: from,
      ahead: ahead ?? 0,
      behind: behind ?? 0,
      files: files,
      ...(patch ? { patch: patch.text, patchTruncated: patch.truncated } : {}),
    });
  } finally {
    release();
  }
}

async function createRepo(auth: Caller, request: Request): Promise<Response> {
  const input = parseInput(CREATE_INPUT, await jsonBody(request), "");
  const name = normalizeRepoName(input.name);
  const defaultBranch =
    input.defaultBranch === undefined
      ? GIT_DEFAULT_BRANCH
      : normalizeBranchName(input.defaultBranch, "defaultBranch");
  const disk = { diskId: newDiskId() };
  const created = await adminMutation(internal.git.repos.create, {
    accountId: auth.account.accountId,
    name: name,
    defaultBranch: defaultBranch,
    diskId: disk.diskId,
    now: Date.now(),
    actor: actorOf(auth),
  });
  try {
    await createRepoDisk(
      disk,
      defaultBranch,
      await workspaceDiskLimits(auth.account.accountId),
    );
  } catch (err) {
    await adminMutation(internal.git.repos.remove, {
      accountId: auth.account.accountId,
      repoId: created.repoId,
      actor: actorOf(auth),
    }).catch((): boolean => false);
    throw err;
  }

  return jsonResponse(201, withRemote(created, auth, request));
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

// `cascade` deletes forks first, deepest first; without it a repo with forks is refused.
async function deleteRepo({ auth, repo, url }: RepoRequest): Promise<Response> {
  const forks = await forksUnder(repo);
  if (forks.length > 0 && url.searchParams.get("cascade") !== "1")
    throw new GitApiError(409, "has_forks", `Repo ${repo.name} has forks`, {
      forks: forks.map((fork) => ({ repoId: fork.repoId, name: fork.name })),
    });
  for (const target of [...forks.reverse(), repo]) {
    await adminMutation(internal.git.repos.remove, {
      accountId: auth.account.accountId,
      repoId: target.repoId,
      actor: actorOf(auth),
    });
    await destroyRepoDisk(target);
  }

  return jsonResponse(200, {
    deleted: [repo.repoId, ...forks.map((fork) => fork.repoId)],
  });
}

function fastImport(
  ref: string,
  input: CommitInput,
  committer: { name: string; email: string },
  parent: string | null,
  files: ReturnType<typeof commitFiles>,
  now: number,
): Uint8Array {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  const line = (text: string): void => {
    parts.push(encoder.encode(`${text}\n`));
  };
  const data = (bytes: Uint8Array): void => {
    line(`data ${bytes.byteLength}`);
    parts.push(bytes);
    line("");
  };
  line(`commit ${ref}`);
  line(`author ${person(input.author)} ${now} +0000`);
  line(`committer ${person(committer)} ${now} +0000`);
  data(encoder.encode(input.message));
  if (parent) line(`from ${parent}`);
  for (const path of files.deletes) line(`D ${path}`);
  for (const file of files.writes) {
    line(`M ${file.mode} inline ${file.path}`);
    data(file.content);
  }
  line("done");

  return Buffer.concat(parts);
}

async function forkRepo({
  auth,
  repo,
  request,
}: RepoRequest): Promise<Response> {
  const input = parseInput(FORK_INPUT, await jsonBody(request), "");
  const name = normalizeRepoName(input.name);
  let head: { branch: string; sha: string } | null = null;
  if (input.ref !== undefined) {
    const { dir, release } = await openRepo(repo);
    try {
      head = {
        branch: repo.defaultBranch,
        sha: await resolveCommit(dir, input.ref, repo),
      };
    } finally {
      release();
    }
  }
  const disk = { diskId: newDiskId() };
  const created = await adminMutation(internal.git.repos.create, {
    accountId: auth.account.accountId,
    name: name,
    defaultBranch: repo.defaultBranch,
    diskId: disk.diskId,
    forkOf: repo.repoId,
    now: Date.now(),
    actor: actorOf(auth),
  });
  try {
    await forkRepoDisk(repo, disk, head);
  } catch (err) {
    await adminMutation(internal.git.repos.remove, {
      accountId: auth.account.accountId,
      repoId: created.repoId,
      actor: actorOf(auth),
    }).catch((): boolean => false);
    throw err;
  }

  return jsonResponse(201, withRemote(created, auth, request));
}

/** Every fork under the repo, parents before their own forks. */
async function forksUnder(repo: RepoView): Promise<RepoView[]> {
  const found: RepoView[] = [];
  for (const fork of await adminQuery(internal.git.repos.forks, {
    repoId: repo.repoId,
  })) {
    found.push(fork, ...(await forksUnder(fork)));
  }

  return found;
}

async function jsonBody(request: Request): Promise<unknown> {
  const body = await readCappedBody(
    new Response(request.body, { headers: request.headers }),
    JSON_BODY_BYTES,
  );
  if (!body)
    throw new GitApiError(
      413,
      "payload_too_large",
      "Request body is too large",
    );
  try {
    return body.byteLength === 0 ? {} : JSON.parse(body.toString("utf8"));
  } catch {
    throw new GitApiError(400, "bad_request", "Request body is not JSON");
  }
}

async function log({ repo, url }: RepoRequest): Promise<Response> {
  const limit = Math.min(
    Math.max(1, Number(url.searchParams.get("limit")) || LOG_DEFAULT_LIMIT),
    LOG_MAX_LIMIT,
  );
  const rawPath = url.searchParams.get("path");
  const path = rawPath ? requiredPath(rawPath) : null;
  const { dir, release } = await openRepo(repo);
  try {
    const cursor = /^([0-9a-f]{40,64})\.(\d+)$/.exec(
      url.searchParams.get("cursor") ?? "",
    );
    const start =
      cursor?.[1] ??
      (await resolveCommit(dir, url.searchParams.get("ref"), repo));
    const skip = Number(cursor?.[2] ?? 0);
    const listing = await gitText(dir, [
      "log",
      "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%cn%x1f%ce%x1f%cI%x1f%B%x1e",
      `--skip=${skip}`,
      `--max-count=${limit + 1}`,
      start,
      "--",
      ...(path ? [path] : []),
    ]);
    const commits = listing
      .split("\x1e")
      .map((record) => record.replace(/^\n/, ""))
      .filter(Boolean)
      .map((record) => {
        const [sha, parents, an, ae, ad, cn, ce, cd, message] =
          record.split("\x1f");

        return {
          sha: sha ?? "",
          parents: (parents ?? "").split(" ").filter(Boolean),
          author: { name: an ?? "", email: ae ?? "", date: ad ?? "" },
          committer: { name: cn ?? "", email: ce ?? "", date: cd ?? "" },
          message: (message ?? "").replace(/\n+$/, ""),
        };
      });

    return jsonResponse(200, {
      commits: commits.slice(0, limit),
      nextCursor: commits.length > limit ? `${start}.${skip + limit}` : null,
    });
  } finally {
    release();
  }
}

function newDiskId(): string {
  return `git-${crypto.randomUUID().replaceAll("-", "")}`;
}

async function objectTypes(
  dir: string,
  commit: string,
  paths: readonly string[],
): Promise<Map<string, string>> {
  const types = new Map<string, string>();
  if (paths.length === 0) return types;
  const output = await gitText(
    dir,
    ["cat-file", "--batch-check=%(objecttype)"],
    {
      stdin: `${paths.map((path) => `${commit}:${path}`).join("\n")}\n`,
    },
  );
  const lines = output.split("\n");
  paths.forEach((path, index) => {
    const type = lines[index]?.trim() ?? "";
    if (!type.endsWith("missing")) types.set(path, type);
  });

  return types;
}

function person(who: { name: string; email: string }): string {
  if (/[<>\n]/.test(who.name) || /[<>\n]/.test(who.email))
    throw new GitApiError(
      400,
      "bad_request",
      "A name or email may not hold <, > or a newline",
    );

  return `${who.name} <${who.email}>`;
}

async function refs({ repo }: RepoRequest): Promise<Response> {
  const { dir, release } = await openRepo(repo);
  try {
    const head = await git(dir, ["symbolic-ref", "-q", "HEAD"]);

    return jsonResponse(200, {
      head: head.code === 0 ? decode(head.stdout).trim() : null,
      refs: [...(await refsOf(dir))].map(([name, sha]) => ({
        name: name,
        sha: sha,
      })),
    });
  } finally {
    release();
  }
}

function refusal(
  auth: Caller,
  method: string,
  repoId: string | undefined,
): Response | null {
  if (auth.kind !== "role") return null;
  const denial = roleDenial(
    rolePrincipal(auth.role),
    method === "HEAD" ? "GET" : method,
    {
      type: "workspaces",
      ...(repoId ? { id: repoId } : {}),
    },
  );

  return denial ? errorResponse(403, denial) : null;
}

function requiredPath(value: unknown): string {
  if (typeof value !== "string" || value === "")
    throw new GitApiError(400, "bad_request", "path is required");
  const parts = value.split("/");
  if (
    new TextEncoder().encode(value).byteLength > PATH_MAX_BYTES ||
    /[\0\n\r]/.test(value) ||
    value.startsWith('"') ||
    parts.some(
      (part) =>
        part === "" ||
        part === "." ||
        part === ".." ||
        part.toLowerCase() === ".git",
    )
  )
    throw new GitApiError(
      400,
      "bad_request",
      `${value} is not a path inside the repo`,
    );

  return value;
}

async function resolveCommit(
  dir: string,
  ref: string | null,
  repo: RepoView,
): Promise<string> {
  const name =
    ref === null || ref === ""
      ? `refs/heads/${repo.defaultBranch}`
      : checkedRef(ref);
  const sha = await revParse(dir, `${name}^{commit}`);
  if (!sha) throw new GitApiError(404, "not_found", `No ref ${name}`);

  return sha;
}

async function revParse(dir: string, rev: string): Promise<string | null> {
  const result = await git(dir, [
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    rev,
  ]);

  return result.code === 0 ? decode(result.stdout).trim() : null;
}

async function tokens(
  { auth, repo, request }: RepoRequest,
  tokenId: string | undefined,
): Promise<Response> {
  const keys = { accountId: auth.account.accountId, repoId: repo.repoId };
  if (tokenId) {
    if (request.method !== "DELETE") return methodNotAllowed(["DELETE"]);
    const revoked = await adminMutation(internal.git.repos.revokeToken, {
      ...keys,
      tokenId: decodeURIComponent(tokenId),
      now: Date.now(),
      actor: actorOf(auth),
    });

    return revoked
      ? jsonResponse(200, revoked)
      : errorResponse(404, "Token not found");
  }
  if (request.method === "GET")
    return jsonResponse(200, {
      tokens: await adminQuery(internal.git.repos.listTokens, {
        repoId: repo.repoId,
        now: Date.now(),
      }),
    });
  if (request.method !== "POST") return methodNotAllowed(["GET", "POST"]);
  const input = parseInput(TOKEN_INPUT, await jsonBody(request), "");
  const ttlSeconds = Math.min(
    Math.max(1, Math.floor(input.ttlSeconds ?? GIT_TOKEN_DEFAULT_TTL_SECONDS)),
    GIT_TOKEN_MAX_TTL_SECONDS,
  );
  const now = Date.now();
  const sub = `gt-${crypto.randomUUID()}`;
  const exp = Math.floor(now / 1000) + ttlSeconds;
  const write = input.write === true;
  const row = await adminMutation(internal.git.repos.createToken, {
    ...keys,
    name: input.name ?? sub,
    sub: sub,
    write: write,
    expiresAt: exp * 1000,
    now: now,
    actor: actorOf(auth),
  });

  return jsonResponse(201, {
    ...row,
    token: mintGitToken({
      sub: sub,
      repoId: repo.repoId,
      write: write,
      exp: exp,
    }),
    username: "broods",
    remoteUrl: withRemote(repo, auth, request).remoteUrl,
  });
}

async function tree({ repo, url }: RepoRequest): Promise<Response> {
  const rawPath = url.searchParams.get("path");
  const path = rawPath ? requiredPath(rawPath.replace(/\/+$/, "")) : "";
  const { dir, release } = await openRepo(repo);
  try {
    const commitSha = await resolveCommit(
      dir,
      url.searchParams.get("ref"),
      repo,
    );
    const listing = await git(dir, [
      "ls-tree",
      "-l",
      "-z",
      path ? `${commitSha}:${path}` : commitSha,
    ]);
    if (listing.code !== 0)
      throw new GitApiError(404, "path_not_found", `No folder at ${path}`);
    const entries = decode(listing.stdout)
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        const tab = entry.indexOf("\t");
        const [mode, type, sha, size] = entry.slice(0, tab).split(/\s+/);
        const name = entry.slice(tab + 1);

        return {
          name: name,
          path: path ? `${path}/${name}` : name,
          type: type ?? "",
          mode: mode ?? "",
          sha: sha ?? "",
          ...(size && size !== "-" ? { size: Number(size) } : {}),
        };
      });

    return jsonResponse(200, {
      commit: commitSha,
      path: path,
      entries: entries,
    });
  } finally {
    release();
  }
}

async function webhooks(
  auth: Caller,
  request: Request,
  webhookId: string | undefined,
): Promise<Response> {
  const denial = refusal(auth, request.method, undefined);
  if (denial) return denial;
  const accountId = auth.account.accountId;
  if (webhookId) {
    if (request.method !== "DELETE") return methodNotAllowed(["DELETE"]);
    const removed = await adminMutation(internal.git.webhooks.removeWebhook, {
      accountId: accountId,
      webhookId: decodeURIComponent(webhookId),
      actor: actorOf(auth),
    });

    return removed
      ? jsonResponse(200, { deleted: true })
      : errorResponse(404, "Webhook not found");
  }
  if (request.method === "GET")
    return jsonResponse(200, {
      webhooks: await adminQuery(internal.git.webhooks.listWebhooks, {
        accountId: accountId,
      }),
    });
  if (request.method !== "POST") return methodNotAllowed(["GET", "POST"]);
  const input = parseInput(WEBHOOK_INPUT, await jsonBody(request), "");
  if (!booleanEnv("ALLOW_PRIVATE_WEBHOOK_URLS"))
    assertPublicHttpsUrl(input.url, "url");
  const repoIds: string[] = [];
  for (const needle of input.repos ?? []) {
    const repo = await adminQuery(internal.git.repos.get, {
      accountId: accountId,
      repo: needle,
    });
    if (!repo) return errorResponse(404, `Repo ${needle} not found`);
    repoIds.push(repo.repoId);
  }
  const secret = `whsec_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
  const sealed = await encryptAccountBlob(
    accountId,
    "gitWebhooks:encryptedSecret",
    {
      secret: secret,
    },
  );
  const created = await adminMutation(internal.git.webhooks.createWebhook, {
    accountId: accountId,
    url: input.url,
    ...(input.repos ? { repoIds: repoIds } : {}),
    encryptedSecret: sealed.ciphertext,
    secretIv: sealed.iv,
    secretTag: sealed.tag,
    now: Date.now(),
    actor: actorOf(auth),
  });

  return jsonResponse(201, { ...created, secret: secret });
}

function withRemote(
  repo: RepoView,
  auth: Caller,
  request: Request,
): RepoView & { remoteUrl: string } {
  return {
    ...repo,
    remoteUrl: `${publicBase(request)}/v1/git/${auth.account.accountId}/${repo.name}.git`,
  };
}
