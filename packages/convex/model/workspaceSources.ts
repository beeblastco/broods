// Pulls a workspace source's files: an HTTP file or tar archive, a GitHub repo at a ref, or a
// Hugging Face repo at a revision. Every URL a pull reaches, redirects included, passes the
// storage endpoint rule, and the bearer token never follows a redirect to another host.

import { ClientError } from "./clientError";
import { tarEntries } from "./tar";
import {
  assertStorageEndpoint,
  normalizeFilePath,
  type WorkspaceSource,
} from "./workspaceRules";

export const MAX_SOURCE_FILES = 10_000;
export const MAX_SOURCE_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_SOURCE_BYTES = 1024 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const GZIP_ARCHIVE = /\.(?:tar\.gz|tgz)$/i;
const TAR_ARCHIVE = /\.tar$/i;

export interface PulledFile {
  path: string;
  bytes: Uint8Array;
}

/** `unchanged` when the source answers the same `etag` as the last sync. */
export type SourcePull =
  | { unchanged: true }
  | { unchanged: false; etag?: string; files: AsyncIterable<PulledFile> };

interface HuggingFaceEntry {
  type: "file" | "directory";
  path: string;
  size?: number;
}

export async function pullSource(
  source: WorkspaceSource,
  token: string | undefined,
  etag: string | undefined,
): Promise<SourcePull> {
  const auth = token ? `Bearer ${token}` : undefined;
  switch (source.kind) {
    case "http":
      return await pullHttp(source.url, auth, etag);
    case "github":
      return await pullGitHub(source.repo, source.ref, auth, etag);
    case "huggingface":
      return await pullHuggingFace(source, auth, etag);
  }
}

async function* tarFiles(
  stream: ReadableStream<Uint8Array>,
  strip: number,
): AsyncGenerator<PulledFile> {
  for await (const entry of tarEntries(stream, MAX_SOURCE_FILE_BYTES)) {
    const path = entry.path
      .split("/")
      .filter((part) => part && part !== ".")
      .slice(strip)
      .join("/");
    if (path) yield { path: normalizeFilePath(path), bytes: entry.bytes };
  }
}

/** A fetch that checks every hop and keeps `auth` on the first host only. */
async function fetchChecked(
  url: string,
  headers: Record<string, string>,
  auth: string | undefined,
): Promise<Response> {
  let current = url;
  const host = new URL(url).host;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    assertStorageEndpoint(current, "A source URL");
    const response = await fetch(current, {
      redirect: "manual",
      headers: {
        ...headers,
        ...(auth && new URL(current).host === host
          ? { Authorization: auth }
          : {}),
      },
      signal: AbortSignal.timeout(300_000),
    });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok && response.status !== 304) {
      await response.body?.cancel();
      throw new ClientError(
        `${new URL(current).host} answered ${response.status} for the source`,
      );
    }

    return response;
  }
  throw new ClientError(
    `The source redirects more than ${MAX_REDIRECTS} times`,
  );
}

async function pullGitHub(
  repo: string,
  ref: string | undefined,
  auth: string | undefined,
  etag: string | undefined,
): Promise<SourcePull> {
  const api = process.env.GITHUB_API_URL ?? "https://api.github.com";
  const commit = await fetchChecked(
    `${api}/repos/${repo}/commits/${encodeURIComponent(ref ?? "HEAD")}`,
    { Accept: "application/vnd.github.sha" },
    auth,
  );
  const sha = (await commit.text()).trim();
  if (sha === etag) return { unchanged: true };
  const archive = await fetchChecked(
    `${api}/repos/${repo}/tarball/${sha}`,
    {},
    auth,
  );

  return {
    unchanged: false,
    etag: sha,
    files: tarFiles(gunzip(archive), 1),
  };
}

async function pullHttp(
  url: string,
  auth: string | undefined,
  etag: string | undefined,
): Promise<SourcePull> {
  const response = await fetchChecked(
    url,
    etag ? { "If-None-Match": etag } : {},
    auth,
  );
  if (response.status === 304) return { unchanged: true };
  const answered =
    response.headers.get("etag") ??
    response.headers.get("last-modified") ??
    undefined;
  const path = new URL(response.url || url).pathname;
  if (answered && answered === etag) {
    await response.body?.cancel();

    return { unchanged: true };
  }
  const files = GZIP_ARCHIVE.test(path)
    ? tarFiles(gunzip(response), 0)
    : TAR_ARCHIVE.test(path)
      ? tarFiles(body(response), 0)
      : oneFile(path.split("/").findLast(Boolean) ?? "index", response);

  return {
    unchanged: false,
    ...(answered ? { etag: answered } : {}),
    files: files,
  };
}

async function pullHuggingFace(
  source: Extract<WorkspaceSource, { kind: "huggingface" }>,
  auth: string | undefined,
  etag: string | undefined,
): Promise<SourcePull> {
  const hub = process.env.HF_ENDPOINT ?? "https://huggingface.co";
  const plural = `${source.repoType}s`;
  const revision = await fetchChecked(
    `${hub}/api/${plural}/${source.repo}/revision/${encodeURIComponent(source.ref ?? "main")}`,
    {},
    auth,
  );
  const { sha } = (await revision.json()) as { sha: string };
  if (sha === etag) return { unchanged: true };
  const tree = await fetchChecked(
    `${hub}/api/${plural}/${source.repo}/tree/${sha}?recursive=true`,
    {},
    auth,
  );
  const entries = ((await tree.json()) as HuggingFaceEntry[]).filter(
    (entry) => entry.type === "file",
  );
  const base = `${hub}/${source.repoType === "model" ? "" : `${plural}/`}${source.repo}/resolve/${sha}`;

  return {
    unchanged: false,
    etag: sha,
    files: (async function* (): AsyncGenerator<PulledFile> {
      for (const entry of entries.slice(0, MAX_SOURCE_FILES + 1)) {
        if ((entry.size ?? 0) > MAX_SOURCE_FILE_BYTES)
          throw new ClientError(
            `The source holds a file over ${MAX_SOURCE_FILE_BYTES} bytes: ${entry.path}`,
          );
        const file = await fetchChecked(
          `${base}/${entry.path.split("/").map(encodeURIComponent).join("/")}`,
          {},
          auth,
        );
        yield* oneFile(entry.path, file);
      }
    })(),
  };
}

function body(response: Response): ReadableStream<Uint8Array<ArrayBuffer>> {
  if (!response.body) throw new ClientError("The source sent no body");

  return response.body;
}

function gunzip(response: Response): ReadableStream<Uint8Array> {
  return body(response).pipeThrough(new DecompressionStream("gzip"));
}

async function* oneFile(
  path: string,
  response: Response,
): AsyncGenerator<PulledFile> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_SOURCE_FILE_BYTES)
    throw new ClientError(
      `The source holds a file over ${MAX_SOURCE_FILE_BYTES} bytes`,
    );
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > MAX_SOURCE_FILE_BYTES)
    throw new ClientError(
      `The source holds a file over ${MAX_SOURCE_FILE_BYTES} bytes`,
    );
  yield { path: normalizeFilePath(path), bytes: bytes };
}
