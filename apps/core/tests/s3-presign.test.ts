import { afterEach, expect, mock, test } from "bun:test";

const assumeRole = mock(async () => ({
  Credentials: {
    AccessKeyId: "ASIAROLESESSION",
    SecretAccessKey: "session-secret",
    SessionToken: "session-token",
  },
}));
await mock.module("@aws-sdk/client-sts", () => ({
  STSClient: class {
    send = assumeRole;
  },
  AssumeRoleCommand: class {},
}));

const { getS3ObjectUrl, putS3ObjectUrl } = await import("../src/shared/s3.ts");

afterEach((): void => {
  delete process.env.SANDBOX_MOUNT_ROLE_ARN;
});

test("signs presigned URLs with one cached role session, not core's static keys", async (): Promise<void> => {
  process.env.AWS_REGION = "eu-west-1";
  process.env.SANDBOX_MOUNT_ROLE_ARN = "arn:aws:iam::1:role/sandbox-s3mount";

  const get = new URL(await getS3ObjectUrl("bundles", "a.mjs"));
  const put = new URL(await putS3ObjectUrl("fs", "staging/image.zip"));

  expect(get.searchParams.get("X-Amz-Credential")).toStartWith(
    "ASIAROLESESSION/",
  );
  expect(get.searchParams.get("X-Amz-Security-Token")).toBe("session-token");
  expect(put.searchParams.get("X-Amz-Credential")).toStartWith(
    "ASIAROLESESSION/",
  );
  expect(assumeRole).toHaveBeenCalledTimes(1);
});
