import { STSClient } from "@aws-sdk/client-sts";
import { afterEach, expect, test, vi } from "vitest";
import { s3Client } from "../model/aws";

const CREDENTIALS = {
  accessKeyId: "key",
  secretAccessKey: "secret",
  sessionToken: "session",
};

afterEach(() => {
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

test("our own role's client is dropped when its credentials near expiry", async () => {
  vi.stubEnv("AWS_REGION", "eu-west-1");
  vi.stubEnv("CONVEX_AWS_ROLE_ARN", "arn:aws:iam::1:role/test");
  vi.stubEnv("AWS_ACCESS_KEY_ID", "bootstrap");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "bootstrap");
  const lifetimes = [30_000, 3600_000];
  const assume = vi
    .spyOn(STSClient.prototype, "send")
    .mockImplementation(async () => ({
      Credentials: {
        AccessKeyId: `key-${lifetimes.length}`,
        SecretAccessKey: "secret",
        SessionToken: "session",
        Expiration: new Date(Date.now() + lifetimes.shift()!),
      },
    }));

  const expiring = await s3Client();
  const fresh = await s3Client();

  expect(fresh).not.toBe(expiring);
  expect((await fresh.config.credentials()).accessKeyId).toBe("key-1");
  expect(await s3Client()).toBe(fresh);
  expect(assume).toHaveBeenCalledTimes(2);
});
