import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { afterEach, expect, spyOn, test } from "bun:test";
import { ensureS3DirectoryMarkers } from "../src/shared/s3.ts";

afterEach(() => {
  spyOn(S3Client.prototype, "send").mockRestore();
});

test("marks folders at and below the root, never above it", async () => {
  const keys: (string | undefined)[] = [];
  spyOn(S3Client.prototype, "send").mockImplementation(
    async (command: object) => {
      if (command instanceof PutObjectCommand) keys.push(command.input.Key);

      return {};
    },
  );

  await ensureS3DirectoryMarkers(
    "customer-bucket",
    "team/support/.claude/skills/run/",
    "team/support/",
    { region: "eu-west-1" },
  );

  expect(keys).toEqual([
    "team/support/",
    "team/support/.claude/",
    "team/support/.claude/skills/",
  ]);
});
