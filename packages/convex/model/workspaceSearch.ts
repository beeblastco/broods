// Workspace search: which files get indexed, how they split into chunks, and the operator's
// embedding model (an OpenAI-compatible `/embeddings` API), off unless configured.

import { ClientError } from "./clientError";

export const WORKSPACE_SEARCH_DIMENSIONS = 1536;
export const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
export const MAX_SEARCH_FILES = 10_000;
export const MAX_SEARCH_RESULTS = 100;
const CHUNK_CHARS = 1500;
const BINARY_PROBE_BYTES = 8 * 1024;
const EMBED_BATCH = 64;

export interface SearchChunk {
  line: number;
  text: string;
}

interface EmbeddingModel {
  url: string;
  model: string;
  apiKey?: string;
  dimensions?: number;
}

interface EmbeddingResponse {
  data: { index: number; embedding: number[] }[];
}

/** Splits text at line ends into chunks of about CHUNK_CHARS; `line` is each one's first line. */
export function chunkText(text: string): SearchChunk[] {
  const chunks: SearchChunk[] = [];
  let current = "";
  let start = 1;
  text.split("\n").forEach((line, index): void => {
    for (let at = 0; at === 0 || at < line.length; at += CHUNK_CHARS) {
      const part = line.slice(at, at + CHUNK_CHARS);
      if (current && current.length + part.length >= CHUNK_CHARS) {
        chunks.push({ line: start, text: current });
        current = "";
      }
      if (!current) start = index + 1;
      current = current ? `${current}\n${part}` : part;
    }
  });
  if (current) chunks.push({ line: start, text: current });

  return chunks.filter((chunk): boolean => chunk.text.trim().length > 0);
}

/** True when the operator set an embedding model, so vectors cost a model call. */
export function embeddingConfigured(): boolean {
  return embeddingModel() !== null;
}

/** One vector per text, zero-padded to WORKSPACE_SEARCH_DIMENSIONS. */
export async function embedTexts(texts: string[]): Promise<number[][]> {
  const model = embeddingModel();
  if (!model)
    throw new ClientError(
      "This deployment has no embedding model: its operator sets BROODS_EMBEDDING_URL and BROODS_EMBEDDING_MODEL",
      "conflict",
    );
  const vectors: number[][] = [];
  for (let at = 0; at < texts.length; at += EMBED_BATCH) {
    const batch = texts.slice(at, at + EMBED_BATCH);
    const response = await fetch(`${model.url}/embeddings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(model.apiKey ? { Authorization: `Bearer ${model.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: model.model,
        input: batch,
        ...(model.dimensions ? { dimensions: model.dimensions } : {}),
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok)
      throw new Error(
        `Embedding model answered ${response.status}: ${(await response.text()).slice(0, 200)}`,
      );
    const body = (await response.json()) as EmbeddingResponse;
    const ordered = [...body.data].sort((a, b): number => a.index - b.index);
    if (ordered.length !== batch.length)
      throw new Error(
        `Embedding model returned ${ordered.length} vectors for ${batch.length} texts`,
      );
    for (const entry of ordered) vectors.push(padded(entry.embedding));
  }

  return vectors;
}

/** Whether `path` sits in one of the indexed folders; "/" is the whole workspace. */
export function inSearchFolders(path: string, folders: string[]): boolean {
  return folders.some(
    (folder): boolean =>
      folder === "/" || path === folder || path.startsWith(`${folder}/`),
  );
}

/** Text as UTF-8, or null for a binary file (a NUL early on, as ripgrep, or invalid UTF-8). */
export function searchableText(bytes: Uint8Array): string | null {
  if (bytes.subarray(0, BINARY_PROBE_BYTES).includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      bytes,
    );
  } catch {
    return null;
  }
}

function embeddingModel(): EmbeddingModel | null {
  const url = process.env.BROODS_EMBEDDING_URL?.trim().replace(/\/+$/, "");
  const model = process.env.BROODS_EMBEDDING_MODEL?.trim();
  if (!url || !model) return null;
  const dimensions = Number(process.env.BROODS_EMBEDDING_DIMENSIONS);
  const apiKey = process.env.BROODS_EMBEDDING_API_KEY?.trim();

  return {
    url: url,
    model: model,
    ...(apiKey ? { apiKey: apiKey } : {}),
    ...(Number.isInteger(dimensions) && dimensions > 0
      ? { dimensions: dimensions }
      : {}),
  };
}

function padded(vector: number[]): number[] {
  if (vector.length > WORKSPACE_SEARCH_DIMENSIONS)
    throw new Error(
      `The embedding model returns ${vector.length} dimensions; the most is ${WORKSPACE_SEARCH_DIMENSIONS}: set BROODS_EMBEDDING_DIMENSIONS`,
    );

  return [
    ...vector,
    ...Array.from(
      { length: WORKSPACE_SEARCH_DIMENSIONS - vector.length },
      () => 0,
    ),
  ];
}
