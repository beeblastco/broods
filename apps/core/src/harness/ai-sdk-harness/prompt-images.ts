import { resizeImage } from "@earendil-works/pi-coding-agent";
import type { FilePart, ImagePart, ModelMessage, TextPart } from "ai";
import { mediaBytes } from "../channel-media.ts";

// Base64 bytes. Harness-v2 refuses a prompt over 16 MiB and keeps each image in the checkpoint.
const MAX_PROMPT_IMAGE_BYTES = 1_024 * 1_024;

// Shrinks each big inline image of a user message; one Photon cannot read stays as it is.
export async function shrinkPromptImages(
  messages: ModelMessage[],
): Promise<ModelMessage[]> {
  const shrunk: ModelMessage[] = [];
  for (const message of messages) {
    if (message.role !== "user" || typeof message.content === "string") {
      shrunk.push(message);
      continue;
    }
    const content: typeof message.content = [];
    // One at a time: a decoded photo takes far more memory than its file.
    for (const part of message.content) content.push(await shrinkImage(part));
    shrunk.push({ ...message, content: content });
  }

  return shrunk;
}

async function shrinkImage(
  part: TextPart | ImagePart | FilePart,
): Promise<TextPart | ImagePart | FilePart> {
  if (part.type === "text") return part;
  const mediaType = part.mediaType ?? "image/png";
  if (!mediaType.startsWith("image")) return part;
  const bytes = mediaBytes(part.type === "image" ? part.image : part.data);
  if (!bytes || (bytes.byteLength * 4) / 3 <= MAX_PROMPT_IMAGE_BYTES) {
    return part;
  }
  const resized = await resizeImage(bytes, mediaType, {
    maxBytes: MAX_PROMPT_IMAGE_BYTES,
  });

  return resized
    ? { type: "image", image: resized.data, mediaType: resized.mimeType }
    : part;
}
