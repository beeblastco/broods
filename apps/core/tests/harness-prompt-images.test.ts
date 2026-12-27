import { describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { deflateSync, crc32 } from "node:zlib";
import type { ModelMessage } from "ai";
import { shrinkPromptImages } from "../src/harness/ai-sdk-harness/prompt-images.ts";

const LIMIT = 1_024 * 1_024;

describe("shrinkPromptImages", () => {
  it("shrinks big inline images and leaves every other part alone", async () => {
    const big = noisePng(1_000);
    const small = noisePng(20);
    const parts = [
      { type: "text", text: "what is this?" },
      { type: "image", image: small, mediaType: "image/png" },
      { type: "image", image: new URL("https://example.test/a.png") },
      { type: "image", image: randomBytes(LIMIT), mediaType: "image/png" },
    ] as const;
    const messages: ModelMessage[] = [
      { role: "assistant", content: "hi" },
      {
        role: "user",
        content: [
          ...parts,
          { type: "image", image: big, mediaType: "image/png" },
          {
            type: "file",
            data: big.toString("base64"),
            mediaType: "image/png",
          },
        ],
      },
    ];

    const [assistant, user] = await shrinkPromptImages(messages);
    const content = user!.content as { image?: string; type: string }[];

    expect(assistant).toEqual(messages[0]!);
    expect(content.slice(0, 4)).toEqual([...parts] as never);
    for (const part of content.slice(4)) {
      expect(part.type).toBe("image");
      expect(part.image!.length).toBeLessThanOrEqual(LIMIT);
    }
    expect(content).toHaveLength(6);
  });
});

// Random pixels do not compress, so the file is about as big as its raw size.
function noisePng(side: number): Buffer {
  const rows = Buffer.concat(
    Array.from({ length: side }, () =>
      Buffer.concat([Buffer.from([0]), randomBytes(side * 3)]),
    ),
  );
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 2], 8);

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type), data]);
  const frame = Buffer.alloc(8);
  frame.writeUInt32BE(data.length, 0);
  frame.writeUInt32BE(crc32(body), 4);

  return Buffer.concat([frame.subarray(0, 4), body, frame.subarray(4)]);
}
