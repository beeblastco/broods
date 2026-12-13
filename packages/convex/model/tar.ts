// A streaming tar reader: regular files only, by the path a pax "x" or GNU "L" header gives,
// so an archive of any size is read one file at a time.

import { ClientError } from "./clientError";

const BLOCK = 512;

export interface TarEntry {
  path: string;
  bytes: Uint8Array;
}

export async function* tarEntries(
  stream: ReadableStream<Uint8Array>,
  maxFileBytes: number,
): AsyncGenerator<TarEntry> {
  const reader = new ByteReader(stream);
  let longName: string | undefined;
  for (;;) {
    const header = await reader.read(BLOCK);
    if (!header || header.every((byte) => byte === 0)) return;
    const size = parseInt(field(header, 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(header[156] ?? 0);
    if (size > maxFileBytes)
      throw new ClientError(
        `The archive holds a file over ${maxFileBytes} bytes`,
      );
    const body = await reader.read(size);
    if (!body) throw new ClientError("The archive ends early");
    await reader.read((BLOCK - (size % BLOCK)) % BLOCK);
    if (type === "L") longName = field(body, 0, body.length);
    else if (type === "x")
      longName = paxPath(field(body, 0, body.length)) ?? longName;
    else {
      const prefix = field(header, 345, 155);
      const name = field(header, 0, 100);
      if (["0", "\0", "7"].includes(type))
        yield {
          path: longName ?? (prefix ? `${prefix}/${name}` : name),
          bytes: body,
        };
      longName = undefined;
    }
  }
}

function field(bytes: Uint8Array, start: number, length: number): string {
  const raw = bytes.subarray(start, start + length);
  const end = raw.indexOf(0);

  return new TextDecoder().decode(end < 0 ? raw : raw.subarray(0, end));
}

function paxPath(content: string): string | undefined {
  return /(?:^|\n)\d+ path=([^\n]*)\n/.exec(content)?.[1];
}

// Exact reads off a stream whose chunks fall anywhere.
class ByteReader {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  #buffered: Uint8Array[] = [];
  #size = 0;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.#reader = stream.getReader();
  }

  /** `n` bytes, or null when the stream ends first. */
  async read(n: number): Promise<Uint8Array | null> {
    while (this.#size < n) {
      const { done, value } = await this.#reader.read();
      if (done) return null;
      this.#buffered.push(value);
      this.#size += value.byteLength;
    }
    const out = new Uint8Array(n);
    let at = 0;
    while (at < n) {
      const chunk = this.#buffered[0]!;
      const take = Math.min(chunk.byteLength, n - at);
      out.set(chunk.subarray(0, take), at);
      at += take;
      if (take === chunk.byteLength) this.#buffered.shift();
      else this.#buffered[0] = chunk.subarray(take);
    }
    this.#size -= n;

    return out;
  }
}
