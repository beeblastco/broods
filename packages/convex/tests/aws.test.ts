import { STSClient } from "@aws-sdk/client-sts";
import { afterEach, expect, test, vi } from "vitest";
import { s3Client, type S3Access } from "../model/aws";

const CREDENTIALS = {
  accessKeyId: "key",
  secretAccessKey: "secret",
  sessionToken: "session",
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// R2 brings its own keys and region.
test("a bucket with its own region needs no AWS configuration", async () => {
  vi.stubEnv("AWS_REGION", "");
  const client = await s3Client({ region: "auto", credentials: CREDENTIALS });

  expect(await client.config.region()).toBe("auto");
});

test("one access reuses its client and another access never gets it", async () => {
  const access = { region: "auto", credentials: CREDENTIALS };
  const client = await s3Client(access);

  expect(await s3Client(access)).toBe(client);
  expect(await s3Client({ ...access, region: "eu-west-1" })).not.toBe(client);
});

test("calls for our own bucket share a client only through one access", async () => {
  stubPlatform();
  const operation: S3Access = { credentials: "platform" };

  expect(await s3Client(operation)).toBe(await s3Client(operation));
  expect(await s3Client({ credentials: "platform" })).not.toBe(
    await s3Client(operation),
  );
  expect(await s3Client()).not.toBe(await s3Client());
});

test("one client renews our role's credentials as they expire", async () => {
  stubPlatform();
  vi.useFakeTimers({ toFake: ["Date"] });
  let assumed = 0;
  vi.spyOn(STSClient.prototype, "send").mockImplementation(async () => ({
    Credentials: {
      AccessKeyId: `key-${(assumed += 1)}`,
      SecretAccessKey: "secret",
      SessionToken: "session",
      Expiration: new Date(Date.now() + 3600_000),
    },
  }));
  const client = await s3Client();
  const keyId = async (): Promise<string> =>
    (await client.config.credentials()).accessKeyId;

  expect([await keyId(), await keyId()]).toEqual(["key-1", "key-1"]);
  // Under 5 minutes left, so a download link signed now would outlive them.
  vi.setSystemTime(Date.now() + 3310_000);
  expect(await keyId()).toBe("key-2");
});

function stubPlatform(): void {
  vi.stubEnv("AWS_REGION", "eu-west-1");
  vi.stubEnv("CONVEX_AWS_ROLE_ARN", "arn:aws:iam::1:role/test");
  vi.stubEnv("AWS_ACCESS_KEY_ID", "bootstrap");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "bootstrap");
}
