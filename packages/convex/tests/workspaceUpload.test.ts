import { PutObjectCommand } from "@aws-sdk/client-s3";
import { expect, test, vi } from "vitest";
import { uploadWorkspaceFile } from "../model/workspaceFs";

const PREFIX = "team/support/";
const written = vi.hoisted((): string[] => []);

// Refuses what the scoped session policy refuses: any key above the workspace's own prefix.
vi.mock("../model/aws", () => ({
  assumeScopedS3Credentials: vi.fn(async () => ({
    accessKeyId: "AKIA_TEST",
    secretAccessKey: "secret",
    sessionToken: "token",
  })),
  s3Client: vi.fn(async () => ({
    send: async (command: PutObjectCommand): Promise<object> => {
      const key = command.input.Key ?? "";
      if (!key.startsWith(PREFIX)) throw new Error(`AccessDenied: ${key}`);
      written.push(key);

      return {};
    },
  })),
}));

test("an upload to a customer bucket stays inside a prefix of two folders", async () => {
  await uploadWorkspaceFile(
    {
      accountId: "account_a",
      workspaceId: "workspace_a",
      externalId: "external_a",
      storage: {
        provider: "s3",
        bucket: "customer-bucket",
        prefix: "team/support",
        auth: {
          type: "assumeRole",
          roleArn: "arn:aws:iam::111122223333:role/broods",
        },
      },
    },
    { path: "docs/a.txt", contentBase64: btoa("hello") },
  );

  expect(written).toEqual([
    "team/support/",
    "team/support/docs/",
    "team/support/docs/a.txt",
  ]);
});
