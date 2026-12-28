import { expect, test } from "bun:test";
import { inlineContentType } from "../src/shared/media-types.ts";

test("an inline link shows media and text, and never anything that runs on our origin", (): void => {
  const types = Object.fromEntries(
    [
      "a.png",
      "a.pdf",
      "a.mp3",
      "run.log",
      "page.html",
      "a.svg",
      "a.docx",
      "x",
    ].map((name) => [name, inlineContentType(name)]),
  );

  expect(types).toEqual({
    "a.png": "image/png",
    "a.pdf": "application/pdf",
    "a.mp3": "audio/mpeg",
    "run.log": "text/plain; charset=utf-8",
    "page.html": "text/plain; charset=utf-8",
    "a.svg": "text/plain; charset=utf-8",
    "a.docx": "application/octet-stream",
    x: "application/octet-stream",
  });
});
