import {
  afterEach,
  beforeEach,
  expect,
  mock,
  setSystemTime,
  test,
} from "bun:test";

const SESSION = {
  Credentials: {
    AccessKeyId: "ASIAROLESESSION",
    SecretAccessKey: "session-secret",
    SessionToken: "session-token",
  },
};

const assumeRole = mock(async () => SESSION);
await mock.module("@aws-sdk/client-sts", () => ({
  STSClient: class {
    send = assumeRole;
  },
  AssumeRoleCommand: class {},
}));

const { getS3ObjectUrl, putS3ObjectUrl } = await import("../src/shared/s3.ts");

beforeEach((): void => {
  process.env.AWS_REGION = "eu-west-1";
  process.env.SANDBOX_MOUNT_ROLE_ARN = "arn:aws:iam::1:role/sandbox-s3mount";
  assumeRole.mockClear();
});

afterEach((): void => {
  delete process.env.AWS_ACCESS_KEY_ID;
  delete process.env.AWS_REGION;
  delete process.env.AWS_SECRET_ACCESS_KEY;
  delete process.env.SANDBOX_MOUNT_ROLE_ARN;
  setSystemTime();
});

test("signs presigned URLs with one cached role session, not core's static keys", async (): Promise<void> => {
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

test("signs with core's keys when STS fails, and assumes the role again next time", async (): Promise<void> => {
  process.env.AWS_ACCESS_KEY_ID = "AKIASTATIC";
  process.env.AWS_SECRET_ACCESS_KEY = "static-secret";
  // Past the cached session from the first test, so the next presign assumes the role again.
  setSystemTime(new Date(Date.now() + 2 * 60 * 60 * 1000));
  assumeRole.mockImplementationOnce(async () => {
    throw new Error("Throttling");
  });

  const failed = new URL(await getS3ObjectUrl("bundles", "a.mjs"));
  const retried = new URL(await getS3ObjectUrl("bundles", "a.mjs"));

  expect(failed.searchParams.get("X-Amz-Credential")).not.toStartWith("ASIA");
  expect(retried.searchParams.get("X-Amz-Credential")).toStartWith(
    "ASIAROLESESSION/",
  );
  expect(assumeRole).toHaveBeenCalledTimes(2);
});
