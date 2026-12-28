import { afterEach, expect, test, vi } from "vitest";
import { s3Client } from "../model/aws";

afterEach(() => {
  vi.unstubAllEnvs();
});

// R2 brings its own keys and region.
test("a bucket with its own region needs no AWS configuration", async () => {
  vi.stubEnv("AWS_REGION", "");
  const client = await s3Client({
    region: "auto",
    credentials: {
      accessKeyId: "key",
      secretAccessKey: "secret",
      sessionToken: "session",
    },
  });

  expect(await client.config.region()).toBe("auto");
});

// A self-host with no role keeps platform buckets on an S3-compatible store, such as MinIO.
test("with no role, platform buckets take the static key on AWS_ENDPOINT_URL_S3", async () => {
  vi.stubEnv("CONVEX_AWS_ROLE_ARN", "");
  vi.stubEnv("AWS_ACCESS_KEY_ID", "minio");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "minio-secret");
  vi.stubEnv("AWS_ENDPOINT_URL_S3", "http://127.0.0.1:9000");
  const client = await s3Client();
  const credentials = await client.config.credentials();
  const endpoint = await client.config.endpoint?.();

  expect(credentials.accessKeyId).toBe("minio");
  expect(client.config.forcePathStyle).toBe(true);
  expect(endpoint?.hostname).toBe("127.0.0.1");
});
