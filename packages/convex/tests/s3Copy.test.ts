import type { CopyObjectCommand } from "@aws-sdk/client-s3";
import { expect, test, vi } from "vitest";
import { copyS3Object } from "../model/s3";

const send = vi.hoisted(() => vi.fn());

vi.mock("../model/aws", () => ({ s3Client: async () => ({ send: send }) }));

// S3 copies the content type and metadata unless a request replaces them.
test("a copy leaves the content type and the file mode to S3", async () => {
  await copyS3Object("from", "ws/a b.png", "to", "ws/c.png");

  const command: CopyObjectCommand = send.mock.calls[0][0];
  expect(command.input).toEqual({
    Bucket: "to",
    Key: "ws/c.png",
    CopySource: "from/ws/a%20b.png",
  });
});
